# Agents and tools

<!-- covers: ./agent ./agent/middleware ./agent/permissions ./agent/workspace ./agent/sandbox ./agent/sandbox/container ./agent/interpreter ./agent/openapi ./connectors -->
<!-- sources: src/agent src/connectors -->

Tool-calling agents, from `nexus-ai-pro/agent`. There are two:

- `createAgent()` builds an agent on the graph runtime. It has checkpoints, approvals for sensitive
  tools, and middleware around model and tool calls.
- `AgentLoop` is the minimal loop, for when none of that is needed.

## A first tool

A tool is a name, a description, a JSON Schema for its arguments, and a function:

```ts
import { NexusAI, tool } from 'nexus-ai-pro';

const getCurrentTime = tool({
  name: 'get_current_time',
  description: 'Get the current ISO timestamp.',
  parameters: { type: 'object', properties: {} },
  execute: async () => ({ now: new Date().toISOString() }),
});

const result = await ai.agent({
  model: 'auto',
  goal: 'What time is it now?',
  tools: [getCurrentTime],
  maxIterations: 5,
});
```

## Tools that report progress

A tool that takes a while can say how far it has got. Give it `stream` instead of `execute`: an
async generator that yields progress and returns the result.

```ts
const importFiles = tool({
  name: 'import_files',
  description: 'Imports the files in a folder.',
  parameters: { type: 'object', properties: { folder: { type: 'string' } } },
  async *stream({ folder }, { signal }) {
    const files = await list(String(folder));
    for (const [index, file] of files.entries()) {
      await importOne(file, { signal });
      yield { done: index + 1, of: files.length, file };
    }
    return `imported ${files.length} files`;
  },
});
```

An agent turns each yield into a `progress` tool event while the tool runs, between its `start` and
its `result`. From there it reaches everything that reads the agent's events:
- `events()`, and the server's event stream for a graph assistant recording `tools`;
- AG-UI, A2A, and ACP, each in its own way;
- an MCP client that asked for progress;
- traces, which keep it on the tool's run;
- the studio, which shows it with the run.

An `execute` tool can report too, through `context.progress`. `tool()` gives a `stream` tool an
`execute` as well, which runs the stream and reports each yield to `context.progress`, so it works
wherever a tool is executed. `ToolBody` is the type of the choice between the two. A tool an MCP server
runs also finds `context.mcp`, which asks the client that called it for a completion from its model,
an answer from its person, or its roots, as the [MCP guide](./mcp.md#the-server) describes.

## Tools that return images and files

A tool's result usually goes back to the model as JSON. A tool that made an image, or found a file,
should not send it that way: base64 text costs tokens and the model cannot see it. Return a
`toolOutput()` instead. Its parts are sent as the tool message itself.

```ts
import { tool, toolOutput } from 'nexus-ai-pro';

const renderChart = tool({
  name: 'render_chart',
  description: 'Renders a sales chart and stores it.',
  parameters: { type: 'object', properties: { year: { type: 'number' } } },
  execute: async ({ year }) => {
    const chart = await render(year);
    const stored = await assets.put(chart.bytes, { mimeType: 'image/png' });
    return toolOutput(
      `Rendered the ${year} chart.`,
      { type: 'asset', asset: stored },                     // named by reference
      { type: 'image', source: { asset: { location: { kind: 'bytes', data: chart.bytes }, mimeType: 'image/png' } } }, // shown
    );
  },
});
```

| Part | What the model receives |
| --- | --- |
| A string, or a text part | The text. |
| `{ type: 'asset', asset }` | One reference line: the asset's id, where it lives, and its type. Never its bytes. |
| `{ type: 'image', source }` | The image itself, for a model that reads images. |

Each adapter sends these the way its API expects. Anthropic and Google take images inside the tool
result. The OpenAI chat API takes only text in a tool message, so the images follow the results in one
user message. `isToolOutput()` tells a `toolOutput()` from any other result, and
`toolMessageContent()` turns a `ToolExecutionResult` into the content the model reads. Both are for a
loop of your own.

## Agents

An agent is a graph. So it gets what a graph has: checkpoints, human approval, parallel work, forks,
events, and a diagram.

```ts
import { createAgent, agentInput, tool } from 'nexus-ai-pro/agent';

const agent = createAgent({
  client: ai,                        // anything with complete(); NexusAI qualifies
  systemPrompt: 'You are a support engineer.',
  tools: [refundTool, emailTool],
  interruptOn: { send_email: true }, // this one waits for a human
  store,                             // long-term memory
  checkpointer,                      // survives a restart
});

const run = await agent.invoke(agentInput('Refund order 1182 and tell the customer'), { threadId });
run.state.answer;      // the final text
run.state.stopReason;  // 'completed' | 'max_iterations' | 'stopped' | 'client_tools'
```

**Tools that depend on the run.** `toolSource` supplies tools per run: it is called with a
`ToolSourceContext` (the thread, the tenant, the principal, and the signal) before each model call
and each tool call, and its tools are offered and run like `tools`. They pass the same permission
policy and approvals. A tool in `tools` wins over a source's tool of the same name. It is how an
editor's files serve one session, or how the MCP servers one user connected serve that user.

**Tools the client runs.** An input may carry `clientTools`: each a `ClientToolDefinition` with a
name, a description, and a schema, and no implementation. The model is offered them with the
agent's own. When it calls one, the agent reports the call as started, runs its own calls of that
step, and ends the turn with `stopReason: 'client_tools'`. The client runs the tool and sends the
transcript back with the result, and the next run carries on from there. A client tool named like
one of the agent's own is ignored. AG-UI's frontend tools work this way.

**Tool calls run in parallel.** Each call the model asks for becomes its own task, up to
`toolConcurrency` at once. So three lookups take as long as the slowest one.

**Approval is an interrupt, not a callback.** A tool listed in `interruptOn` pauses the run and saves
a checkpoint. The answer approves, refuses with a reason the model sees, or approves with corrected
arguments:

```ts
if (run.status === 'awaiting_input') {
  await agent.resumeWith(threadId, { approved: true, args: { to: 'billing@example.com' } });
}
```

Because it is a checkpoint, the approval can arrive days later, from another process.

**Its output streams as it is written.** An agent reports what its model says and every tool it
calls on the graph's event stream, with nothing to wire in its nodes. With `streamTokens: true` and a
client that has `stream()`, as `AgentModelClient` allows, the answer arrives token by token; without
it, each answer arrives as one message once the model returns. Middleware sees the assembled response
either way.

```ts
const agent = createAgent({ client: ai, tools, streamTokens: true });
const run = agent.events(agentInput('Refund order 1182'), { threadId });

const tokens = run.messages();
const calls = run.tools();
// Read both; each has its own buffer. See "Streaming events" in the graph guide.
```

**An agent is an operation of its client.** Pass `lifecycle: ai.lifecycle`, and every run is
authorized, counted, and audited as an `agent` operation, alongside the model calls it makes.
`ai.agent()` runs as one already. The [lifecycle guide](./lifecycle.md) explains what that shares.

## Who a tool acts for

An agent passes every tool a `ToolContext` as the second argument of `execute`, with these fields:
- `toolCallId`, the call's id;
- `threadId` and `tenantId`;
- `signal`, the run's signal;
- `store`, which in a tenant's run is the tenant's view of it;
- `principal`, who the run is for: the caller the server authenticated, with their roles and
  scopes;
- `progress`, which reports how far the tool has got.

A tool can therefore act as that user and no one else, stop when the run is cancelled, and remember
things per tenant. Middleware reads the principal as `context.principal`, and a permission policy
as `request.principal`. A tool run outside an agent receives an empty context.

```ts
const myTickets = tool({
  name: 'my_tickets',
  description: "Lists the caller's open tickets",
  parameters: { type: 'object' },
  capabilities: ['network:helpdesk.internal'],
  execute: async (_args, { principal, signal }) =>
    helpdesk.tickets({ assignee: principal?.userId, tenant: principal?.tenantId, signal }),
});
```

## What a tool may do

Approval by tool name does not scale: a tool that runs commands is harmless running `git status`
and dangerous running `rm -rf`. So a tool declares what each call does, as capabilities, and a
permission policy decides every call from them, before it runs.

**Capabilities.** `ToolDefinition.capabilities` is a list, or a function of the call's arguments so
the policy sees the path, host, or command the call actually uses:

| Capability | Means |
| --- | --- |
| `filesystem:read`, `filesystem:read:<path>` | Reads files, or one path |
| `filesystem:write`, `filesystem:write:<path>` | Writes, creates, or deletes files |
| `network`, `network:<host or URL>` | Opens a network connection |
| `shell`, `shell:<command line>` | Runs a shell command |
| `code` | Runs code it was given |
| `mcp.read:<server>/<tool>` | An MCP tool its server says only reads |
| `mcp.write:<server>/<tool>` | An MCP tool its server says changes things but destroys nothing |
| `mcp.destructive:<server>/<tool>` | An MCP tool its server says may destroy or overwrite |
| `api.read:<api>/<operation>` | An operation of an OpenAPI document whose method only reads |
| `api.write:<api>/<operation>` | One whose method changes things |
| `api.destructive:<api>/<operation>` | One whose method deletes |
| `<name>`, `<name>:<detail>` | An effect of your own, such as `payments:refund` |

`capabilities: []` says a tool changes nothing; a tool with no list is undeclared. From
`nexus-ai-pro/agent/permissions`, `parseCapability()` splits one into a `ParsedCapability` (kind,
access, target), `capabilitiesOf()` resolves a tool's list for one call (`undefined` when
undeclared, or when its function throws), and `isSensitiveCapability()` says whether one does
anything but read.

