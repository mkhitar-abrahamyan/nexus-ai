# Packaging and install weight

<!-- covers:  -->

Every capability has its own entry point, and CI holds each one to a size budget. So an application
pays only for what it imports. This guide lists the entry points and what each one costs.

## Import Surface

The root import holds the core client and nothing else: the client, its config builders, its types,
the errors it throws, and the lifecycle every call runs through. Code written for 1.x imported
families from the root too; `nexus migrate` moves those imports to their subpaths, and the
[migration guide](../MIGRATING.md) has the details, for 2.0 and for 3.0.

```ts
import { NexusAI, createNexus, createNexusConfig } from 'nexus-ai-pro';
```

Every family is on a subpath of its own:

```ts
import { NexusAI } from 'nexus-ai-pro/core';
import { createNexusConfig } from 'nexus-ai-pro/config';
import { budgetLedger } from 'nexus-ai-pro/lifecycle';
import { TokenOptimizer } from 'nexus-ai-pro/optimizer';
import { estimateCost } from 'nexus-ai-pro/optimizer/cost';
import { Router } from 'nexus-ai-pro/router';
import { PipelineRunner } from 'nexus-ai-pro/pipeline';
import { MetricsCollector, ProviderHealthMonitor } from 'nexus-ai-pro/ops';
import { withRagContext, completeVerified } from 'nexus-ai-pro/grounding';
import { ingestFilesAfterScan } from 'nexus-ai-pro/rag/files';
import { createFetchUrlTool } from 'nexus-ai-pro/connectors';
import { runProviderConformance } from 'nexus-ai-pro/testing';
import { createNexusRouteHandler } from 'nexus-ai-pro/next';
import { ContextWindowManager } from 'nexus-ai-pro/context';
import { negotiateCompletionRequest } from 'nexus-ai-pro/capabilities';
import { guardrailPolicy } from 'nexus-ai-pro/security';
import { RedisCacheAdapter } from 'nexus-ai-pro/cache';
import { DeepSeekProvider } from 'nexus-ai-pro/providers/deepseek';
import { OperationRunner } from 'nexus-ai-pro/operations';
import { RedisOperationStore } from 'nexus-ai-pro/operations/adapters';
import { verifyOperationWebhook } from 'nexus-ai-pro/operations/webhooks';
import { EmbeddingManager } from 'nexus-ai-pro/embeddings';
import { OpenAIEmbeddingProvider } from 'nexus-ai-pro/embeddings/adapters';
import { MockEmbeddingProvider } from 'nexus-ai-pro/embeddings/mock';
import { KNOWN_EMBEDDING_MODELS } from 'nexus-ai-pro/embeddings/models';
import { ImageManager } from 'nexus-ai-pro/images';
import { MemoryAssetStore } from 'nexus-ai-pro/images/assets';
import { MockImageProvider } from 'nexus-ai-pro/images/mock';
import { OpenAIImageProvider } from 'nexus-ai-pro/images/openai';
import { GoogleImageProvider } from 'nexus-ai-pro/images/google';
import { ComfyUIImageProvider } from 'nexus-ai-pro/images/comfyui';
import { PngMaskTransformer } from 'nexus-ai-pro/images/transform';
import { createImageInputResolver } from 'nexus-ai-pro/images/inputs';
import { createOpenAIVisualModeration } from 'nexus-ai-pro/images/moderation';
import { MediaEvalRunner } from 'nexus-ai-pro/images/evals';
import { createRealtimeSession } from 'nexus-ai-pro/realtime/session';
import { OpenAIWebRTCTransport } from 'nexus-ai-pro/realtime/openai-webrtc';
import { TelephonyManager } from 'nexus-ai-pro/telephony';
import { TwilioTelephonyProvider } from 'nexus-ai-pro/telephony/twilio';
import { createTelephonyRealtimeBridge } from 'nexus-ai-pro/telephony/realtime-bridge';
```

