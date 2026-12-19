import { BaseProvider, type ProviderInfo } from './base.js';
import type { CompletionRequest, Message } from '../types/messages.js';
import type { NexusResponse, NexusStream, StreamChunk, TokenLogprob, ToolCall } from '../types/response.js';
import type { OllamaProviderConfig } from '../types/config.js';
import { buildMeta } from '../core/usage.js';
import { generateRequestId } from '../utils/ids.js';
import { offeredTools, toolArguments, wireImage } from './content.js';

interface OllamaClient {
  chat(params: OllamaChatParams & { stream: true }): Promise<AsyncIterable<OllamaChatResponse>>;
  chat(params: OllamaChatParams): Promise<OllamaChatResponse>;
}

interface OllamaToolCall {
  function?: {
    name?: string;
    arguments?: Record<string, unknown> | string;
  };
}

interface OllamaChatParams {
  model: string;
  messages: OllamaMessage[];
  tools?: unknown[];
  stream?: boolean;
  format?: string | Record<string, unknown>;
  keep_alive?: string | number;
  think?: boolean;
  signal?: AbortSignal;
  logprobs?: boolean;
  top_logprobs?: number;
  options?: {
    temperature?: number;
    top_p?: number;
    top_k?: number;
    seed?: number;
    frequency_penalty?: number;
    presence_penalty?: number;
    num_predict?: number;
    num_ctx?: number;
    stop?: string[];
  };
}

interface OllamaMessage {
  role: Message['role'];
  content: string;
  images?: string[];
  tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
  tool_name?: string;
}

interface OllamaChatResponse {
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: OllamaToolCall[];
  };
  logprobs?: Array<{ token?: string; logprob?: number; top_logprobs?: Array<{ token?: string; logprob?: number }> }>;
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Ollama, for models running on this machine or a local server. */
export class OllamaProvider extends BaseProvider {
  /** Always `ollama`, local. */
  readonly info: ProviderInfo = { name: 'ollama', isLocal: true };
  private client?: OllamaClient;
  private config: OllamaProviderConfig;

  constructor(config: OllamaProviderConfig) {
    super();
    this.config = config;
  }

  private async getClient(): Promise<OllamaClient> {
    if (!this.client) {
      const { Ollama } = await import('ollama');
      this.client = new Ollama({ host: this.config.baseUrl || 'http://localhost:11434' }) as OllamaClient;
    }
    return this.client;
  }

  private formatMessages(messages: Message[]): OllamaMessage[] {
    return messages.map((msg) => {
      const images: string[] = [];
      let content: string;
      if (typeof msg.content === 'string') {
        content = msg.content;
      } else {
        const texts: string[] = [];
        for (const part of msg.content) {
          if (part.type === 'text') {
            texts.push(part.text);
          } else if (part.type === 'image') {
            const wire = wireImage(part);
            if (wire?.kind === 'base64') images.push(wire.data);
          }
        }
        content = texts.join('\n');
      }
      const formatted: OllamaMessage = {
        role: msg.role,
        content,
        ...(images.length > 0 ? { images } : {}),
        ...(msg.role === 'tool' && msg.name ? { tool_name: msg.name } : {}),
      };
      if (msg.role === 'assistant' && msg.toolCalls?.length) {
        formatted.tool_calls = msg.toolCalls.map((call) => ({
          function: {
            name: call.function.name,
            arguments: toolArguments(call),
          },
        }));
      }
      return formatted;
    });
  }

  private extractModel(model: string): string {
    if (model.startsWith('ollama/')) return model.slice(7);
    return model;
  }

