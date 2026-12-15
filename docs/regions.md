# Regions and credentials

<!-- covers: ./residency ./server/regions ./credentials -->

Each tenant's requests and data kept in the regions it requires, and each tenant's provider keys,
resolved when a call is made from the secret manager you already run, rotated there without a
restart, and kept out of every error, log, trace, and audit event.

```ts
import { residency } from 'nexus-ai-pro/residency';

const policy = residency({
  regions: {
    'eu-west': { providers: ['openai-eu', 'mistral'], twins: { openai: 'openai-eu' } },
    'us-east': { providers: ['openai', 'anthropic'] },
  },
  tenants: { acme: 'eu-west', globex: 'any' },
  unassigned: 'refuse',
});
const ai = new NexusAI({
  providers: {
    openai: { apiKey: process.env.OPENAI_API_KEY ?? '' },
    custom: [{ name: 'openai-eu', format: 'openai', baseUrl: 'https://eu.api.openai.com/v1', apiKey: process.env.OPENAI_API_KEY }],
  },
  lifecycle: { residency: policy },
});
// Routed to openai, sent to openai-eu: acme's request never leaves the EU.
await ai.complete({ model: 'gpt-6.2-sol', tenantId: 'acme', messages: [{ role: 'user', content: 'Hello' }] });
```

## Residency

`residency()` builds a `ResidencyPolicy` from `ResidencyOptions`:
- `regions`, each region's `RegionDefinition`: the `providers` that run in it, by the name each is
  registered under, and its `twins`, a provider outside the region mapped to one inside it that serves
  the same models, such as the EU endpoint of the same service. A provider is listed in one region.
- `tenants`, each tenant's `RegionRule`, as a map or a function, such as one that reads the tenant's
  record: `any`, `refuse`, a region, or a list of regions, the first its home. A region a rule names
  must be defined; a map is checked when the policy is built.
- `unassigned`, the rule of a tenant `tenants` says nothing of, and `untenanted`, the rule of an
  operation with no tenant, both `any` by default.

`LifecycleConfig.residency` applies it to every operation. When an operation starts, the lifecycle
decides its `ResidencyDecision`, the regions its tenant may reach and the rule that says so, and every
provider it reaches must run in one of them. A completion or a stream is placed after routing: each
attempt, the first and every fallback, is sent to the provider routing chose when that runs inside the
regions, to its twin inside them when there is one, and dropped when neither, so a fallback never
leaves the regions either; the context-window summary is placed the same way. In every other family,
the provider an operation reaches, named, chosen by default, or chosen for what it supports, is
checked, and an embedding never falls back to a provider outside the regions. A provider that runs in
no region is outside every rule but `any`.

What runs outside the regions is refused with a `ResidencyError` before anything is sent. It carries
the `code` `RESIDENCY_DENIED`, the `target` it would have reached (a `ResidencyTarget`: its kind, name,
and region), the tenant, the regions, and the `rule`, and its message quotes them:
`provider anthropic runs in us-east, outside the regions tenant acme may reach (tenant acme: eu-west)`.
The audit log records it as `blocked`. A provider of your own reads the operation's `CallResidency`
from `ProviderCallContext.residency` to choose among providers the same way: `allows()`, `place()`,
which returns a `ResidencyPlacement`, and `check()`.

`Residency.regions()` lists the regions; `regionsFor()`, `regionOf()`, `place()`, `allows()`, and
`check()` are the policy's own, for code that decides outside an operation.

### Traces and assets in their regions

`regionalTraceStore()` writes traces to a trace store per region, by `RegionalTraceStoreOptions`: the
`stores`, the `residency` policy, how to read a run's tenant (`tenantOf`, by default its
`metadata.tenantId` or the `metadata.nexus.tenant` an agent server records), the region of a trace
with no tenant (`defaultRegion`), and how many traces' regions to remember (`maxTraces`, 10,000).
Each run goes to its tenant's home region, the first it may reach that has a store, and a run with no
tenant goes where its trace went, so a trace stays in one region. A run whose tenant may reach no
region with a store is refused with a `ResidencyError` and written nowhere; a tracer reports it
through its `onError`. Queries read every region, newest first across them. A `RegionalTraceStore`
also has `forTenant()`, a view that reads and writes one tenant's regions only, and
`regionOfTrace()`.

`regionalAssetStore()` does the same for assets, by `RegionalAssetStoreOptions`: each asset is stored
in its tenant's home region and read, signed, and deleted only through the regions the tenant may
reach, so an asset is never served outside them, even after the tenant's rule changes.