```ts
const fetchUrl = tool({
  name: 'fetch_url',
  description: 'Fetches a web page',
  parameters: { type: 'object', properties: { url: { type: 'string' } } },
  capabilities: (args) => [`network:${args.url}`],
  execute: ({ url }) => fetch(String(url)).then((response) => response.text()),
});
```

**A permission policy.** `permissionPolicy()` builds a `PermissionPolicy` from `PermissionRules`:

| Rule | Grants |
| --- | --- |
| `filesystem` | `read` and `write` globs: `/workspace/**` is the workspace and everything in it. A write grant also allows reading. |
| `network` | `allow` hosts: `api.github.com`, `*.openai.com` for its subdomains, `*` for any. |
| `shell` | `allow` command prefixes: `git` allows every git command, `npm test` only that. A command line that chains, pipes, redirects, or substitutes is never granted by a prefix. |
| `code` | A decision for running code: `deny` by default. |
| `custom` | Decisions for your own capabilities, by kind or in full: `{ payments: 'ask', 'payments:refund': 'deny' }`. |
| `ask` | Patterns that need approval even when granted: `shell`, `filesystem:write`, `network:*.stripe.com`. |
| `undeclared`, `ungranted` | What happens to a tool with no capabilities, and to a capability no grant covers: `deny` by default. |
| `tools` | A decision per tool name, applied first. |
| `root` | What relative paths resolve against. |

Paths are normalized before any grant sees them — `normalizePath()` resolves `.` and `..` and
backslashes — so `/workspace/output/../../etc/passwd` is judged as `/etc/passwd`.

```ts
import { permissionPolicy } from 'nexus-ai-pro/agent/permissions';

const agent = createAgent({
  client: ai,
  tools,
  checkpointer,
  permissions: permissionPolicy({
    filesystem: { read: ['/workspace/**'], write: ['/workspace/output/**'] },
    network: { allow: ['api.github.com'] },
    shell: { allow: ['git', 'npm test'] },
    ask: ['shell'],
  }),
});
```

`decide()` takes a `PermissionRequest` — the tool, its arguments, its capabilities — and returns a
`PermissionVerdict`: a `PermissionDecision` of `allow`, `ask`, or `deny`, and a reason. A call is
denied when any capability is, asked about when any needs approval, and allowed only when every
one is granted. In `createAgent({ permissions })`, which takes any `PermissionPolicyLike`, a denied
call never runs and the model reads `Permission denied: <reason>`; an `ask` interrupts exactly as
`interruptOn` does, with the call's `capabilities` and the policy's reason on the `AgentToolCall`
it asks about. Arguments an approver corrects are decided again, so an edit cannot reach what the
policy denies.

**A workspace.** An agent's files live in a `Workspace`, on `nexus-ai-pro/agent/workspace`, apart
from where its code runs. A workspace reads, writes, and lists files, and may search them with
`glob()` (`WorkspaceGlobOptions`) and `grep()` (`WorkspaceGrepOptions`, returning
`WorkspaceMatch`es), remove them, and hold bytes. Its paths mean the same everywhere: relative to its
root, a leading `/` naming the root, and one that would leave it refused with a `WorkspacePathError`;
`resolveWorkspacePath()` gives a workspace of your own those same paths. A missing file rejects with
`ENOENT`, and every method rejects rather than throws. The package ships five:

| Workspace | Where the files are |
| --- | --- |
| `memoryWorkspace()` | In the process, from `MemoryWorkspaceOptions`, with files to start with. For tests and scratch work. |
| `fileWorkspace()` | In a directory on disk, from `FileWorkspaceOptions`, on Node. It runs nothing. |
| `storeWorkspace()` | In a long-term `Store` (memory, Redis, Postgres, or SQLite) under the `StoreWorkspaceOptions` namespace, so files outlive the process and every replica sees them. |
| `readOnlyWorkspace()` | Another workspace, read and searched, with every write refused as a `WorkspaceReadOnlyError`. |
| `compositeWorkspace()` | Several workspaces as one, each mounted at a path, as a `WorkspaceMount` that may be read-only, with `CompositeWorkspaceOptions`. |

A store workspace keeps each file as its contents and a small entry in a tree, so listing and
searching read entries, not contents, and nothing is indexed for semantic search. A composite sends
a path to the deepest mount it is under, lists the mounts below a directory as directories, and
searches every mount under the directory searched, through that mount's own search when one mount
holds it all:

```ts
import { compositeWorkspace, fileWorkspace, storeWorkspace } from 'nexus-ai-pro/agent/workspace';

const workspace = compositeWorkspace({
  '/': sandbox,                                                      // the code, where commands run
  memories: storeWorkspace(store, { namespace: ['agents', tenantId] }), // what outlives the run
  docs: { workspace: fileWorkspace({ root: './docs' }), readOnly: true },
});
```