  /** Probes Ollama's `/api/tags` endpoint to confirm the local daemon is reachable. */
  async healthCheck(): Promise<boolean> {
    const base = (this.config.baseUrl || 'http://localhost:11434').replace(/\/+$/, '');
    const fetcher = this.config.fetch ?? fetch;
    try {
      const res = await fetcher(`${base}/api/tags`, {
        method: 'GET',
        signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(1500) : undefined,
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private resolveThink(request: CompletionRequest): boolean | undefined {
    if (request.reasoning?.effort === 'none') return false;
    if (request.reasoning?.effort !== undefined || request.reasoning?.maxTokens !== undefined) return true;
    return this.config.think;
  }

  /** Runs one completion. */
  async complete(request: CompletionRequest): Promise<NexusResponse> {
    const model = this.extractModel(request.model);
    try {
      this.throwIfAborted(request);
      const client = await this.getClient();
      const startTime = Date.now();
      const tools = this.formatTools(offeredTools(request));
      const think = this.resolveThink(request);
      const result = await client.chat({
        model,
        messages: this.formatMessages(request.messages),
        ...(tools ? { tools } : {}),
        format: this.formatResponseFormat(request),
        ...(this.config.keepAlive !== undefined ? { keep_alive: this.config.keepAlive } : {}),
        ...(think !== undefined ? { think } : {}),
        signal: request.signal,
        ...logprobOptions(request),
        options: this.samplingOptions(request),
      });

      const latency = Date.now() - startTime;
      const logprobs = ollamaLogprobs(result.logprobs);
      const toolCalls = mapOllamaToolCalls(result.message?.tool_calls);

      return {
        content: result.message?.content || '',
        role: 'assistant',
        ...(toolCalls?.length ? { toolCalls } : {}),
        finishReason: toolCalls?.length ? 'tool_calls' : 'stop',
        ...(logprobs ? { logprobs } : {}),
        meta: buildMeta({
          provider: 'ollama',
          model,
          latencyMs: latency,
          inputTokens: result.prompt_eval_count || 0,
          outputTokens: result.eval_count || 0,
        }),
      };
    } catch (error) {
      throw this.normalizeProviderError(error, request, { model });
    }
  }

  /** Streams one completion. */
  stream(request: CompletionRequest): NexusStream {
    const self = this;

    return this.createStream(async function* () {
      const model = self.extractModel(request.model);
      try {
        self.throwIfAborted(request);
        const client = await self.getClient();
        const startTime = Date.now();
        const tools = self.formatTools(offeredTools(request));
        const think = self.resolveThink(request);

        const stream = await client.chat({
          model,
          messages: self.formatMessages(request.messages),
          ...(tools ? { tools } : {}),
          stream: true,
          format: self.formatResponseFormat(request),
          ...(self.config.keepAlive !== undefined ? { keep_alive: self.config.keepAlive } : {}),
          ...(think !== undefined ? { think } : {}),
          signal: request.signal,
          ...logprobOptions(request),
          options: self.samplingOptions(request),
        });

        for await (const chunk of stream) {
          if (chunk.message?.thinking) {
            yield { type: 'reasoning', content: chunk.message.thinking } satisfies StreamChunk;
          }
          if (chunk.message?.content) {
            const logprobs = ollamaLogprobs(chunk.logprobs);
            yield {
              type: 'text',
              content: chunk.message.content,
              ...(logprobs ? { logprobs } : {}),
            } satisfies StreamChunk;
          }
          const toolCalls = mapOllamaToolCalls(chunk.message?.tool_calls);
          if (toolCalls?.length) {
            for (const toolCall of toolCalls) {
              yield { type: 'tool_call', toolCall } satisfies StreamChunk;
            }
          }

          if (chunk.done) {
            yield {
              type: 'done',
              meta: buildMeta({
                provider: 'ollama',
                model,
                latencyMs: Date.now() - startTime,
                inputTokens: chunk.prompt_eval_count || 0,
                outputTokens: chunk.eval_count || 0,
              }),
            } satisfies StreamChunk;
          }
        }
      } catch (error) {
        throw self.normalizeProviderError(error, request, { model });
      }
    }, request.signal);
  }

  /** Shared sampling options so buffered and streamed calls cannot drift apart: a stream stops where a call does. */
  private samplingOptions(request: CompletionRequest): OllamaChatParams['options'] {
    return {
      temperature: request.temperature,
      top_p: request.topP,
      top_k: request.topK,
      seed: request.seed,
      frequency_penalty: request.frequencyPenalty,
      presence_penalty: request.presencePenalty,
      num_predict: request.maxTokens,
      ...(this.config.numCtx !== undefined ? { num_ctx: this.config.numCtx } : {}),
      stop: request.stop ? (Array.isArray(request.stop) ? request.stop : [request.stop]) : undefined,
    };
  }

  private formatResponseFormat(request: CompletionRequest): string | Record<string, unknown> | undefined {
    if (request.responseFormat?.type === 'json') return 'json';
    return request.responseFormat?.schema;
  }
}

function mapOllamaToolCalls(raw?: OllamaToolCall[]): ToolCall[] | undefined {
  if (!raw?.length) return undefined;
  const calls: ToolCall[] = [];
  for (const item of raw) {
    const name = item.function?.name;
    if (!name) continue;
    const args = item.function?.arguments;
    calls.push({
      id: generateRequestId(),
      type: 'function',
      function: {
        name,
        arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
      },
    });
  }
  return calls.length > 0 ? calls : undefined;
}

/** Asks for log probabilities, and up to 20 alternatives a token, when the request does. */
function logprobOptions(request: CompletionRequest): { logprobs?: boolean; top_logprobs?: number } {
  if (!request.logprobs) return {};
  return {
    logprobs: true,
    ...(request.logprobs.top ? { top_logprobs: Math.min(20, Math.max(0, Math.floor(request.logprobs.top))) } : {}),
  };
}

/** Ollama's log probabilities, as every provider reports them. */
function ollamaLogprobs(items: OllamaChatResponse['logprobs']): TokenLogprob[] | undefined {
  if (!items?.length) return undefined;
  return items.map((item) => ({
    token: item.token ?? '',
    logprob: item.logprob ?? Number.NEGATIVE_INFINITY,
    ...(item.top_logprobs?.length
      ? {
          top: item.top_logprobs.map((alternative) => ({
            token: alternative.token ?? '',
            logprob: alternative.logprob ?? Number.NEGATIVE_INFINITY,
          })),
        }
      : {}),
  }));
}
