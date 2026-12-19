# Providers, routing, and the model registry

<!-- covers: ./providers ./providers/anthropic ./providers/azure-openai ./providers/base ./providers/cli ./providers/cohere ./providers/deepseek ./providers/errors ./providers/google ./providers/groq ./providers/llamacpp ./providers/lmstudio ./providers/mistral ./providers/ollama ./providers/openai ./providers/openrouter ./providers/type-guards ./models ./models/data ./router -->
<!-- sources: src/router -->

Twelve completion providers behind one contract, the routing that chooses between them, and the model
registry routing reads. Each provider has its own entry point, so an application loads only the ones
it uses. For a provider that is not bundled, implement `BaseProvider`.

## Providers and Routing

```ts
const ai = new NexusAI({
  providers: {
    openai: { apiKey: process.env.OPENAI_API_KEY! },
    anthropic: { apiKey: process.env.ANTHROPIC_API_KEY! },
    groq: { apiKey: process.env.GROQ_API_KEY! },
    deepseek: { apiKey: process.env.DEEPSEEK_API_KEY! },
    openrouter: { apiKey: process.env.OPENROUTER_API_KEY! },
    ollama: { baseUrl: 'http://localhost:11434' },
    lmstudio: { baseUrl: 'http://localhost:1234/v1' },
  },
  routing: {
    mode: 'auto',
    strategy: 'quality',
    requiredCapabilities: {
      streaming: true,
      minContextTokens: 128000,
    },
  },
});
```

First-class provider adapters:

- OpenAI
- Anthropic
- Google Gemini
- Ollama
- OpenRouter
- Groq
- Mistral
- Cohere
- DeepSeek
- Azure OpenAI
- LM Studio
- llama.cpp
- custom OpenAI- or Anthropic-compatible endpoints through `providers.custom` or `registerProvider(...)`

Routing modes:

- `direct` - always use the requested model or `defaultModel`
- `auto` - choose from available providers by cost, speed, quality, or privacy
- `rules` - route from request metadata
- `hybrid` - try rules first, then fall back to auto routing

## The adapters

Each adapter has its own entry point, so an application that uses one provider loads one:

| Adapter | Entry point | Notes |
| --- | --- | --- |
| `OpenAIProvider` | `/providers/openai` | Chat Completions and the Responses API; the base of the OpenAI-compatible adapters below |
| `AnthropicProvider` | `/providers/anthropic` | Messages API, with explicit cache breakpoints. `reasoning.effort` becomes adaptive thinking and an effort from Claude 4.6 on, and a thinking budget before it |
| `GoogleProvider` | `/providers/google` | Gemini, with thinking budgets mapped from effort and cached tokens separated out of the prompt count |
| `AzureOpenAIProvider` | `/providers/azure-openai` | OpenAI on an Azure endpoint and deployment |
| `OpenRouterProvider` | `/providers/openrouter` | Many vendors' models through one OpenAI-compatible API |
| `GroqProvider` | `/providers/groq` | Groq's OpenAI-compatible chat API |
| `MistralProvider` | `/providers/mistral` | Mistral's chat API |
| `DeepSeekProvider` | `/providers/deepseek` | DeepSeek's OpenAI-compatible API |
| `CohereProvider` | `/providers/cohere` | Cohere's Chat API |
| `OllamaProvider` | `/providers/ollama` | Models on this machine or a local server; local, so privacy routing prefers it |
| `LMStudioProvider` | `/providers/lmstudio` | LM Studio's local OpenAI-compatible server |
| `LlamaCppProvider` | `/providers/llamacpp` | llama.cpp's local OpenAI-compatible server |
| `ClaudeCodeCliProvider`, `CodexCliProvider`, `GeminiCliProvider` | `/providers/cli` | Node-only adapters for local subscription CLIs (`claude`, `codex`, `gemini`) registered via `registerProvider()` |

### Subscription CLI providers

