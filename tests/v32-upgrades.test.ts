import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NexusAI } from '../src/core/nexus.js';
import { applyResponseFormat, extractJsonText, withResponseFormat } from '../src/core/response-format.js';
import { ProviderHealthMonitor } from '../src/ops/health.js';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import { BaseProvider, type ProviderInfo } from '../src/providers/base.js';
import { ClaudeCodeCliProvider, CodexCliProvider, GeminiCliProvider } from '../src/providers/cli.js';
import { createProviderHttpError, NexusProviderError } from '../src/providers/errors.js';
import { GoogleProvider } from '../src/providers/google.js';
import { OllamaProvider } from '../src/providers/ollama.js';
import { AutoRouter } from '../src/router/auto-router.js';
import type { CompletionRequest } from '../src/types/messages.js';
import type { NexusResponse, NexusStream, StreamChunk } from '../src/types/response.js';

class MockTextProvider extends BaseProvider {
  readonly info: ProviderInfo;
  calls: CompletionRequest[] = [];

  constructor(
    name: string,
    isLocal: boolean,
    private readonly handler: (req: CompletionRequest, callIndex: number) => Promise<string> | string,
  ) {
    super();
    this.info = { name, isLocal };
  }

  async complete(request: CompletionRequest): Promise<NexusResponse> {
    this.calls.push(request);
    const content = await this.handler(request, this.calls.length - 1);
    return {
      ...this.createBaseResponse(this.info.name, request.model),
      content,
    };
  }

  stream(request: CompletionRequest): NexusStream {
    const self = this;
    return this.createStream(async function* () {
      const res = await self.complete(request);
      yield { type: 'text', content: res.content } satisfies StreamChunk;
      yield { type: 'done', meta: res.meta } satisfies StreamChunk;
    }, request.signal);
  }
}