In the test suite, a provider server per region records every request that reaches it. A tenant
pinned to the EU is answered by the EU twin of the provider routing chose, for completions and
streams, and nothing of it reaches the US; a provider with no twin there is refused, with the rule,
before anything is sent. An embedding whose EU provider fails does not fall back to the US, and each
tenant's traces, every run of a trace, and assets land in its home region.

```ts
import { NexusAI } from 'nexus-ai-pro';
import { awsSecrets, tenantCredentials } from 'nexus-ai-pro/credentials';
import { SecretsManager } from '@aws-sdk/client-secrets-manager';

const ai = new NexusAI({
  providers: { openai: { apiKey: process.env.OPENAI_API_KEY ?? '' } },
  lifecycle: { credentials: tenantCredentials({ secrets: awsSecrets(new SecretsManager({})) }) },
});

// Sent with acme's own key, read from the secret `acme/openai`.
await ai.complete({ model: 'gpt-6.2-sol', tenantId: 'acme', messages: [{ role: 'user', content: 'Hello' }] });
```

## Agent servers across regions

Run one agent server per region, each with its own state store, queue, traces, and assets, and put
`regionalGateway()`, from `nexus-ai-pro/server/regions`, in front of them. A server given
`AgentServerOptions.region` records it on every `ThreadRecord`, `RunRecord`, and `ReplicaReport`, says
it in `GET /health`, and starts every thread and run id with it, as `eu-west~thread-…`, so the gateway
sends every later request for one to the region that holds its data. Given `residency` as well, it
refuses a thread or a run for a tenant that may not reach its region with a 403, `RESIDENCY_DENIED`,
whoever sends it.

```ts
import { createAgentServer } from 'nexus-ai-pro/server';
import { regionalGateway } from 'nexus-ai-pro/server/regions';

// In each region:
const server = createAgentServer({ assistants, state, region: 'eu-west', residency: policy, authenticate });

// In front of them:
const gateway = regionalGateway({
  regions: {
    'eu-west': { url: 'https://eu-west.agents.internal' },
    'eu-central': { url: 'https://eu-central.agents.internal' },
    'us-east': { url: 'https://us-east.agents.internal' },
  },
  residency: policy,
  tenantOf: async (request) => (await verify(request)).tenantId,
});
gateway.start();
```

The gateway answers each request by `RegionalGatewayOptions`: the `regions`, each a `RegionTarget`
with the server's `url` or a `handle` in this process; the `residency` policy; `tenantOf`, which
reads a request's tenant, such as from a verified token; `health`; `lists`; a `fetch`; and an
`onError`.

- **A thread or a run** is sent to the region its id names, and only there. A tenant that may not reach
  that region is refused with a 403; while the region is down, the request is answered 503,
  `REGION_DOWN`, with a `Retry-After`, since the thread's data is there and nowhere else.
- **New work**, a thread, a stateless run, or any other request, goes to the tenant's home region, the
  first one its rule names, and, when that is down or answers 502 or 504, to the next region the rule
  names, with the same body; never to another. A tenant every region of which is down is answered 503;
  one that may reach no region the gateway serves is refused with a 403 naming the rule.
- **A list of the tenant's threads or runs**, `GET /threads` or `GET /runs`, is gathered from every
  region the tenant may reach. Each is asked for the same page, and their answers are merged newest
  first and cut to the `limit` (50). The answer names the `regions` that answered and, under
  `incomplete`, each `RegionListGap`: a region that was down, or that failed or answered an error, and
  why. A refusal every region gives, such as a missing credential, is the answer; with no region
  answering, it is 503, `REGION_DOWN`. `lists: 'home'` asks the home region alone, as before 2.18.
  While more follow, the answer has a `nextCursor`, and `?cursor=` asks for the page after it. A
  cursor names a place in the order every region lists by, last written then id, so each region is
  asked for its own page after that place, and the merged page is exact: each record once, in order,
  however the records fall between regions. A region that does not page by the cursor, as one before
  2.18, contributes only what comes after it.
- Every answer carries `x-nexus-region`, the region that gave it, or, for a merged list, each that
  did.

A region is down after `failuresToDown` (1) failures in a row, of the checks `start()` runs every
`everyMs` (10 seconds) against `path` (`/health`, which a draining server answers with 503) within
`timeoutMs` (2 seconds), or of the requests it forwards; a check that passes brings it back. These are
the `RegionHealthOptions`. A `RegionalGateway` also has `check()`, `status()`, which returns each
region's `RegionHealth`, and `markDown()` and `markUp()`, for an operator taking a region out: a
region marked down is neither probed nor brought back until it is marked up.