`workspaceTools()` turns a workspace into `read_file`, `write_file`, and, where it can, `list_files`,
`glob_files`, `grep_files`, and `read_media`, each declaring the path a policy sees, under the
`WorkspaceToolsOptions` mount. `runWorkspaceConformance()` checks any workspace against the
contract, with no test framework, and returns a `WorkspaceConformanceReport` of
`WorkspaceConformanceCheck`s: files that round-trip and are replaced, missing files and escaping
paths refused, listings, glob and grep with their limits, bytes, and removal. In the test suite,
every workspace above passes it, the store workspace on each of the four stores, and so do the
process sandbox, the container sandbox on a real container runtime, and a composite.

**A sandbox.** Commands and code belong in a sandbox the application provides — a container, a VM,
a remote interpreter — through the `Sandbox` interface on `nexus-ai-pro/agent/sandbox`. A sandbox is
a workspace that can also run commands, `exec()` with `SandboxExecOptions` (a working directory,
variables, standard input, a timeout, a signal), returning a `SandboxExecResult`, and says what it
isolates in its `SandboxIsolation`. So a sandbox goes wherever a workspace goes, and its commands see
its files. `sandboxTools()` turns a sandbox into `run_command`, `read_file`, `write_file`, and,
where the sandbox implements them, `list_files`, `glob_files`, `grep_files`, and `read_media`,
each declaring exactly what one call does, with files under the `mount` a policy sees
(`/workspace` by default); `SandboxToolsOptions` chooses them.

**Workspace search and media.** A sandbox searches and reads bytes as a workspace does, with
`SandboxGlobOptions`, `SandboxGrepOptions`, and `SandboxMatch`es, the workspace's own types. The tools
built on them are bounded: `glob_files` lists at most 500 paths and `grep_files` at most 200 lines,
each cut to 300 characters. `read_media` reads an image, audio, or a PDF as a `ToolOutput` the model
sees rather than as text: an image part, an audio part, or a `DocumentContent` part, each as base64,
so it survives a checkpoint. A file over `maxMediaBytes`, 10 MB by default, is refused. Anthropic
receives a PDF inside the tool result; OpenAI and Google receive a tool's media right after the
results. Audio reaches Google and OpenAI's audio models; any other model receives its transcript, or
a line saying it is there.

`runSandboxConformance()` checks any sandbox against the contract, with no test framework, and
returns a `SandboxConformanceReport` of `SandboxConformanceCheck`s: output, errors, and exit codes;
standard input and variables, with none of the host's; a timeout that stops the command; files that
round-trip where commands run; and paths outside the sandbox refused, as `SandboxPathError`, a
`WorkspacePathError` whose code is `SANDBOX_PATH`.
`SandboxConformanceOptions` names the JavaScript command and the timeout it tests.

`processSandbox()` is a reference for development: commands run as ordinary processes in a
directory, with only `PATH` and the variables given, and its file methods refuse any path outside
`root` (`ProcessSandboxOptions`). A command it runs can still touch anything you can, and its
`isolation` says so. It is never a security boundary. Its search follows no links, skips `.git` and
`node_modules`, and walks at most 20,000 entries; `grep()` skips files over 1 MB and binary files,
reads at most 64 MB, and searches the first 4,000 characters of a line.

```ts
import { processSandbox, runSandboxConformance, sandboxTools } from 'nexus-ai-pro/agent/sandbox';

const sandbox = processSandbox({ root: './.agent-workspace' });   // development only
const report = await runSandboxConformance(() => mySandbox());    // prove your own
const agent = createAgent({ client: ai, tools: sandboxTools(sandbox), permissions, checkpointer });
```

**A container sandbox.** `containerSandbox()`, on `nexus-ai-pro/agent/sandbox/container`, is a sandbox
for production. It drives the `docker` or `podman` binary, as the git loader drives `git`, with no
dependency, and keeps each sandbox in one container, started on first use and removed by
`dispose()`. `ContainerSandboxOptions` sets the image, the binary, the working directory, the
network, and the limits. By default the container:
- has no network at all;
- drops every capability and cannot gain privileges;
- is held to 512 MB of memory and swap, one CPU, and 256 processes;
- mounts nothing of the host, so its files, search, and media live only inside it.

A command past its timeout is killed inside the container, with everything it started. The
container sandbox passes `runSandboxConformance()`. CI also proves that a command cannot see the
host's files or reach the host's network, and that the memory limit holds.

```ts
import { containerSandbox } from 'nexus-ai-pro/agent/sandbox/container';

const sandbox = containerSandbox({ image: 'node:22-alpine' });   // no network, 512 MB, one CPU
const agent = createDeepAgent({ client: ai, sandbox, commands: ['node', 'npm test'] });
// …
await sandbox.dispose?.();
```

The image needs a POSIX shell, `cat`, `find`, and `tar`, which every common base image has, and the
commands the agent runs. `network: true` joins the runtime's default network, and a string names one;
`isolation` then no longer claims the network. `runArgs` passes anything else to `run`, such as
`--user` with a volume that user can write.

**An interpreter.** A model that needs fifty tool calls, three at once, or a filter on a large
result can write code that makes them, run in one step, instead of a model round trip per call.
The `Interpreter` contract, on `nexus-ai-pro/agent/interpreter`, runs a snippet: the body of an
async function that calls `await tools.<name>(args)`, logs with `console`, and `return`s a value.
`run()` takes `InterpreterRunOptions`: the `InterpreterFunction`s the code may call, a timeout, and a
signal. It returns an `InterpreterResult` with the value or the error, the logs, and each
`InterpreterCall` the code made. A run never throws.

`codeTool()` puts an interpreter in front of a model as `run_code`, with `CodeToolOptions` naming the
tools the code may call. It declares `code`, so a policy must grant code before it runs at all. The
policy then decides each call the code makes, as it decides the model's own. A call it would ask a
person about is refused inside code, since code cannot pause; the model can make that call
directly.

`workerInterpreter()` is the reference, for JavaScript. Each run gets a fresh worker thread, under
`WorkerInterpreterOptions`:
- a heap of 64 MB;
- a timeout of 10 seconds;
- 100 calls;
- 64,000 characters of logs.

An endless loop or a runaway allocation ends the run, not the process. Like the reference sandbox,
it is not a security boundary: the code runs with the process's own access. Run untrusted code
behind a container or a VM. `runInterpreterConformance()` checks any JavaScript interpreter against
the contract, as an `InterpreterConformanceReport`: values, logs, and calls in order and at once;
failures caught in the code; errors reported; and a loop and an allocation stopped, with the
interpreter usable afterwards.

```ts
import { codeTool, workerInterpreter } from 'nexus-ai-pro/agent/interpreter';

const runCode = codeTool(workerInterpreter(), { tools: [lookupOrder, refundOrder], permissions });
const agent = createAgent({ client: ai, tools: [runCode, lookupOrder, refundOrder], permissions });
```

## Middleware

`AgentMiddleware` wraps the parts of a run worth controlling. It has four hooks, each optional,
applied in order:

| Hook | What it can do |
| --- | --- |
| `beforeModel` | Adjust the request: trim history, add context, change the model or the tools. |
| `wrapModelCall` | Surround the model call itself: retry it, fall back to another model, or end the run without it. |
| `afterModel` | Inspect or replace the response. |
| `wrapToolCall` | Surround each tool call: log, time, retry, refuse, or change its arguments. |

Every hook receives an `AgentMiddlewareContext`: the state at that step, the store, the thread
and tenant, the run's signal, and `interrupt()`, which suspends the run for a person exactly as
`interruptOn` does. `wrapModelCall` receives an `AgentModelCallContext`, which adds `stop()`: it
ends the run with an answer and `stopReason: 'stopped'`, with no model call. `next()` may be called
more than once in either wrapper. When a `wrapToolCall` passes `next()` a call with changed
arguments, the permission policy decides them again before the tool runs. A middleware can
therefore never reach what the policy denies.

```ts
const timing: AgentMiddleware = {
  name: 'timing',
  async wrapModelCall(request, next) {
    const started = performance.now();
    try {
      return await next(request);
    } finally {
      metrics.observe('model_ms', performance.now() - started);
    }
  },
};
```

Three small middleware come with `nexus-ai-pro/agent`:

| Middleware | What it does |
| --- | --- |
| `limitToolCalls()` | Caps how often a tool may be called in one run, so a loop cannot bill forever. Calls are counted from the transcript, so the count survives a restart and two threads never share one. |
| `redactMessages()` | Removes matching text before it reaches a provider or a log. `RedactOptions` sets the patterns, the replacement, and whether responses are redacted too. |
| `summarizeHistory()` | Replaces the older half of a long transcript with a summary, so a long thread fits the context window. `SummarizeOptions` sets how many messages stay verbatim, when summarizing starts, and the `summarize` function. |

`nexus-ai-pro/agent/middleware` has those three and ten more. Each is a separate import, and a
bundler keeps only the ones you use:

| Middleware | What it does |
| --- | --- |
| `modelRetry()` | Tries a failed model call again, with backoff. |
| `modelFallback()` | Tries other models, or other clients, when the model call fails. |
| `dynamicModel()` | Chooses the model for each call from the run so far. |
| `toolRetry()` | Runs a failed tool call again, only when repeating it is safe. |
| `toolSelector()` | Sends the model only the tools relevant to the turn. |
| `contextEditor()` | Clears old tool results from what the model is sent. |
| `piiMiddleware()` | Redacts, masks, hashes, or blocks personal data and secrets. |
| `humanApproval()` | Asks a person before a call that a rule picks. |
| `modelCallLimit()` | Caps the model calls of a run, of a thread, or both. |
| `filesystemContext()` | Puts instruction files in context, and moves large results out of it. |

```ts
import { createAgent } from 'nexus-ai-pro/agent';
import { contextEditor, humanApproval, modelRetry, toolRetry, toolSelector } from 'nexus-ai-pro/agent/middleware';

const agent = createAgent({
  client: ai,
  tools: mcpTools,                       // 150 of them
  checkpointer,
  middleware: [
    modelRetry(),
    toolSelector({ embed, maxTools: 12, always: ['search_docs'] }),
    contextEditor({ triggerTokens: 40_000 }),
    humanApproval({ when: (call) => call.name === 'refund' && Number(call.args.amount) > 100 }),
    toolRetry(),
  ],
});
```

**Retries.** `modelRetry()` retries the agent's step after the client's own retries gave up.
`ModelRetryOptions` sets the attempts, the `RetryBackoff` (an initial wait, a maximum, a factor,
and jitter), `retryOn` for which errors to retry, and `retryResponse` for retrying a response that
arrived but is unusable, such as an empty one. An error marked `retryable: false`, such as a
provider's authentication error, is never retried, and neither is a cancellation. Waits stop when
the run is cancelled. `onRetry` receives a `RetryEvent` before each new attempt.

`toolRetry()` repeats a failed tool call. By default it repeats only a call whose tool declares
capabilities and nothing beyond reading, because retrying a payment or a write that timed out
after it landed would do it twice. `ToolRetryOptions.tools` names the tools that are idempotent, or
says `'all'`, or takes a function of the call. Put `humanApproval()` before `toolRetry()`, so a
retried call is not asked about twice.

**Models.** `modelFallback()` tries each `ModelFallbackTarget` in order when the call fails: a
model name for the agent's own client, or `{ client, model }` for another one. That covers what the
router cannot: a client of a different kind, or a fallback after the client's own routes are used
up. `ModelFallbackOptions` sets which errors fall back, and `onFallback` receives a
`ModelFallbackEvent`. `dynamicModel()` takes a function of a `DynamicModelContext`, the step's
context plus the request about to go out, and returns the model to use. For example, a cheap model
for the first steps and a stronger one once the task proves hard:

```ts
dynamicModel(({ state }) => (state.iterations >= 4 ? 'gpt-6.2-sol' : 'gpt-6.1-terra'))
```

**Tool selection.** An agent with 150 tools otherwise sends 150 schemas on every call. Those tokens
are paid every time, the call is slower, and a model choosing among that many picks worse.
`toolSelector()` chooses a dozen, by a rule, by embedding similarity, or by both
(`ToolSelectorOptions`):

- A rule, `select`, receives a `ToolSelectionContext`: the step's context, the request, the
  tools offered, and the query.
- `embed` is any embedding function. Each tool is embedded once, from its name and description;
  the query once per turn.

The tools named in `always`, a tool that `toolChoice` forces, and the tools the model already
called this turn are always kept. The agent can still run every tool; only what the model is
offered changes. `onSelect` receives a `ToolSelection`: the query, the tools sent, how many were
offered, and each tool's similarity score.

In the benchmark in the test suite, `toolSelector()` sends 12 tools instead of 150 over 40 tasks:
- every task still succeeds;
- input tokens per task fall from about 64,000 to about 5,200;
- latency per task falls by about 70%. Latency there is the model's time, computed from
  each request's size as a provider's time to first token grows with it, plus the agent's own time,
  measured, with the selector's work included.

`compareExperiments()` reports the comparison.

**Tool search.** A tool marked `deferred` stays out of the model's way until it finds it. An agent
with a deferred tool offers `search_tools` (`TOOL_SEARCH_NAME`), built by `toolSearchTool()` with
`ToolSearchOptions`. It ranks the deferred tools by BM25 over their names, descriptions, and
arguments, and answers with the five best by default, as tool references. `searchTools()` runs the
same ranking alone and returns `ToolSearchHit`s.

How a found tool reaches the model depends on the provider:
- On Claude 4.5 and later, every tool is sent on every call, a deferred one with `defer_loading`.
  It stays out of the model's context until a reference in the conversation names it. The tool list
  at the front of the prompt never changes, so the cached prefix holds.
- On any other model, and through any other provider, a deferred tool is sent only once a search has
  found it.

Either way the model calls a found tool on its next turn, and the agent runs it like any other. In
the test suite, an agent with 500 deferred tools finishes every one of 40 tasks on Anthropic, OpenAI,
and Google. Its model calls a tool only once that provider's request has loaded it. `toolSelector()`
and tool search combine: put `search_tools` in `always`.