`nexus-ai-pro/providers/cli` is a Node-only entry point (kept outside the portable kernel) providing
`ClaudeCodeCliProvider`, `CodexCliProvider`, and `GeminiCliProvider`. Each adapter accepts a
`CliProviderConfig` (custom `command`, `defaultModel`, `cwd`, `extraArgs`, `env`, `providerName`, or
an injectable `CliCommandRunner` returning `CliCommandResult` for tests), passes prompts over `stdin`,
classifies usage/quota limits as retryable `rate-limit` errors for automatic failover, and implements
`healthCheck()` via `--version`.

The client constructs them from `providers` configuration, and each adapter's module loads on that
provider's first call. So configuring a provider you never call costs no import time. Construct one
yourself to call it directly or to register it under another name.

Every adapter sends a conversation's tool calls and results back the way its API expects:

| Adapter | The model's tool calls | Their results |
| --- | --- | --- |
| OpenAI chat | `tool_calls` on the assistant message | One `tool` message per call, under the call's id; images follow as one user message |
| OpenAI Responses | `function_call` items | `function_call_output` items, under the call's id |
| Anthropic | `tool_use` blocks | `tool_result` blocks, every result of a turn in one user message, images included |
| Google | `functionCall` parts | `functionResponse` parts, named for the function that asked, images beside them |

An asset part in a message is sent as one reference line, never as its bytes.

### Log probabilities

A request's `logprobs` asks for each token of the answer with its log probability, and with `top`,
its most likely alternatives, up to 20; `response.logprobs` carries them, each a `TokenLogprob`.
OpenAI's Chat Completions and Responses API, the OpenAI-compatible adapters that report them (Azure
OpenAI, OpenRouter, DeepSeek, LM Studio, and llama.cpp), Gemini, Ollama, and Cohere send it. Cohere
reports a piece of text at a time, with no alternatives: each piece is one entry, its log probability
the sum of its tokens'. Groq and Mistral refuse the option, so it is not sent to them, and a model
whose `ModelCapabilities` declare `logprobs: false` has it removed, with a capability warning. A model
that reports none leaves `response.logprobs` absent. Typed decisions read a model's probabilities
this way; see the [decisions guide](./decisions.md).

A stream reports them too: each `text` chunk's `StreamChunk.logprobs` holds its tokens', in order, so
the chunks' together are what `complete()` reports. Text the output guard changes, such as a redacted
address, keeps none, streamed or not, since they would spell out what it removed.

## Writing a provider

`BaseProvider`, on `/providers/base`, is the contract for a provider that is not bundled. Implement
three things:

- `info`, a `ProviderInfo`: the name, and whether it runs locally, which privacy routing prefers;
- `complete()`, for one response;
- `stream()`, for a streamed one.

Both calls receive the operation's `ProviderCallContext` as a second argument: its request id, abort
signal, deadline, trace headers, and idempotency key. Ignore it, or pass the parts your API accepts;
the [lifecycle guide](./lifecycle.md) shows how.

`healthCheck()` is optional and defaults to healthy. Protected helpers do the shared work: build the
base response, extract message text, format tools, normalize errors, honour an aborted signal, and
turn an async generator into a `NexusStream`. So a new adapter is mostly request and response mapping.

```ts
import type { CompletionRequest } from 'nexus-ai-pro';
import { BaseProvider } from 'nexus-ai-pro/providers/base';

class GatewayProvider extends BaseProvider {
  readonly info = { name: 'gateway', isLocal: false };

  async complete(request: CompletionRequest) {
    this.throwIfAborted(request);
    const response = this.createBaseResponse('gateway', request.model);
    response.content = await gateway.chat(this.extractTextContent(request.messages), request.signal);
    return response;
  }

  stream(request: CompletionRequest) {
    return this.createStream(async function* () {
      for await (const text of gateway.chatStream(request.messages)) yield { type: 'text', content: text };
    }, request.signal);
  }
}

ai.registerProvider('gateway', new GatewayProvider());
```

`/providers/type-guards` has small readers for untyped JSON:

| Function | What it does |
| --- | --- |
| `isRecord()` | Is the value a plain object? |
| `asArray()`, `asString()`, `asNumber()` | Coerce a value, with a fallback. |
| `getRecord()`, `getArray()`, `getString()`, `getNumber()` | Read one key safely. |

