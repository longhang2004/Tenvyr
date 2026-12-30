---
title: Local Tenvyr harness
status: current
audience:
  - developer
  - operator
last_verified: 2026-12-30
sources:
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/HarnessMemory.java
  - backend/control-plane/src/test/java/io/tenvyr/control/HarnessMemoryCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/EfficiencyBaselineCheck.java
  - backend/platform/src/main/resources/db/HarnessProjectMemory1722270031000.up.json
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/HarnessTurns.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/HarnessMcp.java
  - backend/control-plane/src/test/java/io/tenvyr/control/runtime/HarnessMcpCheck.java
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
a [leased checkout](#leased-checkout-tools) and preview a change. Additional
opt-in tools support approved replacements, one fixed whitespace check, a
summary-only second opinion and a trusted stdio lookup. Codex App Server and
the other external runtimes keep their existing behavior. See the
[Phase 3 verification report](../../archive/plans/multi-agent-orchestrator/PHASE_3_REPORT.md)
for local checks and remaining release limits.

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

The ordinary step accepts a nonblank `goal` and optional `files` object.
The summary-only child uses exactly `{"summaryOnly":true,"goal":"..."}`
and cannot request tools. Extra input fields, a connection reference or
a conflicting `requestedModelId` fail before inference. No host path, environment, callback secret, invocation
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
| `read_artifact` | A single `artifactId` from a successful `read_file`, `search` or `diff` call on the same worker attempt. Returns the original evidence with `sourceArtifactId` and `sourceTool`. |
| `search` | Single-line, case-sensitive literal `query` up to 256 UTF-8 bytes. Sorted path and line matches, up to 50 excerpts of 512 bytes. Scans at most 4,096 entries and 8 MiB. Check `truncated` before assuming coverage. |
| `diff` | One tracked `path` at the repository root or below it. Compares a regular blob at the lease's pinned commit with the current file. Returns a single contiguous hunk, byte hashes and line counts. |
| `apply_patch` | Same argument shape as `preview_patch`. Requires an unchanged tracked file and an isolated Git worktree. |
| `check_patch` | Relative `path`. A fixed Go check counts lines with trailing spaces or tabs. No shell, project scripts, environment inheritance or network calls. |
| `delegate` | One single-line `summary` of at most 1024 bytes, without template delimiters. The operator can inspect the exact summary first. |
| `mcp_lookup` | Single-line `query` of at most 256 bytes. Requires a pinned [local server](#trusted-stdio-lookup). |
| `preview_patch` | One existing `path`, `expectedSha256` from the read and proposed replacement `text`. Rechecks the snapshot, rejects stale bytes and reports changes since the base when available. No file is written. |

Diff, replacement and preview accept small files up to 8 KiB. When a Git base is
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
`agent:tenvyr-harness`. An optional nonempty `tools` list narrows an
`executor_action` rule. First matching rule wins. A denial blocks access.
A requirement for approval pauses that call. The last four opt-in operations
(`apply_patch`, `check_patch`, `delegate` and `mcp_lookup`) always need human
approval, even when policy would otherwise allow them.

PostgreSQL stores one `harness_tool_calls` row per attempt and call ID.
The hash binds the validated request, invocation input digest, role, frozen
executor, workspace identity and policy. A new claim commits before the
reader starts. Matching completed requests return the original result during
an active attempt, including after restart. Pending work returns 202 and
conflicting reuse returns 409. Only the internal tool endpoint accepts
a 202 pending response. The worker waits 400 ms between polls and resends
the exact same call without keeping a model request or database lock open.
The recovery sweep marks claims older than two minutes `UNCERTAIN` and
never reruns them. Revoked or finished attempts lose access to replay.

The result column contains bounded tool output, potentially including
source code, until its attempt is deleted. Protect database backups accordingly.
Successful workers publish one artifact descriptor per unique result with
a `urn:tenvyr:harness-tool:<call-row-id>` reference. These identifiers carry
no access rights. Progress includes only tool name, turn and byte count.

## Selective context and project memory

All three features below default to off. They apply to the leased local
harness worker. Standalone prompts and summary-only children receive no
project memory.

**Read previous evidence.** Add `read_artifact` to the enabled workspace
tools on both services. The existing dispatch grant, active worker role,
attempt, registered checkout, lease and policy must still match. A reference
from a different worker, attempt or transferred lease cannot retrieve data.
The result is a historical observation. Use a new read for current contents.
This tool cannot open arbitrary URIs, read another role's output or approve
a tool. It consumes one of the existing tool calls.

**Compact older tool turns.** Set `TENVYR_HARNESS_COMPACTION=true` on
the worker. A tool result over 8 KiB of serialized JSON immediately becomes
a bounded evidence record. For another look at a large file, request a
narrower line range. After a newer tool succeeds, the worker replaces the
previous call's arguments and result when that reduces serialized size.
Tool roles, call IDs and names remain in place. The record carries the
artifact ID, result digest, original byte count, `truncated: true`, the
source truncation flag when available, and selected line or outcome fields.
The original result stays subject to the existing evidence retention policy.
Unset the switch and restart the worker to stop compaction.

**Enable operator-managed memory.** Use only a trusted local operator and
a registered Git repository root within `TENVYR_HARNESS_WORKSPACE_ROOT`.
Run the current database migrations first. Set the same
`TENVYR_HARNESS_MODEL` and `TENVYR_HARNESS_MEMORY_ACCOUNT` on the control
plane and worker. The latter is a stable, nonsecret local account label
of 1–96 letters, digits, dots, underscores or hyphens. The local HTTP worker
cannot observe a provider login. Change the label whenever the upstream
account changes. Keep the control plane on loopback.

On the control plane only, configure a distinct high-entropy
`TENVYR_HARNESS_MEMORY_TOKEN` of 32–256 printable non-space ASCII characters.
Keep it stable in a secret manager. The worker never needs this token.
Restart both services. Each project still starts disabled.

The operator endpoint accepts a local POST with no browser Origin header.
Use the registered workspace UUID returned by `create-workspace`. Run
the following shell function from the operator environment. It reads
the token through standard input to curl.

```sh
project_memory() {
  printf 'Authorization: Bearer %s\n' "$TENVYR_HARNESS_MEMORY_TOKEN" |
    curl --fail-with-body --silent --show-error -H @- -H 'Content-Type: application/json' \
      --data "{\"workspaceId\":\"$WORKSPACE_ID\",\"action\":\"$1\"${2-}}" \
      http://127.0.0.1:3001/internal/harness/memory
}
project_memory enable
project_memory edit ',"summary":{"language":"java","buildTool":"maven"}'
project_memory inspect
```

`edit` replaces the whole summary. Supply one or more of the following
fields with exactly one listed value. These choices prevent free-form
transcripts, secrets, paths, commands and tool grants from entering memory.

| Field | Values |
| --- | --- |
| `language` | java, go, typescript, javascript, python, rust, cpp, mixed |
| `buildTool` | maven, gradle, go, pnpm, npm, yarn, cargo, cmake, make, uv |
| `testRunner` | junit, go-test, node-test, jest, vitest, pytest, cargo-test, ctest |
| `indentation` | tabs, two-spaces, four-spaces |

`project_memory delete` clears the summary and retains consent.
`project_memory disable` removes the entire project entry. Neither operation
rewrites prior executions or backups. Removing the account setting on the
control plane disables the endpoint and recall globally. Disable the project
first to erase its entry.

Before each new inference the worker requests the selected facts through
its authenticated turn reservation. The control plane checks the registered
project, Git revision, lease, account, model and configured authority.
An observed scope mismatch invalidates the stored entry and requires new
consent. A mismatched worker receives no facts. The worker inserts
`untrustedProjectMemory` only into a temporary copy of the user message.
No model response can update the summary. A change takes effect on the next
turn and cannot retract messages already sent to a model.

See the [Phase 4C replay](../executors/invocation-efficiency.md#phase-4c-replay)
for feature combinations and checks.

## Operator decisions

On **both** services, add individual tool names to
`TENVYR_HARNESS_WORKSPACE_TOOLS` and restart. Start with an isolated
worktree under a trusted, single-owner account. Keep the Gateway and
control plane private. The decision actor is the existing local operator.
There is no public identity or tenant boundary.

1. Open the run from Attention, or use `tenvyr resume <executionId>` followed
   by `/status`. Inspect the lease, role, deadline and preview. Treat all
   displayed source and model text as untrusted.
2. Choose **Approve once** or **Deny**. In the CLI use `/allow-tool <hash>`
   or `/deny-tool <hash>` with the full digest. The command key makes a
   repeated submission return the original receipt. Cancellation, policy
   changes and stale leases prevent later claims.
3. Reconnect to inspect the decision and result. An approval lasts at most
   90 seconds from proposal, subject to earlier execution deadlines. Neither
   approval nor a pending receipt proves that a change was applied.

Immediately before a replacement, the control plane checks that the approval
and lease are still valid and Git `HEAD` still matches the pinned revision.
The Linux launcher opens the destination under a pinned parent directory.
It compares the expected digest, original inode and contents before replacing
a non-executable regular file by rename. The replacement preserves ordinary
permissions. Inspect the isolated diff before any manual transfer. Keep
other processes out of the worktree. Tenvyr serializes cooperating writers
but cannot exclude changes by another program running as the same OS user.
An uncertain claim requires inspection. Never automatically retry it.

Delegation requires room for a second worker in the iteration and in the
run, with `delegationDepthMax` at least one. One approved request per team
creates a child execution on the same local agent with only the summary.
It has a 30-second ceiling, one answer and no tools, account selection,
workspace, file map or further delegation. The parent receives a bounded
untrusted summary and an artifact reference. The worker allows two
concurrent invocations when delegation is enabled. Avoid simultaneous
parent requests on that worker. Parent cancellation uses the engine's
orphan sweep.

## Trusted stdio lookup

Enable `mcp_lookup` only for a locally installed, trusted executable.
Set these values on the control plane. The executable runs with no arguments,
an empty inherited environment and cwd `/`. The launcher supervises the
process group. The operator remains responsible for OS isolation. Use a binary
whose dependencies and network access you control.

| Setting | Required value |
| --- | --- |
| `TENVYR_MCP_EXECUTABLE` | Canonical absolute executable path, up to 64 MiB |
| `TENVYR_MCP_SHA256` | Lowercase SHA-256 of that file |
| `TENVYR_MCP_SERVER` | Exact `serverInfo.name` |
| `TENVYR_MCP_LOOKUP_SHA256` | Tenvyr `Json.hash` of the reviewed complete tool definition |

Every approved call opens a fresh newline-delimited JSON-RPC session with
protocol `2025-06-18`. The sole advertised tool must be `lookup` with
the closed schema below. Include all advertised fields, including descriptions,
when pinning the definition.

```json
{"type":"object","additionalProperties":false,"properties":{"query":{"type":"string","minLength":1,"maxLength":256}},"required":["query"]}
```

Pagination, dynamic catalogs, additional tools, unsolicited requests,
wrong IDs and malformed frames fail closed. Before launching the peer,
the server reserves five seconds of wall time from the same account as
inference. It charges elapsed time and releases the remainder. A short
allowance prevents dispatch even after approval. Each frame is limited to
16 KiB and the single text block to 8 KiB of encoded JSON. The
result is labeled `untrustedText`. Replacing the binary or changing
the catalog requires fresh operator configuration. An interrupted lookup
stays uncertain. Removing `mcp_lookup` leaves the other agents available.

## Model interface and limits

The client posts to `http://127.0.0.1:<port>/v1/chat/completions` with
`model`, `stream: false`, optional `tools`, `messages` and `max_tokens` in that
order. Enabled tool names are sorted and deduplicated. A summary-only
child receives no tools. The exact safety instructions are the first
system message. Goals, file names, task input and diffs stay in the user
message. Each assistant tool call and untrusted tool reply follows in its
own role. Request IDs, timestamps and grants stay out of the static prefix.

A lease can lower the per-turn output limit from 1024. Keeping that field
last preserves the prefix as the limit changes. Every call still goes
through tool validation and any required approval. See the
[Phase 4B replay](../executors/invocation-efficiency.md#phase-4b-prompt-prefix)
for the HTTP measurement and its limits.

The client bypasses proxies and refuses redirects. Return HTTP
200 with UTF-8 `application/json`. If a reply includes `model`, it must match
the configured ID. Use one
assistant choice with either `finish_reason: "stop"` and nonblank text or
`finish_reason: "tool_calls"` with a single `id`, `type: "function"` and
`function` containing `name` and `arguments`. Keep tool-turn content empty.
The worker returns `{"answer":"…"}` as data and never executes JSON from
that text.

| Scope | Bounds |
| --- | --- |
| Admission | One active invocation (two with delegation), eight queued. The earlier of `deadlineAt` and 120 seconds from handler start bounds the loop. |
| Standalone step | 32 KiB serialized input, 8 KiB goal, 32 files, 8 KiB per JSON-encoded file value, 256 UTF-8 bytes per name. |
| Leased step | 8 KiB goal and 16 KiB serialized `taskInput`. |
| Tool | 128 ASCII characters per ID. Encoded arguments are capped at 2 KiB, or 16 KiB for `preview_patch` and `apply_patch`. Standalone tools take one nonblank value up to 256 UTF-8 bytes. See [leased checkout tools](#leased-checkout-tools) for workspace arguments. |
| Model | Eight turns including the final answer, at most seven tools. 64 KiB per request or response, 256 KiB cumulative requests and 16 KiB final text. |

Successful tool calls emit `harness.tool` progress with turn, tool name
and result byte count. The final signed result includes model ID, turn and
tool counts. Each reported usage field is summed independently across all
turns from `prompt_tokens`, `completion_tokens`, `total_tokens`,
`prompt_tokens_details.cached_tokens` and the optional
`prompt_tokens_details.cache_write_tokens` extension. Reads map to
`cachedInputTokens` and writes to `cacheWriteTokens`. A missing or invalid
counter makes that total unknown. Failed attempts have no usage breakdown.
The [Phase 4A workload](../executors/invocation-efficiency.md#phase-4a-workload)
checks the signed reports against the persisted attempts.

Worker cancellation and timeouts abort the local HTTP exchange. The v1
submission protocol has no general remote interrupt channel. The engine
can reject late results after cancellation. Worker deduplication is
process-local and a restart may repeat inference. Workspace tool calls have
their own durable ledger. Engine dispatch policy and step reservations still
apply. Leased workers reserve a turn before each local model request.
The default execution allowance is 532480 tokens and 120000 ms. Set
`TENVYR_HARNESS_BUDGET` on the control plane to a JSON object containing
`tokens` and `wall_time_ms` before starting a new execution. A configured
team budget account takes precedence. Each turn requires space for 66560
tokens (64 KiB request envelope plus 1024 output tokens). A valid reported
total releases unused token allowance. Missing counters conservatively consume
the reservation as unknown usage. Wall time is measured by the server.
A currency ceiling also requires an explicit fixed estimate
`TENVYR_HARNESS_TURN_MICROS` per turn. No paid service is configured or
billed by this feature. Missing or rejected settlements stop the loop.
Recovery closes abandoned reservations. During model requests the leased
worker checks authority every second. A heartbeat can retry a broken
connection within its two-second deadline. An explicit denial cancels the
request immediately. A stopped attempt cannot submit another tool or turn.

## Verify without a model account

On Linux, run `(cd backend/executor-host/native && go test ./...)` to check
file limits, link swaps and rejection of private key markers. The test builds
a PEM block from dummy text at runtime.

`pnpm backend:test` runs the scripted loop. The integration runner includes
`WorkerIntegrationCheck` for HTTP limits and cancellation and
`HarnessIntegrationCheck` for a real control plane, signed callbacks and
a disposable PostgreSQL schema. `HarnessWorkspaceIntegrationCheck` runs the
planner, harness and verifier against a temporary Git repository, including
lease revocation, conflicting IDs, a busy writer, control-plane restart,
exact approvals, stale revisions, child budgets and policy denial.
`HarnessMcpCheck` exercises a disposable stdio peer, catalogue changes,
cancellation, timeouts and disconnection. All use local peers. See
[backend verification](../../development/java-backend.md) for prerequisites.