**Context.** `contextEditor()` replaces old tool results with a short placeholder once the request
passes `triggerTokens`, keeping the most recent few whole. Results are cleared in batches, so the
edited prefix stays the same between edits and a provider's prompt cache keeps working. Only the
request changes: the transcript in state keeps every result. `ContextEditorOptions` also sets the
batch, the tools never cleared, whether arguments are cleared too, and the placeholder, which a
function can build from a `ClearedToolResult`. `onEdit` receives a `ContextEdit` with the tokens
before and after. `estimateRequestTokens()` is the default estimate, about four characters a
token over messages, tool calls, and tool schemas.

`filesystemContext()` treats the filesystem as context, from a `FilesystemContextSource`: a
`Sandbox`, or anything with its file methods. Through `FilesystemContextOptions`, it does two
things:

- Instruction files such as `AGENTS.md` reach the model on every call, right after the system
  prompt, with an optional listing of a directory. They are read once per run.
- With `offload` (`ContextOffloadOptions`), a tool result larger than the limit is written to a file
  instead. The model reads a preview and a path it can open with `read_file`.

The transcript stays small however much a tool returns, and nothing is lost.

```ts
filesystemContext({ source: sandbox, include: ['AGENTS.md'], listing: {}, offload: { overChars: 20_000 } })
```

**Personal data.** `piiMiddleware()` finds each `PiiKind`:
- emails and phone numbers;
- card numbers, checked with Luhn;
- US social security numbers;
- IBANs, checked with their checksum;
- IP addresses;
- common API keys and private keys;
- any patterns of your own.

The checksums keep false positives low: an order number is not taken for a card. Each match gets a
`PiiStrategy`, for every kind or per kind:
- `redact` replaces it with its kind;
- `mask` keeps its last four characters;
- `hash` gives a stable token, so the model can still tell two values apart;
- `block` refuses the message with a `PiiBlockedError`.

`PiiMiddlewareOptions.apply` chooses where it looks:
- the model's input, which is everything but the system prompt;
- its output;
- tool results, which are cleaned before they enter the transcript, so they are never checkpointed.

`onDetect` receives a `PiiFinding`, which gives the kind and its `PiiWhere` but never the value.

```ts
piiMiddleware({ strategy: { email: 'hash', 'credit-card': 'block' }, apply: { input: true, toolResults: true } })
```

**Approvals and limits.** `humanApproval()` asks before the calls a rule picks: a refund over a
limit, or a write outside a draft folder. `interruptOn` instead asks before every call to a named
tool. By default it asks about every call that declares nothing, or declares more than reading.
`HumanApprovalOptions.approve` asks out of band, by posting to a chat and waiting for the answer,
instead of suspending the run. An approver who corrects the arguments has them decided again by the
permission policy.

`modelCallLimit()` caps model calls per run, per thread across runs, or both
(`ModelCallLimitOptions`):
- The run count is read from the transcript.
- The thread count is kept in the agent's store when it has one, so every process shares it.

At a limit, the run ends with an answer and `stopReason: 'stopped'`. With `onLimit: 'error'`, it
fails with a `ModelCallLimitError` instead. `maxIterations` still stops a single run that keeps
calling tools.

## The deep-agent preset

For long, multi-step work, `createDeepAgent()` on `nexus-ai-pro/deep-agent` is `createAgent()`
with a kit already assembled:
- a plan it keeps current;
- a sandboxed workspace;
- helpers to delegate to;
- skills loaded on demand;
- context offloading and editing;
- a permission policy.

The [deep-agent preset guide](./deep-agents.md) covers it.

## An agent as a tool

`agentAsTool()` turns an agent into a `ToolDefinition`, so one agent can call another. A supervisor
hands a question to a specialist and gets the answer back as a tool result. Neither knows the other's
tools or state.

```ts
const researcher = createAgent({ client: ai, tools: [searchTool], name: 'researcher' });
const supervisor = createAgent({
  client: ai,
  tools: [agentAsTool({ agent: researcher, name: 'research', description: 'Researches a question' })],
});
```

## Running tools yourself

`ToolExecutor` runs tool calls by name, outside an agent: in a custom loop, or in a server route that
runs what a model asked for. A failure comes back as a `ToolExecutionResult` with `ok: false`, not a
thrown error, so one bad call does not end a run. An unknown tool name is reported the same way.

## Tools that reach the web

`nexus-ai-pro/connectors` ships two tools, built on `tool()`:

- `createFetchUrlTool()` reads text from a URL. It refuses private and link-local addresses, follows
  a bounded number of redirects, truncates a long response, and times out. `WebConnectorOptions` sets
  those limits and the SSRF policy, including a resolver that answers each host name with its
  `WebResolvedAddress` values.
- `createSearchTool()` wraps a search function you supply, so the search provider stays yours.

## Tools from an OpenAPI document

`openApiTools()`, from `nexus-ai-pro/agent/openapi`, reads a service's own API description into tools: an
`OpenApiDocument`, OpenAPI 3.0 or 3.1, or Swagger 2.0, as parsed JSON (parse a YAML one first).
`loadOpenApiTools()` fetches one as JSON and reads it, resolving a relative server against where it came
from and reading in the other documents its references name.

```ts
import { loadOpenApiTools } from 'nexus-ai-pro/agent/openapi';

const shop = await loadOpenApiTools('https://shop.example.com/openapi.json', {
  // The document's security schemes, by name: a key per tenant, and an OAuth 2.0 client.
  credentials: {
    shopKey: ({ context }) => keys.for(context?.tenantId),
    shopOAuth: { clientId: 'agent', clientSecret: secrets.shop },
  },
});
const agent = createAgent({
  client: ai,
  tools: shop.tools,
  permissions: permissionPolicy({ custom: { 'api.read': 'allow', 'api.write': 'ask' }, network: { allow: ['shop.example.com'] } }),
});
```

Each operation becomes one tool, described as an `OpenApiOperation`:
- its name is its `operationId`, or its method and path, such as `get_orders_orderId`; two the same
  get a number, and `prefix` keeps two APIs' apart;
- its description is the operation's summary and description;
- its parameters are its path, query, and header parameters, and the fields of a JSON, form, or
  multipart body, flattened, unless one is named as a parameter, when the body is one `body`
  parameter. A property the API marks `readOnly` is left out. Cookies, and the `Accept`,
  `Content-Type`, and `Authorization` headers, are the client's, as OpenAPI says;
- a body of text or XML is a string; a file field of a multipart form, and a body of bytes such as an
  image, is its base64, alone or as `{ base64, filename, mimeType }`, and is sent as the bytes. A
  multipart field the API takes as base64 text is text;
- it declares `api.read`, `api.write`, or `api.destructive` with the API's name and its own, as its
  method says, and `network` for the API's host when it runs, so a permission policy decides it as it
  decides any tool.

References within the document are followed, a schema that refers back to itself is described rather
than repeated, and OpenAPI 3.0's `nullable` and `example` become JSON Schema's. An `OpenApiTools` holds
the tools, their operations, `results`, the schema of what each returns, from its first success
response, which `emulatedTools()` shows the emulator, and `webhooks`.