## Provider errors

Every adapter reports failure as a `NexusProviderError`. It carries the provider, the model, the HTTP
status, a category, whether a retry could succeed, and the cause. Retries, failover, and the circuit
breaker all decide from these fields.

The `NexusProviderErrorCategory` is one of `auth`, `abort`, `timeout`, `rate-limit`, `server-error`,
`network`, `bad-response`, or `unknown`. `NexusProviderErrorOptions` constructs an error, inferring
any category and retryability you leave out.

`/providers/errors` has the builders adapters share:

| Function | Use it for |
| --- | --- |
| `createProviderHttpError()` | A failed response, keeping the first 1,000 characters of its body. |
| `toNexusProviderError()` | Any error. A provider error is returned unchanged. |
| `createAbortProviderError()` | A request the caller aborted. Never retryable. |
| `createTimeoutProviderError()` | A request that ran past its timeout. Retryable. |
| `categorizeProviderError()` | Inferring a category from the status, then the error's name, code, and message. |
| `isRetryableProviderError()` | Deciding whether to retry: timeouts, rate limits, server errors, and network failures are worth it. |
| `isAbortError()` | Recognizing an abort. |

## Routing internals

`Router` makes the routing decision, in this order:

1. a model the request names directly;
2. a matching rule;
3. the auto-router's ranking;
4. then the fallbacks that `routing.fallback` adds.

A routing strategy sees a `RouterContext`: the request, the configuration, the providers, their
health, and the providers whose circuit is open. Providers with an open circuit are excluded, not
just ranked lower.

The auto-router plans once per configuration. Which models are candidates, which pass the allow and
deny lists and `requiredCapabilities` (its boolean requirements checked as bitmasks), and how each
scores for the strategy are computed into a plan the first time a configuration routes, and kept
until the routing settings, the model settings, or the providers change. A request then pays only
for open circuits and provider health: health moves a whole provider up or down, so the plan's
per-provider lists are merged rather than re-sorted. Over 1,000 models a warm plan routes in about
15 µs at p50; 2.1 took most of a second, rebuilding the registry for every candidate. Decisions are
exactly those 2.1 made, which a test checks against the 2.1.0 router on 300 random configurations.
A registry changed in place keeps the old plan; replace `models.registry` to change it.

It returns a `RouteDecision`: the provider and model to try first, why, limits for that first attempt,
and the fallbacks in order. Each fallback is a `RouteAttempt`. `FailoverExecutor` runs the decision.
It tries each attempt with its own timeout, rate-limit retries, and circuit check. If none succeeds, it
throws with every attempt's error. Both are on `nexus-ai-pro/router`, for a gateway that routes
requests without the rest of the client.

## Model Registry Generation

The registry is generated from versioned provider data in `data/models/`, not edited by hand. A
hand-written list of 100+ models invites mistakes; the Claude 5 reasoning bug fixed in 1.4.0 was one.

```bash
npm run registry:generate   # data/models/*.json -> src/models/generated.ts
npm run registry:check      # fails if the committed output is stale
```

`registry:check` runs as part of `npm run check`, so committed data and output cannot drift apart. The
generator checks required fields, price signs, context bounds, and status values. It also checks that
every alias points at a real model; a dangling alias would otherwise fail only when a request used it.

The runtime still reads the hand-written `KNOWN_MODELS`, and a test asserts the generated registry
matches it exactly. Switching the runtime over is a separate change, so adding the generator could not
quietly change prices in the same release.

`src/models/generated.ts` and `data/` are build-time files and are **not** published. They duplicate
`KNOWN_MODELS`, and shipping them in both builds would add about 310KB to every install for data
nothing reads. Both live in the repository, where a diff is what you want.

## Reading the registry

`KNOWN_MODELS` maps each model to its `ModelCapabilities`:

| Group | Fields |
| --- | --- |
| Identity | Provider and family, `ModelStatus`, release date, knowledge cutoff. |
| Modalities | What it accepts and what it produces. See below. |
| Features | Streaming, tool calling, structured output and JSON mode, reasoning and the efforts it takes. |
| Caching | A `PromptCachingCapability`: whether it takes caller-placed breakpoints, which `CacheTtl` lifetimes, the minimum prefix, and how many breakpoints. |
| Options honoured | Forced tool choice, parallel tool calls, non-default sampling (temperature and top-p), seed, top-k, penalties, log probabilities. |
| Limits and cost | Context and output limits, prices, quality and speed scores. |
| Serving | The `ModelEndpoint` values it is served on. |
| Provenance | When and where the entry was verified. |

### What a model accepts and produces

Every entry says which way each modality flows, in two lists:

- `inputModalities` lists each `InputModality` the model accepts: text, image, audio, video, or pdf.
- `outputModalities` lists each `OutputModality` it produces: text, image, or audio.

Both are required, on a bundled entry and on one you register. `modalitiesOf()` returns copies of
the two, in one call:

```ts
import { getModelCapabilities, modalitiesOf } from 'nexus-ai-pro/models';

const { input, output } = modalitiesOf(getModelCapabilities('gemini-3-pro-image')!);
// input: ['text', 'image'], output: ['text', 'image']
```

Routing requires them the same way. `routing.requiredCapabilities` takes `inputModalities` and
`outputModalities`, so a request with a PDF attached can route only to models that read one.

`ProviderCapabilities` groups a provider's models with its name and locality. A `CacheHint` is a
breakpoint on a message or tool.

Aliases such as `openai/best` resolve by intent. `MODEL_ALIAS_METADATA` gives each alias's
`AliasMetadata`: its `AliasStage`, and whether it floats. `REGISTRY_PROVENANCE` says where the bundled
data came from and when it was verified. `resolveProvider()` names the provider a model belongs to.

`/models` reads the registry through your configuration. A model you register with `models.registry`,
or an alias with `models.aliases`, is seen like a bundled one. A name with a provider prefix, such as
`google/gemini-3.5-flash`, finds the entry filed without it, but only when that entry belongs to the
provider the prefix names.

`DEFAULT_CACHE_PRICING` holds each provider's cache rates, as multiples of its standard input price.
It applies when a model declares no cached-read or cache-write price of its own.

| Function | Returns |
| --- | --- |
| `resolveModel()` | A `ResolvedModel`: the model, provider, capabilities, and alias metadata. It runs on every completion, so it reads the maps directly instead of merging them. |
| `resolveModelAlias()` | The resolved name alone. |
| `getModelCapabilities()` | One model's entry. |
| `getModelRegistry()`, `getModelAliases()`, `getAliasMetadata()` | The merged maps. Your entries win. |
| `listKnownModels()`, `listModelsForProvider()` | Model names, sorted. |
| `describeModel()` | `ModelProvenance`: the resolution, plus when the entry was verified and where its data came from. |
| `checkRegistryFreshness()` | `RegistryFreshness`: when the data was verified, its age, the window (180 days), whether it is stale, and entries older than the window. |
| `assertRegistryFreshness()` | Throws when the data is stale, for a release check. |

## Registry data you supply

Prices and models change faster than a runtime is released. Keep the registry as a file of your own,
check it, and hand it to the client: the next call is priced from it. Nothing is fetched from a
server; the file lives in your repository, a volume, or your configuration.

```ts
import { readFile } from 'node:fs/promises';
import { NexusAI } from 'nexus-ai-pro';
import { parseRegistryData, withRegistryData } from 'nexus-ai-pro/models/data';

const data = parseRegistryData(await readFile('./registry.json', 'utf8'));
const ai = new NexusAI(withRegistryData({ providers }, data));
```

A `RegistryData` file declares its format, `REGISTRY_DATA_FORMAT` (`nexus-registry/1`), its own
`version`, when it was verified, and where. It holds completion `models`, `aliases`, and
`aliasMetadata`, and `embeddingModels` and `embeddingAliases`. Every entry has the shape of a bundled
one.

