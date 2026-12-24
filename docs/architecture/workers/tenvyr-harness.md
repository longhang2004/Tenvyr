---
title: Local Tenvyr harness
status: current
audience:
  - developer
  - operator
last_verified: 2026-12-24
sources:
  - backend/worker/src/main/java/io/tenvyr/worker/Harness.java
  - backend/worker/src/main/java/io/tenvyr/worker/LocalChatModel.java
  - backend/worker/src/main/java/io/tenvyr/worker/WorkspaceTools.java
  - backend/platform/src/main/java/io/tenvyr/platform/WorkspaceToolSchema.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/HarnessTools.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/WorkspaceRead.java
  - backend/executor-host/native/workspace_linux.go
  - backend/executor-host/native/workspace_linux_test.go
  - backend/control-plane/src/test/java/io/tenvyr/control/HarnessWorkspaceIntegrationCheck.java
  - backend/worker/src/main/java/io/tenvyr/worker/Worker.java
  - backend/worker/src/test/java/io/tenvyr/worker/HarnessCheck.java
  - backend/worker/src/test/java/io/tenvyr/worker/WorkerIntegrationCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/HarnessIntegrationCheck.java
  - scripts/java-backend.sh
---

# Local Tenvyr harness

The opt-in Java worker `tenvyr-harness` runs a local model over an ordinary
[HTTP agent step](../transports/http-agent-adapter-v1.md). By default it reads
and searches supplied text. An explicitly configured team worker can inspect
a [leased checkout](#leased-checkout-tools) and preview a change. Applying
patches, executing user commands, MCP and delegation remain disabled. Codex App Server and
the other external runtimes keep their existing behavior. See the
[Phase 3 plan](../../plans/active/multi-agent-orchestrator/PHASE_3.md) for
the remaining work.

## Run locally

1. Build with `pnpm backend:build`. Run a trusted model server on the same
   host with the non-streaming interface below. Check its own data handling
   and billing settings. The harness sends no API key. A local proxy could
   still forward input or incur charges.
2. Supply two separate, nonempty secrets in the worker and control plane
   environments. Use `TENVYR_WORKER_TOKEN` for admission and
   `TENVYR_CALLBACK_SECRET` for signing. Keep both out of pipeline input.
3. Start the worker from the repository root. Replace the example model ID
   and port with the local server's values.

```sh
export TENVYR_CALLBACK_KEY_ID=harness-v1
export TENVYR_CALLBACK_ORIGIN=http://127.0.0.1:3001
export TENVYR_ALLOW_INSECURE_HTTP=true
export TENVYR_HARNESS_MODEL=local-test
export TENVYR_HARNESS_MODEL_PORT=8080
export TENVYR_HARNESS_TOOLS=read_file,search
sh scripts/java-backend.sh harness
```

The listener binds to `127.0.0.1` on `TENVYR_WORKER_PORT` (default 8096).
`GET /health/ready` checks worker admission. It does not contact the model.
The default tool list includes both tools. Set the variable to one name or
the empty string to restrict it, then restart the worker. Unknown names
fail startup.

4. Configure the Java control plane. This example assumes a fresh local
   configuration. Merge the agent entry into any existing transport map,
   retaining the matching callback origin, key ID and secret values.

```sh
export HTTP_AGENT_ALLOW_INSECURE=true
export HTTP_AGENT_CALLBACK_BASE_URL=http://127.0.0.1:3001
export AGENT_TRANSPORT_CONFIG='{
  "tenvyr-harness": {
    "kind": "http",
    "submitUrl": "http://127.0.0.1:8096/v1/runs",
    "outboundAuthentication": {"type":"bearer","tokenEnv":"TENVYR_WORKER_TOKEN"},
    "callbackAuthentication": {"keyId":"harness-v1","secretEnv":"TENVYR_CALLBACK_SECRET"},
    "delegationModes": ["opaque"],
    "requestTimeoutMs": 3000,
    "maxResponseBytes": 65536
  }
}'
sh scripts/java-backend.sh control-plane
```

5. Create a pipeline with a step like the one below and start an execution.
   The engine stores step input and output. Only supply data you authorize
   for storage and disclosure to the selected model. To retire the harness,
   stop scheduling the step, drain active work, stop the worker and remove
   its mapping. An unmapped agent defaults to Kafka.

```json
{
  "name": "local-review",
  "steps": [{
    "id": "inspect",
    "agent": "tenvyr-harness",
    "input": {
      "goal": "Which file describes the test command?",
      "files": {"README.md": "Run pnpm backend:test to exercise the backend."}
    }
  }]
}
```

## Supplied text tools

The worker accepts a nonblank `goal` and optional `files` object. Additional
input fields, a connection reference or a conflicting `requestedModelId`
fail before inference. No host path, environment, callback secret, invocation
metadata or context bundle is supplied to the model. The first user message
contains the goal and sorted logical names. A model can include retrieved
data in its final answer.

| Tool | Exact arguments | Result |
| --- | --- | --- |
| `read_file` | `{"path":"README.md"}` | JSON with the exact supplied `path` and `text`. Unknown names fail. |
| `search` | `{"query":"pnpm"}` | JSON with sorted matching `paths`. Search is literal and case-sensitive. |

Names are relative, slash-separated keys. Empty segments, dot segments,
backslashes, colons and control characters are rejected. The model cannot
enable a disabled tool. Only one function call is accepted per turn. Its
arguments must be a JSON string encoding one closed object. Invalid,
repeated or parallel calls terminate the attempt. The next model request
includes the assistant call and a matching `tool` message containing JSON
text. Tool content stays out of the system instructions.

## Leased checkout tools

Use Linux or Ubuntu on WSL2 with procfs, `/usr/bin/git` and the built Go
launcher. Run both services on the same host. Keep the HTTP mapping above.
The following two settings are **control-plane only**. Keep the dedicated
grant key stable over restarts. Use an independent secret of at least 32
characters and restrict the canonical source root to trusted projects.

```sh
export TENVYR_HARNESS_WORKSPACE_ROOT=/absolute/path/to/approved/project
export TENVYR_HARNESS_GRANT_SECRET="$(openssl rand -hex 32)"
```

Set `TENVYR_HARNESS_WORKSPACE_TOOLS=read_file,search,diff,preview_patch`
independently on **both** the worker and control plane before starting them.
Both lists default to empty. Remove a name on the control plane to revoke
it. Restart the worker with the same subset to update the model's catalogue.
The separate `TENVYR_HARNESS_TOOLS` setting governs supplied text only.

Use a [team run](../coordination-loop.md) with a registered workspace and
distinct planner and verifier. Include `{"kind":"agent","name":"tenvyr-harness"}`
in `config.allowedWorkers` and `agent:tenvyr-harness` in
`config.allowedExecutors`. The planner assigns an ordinary worker task to
`tenvyr-harness` without a runtime connection. The prompt includes the goal
and up to 16 KiB of serialized `taskInput`. The server selects the active
lease. A path supplied in the task cannot select a checkout. Prefer
`git-worktree` for isolation. Select the repository root for this mode.
A nested source is refused because Git would expose the entire repository.
Shared mode reads only the selected directory in the owner's working tree.

| Tool | Arguments and result |
| --- | --- |
| `read_file` | Relative `path`, optional inclusive `startLine` and `endLine` from 1. Up to 200 lines and 8 KiB of text, with whole-file SHA-256, line range and truncation flag. |
| `search` | Single-line, case-sensitive literal `query` up to 256 UTF-8 bytes. Sorted path and line matches, up to 50 excerpts of 512 bytes. Scans at most 4,096 entries and 8 MiB. Check `truncated` before assuming coverage. |
| `diff` | One tracked `path` at the repository root or below it. Compares a regular blob at the lease's pinned commit with the current file. Returns a single contiguous hunk, byte hashes and line counts. |
| `preview_patch` | One existing `path`, `expectedSha256` from the read and proposed replacement `text`. Rechecks the snapshot, rejects stale bytes and reports changes since the base when available. No file is written. |

Diff and preview accept small files up to 8 KiB. When a Git base is
available the path must exist there as a regular file. Diff requires a
workspace rooted at the repository. The launcher opens components relative
to pinned directory descriptors and refuses symlinks, multiply linked files,
devices, binary files, hidden components, common credential names, private
key markers and files over 256 KiB. Names are limited to 512 UTF-8 bytes and
32 components. These filters cannot identify every secret in ordinary text.
Only authorize repositories whose contents may be disclosed to the model.

### Authorization and replay

The control plane adds an attempt-specific grant to the outgoing HTTP copy.
It authenticates `POST /internal/harness/tools` on loopback. The original
outbox, prompt and progress events omit the grant. Requests use schema
version 1, execution and invocation IDs, a call ID, tool name and closed
argument object. The server checks the frozen HTTP descriptor, input, active
worker manifest, lease owner, deadlines, configured source root and the same
checkout lock used by native executors. Only the worker role can call tools.
Configured `executor_action` rules match agent `tenvyr-harness` and executor
`agent:tenvyr-harness`. Both `DENY` and `REQUIRE_APPROVAL` block execution
in this release. Only explicitly enabled read and preview tools are eligible.

PostgreSQL stores one `harness_tool_calls` row per attempt and call ID.
The hash binds the validated request, invocation input digest, role, frozen
executor, workspace identity and policy. A new claim commits before the
reader starts. Matching completed requests return the original result during
an active attempt, including after restart. Pending work returns 202 and
conflicting reuse returns 409. The worker stops on any non-200 response.
The recovery sweep marks claims older than two minutes `UNCERTAIN` and
never reruns them. Revoked or finished attempts lose access to replay.

The result column contains bounded tool output, potentially including
source code, until its attempt is deleted. Protect database backups accordingly.
Successful workers publish one artifact descriptor per unique result with
a `urn:tenvyr:harness-tool:<call-row-id>` reference. These identifiers carry
no access rights. Progress includes only tool name, turn and byte count.

## Model interface and limits

The client posts to `http://127.0.0.1:<port>/v1/chat/completions` with
`model`, `messages`, `stream: false`, `max_tokens: 1024` and any enabled
function definitions. It bypasses proxies and refuses redirects. Return HTTP
200 with UTF-8 `application/json`. If a reply includes `model`, it must match
the configured ID. Use one
assistant choice with either `finish_reason: "stop"` and nonblank text or
`finish_reason: "tool_calls"` with a single `id`, `type: "function"` and
`function` containing `name` and `arguments`. Keep tool-turn content empty.
The worker returns `{"answer":"…"}` as data and never executes JSON from
that text.

| Scope | Bounds |
| --- | --- |
| Admission | One active invocation, eight queued. The earlier of `deadlineAt` and 120 seconds from handler start bounds the loop. |
| Standalone step | 32 KiB serialized input, 8 KiB goal, 32 files, 8 KiB per JSON-encoded file value, 256 UTF-8 bytes per name. |
| Leased step | 8 KiB goal and 16 KiB serialized `taskInput`. |
| Tool | 128 ASCII characters per ID. Encoded arguments are capped at 2 KiB, or 16 KiB for `preview_patch`. Standalone tools take one nonblank value up to 256 UTF-8 bytes. See [leased checkout tools](#leased-checkout-tools) for workspace arguments. |
| Model | Eight turns including the final answer, at most seven tools. 64 KiB per request or response, 256 KiB cumulative requests and 16 KiB final text. |

Successful tool calls emit `harness.tool` progress with turn, tool name
and result byte count. The final signed result includes model ID, turn and
tool counts. Each reported usage field is summed independently across all
turns from `prompt_tokens`, `completion_tokens`, `total_tokens` and
`prompt_tokens_details.cached_tokens`. A missing or invalid counter makes
that total unknown. Failed attempts have no usage breakdown.

Worker cancellation and timeouts abort the local HTTP exchange. The v1
submission protocol has no general remote interrupt channel. The engine
can reject late results after cancellation. Worker deduplication is
process-local and a restart may repeat inference. Workspace tool calls have
their own durable ledger. Engine dispatch policy and step reservations still
apply. The harness has no per-turn spend grant.

## Verify without a model account

On Linux, run `(cd backend/executor-host/native && go test ./...)` to check
file limits, link swaps and rejection of private key markers. The test builds
a PEM block from dummy text at runtime.

`pnpm backend:test` runs the scripted loop. The integration runner includes
`WorkerIntegrationCheck` for HTTP limits and cancellation and
`HarnessIntegrationCheck` for a real control plane, signed callbacks and
a disposable PostgreSQL schema. `HarnessWorkspaceIntegrationCheck` runs the
planner, harness and verifier against a temporary Git repository, including
lease revocation, conflicting IDs, a busy writer, control-plane restart and
policy denial. All use loopback peers. See
[backend verification](../../development/java-backend.md) for prerequisites.