`OpenApiToolsOptions` sets `baseUrl`, where the API lives, which defaults to the document's first
server; without one, the tools describe the API and run nowhere, as an emulated tool wants them.
`headers` are sent with every call, or chosen per call from an `OpenApiHeadersRequest`, the operation
and the call's context with its tenant, and win over a header the model sets. `include` chooses
operations, and `timeoutMs` (30 seconds), `maxResponseBytes` (1 MB), and `fetch` bound each call.

### Credentials

Each operation's security, or the document's, is its `security`: alternatives, each the schemes it
needs at once. `credentials` gives one for each scheme, by its name in the document, as an
`OpenApiCredential`, or a function choosing one per call from the same `OpenApiHeadersRequest`. A call
sends the first alternative it has every credential for:
- an `apiKey` in the header, query parameter, or cookie the scheme names, from a token, as text or
  `{ token }`;
- `http` `basic` from `{ username, password }`, and `bearer`, or another HTTP scheme by its own name,
  from a token;
- `oauth2` and `openIdConnect` from a token the application holds, or, for the client-credentials
  flow, `{ clientId, clientSecret }`: a token is fetched from the scheme's `tokenUrl` for the scopes
  the operation asks, the client authenticating with HTTP Basic, and kept until a minute before it
  expires.

An operation none of whose alternatives can be met throws `OPENAPI_INVALID`, naming them, before
anything is sent; one that asks for `mutualTLS` throws `OPENAPI_UNSUPPORTED`. An operation that asks for
no security is sent with none. Without `credentials`, nothing is added, and `headers` carry what the
application sends. A credential goes where the document says, its token URL included, so give
credentials only to tools from a document you trust.

### Swagger 2.0 and other documents

A Swagger 2.0 document is read as the OpenAPI 3.0 document it describes, which `swaggerToOpenApi()`
returns: its host, base path, and first scheme as the server; its definitions, shared parameters and
responses, and security definitions as components; a body parameter, or form data, as a request body of
the type it consumes, a `file` field making it multipart; and each response's schema as content of the
type it produces. Swagger 1.2 is refused.

A reference to another document is read in by `bundleOpenApiDocument()`, which `loadOpenApiTools()`
calls when the document has one: each document is fetched once, as JSON, relative to the one naming it;
its own references are followed; a reference back into the first document stays one; and a cycle
across documents is described rather than repeated. Its `OpenApiBundleOptions` take the
`documentUrl` references are read against; `references`, which documents may be fetched, `same-origin`
by default, `any` web URL, or a function; and `maxDocuments` (50) and `maxBytes` (5 MB), which
`loadOpenApiTools()` takes too, the first document's size included. `openApiTools()` fetches nothing
itself: a document with a
reference outside it throws `OPENAPI_UNSUPPORTED`, naming the two ways to read it.

### Webhooks and callbacks

`webhooks` lists what the API sends the application, each an `OpenApiWebhook`: the document's webhooks,
and each operation's callbacks, named for the operation and the callback with the runtime expression of
where it is sent, each with its method and the schema of its JSON body. They are not tools: they
describe what the application's own endpoint receives.

### Calls