| Function | Does |
| --- | --- |
| `bundledRegistryData()` | The data this release bundles, as a file to start from or compare with. |
| `checkRegistryData()` | Every problem with a file, each with its path, such as `models.gpt-5.4-mini.costPer1kInput`; empty when it is valid. An alias must name a model the file or the bundled data has. |
| `parseRegistryData()` | Reads JSON text or a parsed value, and throws a `RegistryDataError` listing every problem. |
| `withRegistryData()` | A client configuration with the file layered in: your own `models.registry` entries first, then the file's, then the bundled ones. Embedding entries go to `embeddings.models` the same way. |
| `diffRegistryData()` | A `RegistryDiff`: models added and removed, each changed model's `RegistryFieldChange` list, and aliases moved. |
| `registryDataAgeDays()` | How many days old a file is. |

`withRegistryData()` also sets `models.verifiedAt`, so `checkRegistryFreshness()` and `nexus doctor`
measure the registry's age from the file. `nexus models export`, `check`, and `refresh` work with the
file from the command line; the [CLI guide](./cli.md#registry-data) shows them. In the test suite, a
price raised tenfold in a supplied file makes the next call cost ten times as much.

## Limitations

- Bundled prices and capabilities are defaults, verified on the date the registry records. A
  provider can change either between releases; supply newer registry data, or override entries with
  `models.registry`.
- No provider publishes prices in its model list, so `nexus models refresh` finds new and retired
  models, and a changed price is still checked against the provider's pricing page.
- An option a model does not declare passes through untouched, so a registry that does not know a
  feature never blocks it; it also never warns about it.
- Log probabilities come from Chat Completions, OpenAI's Responses API, Gemini, Ollama, and Cohere,
  without alternatives from Cohere: not from Anthropic, Groq, or Mistral, whose APIs report none.

<!-- reference:start -->
## Reference

Generated from the doc comments by `npm run docs:update`. Each export is listed once, under the most
specific entry point that provides it.

### `nexus-ai-pro/models`

| Export | Kind | Summary |
| --- | --- | --- |
| `AliasMetadata` | interface | Where an alias stands and what it points to. |
| `AliasStage` | type | Publication stage of a model alias. |
| `assertRegistryFreshness` | function | Throws when the bundled registry has not been verified inside the configured window. |
| `CacheTtl` | type | Lifetime of a provider-side prompt cache entry. |
| `checkRegistryFreshness` | function | Measures how old the registry data is: the supplied data's, when `models.verifiedAt` says when it was checked, otherwise the bundled data's. |
| `DEFAULT_CACHE_PRICING` | constant | Fallback cache pricing as a multiple of the standard input rate, applied when a model does not declare `costPer1kCachedInput` or `costPer1kCacheWrite`. |
| `describeModel` | function | Reports where a model entry came from and when it was last checked. |
| `getAliasMetadata` | function | Stage and provenance for every alias, with application-registered metadata layered on top. |
| `getModelAliases` | function | Bundled and application aliases merged, application aliases winning. |
| `getModelCapabilities` | function | A model's registry entry, resolving aliases first. |
| `getModelRegistry` | function | Bundled and application model entries merged, application entries winning. |
| `InputModality` | type | What a model accepts: text, images, audio, video, or PDF documents. |
| `KNOWN_MODELS` | constant | The bundled model registry: capabilities and prices for every model the package knows by name. |
| `listKnownModels` | function | Every model name in the registry, sorted. |
| `listModelsForProvider` | function | Every model in the registry that belongs to a provider, sorted. |
| `modalitiesOf` | function | What a model accepts and what it produces, as copies a caller may change. |
| `MODEL_ALIAS_METADATA` | constant | Stage and provenance for every bundled alias, derived from its target so the two cannot drift. |
| `ModelCapabilities` | interface | Declared model behavior. |
| `ModelEndpoint` | type | Which provider API a model is served through. |
| `ModelProvenance` | interface | Where a model entry came from and when it was last checked. |
| `ModelStatus` | type | Where a model is in its provider's lifecycle. |
| `OutputModality` | type | What a model produces: text, images, or audio. |
| `PromptCachingCapability` | interface | How a model supports prompt caching. |
| `ProviderCapabilities` | interface | A provider and the models it serves. |
| `ReasoningEffort` | type | Portable reasoning effort, from none to the most the model offers. |
| `REGISTRY_PROVENANCE` | constant | Default provenance for bundled registry entries that do not carry their own `verifiedAt`. |
| `RegistryFreshness` | interface | How old the model registry is. |
| `ResolvedModel` | interface | A model name resolved through aliases to a model, provider, and capabilities. |
| `resolveModel` | function | Resolves an alias and looks up model capabilities. |
| `resolveModelAlias` | function | Resolves an alias, checking application aliases before bundled ones. |
| `resolveProvider` | function | The provider a model name belongs to, from its prefix, or `null` when the name gives no clue. |
| `RoutingModelPreference` | type | A model the router should prefer, optionally weighted above others. |

### `nexus-ai-pro/models/data`

| Export | Kind | Summary |
| --- | --- | --- |
| `bundledRegistryData` | function | The data this release bundles, as a file: the starting point for one an application keeps and updates itself, or a baseline to compare one with. |
| `checkRegistryData` | function | Every problem with a value as registry data, each with the path of its field; empty when it is valid. |
| `diffRegistryData` | function | What changed from one version of registry data to another: models, fields, and aliases. |
| `parseRegistryData` | function | Reads registry data from JSON text or a parsed value, throwing `RegistryDataError` with every problem. |
| `REGISTRY_DATA_FORMAT` | constant | The format a registry data file declares, which a later release reads too. |
| `RegistryData` | interface | Model and embedding registry data, as a file. |
| `registryDataAgeDays` | function | How many whole days old registry data is. |
| `RegistryDataError` | class | Raised by `parseRegistryData()` for a file that is not valid registry data, naming every problem. |
| `RegistryDiff` | interface | How two versions of registry data differ, for completion and embedding models alike. |
| `RegistryFieldChange` | interface | One field that differs between two versions of a model's entry. |
| `withRegistryData` | function | A client configuration with registry data layered in: the configuration's own entries first, then the file's, then the bundled ones. |

### `nexus-ai-pro/providers/anthropic`

| Export | Kind | Summary |
| --- | --- | --- |
| `AnthropicProvider` | class | Anthropic's Messages API. |

### `nexus-ai-pro/providers/azure-openai`

| Export | Kind | Summary |
| --- | --- | --- |
| `AzureOpenAIProvider` | class | Azure OpenAI provider for deployment-scoped chat completions. |

### `nexus-ai-pro/providers/base`

| Export | Kind | Summary |
| --- | --- | --- |
| `BaseProvider` | class | Base class for chat providers: complete, stream, and a health check. |
| `ProviderInfo` | interface | What a provider says about itself. |

### `nexus-ai-pro/providers/cli`

| Export | Kind | Summary |
| --- | --- | --- |
| `ClaudeCodeCliProvider` | class | Claude Code CLI provider (`claude -p --output-format json`), allowing Claude Pro/Max subscription plans to participate in NexusAI routing and failover. |
| `CliCommandResult` | interface | Outcome of executing one subscription CLI command. |
| `CliCommandRunner` | type | Injectable subprocess runner for deterministic unit testing without spawning real CLIs. |
| `CliProviderConfig` | interface | Common configuration for local subscription CLI providers (Claude Code, Codex, Gemini CLI). |
| `CodexCliProvider` | class | OpenAI Codex CLI provider (`codex exec --json`), allowing ChatGPT Plus/Pro Codex subscription plans to participate in NexusAI routing and failover. |
| `GeminiCliProvider` | class | Google Gemini CLI provider (`gemini -p`), allowing Gemini CLI plans to participate in NexusAI routing and failover. |

### `nexus-ai-pro/providers/cohere`

| Export | Kind | Summary |
| --- | --- | --- |
| `CohereProvider` | class | Cohere's Chat API. |

### `nexus-ai-pro/providers/deepseek`

| Export | Kind | Summary |
| --- | --- | --- |
| `DeepSeekProvider` | class | DeepSeek chat provider using DeepSeek's OpenAI-compatible API. |

### `nexus-ai-pro/providers/errors`

| Export | Kind | Summary |
| --- | --- | --- |
| `categorizeProviderError` | function | Categorizes an error from its HTTP status, then from its name, code, and message. |
| `createAbortProviderError` | function | An error for a request the caller aborted. |
| `createProviderHttpError` | function | Builds an error from a failed HTTP response, including the first 1,000 characters of its body. |
| `createTimeoutProviderError` | function | An error for a request that ran past its timeout. |
| `isAbortError` | function | Whether an error is an abort, by its name, its code, or its message. |
| `isRetryableProviderError` | function | Whether a category of failure is worth retrying: timeouts, rate limits, server errors, and network failures are. |
| `NexusProviderError` | class | An error from a provider call, carrying enough context to decide whether to retry or fall back. |
| `NexusProviderErrorCategory` | type | Why a provider call failed, in terms that decide whether to retry or fall back. |
| `NexusProviderErrorOptions` | interface | Options for constructing a `NexusProviderError`. |
| `toNexusProviderError` | function | Wraps any error as a `NexusProviderError`, inferring the status and category it does not know. |

### `nexus-ai-pro/providers/google`

| Export | Kind | Summary |
| --- | --- | --- |
| `GoogleProvider` | class | Google's Gemini API. |

### `nexus-ai-pro/providers/groq`

| Export | Kind | Summary |
| --- | --- | --- |
| `GroqProvider` | class | Groq's chat API. |

### `nexus-ai-pro/providers/llamacpp`

| Export | Kind | Summary |
| --- | --- | --- |
| `LlamaCppProvider` | class | Local llama.cpp provider for its OpenAI-compatible server. |

### `nexus-ai-pro/providers/lmstudio`

| Export | Kind | Summary |
| --- | --- | --- |
| `LMStudioProvider` | class | Local LM Studio provider for its OpenAI-compatible server. |

### `nexus-ai-pro/providers/mistral`

| Export | Kind | Summary |
| --- | --- | --- |
| `MistralProvider` | class | Mistral's chat API. |

### `nexus-ai-pro/providers/ollama`

| Export | Kind | Summary |
| --- | --- | --- |
| `OllamaProvider` | class | Ollama, for models running on this machine or a local server. |

### `nexus-ai-pro/providers/openai`

| Export | Kind | Summary |
| --- | --- | --- |
| `OpenAIProvider` | class | OpenAI's Chat Completions API, and any server compatible with it. |

### `nexus-ai-pro/providers/openrouter`

| Export | Kind | Summary |
| --- | --- | --- |
| `OpenRouterProvider` | class | OpenRouter, one API across many hosted models, over the OpenAI chat protocol. |

### `nexus-ai-pro/providers/type-guards`

| Export | Kind | Summary |
| --- | --- | --- |
| `asArray` | function | The value when it is an array, otherwise an empty one. |
| `asNumber` | function | The value when it is a finite number, otherwise the fallback. |
| `asString` | function | The value when it is a string, otherwise the fallback. |
| `getArray` | function | An array at a key, or an empty one. |
| `getNumber` | function | A finite number at a key, or the fallback. |
| `getRecord` | function | A nested object at a key, or `undefined`. |
| `getString` | function | A string at a key, or the fallback. |
| `isRecord` | function | Whether a value is a plain object, not null or an array. |

### `nexus-ai-pro/router`

| Export | Kind | Summary |
| --- | --- | --- |
| `FailoverExecutor` | class | Runs a routing decision: the primary provider, then each fallback, honouring per-attempt timeouts, rate limits, and circuits. |
| `RouteAttempt` | interface | One provider and model to try, with limits that apply to this attempt only. |
| `RouteDecision` | interface | Where a request goes: the provider and model to try first, and what to try if they fail. |
| `Router` | class | Chooses where a request goes: a direct model, a matching rule, or the auto-router's ranking, with the fallbacks `routing.fallback` adds on top. |
| `RouterContext` | interface | What a routing strategy sees when it picks a provider. |
<!-- reference:end -->