describe('nexus-ai-pro v3.2.0 upgrades', () => {
  it('OllamaProvider supports tools, vision images, think=false, num_ctx, keep_alive, and healthCheck', async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const provider = new OllamaProvider({
      baseUrl: 'http://localhost:11434',
      numCtx: 8192,
      keepAlive: '5m',
      fetch: async (url) => {
        assert.equal(String(url), 'http://localhost:11434/api/tags');
        return new Response(JSON.stringify({ models: [{ name: 'gemma3:4b' }] }), { status: 200 });
      },
    });
    assert.equal(await provider.healthCheck(), true);

    // Inject mock ollama SDK client.
    (provider as unknown as { client: unknown }).client = {
      async chat(params: Record<string, unknown>) {
        capturedParams = params;
        return {
          message: {
            content: '',
            tool_calls: [{ function: { name: 'save_job', arguments: { title: 'Backend Dev' } } }],
          },
          prompt_eval_count: 100,
          eval_count: 25,
        };
      },
    };

    const res = await provider.complete({
      model: 'ollama/gemma3:4b',
      reasoning: { effort: 'none' },
      tools: [{ name: 'save_job', description: 'Save a job', parameters: { type: 'object' } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Extract job from flyer' },
            { type: 'image', source: { base64: 'AAAA', mimeType: 'image/png' } },
          ],
        },
      ],
    });

    assert.equal(capturedParams?.think, false);
    assert.equal(capturedParams?.keep_alive, '5m');
    assert.equal((capturedParams?.options as Record<string, unknown>)?.num_ctx, 8192);
    const ollamaMsgs = capturedParams?.messages as Array<{ images?: string[] }> | undefined;
    assert.deepEqual(ollamaMsgs?.[0]?.images, ['AAAA']);
    assert.equal(res.finishReason, 'tool_calls');
    assert.equal(res.toolCalls?.[0]?.function.name, 'save_job');
    assert.deepEqual(JSON.parse(res.toolCalls?.[0]?.function.arguments ?? '{}'), { title: 'Backend Dev' });
  });

  it('AnthropicProvider concatenates multiple system messages and emits streaming tool_call chunks', async () => {
    const provider = new AnthropicProvider({ authToken: 'oauth-token-123' });
    let capturedCreateParams: Record<string, unknown> | undefined;

    (provider as unknown as { client: unknown }).client = {
      messages: {
        stream(params: Record<string, unknown>) {
          capturedCreateParams = params;
          return (async function* () {
            yield { type: 'message_start', message: { usage: { input_tokens: 10 } } };
            yield {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'toolu_1', name: 'apply_job', input: {} },
            };
            yield {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '{"jobId":' },
            };
            yield {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '"job-42"}' },
            };
            yield { type: 'content_block_stop', index: 0 };
            yield { type: 'message_delta', usage: { output_tokens: 15 } };
            yield { type: 'message_stop' };
          })();
        },
      },
    };

    const chunks: StreamChunk[] = [];
    for await (const chunk of provider.stream({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'system', content: 'Return only valid JSON.' },
        { role: 'system', content: 'You are a job evaluator.' },
        { role: 'user', content: 'Evaluate this job.' },
      ],
    })) {
      chunks.push(chunk);
    }

    assert.equal(capturedCreateParams?.system, 'Return only valid JSON.\n\nYou are a job evaluator.');
    const toolChunk = chunks.find((c) => c.type === 'tool_call');
    assert.ok(toolChunk?.toolCall);
    assert.equal(toolChunk.toolCall.id, 'toolu_1');
    assert.equal(toolChunk.toolCall.function.name, 'apply_job');
    assert.deepEqual(JSON.parse(toolChunk.toolCall.function.arguments), { jobId: 'job-42' });
  });

  it('GoogleProvider emits streaming tool_call chunks for functionCall parts', async () => {
    const ssePayload = [
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ functionCall: { name: 'send_dm', args: { handle: '@hr' } } }] } }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8 },
      })}\n\n`,
    ].join('');

    const provider = new GoogleProvider({
      apiKey: 'test-key',
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(ssePayload));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });

    const chunks: StreamChunk[] = [];
    for await (const chunk of provider.stream({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'Send DM' }],
    })) {
      chunks.push(chunk);
    }

    const toolChunk = chunks.find((c) => c.type === 'tool_call');
    assert.ok(toolChunk?.toolCall);
    assert.equal(toolChunk.toolCall.function.name, 'send_dm');
    assert.deepEqual(JSON.parse(toolChunk.toolCall.function.arguments), { handle: '@hr' });
  });

  it('extractJsonText strips <think> and markdown fences, and NexusAI repairs then escalates invalid JSON', async () => {
    assert.equal(extractJsonText('<think>hmm</think>\n```json\n{"score":90}\n```'), '{"score":90}');

    const schema = {
      safeParse(v: unknown) {
        if (typeof v === 'object' && v !== null && typeof (v as { score?: unknown }).score === 'number') {
          return { success: true };
        }
        return { success: false, error: { issues: [{ path: ['score'], message: 'must be number' }] } };
      },
    } as unknown as Record<string, unknown>;

    const formatted = withResponseFormat({
      model: 'auto',
      messages: [{ role: 'user', content: 'score' }],
      responseFormat: { type: 'json_schema', schema },
    });
    assert.equal(formatted.messages[0]?.role, 'system');

    const okRes = await applyResponseFormat(
      {
        content: '```json\n{"score": 88}\n```',
        role: 'assistant',
        finishReason: 'stop',
        meta: {
          requestId: 'r1',
          providerUsed: 'ollama',
          modelUsed: 'gemma3:4b',
          latencyMs: 1,
          tokensInput: 1,
          tokensOutput: 1,
          tokensSaved: 0,
          cacheHit: false,
          guardrailsApplied: [],
        },
      },
      { type: 'json_schema', schema },
    );
    assert.equal(okRes.content, '{"score": 88}');

    // Now test 1 repair retry on weak local model -> still invalid -> escalates to cloud fallback!
    const ai = new NexusAI({
      providers: {},
      routing: {
        mode: 'rules',
        rules: [
          {
            when: { taskType: 'triage' },
            use: 'weak-local/gemma3:4b',
            fallbacks: ['strong-cloud/gpt-strong'],
          },
        ],
      },
      security: 'off',
    });

    const weak = new MockTextProvider('weak-local', true, () => 'not json at all');
    const strong = new MockTextProvider('strong-cloud', false, () => '{"score": 94}');
    ai.registerProvider('weak-local', weak);
    ai.registerProvider('strong-cloud', strong);

    const res = await ai.complete({
      model: 'auto',
      metadata: { taskType: 'triage' },
      messages: [{ role: 'user', content: 'Rate this job' }],
      responseFormat: {
        type: 'json_schema',
        schema,
        repairAttempts: 1,
        escalateOnFailure: true,
      },
    });

    assert.equal(weak.calls.length, 2, 'weak provider should get initial call + 1 repair attempt');
    assert.equal(strong.calls.length, 1, 'should escalate to fallback after repair fails');
    assert.equal(res.meta.providerUsed, 'strong-cloud');
    assert.deepEqual(JSON.parse(res.content), { score: 94 });
  });

  it('per-attempt failover enforces maxEstimatedCost and skips over-budget paid fallback to cheaper fallback', async () => {
    const ai = new NexusAI({
      providers: {},
      models: {
        registry: {
          'free-local': {
            provider: 'local',
            inputModalities: ['text'],
            outputModalities: ['text'],
            streaming: true,
            toolCalling: true,
            maxContextTokens: 32000,
            costPer1kInput: 0,
            costPer1kOutput: 0,
          },
          'expensive-model': {
            provider: 'expensive',
            inputModalities: ['text'],
            outputModalities: ['text'],
            streaming: true,
            toolCalling: true,
            maxContextTokens: 128000,
            costPer1kInput: 100,
            costPer1kOutput: 100,
          },
          'cheap-model': {
            provider: 'cheap',
            inputModalities: ['text'],
            outputModalities: ['text'],
            streaming: true,
            toolCalling: true,
            maxContextTokens: 128000,
            costPer1kInput: 0.0001,
            costPer1kOutput: 0.0002,
          },
        },
      },
      routing: {
        mode: 'rules',
        rules: [
          {
            when: { taskType: 'translate' },
            use: 'local/free-local',
            fallbacks: ['expensive/expensive-model', 'cheap/cheap-model'],
            maxEstimatedCost: 0.05,
          },
        ],
      },
      security: 'off',
    });

    const local = new MockTextProvider('local', true, () => {
      throw new NexusProviderError({ provider: 'local', model: 'free-local', category: 'network', message: 'offline' });
    });
    const expensive = new MockTextProvider('expensive', false, () => 'should never be called');
    const cheap = new MockTextProvider('cheap', false, () => 'translated text');
    ai.registerProvider('local', local);
    ai.registerProvider('expensive', expensive);
    ai.registerProvider('cheap', cheap);

    const res = await ai.complete({
      model: 'auto',
      metadata: { taskType: 'translate' },
      messages: [{ role: 'user', content: 'Translate this Russian job description to English.' }],
    });

    assert.equal(local.calls.length, 1);
    assert.equal(expensive.calls.length, 0, 'expensive fallback exceeding rule maxEstimatedCost must be skipped');
    assert.equal(cheap.calls.length, 1);
    assert.equal(res.content, 'translated text');
  });

  it('per-provider rateLimit with onExceeded=fallback routes around saturated provider', async () => {
    const ai = new NexusAI({
      providers: {},
      rateLimit: { enabled: true, maxRequests: 1, windowMs: 60_000, key: 'provider', onExceeded: 'fallback' },
      routing: {
        mode: 'rules',
        rules: [{ when: '*', use: 'p1/m1', fallbacks: ['p2/m2'] }],
      },
      security: 'off',
    });

    ai.registerProvider('p1', new MockTextProvider('p1', false, () => 'from-p1'));
    ai.registerProvider('p2', new MockTextProvider('p2', false, () => 'from-p2'));

    const first = await ai.complete({ model: 'auto', messages: [{ role: 'user', content: '1' }] });
    const second = await ai.complete({ model: 'auto', messages: [{ role: 'user', content: '2' }] });
    assert.equal(first.content, 'from-p1');
    assert.equal(second.content, 'from-p2');
  });

  it('CLI subscription providers (Claude Code, Codex, Gemini) fail over on quota exhaustion', async () => {
    const claude = new ClaudeCodeCliProvider({
      runner: async ({ args }) => {
        if (args.includes('--version')) return { stdout: '1.0.0', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: 'You have hit your usage limit for Claude Pro', exitCode: 1 };
      },
    });
    const codex = new CodexCliProvider({
      runner: async ({ args, stdin }) => {
        if (args.includes('--version')) return { stdout: '0.1.0', stderr: '', exitCode: 0 };
        assert.equal(stdin, 'Write outreach');
        return {
          stdout: `${JSON.stringify({ item: { type: 'agent_message', text: 'Hello HR!' } })}\n`,
          stderr: '',
          exitCode: 0,
        };
      },
    });
    const gemini = new GeminiCliProvider({
      runner: async () => ({ stdout: JSON.stringify({ response: 'From Gemini' }), stderr: '', exitCode: 0 }),
    });

    assert.equal(await claude.healthCheck(), true);
    assert.equal(await codex.healthCheck(), true);
    assert.equal(
      (await gemini.complete({ model: 'gemini-cli/default', messages: [{ role: 'user', content: 'hi' }] })).content,
      'From Gemini',
    );

    const ai = new NexusAI({
      providers: {},
      routing: {
        mode: 'rules',
        rules: [{ when: { taskType: 'outreach' }, use: 'claude-code/sonnet', fallbacks: ['codex-cli/default'] }],
      },
      security: 'off',
    });
    ai.registerProvider('claude-code', claude);
    ai.registerProvider('codex-cli', codex);

    const res = await ai.complete({
      model: 'auto',
      metadata: { taskType: 'outreach' },
      messages: [{ role: 'user', content: 'Write outreach' }],
    });
    assert.equal(res.content, 'Hello HR!');
    assert.equal(res.meta.providerUsed, 'codex-cli');
  });

  it('ProviderHealthMonitor.recordSuccess preserves count after stale reset and Retry-After is parsed', async () => {
    let now = 1_000_000;
    const monitor = new ProviderHealthMonitor({
      enabled: true,
      observationTtlMs: 1_000,
      now: () => new Date(now),
    });
    monitor.recordSuccess('ollama', 50);
    now += 5_000; // stale!
    monitor.recordSuccess('ollama', 40);
    const snap = monitor.snapshot('ollama')[0];
    assert.equal(snap?.successes, 1, 'successes must be 1 after stale reset, not wiped to 0');
    assert.equal(snap?.status, 'healthy');

    const httpErr = await createProviderHttpError(
      'openai',
      'gpt-5.4-mini',
      new Response('rate limited', { status: 429, headers: { 'Retry-After': '3' } }),
    );
    assert.equal(httpErr.category, 'rate-limit');
    assert.equal(httpErr.retryAfterMs, 3000);

    // AutoRouter allows OpenAI Responses-only models.
    const autoRouter = new AutoRouter();
    const providers = new Map<string, BaseProvider>([['openai', new MockTextProvider('openai', false, () => 'ok')]]);
    const decision = autoRouter.route({
      request: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
      config: {
        providers: {},
        models: {
          includeDefaults: false,
          registry: {
            'gpt-5.3-codex': {
              provider: 'openai',
              inputModalities: ['text'],
              outputModalities: ['text'],
              streaming: true,
              toolCalling: true,
              maxContextTokens: 128000,
              endpoints: ['responses'],
              costPer1kInput: 0.002,
              costPer1kOutput: 0.01,
            },
          },
        },
        routing: { mode: 'auto', strategy: 'quality' },
      },
      providers,
    });
    assert.equal(decision.model, 'gpt-5.3-codex');
  });
});