In the test suite, three regions each run an agent server with its own state, traces, and provider,
behind a gateway, every tenant's key from one secret manager. A run of four model calls has its key
rotated and revoked after the second, and the third and fourth are answered on the new key. Then the
EU tenant's home region goes down: its new threads and stateless runs go to the other EU region, its
existing thread waits for its own region, a tenant held to that region waits too, a US tenant never
notices, and nothing of either EU tenant reaches the US: no thread, run, trace, or provider call. A
tenant working in both EU regions lists every thread and run of both, newest first, through the
gateway, and while one region is down, those of the other, with the missing one named.

## Credentials per tenant

`LifecycleConfig.credentials` takes a `CredentialResolver`: something that turns a
`CredentialRequest` (the provider, by the name it is registered under, the tenant, the family, and
the operation) into a `ProviderCredential`, an `apiKey` and any `headers`. Every family runs through
the lifecycle, so the resolver is asked for each provider a call reaches. An adapter sends what it
returns in place of the key it was configured with: OpenAI and every OpenAI-compatible provider as a
bearer token (in `api-key` for Azure, as its `credentialHeader` says), Anthropic in `x-api-key`,
Gemini in the URL, Cohere, embeddings, and images in their own headers, and every other family as
below. A resolver that returns nothing leaves the configured key; one that throws refuses the call.

`tenantCredentials()` is the resolver over a `SecretSource`, any object with `get(name)`. It reads
the secret named `<tenant>/<provider>`, or `<provider>` for a call with no tenant, or whatever `name`
returns, and `parseSecret()` reads it into a credential: a plain string is the key, and a JSON object
carries `apiKey` and `headers`, such as an organization. `TenantCredentialsOptions`:

| Option | Default | What it does |
| --- | --- | --- |
| `secrets` | — | Where the secrets are. |
| `name`, `parse` | as above | The secret's name for a request, and how it becomes a credential. |
| `missing` | `refuse` | A tenant with no secret is refused with a `CredentialError` before anything is sent, or, with `config`, sent the configured key. |
| `cacheMs` | 5 minutes | How long a credential is reused before the source is read again. |
| `missingCacheMs` | 30 seconds | How long a missing secret is remembered as missing. |
| `staleMs` | 1 hour | While the source fails, how long a credential past its time still carries calls. |
| `maxEntries` | 1,000 | Credentials cached at once, the least recently read dropped first. |
| `onError` | — | Hears each failure of the source. |

Calls that need one credential at the same moment share one read of the source. A `TenantCredentials`
also has `clear()`, which forgets every cached credential or one tenant's, and `stats()`, which
returns `TenantCredentialStats`: reads, hits, stale credentials served, refusals, and what is cached.

**Rotation.** A key changed in the secret manager is used from the next call that reads the source:
within `cacheMs`, or at once after `clear()`. When the provider has already revoked the old key, it
is sooner still. A completion or a stream refused for its credential is resolved again and made once
more on the new key, without counting as a retry. In any other family, the operation fails and the
next one reads the source again. A key the source still holds, and the provider still refuses, fails
the call after that one more attempt.

**Never written down.** Every key and header value an operation resolves is removed from the errors it
raises, before anything records them: the message, the stack, the cause, and the fields they hold,
so a provider that says which key it refused is quoted with `[redacted]` in its place. The audit log,
the logs, traces, and the provider health report see the cleaned error, and a credential is never
part of a request, so it never reaches a trace or a cache.

### In every family

Each family takes the tenant as its requests do elsewhere, `tenantId`, and sends the tenant's key in
place of the configured one:

| Family | Requests that take `tenantId` | Sent as |
| --- | --- | --- |
| Video | `VideoGenerateRequest`, as before | Runway's bearer token; Veo's `x-goog-api-key`, in place of a configured key or access token |
| Media understanding | `MediaReadRequest`, `MediaDescribeRequest`, `MediaAnswerRequest` | Mistral OCR's bearer token; a vision model through `modelMediaProvider()` is asked through the client with the tenant, so the client resolves its key |
| Batches | `BatchSubmitRequest`, `EmbeddingBatchSubmitRequest` | Anthropic's `x-api-key`, OpenAI's bearer token, Gemini's `x-goog-api-key` |
| Voice | `TranscriptionRequest`, `SpeechRequest` | OpenAI's bearer token |
| Telephony | Every call, number, recording, and message request | Telnyx's bearer token; for Twilio, `<accountSid>:<authToken>` of the tenant's subaccount, which is used in the request's path too, or an auth token for the configured account |
| Realtime | `RealtimeSessionConfig.tenantId`, as before | The OpenAI WebSocket's bearer token, Gemini Live's `key` |