A call encodes each path parameter, so none can reach another path, and refuses one that is only dots.
It is never sent when its call was stopped first, never follows a redirect, reads no more of an answer
than the limit, and returns the JSON, the text, or `null` for nothing. A refusal, or a call that
cannot be made, throws an `OpenApiError` in the API's own words, such as `createRefund answered 409:
already refunded`, with its `status`, which the agent sees as the tool's failure. A document that
cannot be read throws one too: `OPENAPI_UNSUPPORTED` for Swagger 1.2, and `OPENAPI_INVALID` for a
malformed one.

## The pieces, by name

| Name | What it is |
| --- | --- |
| `CreateAgentOptions` | What `createAgent()` takes. |
| `AgentGraph` | What it returns: a compiled graph over `AgentChannels`. |
| `AgentState` | The graph's state: the transcript, the iterations used, the final answer, and an `AgentStopReason`: `completed`, `max_iterations`, `stopped` when a middleware ended the run, or `client_tools` when it waits for a client. |
| `agentInput()` | Wraps a question into that state. |
| `AgentApprovalPolicy` | Decides which tools pause for a person. |
| `AgentApproval` | A person's answer: allow, refuse with a reason the model sees, or allow with corrected arguments. |
| `AgentToolCall`, `AgentToolResult` | What the model asked for, and what came back. |
| `AgentModelClient` | The one-method client contract the agent needs. |

The simpler loop is `AgentLoop`. It is configured with `AgentConfig` and driven by an
`AgentLoopModelClient`. It returns an `AgentResult`: the answer, the model calls made, and every
`AgentStep` along the way. It has no checkpoints and no approvals, which is the point of it.

## Limitations

- Progress is whatever a tool reports. Nothing estimates it for a tool that reports nothing, and
  the runtime does not throttle reports, so a tool that loops quickly should report every so often,
  not on every pass.
- Tool search uses the agent's own ranking, not a provider's server-side search, so it works the same
  on every provider; Anthropic loads what it finds through tool references.
- OpenAPI credentials are sent for flows that need no person: an OAuth 2.0 authorization-code or
  device flow is the application's, which passes the token it gives. `mutualTLS` is for a `fetch` that
  holds the certificate.
- Other documents a reference names are read as JSON; a `fetch` that answers a YAML one as JSON reads it.
- Webhooks and callbacks are listed, not received: the application's own endpoint receives them.
- A query parameter is sent as OpenAPI's default form, an array as the parameter repeated; an object in
  a query or a header is sent as JSON.

<!-- reference:start -->
## Reference

Generated from the doc comments by `npm run docs:update`. Each export is listed once, under the most
specific entry point that provides it.

### `nexus-ai-pro/agent`

| Export | Kind | Summary |
| --- | --- | --- |
| `AgentApproval` | type | What an approver may answer: allow, refuse with a reason, or allow with corrected arguments. |
| `AgentApprovalPolicy` | interface | How a call to a tool that needs approval is presented to the operator. |
| `agentAsTool` | function | Turns an agent into a tool another agent can call. |
| `AgentChannels` | type | The agent's state channels, as a graph schema. |
| `AgentConfig` | interface | Configuration for `AgentLoop`, the simple tool-calling loop. |
| `AgentGraph` | type | An agent: a compiled graph over the agent's channels. |
| `agentInput` | function | Wraps a question into the state an agent starts from. |
| `AgentLoop` | class | A simple tool-calling loop: calls the model, runs the tools it asks for, and repeats until it answers or runs out of iterations. |
| `AgentLoopModelClient` | interface | The part of a client the agent loop needs. |
| `AgentModelClient` | interface | The model call an agent makes. |
| `AgentResult` | interface | The outcome of an `AgentLoop` run. |
| `AgentState` | type | The agent's state. |
| `AgentStep` | interface | One step of an `AgentLoop` run. |
| `AgentStopReason` | type | `completed` when the model answered, `max_iterations` when it ran out of model calls, `stopped` when a middleware ended the run through `context.stop()`, and `client_tools` when the model called a tool the client runs, which waits for the client's result. |
| `ClientToolDefinition` | interface | A tool the client runs, such as one an AG-UI frontend offers: a name, a description, and a schema, with no implementation on the agent's side. |
| `createAgent` | function | Builds an agent and returns it as a compiled graph. |
| `CreateAgentOptions` | interface | Options for `createAgent()`. |
| `searchTools` | function | Ranks tools against a query by BM25 over their names, descriptions, and arguments. |
| `TOOL_SEARCH_NAME` | constant | The name of the search tool an agent with deferred tools offers. |
| `ToolBody` | type | How a tool built with `tool()` runs: once, with `execute`, or reporting progress, with `stream`. |
| `ToolExecutionResult` | interface | What running one tool produced. |
| `ToolSearchHit` | interface | One tool a search found, with its score. |
| `ToolSearchOptions` | interface | Options for `toolSearchTool()`. |
| `toolSearchTool` | function | The tool an agent offers when it has deferred tools: `search_tools`, which finds deferred tools by what a task needs and answers with them as tool references. |
| `ToolSourceContext` | interface | What a tool source is told about the run it supplies tools for. |

### `nexus-ai-pro/agent/interpreter`

| Export | Kind | Summary |
| --- | --- | --- |
| `codeTool` | function | A tool that runs a model's code in an interpreter, with `tools` callable from it, and returns what the code returned and logged, and the calls it made. |
| `CodeToolOptions` | interface | Options for `codeTool()`. |
| `Interpreter` | interface | Runs code. |
| `InterpreterCall` | interface | One call the code made. |
| `InterpreterConformanceReport` | interface | What `runInterpreterConformance()` found. |
| `InterpreterFunction` | type | A function the code calls as `await tools.<name>(args)`. |
| `InterpreterResult` | interface | What a run did. |
| `InterpreterRunOptions` | interface | Options for one run. |
| `runInterpreterConformance` | function | Checks a JavaScript interpreter against the contract, without a test framework: |
| `workerInterpreter` | function | A reference interpreter, for JavaScript: each run gets a fresh worker thread with a heap limit, stopped at its timeout, so an endless loop or a runaway allocation ends the run, not the process. |
| `WorkerInterpreterOptions` | interface | Options for `workerInterpreter()`. |

### `nexus-ai-pro/agent/middleware`

| Export | Kind | Summary |
| --- | --- | --- |
| `AgentMiddleware` | interface | Hooks around the agent's model calls and tool calls. |
| `AgentMiddlewareContext` | interface | What every middleware hook can read about the step it runs in. |
| `AgentModelCallContext` | interface | What `wrapModelCall` can read, and how it ends the run without calling the model. |
| `AgentToolCall` | interface | A tool call the agent is about to make. |
| `AgentToolResult` | interface | What a tool call produced. |
| `ClearedToolResult` | interface | One cleared result, for a custom placeholder. |
| `ContextEdit` | interface | What one edit did, for logs and for measuring what it saves. |
| `contextEditor` | function | Clears old tool results from what the model is sent, once the request grows past a threshold. |
| `ContextEditorOptions` | interface | Options for `contextEditor()`. |
| `ContextOffloadOptions` | interface | Where large tool results go instead of the transcript. |
| `dynamicModel` | function | Chooses the model for each call from the run so far. |
| `DynamicModelContext` | type | What `dynamicModel()` decides from: the step's context and the request about to be sent. |
| `estimateRequestTokens` | function | About four characters a token, over the messages, the tool calls, and the tool schemas. |
| `filesystemContext` | function | The filesystem as the agent's context: files in, large results out. |
| `FilesystemContextOptions` | interface | Options for `filesystemContext()`. |
| `FilesystemContextSource` | type | Where `filesystemContext()` reads and writes: a `Workspace` or a `Sandbox`, or anything with the same file methods. |
| `humanApproval` | function | Asks a person before a tool call runs, decided per call rather than per tool name. |
| `HumanApprovalOptions` | interface | Options for `humanApproval()`. |
| `limitToolCalls` | function | Caps how often a tool may be called in one run: one turn, from a user message to the answer. |
| `modelCallLimit` | function | Caps the model calls of a run, of a thread, or both. |
| `ModelCallLimitError` | class | Thrown by `modelCallLimit()` under `onLimit: 'error'`. |
| `ModelCallLimitOptions` | interface | Options for `modelCallLimit()`. |
| `modelFallback` | function | Tries other models, in order, when the model call fails. |
| `ModelFallbackEvent` | interface | One fallback about to happen. |
| `ModelFallbackOptions` | interface | Options for `modelFallback()`. |
| `ModelFallbackTarget` | type | A model to fall back to: a model name for the agent's own client, or another client. |
| `modelRetry` | function | Tries a failed model call again, with exponential backoff. |
| `ModelRetryOptions` | interface | Options for `modelRetry()`. |
| `PiiBlockedError` | class | Thrown when a match under the `block` strategy is found in the model's input or output. |
| `PiiFinding` | interface | One match, as `onDetect` sees it: never the value itself. |
| `PiiKind` | type | The personal data and secrets `piiMiddleware()` finds on its own. |
| `piiMiddleware` | function | Keeps personal data and secrets away from the model, the transcript, or both. |
| `PiiMiddlewareOptions` | interface | Options for `piiMiddleware()`. |
| `PiiStrategy` | type | What happens to a match: `redact` replaces it with its kind, `mask` keeps its last four characters, `hash` replaces it with a stable token so two values stay distinguishable, and `block` refuses the whole message. |
| `PiiWhere` | type | Where a match was found. |
| `redactMessages` | function | Redacts matching text from requests, and optionally from responses. |
| `RedactOptions` | interface | Options for `redactMiddleware()`. |
| `RetryBackoff` | interface | How long to wait between attempts. |
| `RetryEvent` | interface | One retry about to happen. |
| `summarizeHistory` | function | Replaces the older half of a long transcript with a summary. |
| `SummarizeOptions` | interface | Middleware that ships with the agent. |
| `toolRetry` | function | Runs a failed tool call again, with exponential backoff. |
| `ToolRetryOptions` | interface | Options for `toolRetry()`. |
| `ToolSelection` | interface | What `toolSelector()` sent for one call. |
| `ToolSelectionContext` | interface | What a rule chooses tools from. |
| `toolSelector` | function | Sends a model only the tools relevant to the turn. |
| `ToolSelectorOptions` | interface | Options for `toolSelector()`. |

### `nexus-ai-pro/agent/openapi`

| Export | Kind | Summary |
| --- | --- | --- |
| `bundleOpenApiDocument` | function | The document with every reference outside it read in its place: each other document fetched, as JSON, relative to the one that names it, its own references followed the same way, and a reference back to one still being read left as a description. |
| `loadOpenApiTools` | function | Fetches an OpenAPI document, as JSON, and reads it into tools, resolving its servers against where it came from, and following its references to other documents on the same origin, or as `references` allows. |
| `OpenApiBundleOptions` | interface | Options for `bundleOpenApiDocument()`. |
| `OpenApiCredential` | type | A credential for one of the API's security schemes: the API key, bearer token, or access token as text or `{ token }`; `{ username, password }` for HTTP basic; or `{ clientId, clientSecret }` for an OAuth 2.0 client-credentials flow, whose token is fetched and kept until it expires. |
| `OpenApiDocument` | interface | An OpenAPI 3 document, as parsed JSON. |
| `OpenApiError` | class | Why an API could not be read into tools, or a call to it failed. |
| `OpenApiHeadersRequest` | interface | What a tool's headers are chosen from: the operation, and the call's context. |
| `OpenApiOperation` | interface | One operation of the API, as a tool reads it. |
| `openApiTools` | function | Reads an OpenAPI 3 document into tools, one per operation: named by its `operationId`, or its method and path; described by its summary; its path, query, and header parameters, and the fields of a JSON body, as the tool's parameters. |
| `OpenApiTools` | interface | An API's operations as tools, with what each returns. |
| `OpenApiToolsOptions` | interface | Options for `openApiTools()`. |
| `OpenApiWebhook` | interface | A request or callback the API sends to the application, which no tool calls: its name and the body it carries. |
| `swaggerToOpenApi` | function | A Swagger 2.0 document as the OpenAPI 3.0 document it describes: its host, base path, and schemes as a server; its definitions, parameters, responses, and security definitions as components; a body parameter, and form data, as a request body of what it consumes; and each response's schema as content of what it produces. |

### `nexus-ai-pro/agent/permissions`

| Export | Kind | Summary |
| --- | --- | --- |
| `capabilitiesOf` | function | The capabilities one call of a tool declares: its static list, or what its function computes from the call's arguments. |
| `isSensitiveCapability` | function | Whether a capability is sensitive: anything but reading files. |
| `normalizePath` | function | A path made absolute and normalized, with `.` and `..` resolved, so `/workspace/../etc` is `/etc` before any grant sees it. |
| `parseCapability` | function | Splits a capability string into its kind, access, and target. |
| `ParsedCapability` | interface | One capability, split into its parts. |
| `PermissionDecision` | type | What a policy decides for one call: run it, refuse it, or interrupt for a person's approval. |
| `permissionPolicy` | function | Builds a policy from what it grants. |
| `PermissionPolicy` | class | A policy built from `PermissionRules`. |
| `PermissionPolicyLike` | interface | Anything that decides tool calls. |
| `PermissionRequest` | interface | One tool call, as a policy sees it. |
| `PermissionRules` | interface | What a policy grants. |
| `PermissionVerdict` | interface | A policy's decision, with the reason a person or a model reads. |

### `nexus-ai-pro/agent/sandbox`

| Export | Kind | Summary |
| --- | --- | --- |
| `processSandbox` | function | A sandbox that runs commands as ordinary processes in a directory, for development and tests only. |
| `ProcessSandboxOptions` | interface | Options for `processSandbox()`. |
| `runSandboxConformance` | function | Checks a sandbox against the contract, without a test framework, so any sandbox — a container runner, a VM, a hosted service — can prove itself the same way: |
| `Sandbox` | interface | Where an agent's commands and code run: a workspace that can also run commands, and says what it isolates. |
| `SandboxConformanceCheck` | interface | One conformance check's result. |
| `SandboxConformanceOptions` | interface | Options for `runSandboxConformance()`. |
| `SandboxConformanceReport` | interface | What `runSandboxConformance()` found. |
| `SandboxExecOptions` | interface | Options for one command. |
| `SandboxExecResult` | interface | What a command did. |
| `SandboxGlobOptions` | type | Options for `Sandbox.glob()`: a workspace's. |
| `SandboxGrepOptions` | type | Options for `Sandbox.grep()`: a workspace's. |
| `SandboxIsolation` | interface | What a sandbox claims to isolate. |
| `SandboxMatch` | type | One line `Sandbox.grep()` matched: a workspace's match. |
| `SandboxPathError` | class | Raised when a path would leave the sandbox: a `WorkspacePathError` whose code is `SANDBOX_PATH`. |
| `sandboxTools` | function | Tools that act through a sandbox, each declaring exactly what one call does: `run_command` declares `shell:<the command>`, and the file tools declare `filesystem:read` or `filesystem:write` with the path under `mount`. |
| `SandboxToolsOptions` | interface | Options for `sandboxTools()`. |

### `nexus-ai-pro/agent/sandbox/container`

| Export | Kind | Summary |
| --- | --- | --- |
| `containerSandbox` | function | A sandbox in a container, for production. |
| `ContainerSandboxOptions` | interface | Options for `containerSandbox()`. |

### `nexus-ai-pro/agent/workspace`

| Export | Kind | Summary |
| --- | --- | --- |
| `compositeWorkspace` | function | Several workspaces as one, each mounted at a path: a sandbox at the root for the code, a store at `memories` for what outlives the run, read-only docs at `docs`. |
| `CompositeWorkspaceOptions` | interface | Options for `compositeWorkspace()`. |
| `fileWorkspace` | function | A directory on disk as a workspace, on Node. |
| `FileWorkspaceOptions` | interface | Options for `fileWorkspace()`. |
| `memoryWorkspace` | function | A workspace in this process's memory: for tests, for scratch work, and for a run whose files need not outlive it. |
| `MemoryWorkspaceOptions` | interface | Options for `memoryWorkspace()`. |
| `readOnlyWorkspace` | function | A workspace that reads another and refuses every write with a `WorkspaceReadOnlyError`. |
| `resolveWorkspacePath` | function | A path as a workspace holds it: relative to the root, `/` between segments, without `.` or `..`. |
| `runWorkspaceConformance` | function | Checks a workspace against the contract, without a test framework, so any workspace (a bucket, a database, a hosted file service) can prove itself the same way: |
| `storeWorkspace` | function | A workspace in a long-term `Store`: the memory, Redis, Postgres, or SQLite store, so an agent's files outlive its process and every replica sees the same ones. |
| `StoreWorkspaceOptions` | interface | Options for `storeWorkspace()`. |
| `Workspace` | interface | Where an agent's files live. |
| `WorkspaceConformanceCheck` | interface | One conformance check's result. |
| `WorkspaceConformanceReport` | interface | What `runWorkspaceConformance()` found. |
| `WorkspaceGlobOptions` | interface | Options for `Workspace.glob()`. |
| `WorkspaceGrepOptions` | interface | Options for `Workspace.grep()`. |
| `WorkspaceMatch` | interface | One line `Workspace.grep()` matched. |
| `WorkspaceMount` | interface | One mount of a composite workspace: a workspace, read-only or not. |
| `WorkspacePathError` | class | Raised when a path would leave the workspace, or lies under no mount of a composite. |
| `WorkspaceReadOnlyError` | class | Raised when a read-only workspace, or a read-only mount of a composite, is written to. |
| `workspaceTools` | function | The file tools over a workspace: `read_file` and `write_file`, and, where the workspace can, `list_files`, `glob_files`, `grep_files`, and `read_media`. |
| `WorkspaceToolsOptions` | interface | Options for `workspaceTools()`. |

### `nexus-ai-pro/connectors`

| Export | Kind | Summary |
| --- | --- | --- |
| `createFetchUrlTool` | function | A `fetch_url` tool that reads text from public URLs allowed by the policy, refusing private addresses. |
| `createSearchTool` | function | A search tool around your own search function. |
| `WebConnectorOptions` | interface | Options for the fetch-URL tool, including its SSRF policy. |
| `WebResolvedAddress` | type | An address a host name resolved to: the address alone, or with its IP family. |
<!-- reference:end -->
