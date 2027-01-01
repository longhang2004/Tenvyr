---
title: Native and Remote Integration Research (M3-S4)
status: current
audience:
  - developer
  - product
last_verified: 2026-12-31
sources:
  - backend/executor-host/src/main/java/io/tenvyr/executorhost/CodexAppServer.java
  - backend/platform/src/main/java/io/tenvyr/platform/CodexAccount.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/CodexAccountClient.java
  - backend/control-plane/src/test/java/io/tenvyr/control/CodexAccountsIntegrationCheck.java
  - backend/executor-host/src/test/java/io/tenvyr/executorhost/ExecutorHostIntegrationCheck.java
  - docs/archive/plans/tenvyr-roadmap/RESEARCH_REGISTER.md
  - docs/architecture/executors/local-executor-host.md
---

# Native and remote integration compatibility matrix

## Codex App Server · Java host

The optional [Codex App Server](https://learn.chatgpt.com/docs/app-server)
integration uses Codex CLI 0.163.0. On the Next.js **Runtimes** page choose
**Connect Codex App Server** under Codex. The existing **Connect** button
still creates a `codex exec` connection. The Java control plane and executor
must see the same CLI, home directory and workspace. Use `codex login` in
that environment. The account remains under Codex control.

To opt in over the gateway, send a fresh idempotency key with
`POST /api/workbench/commands/onboard-runtime`.

```json
{
  "runtimeKind": "codex",
  "codexTransport": "app-server",
  "idempotencyKey": "example-codex-app-server-1"
}
```

The default ID is `conn:codex-app-server`. Onboarding checks
`codex --version` and `codex login status`. Inspect `result.test.receipt.state`
before selecting the connection. A version mismatch produces `DEGRADED` when
login succeeds. These probes establish local readiness only. The live
**Test Target** command is unavailable for this transport. Dispatching a
real task can consume subscription quota or incur charges.

If your network requires a proxy, set `HTTPS_PROXY` to an HTTP or HTTPS
origin without credentials before starting Desktop or the Tenvyr CLI.
The launchers also accept `NO_PROXY` with that proxy and an absolute
`SSL_CERT_FILE` path. The Java host resolves these variables for new App
Server profiles and managed accounts. Existing default-home connections
keep their immutable profiles. If one needs these settings, create a new
App Server connection with a fresh `connectionId` and idempotency key.

A failed turn with an authorization denial or HTTP 401 returns
`EXECUTOR_HOST_CODEX_AUTH_REQUIRED` without relaying provider error text.
For a CLI connection, run `codex login` in the executor's environment.
For a managed account, open **Runtimes** and use **Refresh quota** to
request a token refresh from Codex. Sign in again if required.
The executor never resubmits a denied turn automatically.

### Operator diagnostics

From a trusted checkout after `pnpm backend:build`, run `pnpm codex:check`.
It checks the default CLI under the operator's HOME and reports the observed
and expected versions and local login status. Require `versionMatches: true`
for the tested version. A successful `local_only` result makes no model
request and cannot prove provider access. This check does not test managed
profiles or a custom CODEX_HOME.

Only with permission to use quota, run `pnpm codex:check --live`. After
the local checks it submits one fixed prompt in an empty temporary directory
through an ephemeral read-only App Server thread. Expect `live_ok`. A
`login_required` or `auth_required` result requires signing in again. A
failed check exits nonzero. The report omits provider messages, user
identity and model output. Use trusted CLI settings and disable external
tools before probing. The operator command is unavailable over HTTP.

### Worktree permissions

Choose a read-only task in a trusted workspace. The Java executor starts
`codex app-server --listen stdio://` once per invocation. It checks the
returned cwd, model, persistence mode, requested sandbox, disabled sandbox
network access and user approval policy before sending a task. The host
refuses server-initiated requests, including approvals. Use a trusted CLI
configuration. Runtime-configured tools may still be available.

Read-only is the default. To allow edits, follow the
[worker write instructions](../../operations/tenvyr-cli.md#worker-write-access).
On a new run only, the optional top-level `codexSession` can include
`"workerWrite": true` alongside consent and retention. The control plane
checks the clean source, explicit repository allowlist, isolated lease,
single worker selection and concurrency limit. The host rechecks the
operator setting, active lease, dispatch, role and pinned connection
before allowing the worker to request workspace write. It requires no
additional writable roots, excludes /tmp and TMPDIR, and requires sandbox
network access to be disabled. Expiry triggers shutdown of an active
writable process. Planners and verifiers using App Server stay read-only.
Other runtime types have independent permissions. A Git worktree shares
repository metadata and the OS account. Use only trusted repositories.

### Managed Codex accounts

This feature targets the trusted local Java Workbench. Follow the
[App Server authentication guidance](https://learn.chatgpt.com/docs/app-server)
and [Codex credential storage guidance](https://learn.chatgpt.com/docs/auth).
Do not expose this local login flow as a hosted or commercial service.

1. Under **Runtimes → Codex accounts**, choose an alias such as `personal`
   or `work`. Use 1–32 lowercase ASCII letters, digits or hyphens, starting
   with a letter. The alias `app-server` is reserved.
2. Choose **Link Codex account**. Tenvyr asks the installed Codex executable
   to start a ChatGPT device login. Follow the verification link, check the
   selected ChatGPT account and enter the temporary code. You can cancel
   in Tenvyr. Pending flows time out after ten minutes. This requires
   device-code authorization to be enabled for the account.
3. Repeat for another subscription. Select each connection in **New run**.
   The planner, workers and verifier can use the same account or different
   accounts. [Role isolation](../coordination-loop.md#sharing-a-connection-across-roles)
   prevents a planner from assigning coordinator identity to a worker.
4. Review **Refresh quota** before launching a longer run. A snapshot
   older than five minutes is marked stale. The UI shows primary and
   secondary usage percentages, reset times when present, and the plan.
   A provider that supplies no usable counters yields `QUOTA_UNKNOWN`.
   The percentages describe provider windows. They do not measure an
   individual run's token usage or cost.
5. If either window is full or Codex signals exhaustion, pending steps for
   that connection wait until a successful quota refresh. Other eligible
   work may proceed. Run deadlines still apply. Tenvyr never rotates to a
   different account. A quota check immediately before a turn can also
   pause the step. Submitted work follows the normal reconciliation rules.

The connection ID is `conn:codex-<alias>`. The control plane and dynamic
executor must use the same OS account, home directory and CLI installation.
Each profile gets a server-generated directory under
`$HOME/.tenvyr-codex/<uuid>`. The child process uses that directory for
`HOME` and `CODEX_HOME`. Protect these directories as credentials. Codex
manages its own login and storage. Tenvyr never reads or copies the auth
file. Keep the default CLI profile separate. The Java services store the
alias, profile reference, hashed login identity and bounded status fields
in PostgreSQL. Device codes stay out of command history and the database.

Every managed dispatch checks the current login, including ephemeral tasks.
A changed identity blocks execution. Restore the original login or link a
new alias. Separate homes share OS permissions and do not sandbox untrusted
programs under the same local user. This version cannot distinguish two
subscriptions reported with the same ChatGPT email. Claude Code and OpenCode
retain their existing runtime-owned authentication paths. This quota view
covers managed Codex connections only.

### Persistent sessions

New threads are ephemeral by default. On **New run**, select a workspace and
an App Server connection, then opt in under **Codex App Server**. The API
accepts this optional top-level member on `POST /workbench/commands/start-team-run`
only. Pick a whole number of hours from 1 through 24.

```json
{ "codexSession": { "consent": true, "retentionHours": 8 } }
```

1. The control plane freezes the selected revisions, lease, local operator
   and expiry on the run. The host matches the dispatch against PostgreSQL
   and binds each role and model to a separate thread. One writer may use
   a given session at a time. Schedule dependencies between tasks that need
   the same conversation. A competing writer fails without sending a turn.
2. Before each persistent turn, `account/read` must identify a ChatGPT
   login. Codex 0.163.0 exposes an email here. Tenvyr stores a hash of the
   email and local OS username. This cannot distinguish two subscriptions
   sharing that identity. A saved conversation cannot switch accounts.
   API key login is unsupported for persistence. Auth credentials stay with Codex.
3. The host reads the exact thread and checks its directory and latest turn
   before `thread/resume`. It verifies the returned history again. It saves
   submission intent before `turn/start` and checkpoints the returned ID.
   Redelivery of the same invocation can recover a matching completed
   answer from history. An uncertain submission blocks further writes.
   Inspect the CLI history and run details before deciding to start a new run.
4. Use the run's cancel action to request `turn/interrupt`. An acknowledgement
   alone cannot prove interruption. The host waits up to one second for a
   terminal event, then applies its process-group shutdown policy. If
   confirmation is lost, check the review flag on the run.
5. At expiry Tenvyr hides the session and refuses further use. The running
   control plane removes stored thread IDs, identity hashes and counters on
   its next sweep (every 60 seconds). Codex keeps its own local conversation
   history under its own retention policy. Run results and usage remain in
   the execution record. New runs and handoffs start independently.

On a matching successful turn the host returns the final assistant message
as JSON or text. The latest matching cumulative snapshot supersedes earlier
snapshots for that turn. The host subtracts the previous confirmed baseline
before reporting `AgentResultV1.usage` and maps `cacheWriteInputTokens` to
`cacheWriteTokens`. Missing or reset counters stay unknown. Signed callbacks
exclude raw frames, stderr and transport IDs. Treat model output as untrusted.

Run `sh scripts/backend-build.sh` then `sh scripts/backend-checks.sh pure`
for offline checks. Run the HTTP fixture from the repository root with

```sh
java -ea -cp 'backend/executor-host/target/test-classes:backend/executor-host/target/classes:backend/executor-host/target/dependency/*' \
  io.tenvyr.executorhost.ExecutorHostIntegrationCheck "$PWD"
```

The HTTP fixture uses a scripted local executable and signed loopback
callbacks. It requires neither Codex credentials nor a provider request.
The PostgreSQL `NativeRuntimeIntegrationCheck` includes `CodexSessionCheck`
for writer exclusion, recovery, resume and accounting. Run it as part of
`sh scripts/backend-checks.sh --integration` with the test services configured.
An additional local smoke used the real 0.163.0 binary with simulated
account and Responses data. It exercised two worker turns across process
restarts and cancellation through the Workbench API. Paid account behavior
remains unverified.

## Earlier integration research

Official-source research performed 2026-08-11. Every claim below comes from
the official primary sources fetched that day (URLs listed in the research
register and the M3-S4 receipt under `docs/_scratch/tenvyr-roadmap/`):

- Codex: `https://developers.openai.com/codex/non-interactive-mode`,
  `https://developers.openai.com/codex/codex-sdk`,
  `https://developers.openai.com/codex/developer-commands`,
  `https://developers.openai.com/codex/auth`,
  `https://github.com/openai/codex/releases` (CLI 0.147.0, 2026-08-07).
- Claude Agent SDK: `https://code.claude.com/docs/en/agent-sdk/quickstart.md`,
  `.../typescript.md`, `.../python.md`,
  `https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/latest`.
- A2A: `https://a2a-protocol.org/latest/specification/`,
  `https://github.com/a2aproject/A2A/releases` (v1.0.0 2026-03-12,
  v1.0.1 2026-05-26).
- DeepSeek: `https://api-docs.deepseek.com/`,
  `https://api-docs.deepseek.com/api/create-chat-completion`.

Rules applied: official primary sources only, no undocumented flags, no
session scraping, no provider SDK in Orchestrator or Worker core, credentials
are trusted references never embedded in pipeline definitions or evidence.

## Decisions

| Integration      | Verdict                                   | Integration mode                                                                                                                                                                 | Auth (documented)                                                                                                          | Lifecycle via documented API                                                                                                                                                                                                                                                              | Status                                                                                                                                                         |
| ---------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI Codex CLI | SUPPORTED as an executor command          | `codex exec` (headless) run as a FIXED command under the approved [local executor host](./local-executor-host.md)                                                                | `CODEX_API_KEY` per run; `codex login --with-api-key` / `--device-auth` (beta); `~/.codex/auth.json` is a plaintext secret | invoke ✅ (`codex exec`), events ✅ (`--json` JSONL), result ✅ (`-o` / `--output-schema`), resume ✅ (`exec resume --last`); cancel ⚠️ process-level only (no documented exec cancel), timeout ❌ none documented — the host wall clock and process-group kill are the executor boundary | documented, not exercised (no credentials here)                                                                                                                |
| Claude Agent SDK | SUPPORTED as a runtime worker application | `@anthropic-ai/claude-agent-sdk` v0.3.227 (TS) / `claude-agent-sdk` v0.2.135 (PyPI); headless by default; the SDK stays INSIDE a runtime worker — never Orchestrator/Worker core | `ANTHROPIC_API_KEY` (env of the agent process); OAuth not documented for the SDK                                           | invoke ✅ `query()`, events ✅ stream + `includePartialMessages`, pre-side-effect gate ✅ `PreToolUse` hooks / `canUseTool` / `permissionMode`, cancel ✅ `Query.interrupt()` / abortController, timeouts ✅ `API_TIMEOUT_MS`, `max_turns`, `max_budget_usd`                              | documented, not implemented (no credentials; provider SDK belongs in a runtime app)                                                                            |
| A2A protocol     | DEFERRED                                  | A Tenvyr A2A executor transport is a canonical protocol extension                                                                                                                | spec v1.0.0 (2026-03-12; patch v1.0.1 2026-05-26): OAuth2/OIDC/mTLS declared in the Agent Card; no per-message signing     | complete: Task lifecycle, `SendMessage`, `SendStreamingMessage` (SSE), `SubscribeToTask`, push notifications, `CancelTask`, `GetTask`/`ListTasks`                                                                                                                                         | deferred — needs version/compatibility approval across contracts and both SDKs (SPEC: any canonical protocol extension requires it); does not block M3 closure |
| DeepSeek API     | SUPPORTED as runtime provider config      | OpenAI-compatible chat completions: `base_url=https://api.deepseek.com`, `POST /chat/completions`, SSE `data:` chunks + `data: [DONE]`                                           | `Authorization: Bearer <key>`                                                                                              | n/a (provider concern inside runtimes)                                                                                                                                                                                                                                                    | documented; current models `deepseek-v4-flash` / `deepseek-v4-pro` (legacy `deepseek-chat`/`deepseek-reasoner` retired 2026-07-24)                             |

## Codex CLI — documented invocation (executor command shape)

```bash
# prompt from stdin (context on stdin is the executor's bounded input channel)
cat prompt.md | codex exec - --json --ephemeral
codex exec --json --sandbox workspace-write "<task>"        # workspace edits
codex exec --ephemeral --json -o ./last-message.json "<task>"
CODEX_API_KEY=<key> codex exec --json "<task>"               # per-run API key
```

Executable under the local executor host as:

```json
{
  "command": "/absolute/path/to/codex",
  "args": ["exec", "--json", "--ephemeral", "-"],
  "secrets": { "CODEX_API_KEY": "CODEX_API_KEY" }
}
```

The host supplies the wall clock (no documented Codex run timeout) and
process-group kill (no documented `codex exec` cancel). Unsupported /
undocumented surface to never rely on: any `--timeout` flag, exec cancel RPC,
`--full-auto` (removed in CLI 0.147.0), `chatgptAuthTokens` and the app-server
WebSocket transport (labeled experimental by OpenAI).

## Claude Agent SDK — documented executor-relevant surface

- invoke: `query({ prompt, options })` (TS) / `async for message in query(...)` (PyPI);
  `startup()` pre-warms the bundled Claude Code subprocess.
- pre-side-effect gate: `PreToolUse` hooks with `permissionDecision: deny|ask`,
  `canUseTool`, `permissionMode` — blocking a tool prevents its execution
  (documented: "Block dangerous operations before they execute").
- cancel: `Query.interrupt()` / `Options.abortController` / `Query.close()`.
- events: per-message stream, `includePartialMessages`, `api_retry`.
- bounds: `max_turns`, `max_budget_usd`, `API_TIMEOUT_MS`, hook timeouts.
- auth: `ANTHROPIC_API_KEY` (env of the agent process).

## A2A v1.0 — why deferred

The spec (normative `a2a.proto`) is complete: Task lifecycle with
`SUBMITTED/WORKING/COMPLETED/FAILED/CANCELED/REJECTED/INPUT_REQUIRED/AUTH_REQUIRED`,
client-supplied idempotent `messageId`s, SSE streaming, push notifications,
`CancelTask`, version negotiation via `A2A-Version: 1.0`. Adding an A2A
transport to Tenvyr means a new canonical transport kind with contract and
both-SDK version compatibility — a protocol change needing explicit
approval; recorded and deferred. Auditability is not a protocol feature: it
must be built client-side (task/message ids, ISO-8601 timestamps).

## DeepSeek — runtime configuration only

Official docs: "By modifying the configuration, you can use the OpenAI/Anthropic
SDK ... to access the DeepSeek API." Base URL + API key + model identifier are
the only configuration; the wire format is OpenAI-identical. Model names are
`deepseek-v4-flash` and `deepseek-v4-pro` (legacy names retired 2026-07-24);
`thinking` / `reasoning_effort` are documented extensions beyond OpenAI. This
stays a Worker/runtime configuration concern — no Orchestrator change.

## M8 runtime connection profiles (rechecked 2026-08-12)

The M8 connection templates in
`services/orchestrator/src/executors/runtime-profiles.ts` re-fetched the
official pages on 2026-08-12 and pin: Codex CLI `0.147.0` (release
`rust-v0.147.0`), Claude Code `2.1.228` (npm latest), OpenCode `1.18.16`
(release). New findings vs the 2026-08-11 research above:

- `codex --version` is NOT documented (absent from setup/auth/
  developer-commands/non-interactive pages) — the Codex profile probes
  `codex login status` ("exit with 0 when logged in") instead, and the
  pinned version is operator-declared.
- `--full-auto` is a deprecated compatibility flag ("prefer
  `--sandbox workspace-write`"); the profile never uses it.
- `claude auth status` is documented to exit 0 when logged in and 1 when
  not (JSON output, never parsed by Tenvyr); `claude --version`/`-v` is
  documented.
- `opencode --version`/`-v` and `opencode run --format json` are
  documented; provider auth stays runtime-owned.
- Live non-billable gates ran 2026-08-12 against the installed CLIs
  (installed Claude Code was 2.1.97, older than the pin): version and
  auth-status probes completed with bounded, secret-free outcomes. The
  runtime connection status is projection, not dispatch authority.