| Fact | Detail |
| --- | --- |
| Required dependencies | None. |
| Provider SDKs | Optional peer dependencies. |
| Validators | `zod`, `ajv`, and `ajv-formats` are optional peers: a zod shape brings its own zod, and only a JSON Schema response format needs ajv. |
| Node's types | `@types/node` is an optional peer. A Node project installs it, as it would for any other code; the client, graphs, and the lifecycle compile without it. |
| Module formats | ESM and CommonJS builds. |
| Node.js | 22 or newer. |
| Tree shaking | Marked `sideEffects: false`. |
| Public surface | Only the entry points in the package's export map. Deep imports into `dist`, `dist-cjs`, or `src` are unsupported. |

### What each import actually costs

Importing one piece loads one piece. The table below measures each entry point's whole import graph.
`npm run size:check` generates it from the build, and fails CI when an entry point grows past its
budget. So the numbers stay true.

The last column is what a size table usually hides: what an entry point forces you to install.

No entry point forces one. The root, `/graph`, `/server`, `/images/*`, and the rest import no
third-party package, and the validators load only when a JSON Schema has to be checked.

A production install is about 5.3 MB of `node_modules`, and all of it is this package. Until 2.0 it
was 12.3 MB, because `zod`, `ajv`, and `@types/node` came with it. The clean-install test holds the
total to a ceiling, and checks that none of the optional peers is installed.

The package itself is most of what remains: an ESM and a CommonJS build, each with its type
declarations, which carry every doc comment to your editor.