A video job or a batch outlives its operation: it is polled, collected, or cancelled later, by its
ref, from any process. Its ref records the tenant it was started for, so every later call on it,
`status()`, `resume()`, `cancel()`, `download()`, uses the tenant's key and is held to the tenant's
regions; a ref recorded before 2.14 is resumed as the `tenantId` `resume()` names. These calls run
outside an operation, through `OperationLifecycle.callContext()`: it gives a `ContinuedCallContext`,
the tenant's credentials and residency and a `scrub()` for the call's errors, without authorizing,
budgeting, or auditing another operation. `OperationLifecycleLike.callContext` is optional, so a
lifecycle of your own without it leaves those calls on the configured key.

A realtime session resolves its tenant's key for its provider when it connects and reconnects, as
`RealtimeSessionConfig.credential`, which an application can also set itself. A key the application
mints into an ephemeral token is the application's to choose, and an OpenAI SIP call is attached
with the key of the project that received it, since the call belongs to that project. Every error the
connection raises is cleaned of the key before the session reports it: to its listeners, its span,
and the provider health report.

### Secret sources

Each source reads a secret that does not exist as none, and throws when the store cannot be read.
None needs a dependency: each takes a client you build with the vendor's own SDK, through the
methods it already has.

| Source | Reads from |
| --- | --- |
| `awsSecrets(client, { prefix })` | AWS Secrets Manager, through an `AwsSecretsClient`, such as `SecretsManager` from `@aws-sdk/client-secrets-manager`. |
| `gcpSecrets(client, { project, version })` | Google Secret Manager, through a `GcpSecretsClient`, such as the `@google-cloud/secret-manager` client. `/` in a name becomes `-`. |
| `azureSecrets(client)` | Azure Key Vault, through an `AzureSecretsClient`, such as `SecretClient` from `@azure/keyvault-secrets`. Anything but letters, digits, and `-` becomes `-`. |
| `vaultSecrets(options)` | HashiCorp Vault's KV version 2 engine, over HTTP, by `VaultSecretsOptions`: the `address`, a `token` or a function that returns the current one, the `mount` (`secret`), the `field` (`value`), and a `namespace`. |
| `envSecrets({ prefix, env })` | Environment variables: `acme/openai` is read from `ACME_OPENAI`, after `prefix`. |
| `memorySecrets(initial)` | This process, as `MemorySecrets`, whose `set()` and `delete()` change it: for tests, and for keys an application rotates itself. |

`credentialRequest()` builds the request a resolver receives, for code that resolves a credential
outside a call.

In the test suite, a provider of the test's own takes only the keys it is told are live. Each tenant's
calls carry its own key through completions, streams, and embeddings, and, against a stand-in for each
provider's API, through video, media understanding, completion and embedding batches, voice,
telephony, and realtime: a video job and a batch keep the tenant's key on every later call by their
ref, from a manager built after a restart, a Twilio call goes out on the tenant's subaccount, and a
SIP call keeps its project's key. In a run of five calls whose
key is rotated after the second, and revoked by the provider, the third is refused, resolved again,
and answered on the new key, and every call after it uses that key. A key the provider quotes back in
its refusal is found in no error, stack, cause, audit event, log, trace, or health report.

## Limitations

- `ai.plan()` shows the route before placement: the provider routing chose, not its twin.
- A region missing from one page of a merged list, as `incomplete` names it, is not caught up on the
  pages after: its records newer than the cursor are on a fresh first page.
- The gateway decides by its own health checks and the requests it forwards; a region that answers but
  cannot do the work behind it is up until a check or a request says otherwise.
- A cache, a checkpointer, or any other store the application gives the client is wherever the
  application put it. The response cache keeps each tenant's entries apart; to keep them in a region,
  give the region its own cache.
- A credential is resolved for the adapter's own name in the families that took it in 2.14, such as
  `runway` or `twilio`: name each tenant's secret after it, as `acme/runway`.
- A Gemini Live ephemeral token is minted by the application, with the key it chooses; the OpenAI
  realtime server helpers mint with the tenant's, as the
  [realtime guide](./realtime.md#server-helpers) describes.
- A resolved key is removed from errors when it is at least four characters long, and only where it
  appears whole.