<!-- size-table:start -->
| Import | Size | Share of root | Third-party install |
| --- | --- | --- | --- |
| `nexus-ai-pro` | 380 KB | 100% | none |
| `nexus-ai-pro/config` | 373 KB | 98% | none |
| `nexus-ai-pro/core` | 367 KB | 97% | none |
| `nexus-ai-pro/realtime` | 228 KB | 60% | none |
| `nexus-ai-pro/deep-agent` | 213 KB | 56% | none |
| `nexus-ai-pro/server/deployments` | 154 KB | 41% | none |
| `nexus-ai-pro/realtime/openai-sip` | 149 KB | 39% | none |
| `nexus-ai-pro/server` | 126 KB | 33% | none |
| `nexus-ai-pro/batch` | 118 KB | 31% | none |
| `nexus-ai-pro/realtime/session` | 115 KB | 30% | none |
| `nexus-ai-pro/agent` | 114 KB | 30% | none |
| `nexus-ai-pro/protocols/a2a/grpc` | 111 KB | 29% | none |
| `nexus-ai-pro/decisions` | 110 KB | 29% | none |
| `nexus-ai-pro/protocols/a2a` | 96 KB | 25% | none |
| `nexus-ai-pro/providers/groq` | 92 KB | 24% | none |
| `nexus-ai-pro/providers/mistral` | 92 KB | 24% | none |
| `nexus-ai-pro/providers/azure-openai` | 91 KB | 24% | none |
| `nexus-ai-pro/providers/openrouter` | 91 KB | 24% | none |
| `nexus-ai-pro/providers/deepseek` | 90 KB | 24% | none |
| `nexus-ai-pro/providers/llamacpp` | 90 KB | 24% | none |
| `nexus-ai-pro/providers/lmstudio` | 90 KB | 24% | none |
| `nexus-ai-pro/providers/openai` | 90 KB | 24% | none |
| `nexus-ai-pro/postgres` | 90 KB | 24% | none |
| `nexus-ai-pro/evaluate/online` | 89 KB | 23% | none |
| `nexus-ai-pro/router` | 88 KB | 23% | none |
| `nexus-ai-pro/policy` | 85 KB | 22% | none |
| `nexus-ai-pro/providers/anthropic` | 84 KB | 22% | none |
| `nexus-ai-pro/images` | 82 KB | 22% | none |
| `nexus-ai-pro/graph` | 82 KB | 22% | none |
| `nexus-ai-pro/providers/google` | 76 KB | 20% | none |
| `nexus-ai-pro/decisions/typesafe` | 71 KB | 19% | none |
| `nexus-ai-pro/providers/ollama` | 69 KB | 18% | none |
| `nexus-ai-pro/providers/cli` | 64 KB | 17% | none |
| `nexus-ai-pro/providers/cohere` | 61 KB | 16% | none |
| `nexus-ai-pro/embeddings/batch` | 61 KB | 16% | none |
| `nexus-ai-pro/agent/sandbox/container` | 60 KB | 16% | none |
| `nexus-ai-pro/security` | 59 KB | 16% | none |
| `nexus-ai-pro/adapter-kit` | 59 KB | 16% | none |
| `nexus-ai-pro/operations` | 58 KB | 15% | none |
| `nexus-ai-pro/video` | 58 KB | 15% | none |
| `nexus-ai-pro/evaluate/media` | 54 KB | 14% | none |
| `nexus-ai-pro/models/data` | 54 KB | 14% | none |
| `nexus-ai-pro/mcp` | 53 KB | 14% | none |
| `nexus-ai-pro/batch/openai` | 53 KB | 14% | none |
| `nexus-ai-pro/evaluate` | 52 KB | 14% | none |
| `nexus-ai-pro/batch/anthropic` | 51 KB | 13% | none |
| `nexus-ai-pro/telephony` | 51 KB | 13% | none |
| `nexus-ai-pro/realtime/gemini-live` | 49 KB | 13% | none |
| `nexus-ai-pro/agent/sandbox` | 48 KB | 13% | none |
| `nexus-ai-pro/ops` | 48 KB | 13% | none |
| `nexus-ai-pro/batch/mock` | 47 KB | 12% | none |
| `nexus-ai-pro/realtime/openai-webrtc` | 46 KB | 12% | none |
| `nexus-ai-pro/agent/openapi` | 44 KB | 12% | none |
| `nexus-ai-pro/embeddings` | 43 KB | 11% | none |
| `nexus-ai-pro/sqlite` | 43 KB | 11% | none |
| `nexus-ai-pro/voice` | 42 KB | 11% | none |
| `nexus-ai-pro/tracing` | 40 KB | 11% | none |
| `nexus-ai-pro/optimizer/cost` | 40 KB | 11% | none |
| `nexus-ai-pro/context-hub` | 40 KB | 11% | none |
| `nexus-ai-pro/server/auth` | 39 KB | 10% | none |
| `nexus-ai-pro/agent/workspace` | 38 KB | 10% | none |
| `nexus-ai-pro/tracing/otlp-grpc` | 38 KB | 10% | none |
| `nexus-ai-pro/images/stores` | 38 KB | 10% | none |
| `nexus-ai-pro/models` | 37 KB | 10% | none |
| `nexus-ai-pro/prompts/registry` | 36 KB | 9% | none |
| `nexus-ai-pro/lifecycle` | 36 KB | 9% | none |
| `nexus-ai-pro/mcp/registry` | 34 KB | 9% | none |
| `nexus-ai-pro/protocols/acp/editor` | 34 KB | 9% | none |
| `nexus-ai-pro/media/rag` | 34 KB | 9% | none |
| `nexus-ai-pro/graph/functional` | 33 KB | 9% | none |
| `nexus-ai-pro/agent/middleware` | 33 KB | 9% | none |
| `nexus-ai-pro/evals` | 32 KB | 8% | none |
| `nexus-ai-pro/insights` | 31 KB | 8% | none |
| `nexus-ai-pro/telephony/telnyx` | 31 KB | 8% | none |
| `nexus-ai-pro/tracing/otlp` | 30 KB | 8% | none |
| `nexus-ai-pro/telephony/twilio` | 30 KB | 8% | none |
| `nexus-ai-pro/realtime/openai-websocket` | 29 KB | 8% | none |
| `nexus-ai-pro/loaders/web` | 29 KB | 8% | none |
| `nexus-ai-pro/images/inputs` | 27 KB | 7% | none |
| `nexus-ai-pro/evaluate/generate` | 27 KB | 7% | none |
| `nexus-ai-pro/server/tenancy` | 27 KB | 7% | none |
| `nexus-ai-pro/runtime` | 26 KB | 7% | none |
| `nexus-ai-pro/voice/google` | 25 KB | 7% | none |
| `nexus-ai-pro/images/assets` | 25 KB | 7% | none |
| `nexus-ai-pro/protocols/acp` | 25 KB | 7% | none |
| `nexus-ai-pro/testing` | 25 KB | 7% | none |
| `nexus-ai-pro/video/google` | 24 KB | 6% | none |
| `nexus-ai-pro/realtime/openai-server` | 24 KB | 6% | none |
| `nexus-ai-pro/images/evals` | 23 KB | 6% | none |
| `nexus-ai-pro/media/mistral` | 22 KB | 6% | none |
| `nexus-ai-pro/operations/adapters` | 21 KB | 6% | none |
| `nexus-ai-pro/images/transform` | 20 KB | 5% | none |
| `nexus-ai-pro/embeddings/adapters` | 20 KB | 5% | none |
| `nexus-ai-pro/media/catalog` | 20 KB | 5% | none |
| `nexus-ai-pro/images/openai` | 19 KB | 5% | none |
| `nexus-ai-pro/connectors` | 19 KB | 5% | none |
| `nexus-ai-pro/realtime/conversation` | 19 KB | 5% | none |
| `nexus-ai-pro/workflows` | 19 KB | 5% | none |
| `nexus-ai-pro/evaluate/emulate` | 18 KB | 5% | none |
| `nexus-ai-pro/doctor` | 18 KB | 5% | none |
| `nexus-ai-pro/realtime/mock` | 18 KB | 5% | none |
| `nexus-ai-pro/agent/interpreter` | 17 KB | 4% | none |
| `nexus-ai-pro/rag/retrievers` | 17 KB | 4% | none |
| `nexus-ai-pro/rag/pipeline` | 17 KB | 4% | none |
| `nexus-ai-pro/images/comfyui` | 16 KB | 4% | none |
| `nexus-ai-pro/testing/record` | 16 KB | 4% | none |
| `nexus-ai-pro/video/runway` | 16 KB | 4% | none |
| `nexus-ai-pro/embeddings/batch/google` | 15 KB | 4% | none |
| `nexus-ai-pro/sqlite/operations` | 15 KB | 4% | none |
| `nexus-ai-pro/evaluate/automation` | 15 KB | 4% | none |
| `nexus-ai-pro/grounding` | 15 KB | 4% | none |
| `nexus-ai-pro/prompts/client` | 15 KB | 4% | none |
| `nexus-ai-pro/rag/weaviate` | 15 KB | 4% | none |
| `nexus-ai-pro/context` | 14 KB | 4% | none |
| `nexus-ai-pro/images/google` | 14 KB | 4% | none |
| `nexus-ai-pro/protocols/ag-ui` | 14 KB | 4% | none |
| `nexus-ai-pro/server/regions` | 14 KB | 4% | none |
| `nexus-ai-pro/postgres/operations` | 14 KB | 4% | none |
| `nexus-ai-pro/rag/pinecone` | 14 KB | 4% | none |
| `nexus-ai-pro/voice/session` | 13 KB | 3% | none |
| `nexus-ai-pro/sqlite/vectors` | 13 KB | 3% | none |
| `nexus-ai-pro/residency` | 13 KB | 3% | none |
| `nexus-ai-pro/postgres/store` | 13 KB | 3% | none |
| `nexus-ai-pro/media` | 13 KB | 3% | none |
| `nexus-ai-pro/realtime/tools` | 13 KB | 3% | none |
| `nexus-ai-pro/rag/redis` | 13 KB | 3% | none |
| `nexus-ai-pro/providers` | 12 KB | 3% | none |
| `nexus-ai-pro/providers/base` | 12 KB | 3% | none |
| `nexus-ai-pro/postgres/traces` | 12 KB | 3% | none |
| `nexus-ai-pro/postgres/rollups` | 12 KB | 3% | none |
| `nexus-ai-pro/rag/files` | 12 KB | 3% | none |
| `nexus-ai-pro/tenancy` | 12 KB | 3% | none |
| `nexus-ai-pro/evals/judge` | 12 KB | 3% | none |
| `nexus-ai-pro/optimizer` | 11 KB | 3% | none |
| `nexus-ai-pro/images/mock` | 11 KB | 3% | none |
| `nexus-ai-pro/embeddings/cache` | 11 KB | 3% | none |
| `nexus-ai-pro/sqlite/store` | 11 KB | 3% | none |
| `nexus-ai-pro/rag/qdrant` | 11 KB | 3% | none |
| `nexus-ai-pro/rag/chroma` | 11 KB | 3% | none |
| `nexus-ai-pro/embeddings/models` | 10 KB | 3% | none |
| `nexus-ai-pro/postgres/vectors` | 10 KB | 3% | none |
| `nexus-ai-pro/postgres/migrations` | 10 KB | 3% | none |
| `nexus-ai-pro/prompts` | 10 KB | 3% | none |
| `nexus-ai-pro/postgres/tenancy` | 10 KB | 3% | none |
| `nexus-ai-pro/loaders/json` | 10 KB | 3% | none |
| `nexus-ai-pro/voice/openai` | 9 KB | 2% | none |
| `nexus-ai-pro/images/moderation` | 9 KB | 2% | none |
| `nexus-ai-pro/embeddings/batch/openai` | 9 KB | 2% | none |
| `nexus-ai-pro/sqlite/migrations` | 9 KB | 2% | none |
| `nexus-ai-pro/graph/visualize` | 9 KB | 2% | none |
| `nexus-ai-pro/graph/lint` | 9 KB | 2% | none |
| `nexus-ai-pro/tracing/spool` | 9 KB | 2% | none |
| `nexus-ai-pro/ops/circuit-breaker` | 9 KB | 2% | none |
| `nexus-ai-pro/loaders/html` | 9 KB | 2% | none |
| `nexus-ai-pro/agent/permissions` | 8 KB | 2% | none |
| `nexus-ai-pro/store/redis` | 8 KB | 2% | none |
| `nexus-ai-pro/credentials` | 8 KB | 2% | none |
| `nexus-ai-pro/evaluate/threads` | 8 KB | 2% | none |
| `nexus-ai-pro/capabilities` | 8 KB | 2% | none |
| `nexus-ai-pro/store` | 7 KB | 2% | none |
| `nexus-ai-pro/ops/rate-limit-adapters` | 7 KB | 2% | none |
| `nexus-ai-pro/loaders` | 7 KB | 2% | none |
| `nexus-ai-pro/loaders/markdown` | 7 KB | 2% | none |
| `nexus-ai-pro/loaders/csv` | 7 KB | 2% | none |
| `nexus-ai-pro/rag/elasticsearch` | 7 KB | 2% | none |
| `nexus-ai-pro/providers/errors` | 6 KB | 2% | none |
| `nexus-ai-pro/embeddings/batch/mock` | 6 KB | 2% | none |
| `nexus-ai-pro/postgres/fulltext` | 6 KB | 2% | none |
| `nexus-ai-pro/postgres/evaluate` | 6 KB | 2% | none |
| `nexus-ai-pro/server/remote` | 6 KB | 2% | none |
| `nexus-ai-pro/postgres/prompts` | 6 KB | 2% | none |
| `nexus-ai-pro/postgres/circuits` | 6 KB | 2% | none |
| `nexus-ai-pro/ops/circuit-store` | 6 KB | 2% | none |
| `nexus-ai-pro/telephony/realtime-bridge` | 6 KB | 2% | none |
| `nexus-ai-pro/embeddings/mock` | 5 KB | 1% | none |
| `nexus-ai-pro/sqlite/embedding-cache` | 5 KB | 1% | none |
| `nexus-ai-pro/tracing/rollups` | 5 KB | 1% | none |
| `nexus-ai-pro/postgres/embedding-cache` | 5 KB | 1% | none |
| `nexus-ai-pro/prompts/file` | 5 KB | 1% | none |
| `nexus-ai-pro/video/mock` | 5 KB | 1% | none |
| `nexus-ai-pro/cache/semantic-cache` | 5 KB | 1% | none |
| `nexus-ai-pro/rag` | 5 KB | 1% | none |
| `nexus-ai-pro/loaders/text` | 5 KB | 1% | none |
| `nexus-ai-pro/rag/rerankers` | 5 KB | 1% | none |
| `nexus-ai-pro/pipeline` | 4 KB | 1% | none |
| `nexus-ai-pro/prompts/redis` | 4 KB | 1% | none |
| `nexus-ai-pro/loaders/pdf` | 4 KB | 1% | none |
| `nexus-ai-pro/loaders/git` | 4 KB | 1% | none |
| `nexus-ai-pro/operations/webhooks` | 3 KB | 0.8% | none |
| `nexus-ai-pro/cache/memory-cache` | 3 KB | 0.8% | none |
| `nexus-ai-pro/media/mock` | 2 KB | 0.5% | none |
| `nexus-ai-pro/decisions/mock` | 2 KB | 0.5% | none |
| `nexus-ai-pro/cache` | 2 KB | 0.5% | none |
| `nexus-ai-pro/cache/adapters` | 2 KB | 0.5% | none |
| `nexus-ai-pro/jobs` | 2 KB | 0.5% | none |
| `nexus-ai-pro/jobs/durable-adapters` | 2 KB | 0.5% | none |
| `nexus-ai-pro/jobs/queue` | 2 KB | 0.5% | none |
| `nexus-ai-pro/streaming` | 1 KB | 0.3% | none |
| `nexus-ai-pro/providers/type-guards` | 1 KB | 0.3% | none |
| `nexus-ai-pro/next` | 1 KB | 0.3% | none |
| `nexus-ai-pro/jobs/batch` | 1 KB | 0.3% | none |
<!-- size-table:end -->

A capability that only works by importing the whole runtime is treated as a design problem, not an
acceptable cost.

## Runtime budgets

Speed and memory are held the way import size is. `npm run bench:runtime` times graph creation, a
1,000-node compile, `Send` throughput, checkpoint latency in memory and SQLite, routing over 10, 100,
and 1,000 models, a 20-middleware agent, trace writes, the event stream, server event fan-out,
operation claims, and cache lookups. Each timing is divided by a calibration loop on the same
machine and compared with `runtime-budget.json`, so a budget recorded on one machine holds on a
slower one; the check fails when a ratio grows past three times its budget. The routing claim is
absolute: a warm route over 1,000 models stays under 100 µs at p50 and 1 ms at p99.

Memory is checked by retention: 100,000 checkpoints through one thread, and 10,000 threads run one
after another with a long-lived signal, must each leave the heap within 8 MB of where it started
after a collection. That check found 2.1 keeping about 5 KB per run whenever runs shared a signal.
The release gate runs it; `npm run bench:runtime -- --update` records new budgets after a change
that is meant to cost more. Realtime has budgets of its own, for turn latency and session load, in
`realtime-budget.json`: see [Turn latency and session load](realtime.md#turn-latency-and-session-load).
