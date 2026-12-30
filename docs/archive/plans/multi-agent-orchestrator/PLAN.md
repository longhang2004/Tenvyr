---
title: Tenvyr multi-agent orchestrator
status: historical
completion: completed
superseded_by:
  - docs/operations/desktop-shell.md
  - docs/reference/implementation-status.md
audience:
  - developer
  - product
last_verified: 2026-12-30
sources:
  - contracts/schemas/agent-result.v1.schema.json
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/Coordination.java
  - backend/executor-host/src/main/java/io/tenvyr/executorhost/Supervisor.java
  - frontend/src/lib/tenvyr-api/client.ts
---

# Tenvyr multi-agent orchestrator

**Phases 1–5 are complete for local use on Linux x86-64.** See the
[Phase 3 verification report](PHASE_3_REPORT.md)
for the approved tool profiles and Docker build limitation. Live subscription
validation remains an optional separate check. Phase 4A has a
[reproducible baseline](../../../architecture/executors/invocation-efficiency.md#phase-4a-workload).
Phase 4B has a [measured replay](../../../architecture/executors/invocation-efficiency.md#phase-4b-prompt-prefix).
Phase 4C adds [selective context and project memory](../../../architecture/workers/tenvyr-harness.md#selective-context-and-project-memory).
Phase 4D adds [usage reporting and a paired replay](../../../architecture/executors/invocation-efficiency.md#phase-4d-paired-replay).
Phase 5A has [Linux runtime measurements and a storage decision](../../../operations/desktop-packaging.md).
Phase 5B adds a [Linux Tauri shell](../../../operations/desktop-shell.md).
Phase 5C adds [managed Linux services](../../../operations/desktop-shell.md#managed-services).
Phase 5D adds [signed Linux packages and offline upgrades](../../../operations/desktop-shell.md#signed-linux-distribution).
Use the [implementation ledger](../../../reference/implementation-status.json)
and current [native integration matrix](../../../architecture/executors/native-integrations.md)
for shipped capabilities. Estimates assume one developer, 12–19 working weeks
before release hardening. Re-estimate after the desktop packaging spike.

## Product acceptance

From a clean checkout, enter one goal, select an account or saved team, review
the workspace and spending limits, and run. The team can plan, edit an isolated
checkout, run tests and verify the diff. A human can see which account performed
each action, deny a write, interrupt a turn, reconnect after a restart and
inspect measured usage. A follow-up can reuse authorized context. The same
workflow must work with one eligible subscription and with multiple providers.
No automatic account rotation, silent fallback, implicit merge or shared secrets.

## Discovery and constraints

| Reuse | Boundary to preserve |
| --- | --- |
| [Java control plane](../../../development/java-backend.md), `RuntimeProfiles.buildRuntimeConnectionProfile`, `RuntimeConnectionService.freeze` | Keep the versioned connection, hash, model selection, budget and approval checks authoritative. Existing CLI revisions must keep working. |
| `backend/executor-host/.../Main.execute`, `HostConfig.executionCwd`, `Supervisor.supervise` | Keep the lease, fixed argv, cleared environment, bounds, Go launcher and process-group cleanup. Only a trusted profile can select a protocol. |
| [Coordination](../../../architecture/coordination-loop.md), `Coordination.parseBatch`, `validateBatch`, `parseDecision` | Phase 1C permits one connection across roles with `config.roleIsolation`. Keep role identities separate. A single run shares a workspace lease, so concurrent writes need independent protection. |
| [Worker v1](../../../architecture/contracts/agent-protocol-v1.md), `Worker.Context.success(output, usage, artifacts, metadata)` | Keep model output separate from measured usage and trusted metadata. Existing progress events can carry bounded summaries. |
| [Context efficiency](../../../architecture/executors/invocation-efficiency.md), [workbench](../../../architecture/workbench.md), [handoff](../../../architecture/handoff.md) | Reuse attempt projection, attention, evidence and idempotent commands. A local context hit and a provider cache hit are separate facts. |

Reference behavior comes from [T3 Code providers](https://github.com/pingdotgg/t3code/blob/main/docs/user/faq.md),
[Hermes delegation](https://hermesagent.com/docs/user-guide/features/delegation)
and [Codex App Server](https://learn.chatgpt.com/docs/app-server). Verify the
installed binary with `codex --version` and `codex app-server generate-json-schema --out <temporary-directory>`.
For the first slice use the stable fields from 0.163.0, including
`v2/ThreadStartParams.json`, `TurnStartParams.json`, `ItemCompletedNotification.json`,
`ThreadTokenUsageUpdatedNotification.json` and `TurnCompletedNotification.json`.
Check these again before changing the supported version.

## Phase 1 · Runtime sessions and subscriptions · 10–15 days

**1A · Codex App Server, 3–5 days.** Use existing onboarding with a Codex-only
opt-in, a separate connection ID and fixed stdio argv. Preserve `codex exec` as
the default. Reuse the runtime's login flow and version/auth probes. Distinguish
a passing probe from a successful model turn. Do not send a CLI prompt to the
server's argv during target checks.

1. In the supervised host exchange newline-delimited JSON over stdio.
   Send `initialize`, await its response, send `initialized`, then
   `thread/start` with trusted cwd, optional model and a read-only sandbox.
   Use a fresh ephemeral thread for the first turn. Validate returned policy
   before sending task data. Never expose a listening socket.
2. Send `turn/start` with a text input. Correlate IDs, ignore unrelated
   notifications, and accept an assistant answer only after matching
   `turn/completed` success. Refuse approval requests. Bound the bytes read
   before parsing. Keep raw frames, reasoning, credentials and stderr out of
   callbacks. Cancel the process group on timeout or cancellation.
3. Translate the most recent matching `thread/tokenUsage/updated` cumulative
   total for this fresh thread into v1 usage. Preserve missing values.
   Prove the existing worker, result inbox and Efficiency view carry these
   fields without counting repeated snapshots or model-authored JSON as usage.
4. Test a scripted peer for success, wrong IDs, incomplete EOF, failed turn,
   excess output, denial, deadline and cancellation. Run a local protocol
   smoke with disposable settings. Keep a paid run optional and explicit.

**1A evidence, 2026-12-22.** A disposable PostgreSQL run used the Java
coordinator, scripted planner and verifier, the real Codex 0.163.0 worker,
a simulated login probe and a local Responses fixture. The run reached
`ACCEPTED`. The attempt and Workbench API exposed 31 cached input tokens
out of 42 input tokens. These are fixture values. They verify the reporting
path only. Live account access, quota and actual cache savings remain untested.

**1B · Resumable sessions, 3–5 days.** Add a server-owned session record scoped
to user, workspace lease, role, connection revision, account identity and model.
Store opaque thread and turn IDs, lifecycle state and last accounted totals.
Use one writer per thread. Start persistent threads only after consent and
apply retention controls. Use `thread/resume` by exact ID and `turn/interrupt`
on cancellation. Reconcile after disconnect before replay. An uncertain
submission needs operator review. Record per-attempt deltas from a verified
baseline, including multi-call turns. Handle reset or missing counters as unknown.

**1B evidence, 2026-12-22.** The [Java integration](../../../architecture/executors/native-integrations.md)
now persists opt-in references for 1–24 hours on the run. A PostgreSQL team
run with two dependent worker tasks launched separate Codex 0.163.0 processes.
The second verified history, resumed the original thread and reported 42 input
tokens including 31 cached from cumulative totals of 84 and 62. Account and
Responses data came from local fixtures. The CLI exposes a ChatGPT email
here, so the current identity binding uses its hash with the local username.
It cannot select between subscriptions sharing an email. Codex retains its
own history independently of Tenvyr. Cancelling via the Workbench API during
a delayed local response sent `turn/interrupt`. The execution reached
`CANCELLED` and the session reached `INTERRUPTED`. A scripted unresponsive
peer exercised the process termination fallback.

**1C · Account selection and role isolation, 4–5 days.** Project sanitized
`account/read` and `account/rateLimits/read` when supported. Use managed
`account/login/start` for Codex login with expiry and cancellation. Keep
credentials in the runtime. Isolate supported account profiles and validate
the active account at dispatch. Surface stale, revoked and rate-limited
connections. Bind distinct authorized role identities to a single connection
without allowing worker promotion. Keep a separate conversation per role.
Add Claude Code and OpenCode only through their supported flows. Follow
[Anthropic credential guidance](https://code.claude.com/docs/en/legal-and-compliance)
for custom inference. Never copy subscription credentials into a model adapter.

**1C evidence, 2026-12-22.** [Managed Codex accounts](../../../architecture/executors/native-integrations.md#managed-codex-accounts)
use device login and per-connection homes. PostgreSQL integration checks
exercise a planner, worker and verifier sharing one subscription and a team
using two profiles. Each run produced three separate role threads. The
checks cover quota exhaustion before claim and immediately before a turn,
refresh and continuation, changed login and revocation. A scripted App Server
supplied account and quota data. No real subscription was linked or charged.
The current CLI reports an email rather than a stable workspace identity.
Selecting different subscriptions with the same email remains unverified.
Claude Code and OpenCode continue to use existing runtime-owned login flows.

**Exit gate.** Demonstrate a single-account three-role run and a mixed team,
restart and resume with no duplicate work, reject cross-workspace or changed
account resume, and verify quota exhaustion pauses the run. Prove old CLI
profiles still execute. Roll back by selecting the original connection and
quarantining outstanding sessions until reconciled.

## Phase 2 · CLI, chat and automatic teams · 10–15 days

The [archived plan](PHASE_2.md)
and [verification report](PHASE_2_REPORT.md)
cover all four slices. Two concurrent CLI launches shared a single Docker
cold start on WSL2. The Workbench walkthrough covered both launch forms,
wait decisions, cancellation, lost receipts and worktree transfer.

Depends on 1A for read-only trials and 1B–1C for the full flow. Follow the
[original CLI proposal](../../../archive/plans/interactive-cli/PLAN.md) and reuse
`frontend/src/lib/tenvyr-api/client.ts`, `TeamTemplates`,
`WorkbenchCommandService.startTeamRun` and `RuntimeCoordinationService`.

1. **Launch, 2–3 days.** Implement `tenvyr` from nested directories on
   Ubuntu/WSL. Detect the Git root, display branch and permissions, start
   only missing owned services with user consent and offer a worktree.
2. **Team selection, 2–3 days.** Resolve explicit role choices, then saved
   preferences, then eligible targets by stable ID. Explain selections and
   limits. Exclude incompatible targets. Give the planner approved worker IDs,
   remaining budget, task schema and bounded prior feedback.
3. **Run and supervise, 3–5 days.** Stream role status, tool summaries and
   diffs to CLI and Workbench. Support detach, reconnect, cancel and explicit
   wait resolution. Serialize writes on a shared lease. Parallelize only
   independent reads or independently leased checkouts.
4. **Follow-ups, 3–4 days.** Extend continue with an optional bounded goal and
   idempotent handoff. Separate viewing a run from resuming a thread. Retain
   uncommitted changes and block unsafe lease transfer.

**Exit gate.** Run cold and warm from a path with spaces. Exercise no account,
one account and two providers, invalid plans, lost start receipt, deny, retry
and a second prompt against the first diff. Confirm one execution per user
submission. Keep the existing web start form available as fallback.

## Phase 3 · Tenvyr harness and tools · 15–25 days

The [archived plan](PHASE_3.md)
covers 3A–3D. The [local harness](../../../architecture/workers/tenvyr-harness.md)
supports one-file replacements, a fixed whitespace check, summary-only
delegation and a pinned MCP lookup. Each requires explicit operator approval.

Depends on the session and authority boundaries from phase 1. Use an existing
[HTTP worker](../../../architecture/transports/http-agent-adapter-v1.md) for
an API-key or local-model harness. Reuse [policy and budget authority](../../../architecture/control-plane.md).
Keep external harnesses usable independently.

1. **Loop, 4–6 days.** Start with one supported model interface and a scripted
   model. Iterate model → validated tool request → result until final answer,
   stop, deadline or budget. Cap turns, bytes and concurrent calls.
2. **Built-in tools, 4–6 days.** Start with file read, search and diff, then
   patch, bounded tests and commands. Resolve paths inside the lease, enforce
   isolation for commands and validate every argument. Persist the authorized
   action hash and tool-call ID before side effects. Reconcile uncertain writes.
3. **Approvals and delegation, 4–7 days.** Route actions through policy and
   Attention before execution. Bind approval to exact args and lease. Feed
   delegation through the existing coordinator with depth and worker limits.
   Return summaries and artifact IDs. Do not give a child broader permissions.
4. **MCP, 3–6 days.** Support one explicitly trusted stdio server. Validate
   advertised schemas and restrict tools per role. Treat results as untrusted
   data. Revoke access when the tool definition changes. Expose only actions
   an external runtime can actually intercept.

**Exit gate.** Replay a duplicate tool request, deny a patch, test symlink
escape, timeout, malicious tool content and a disconnected MCP server.
Verify no unauthorized write or duplicate effect and auditable outcomes.
Disable an individual tool or the custom worker without disabling external agents.

## Phase 4 · Context efficiency and memory · 10–15 days

Start collecting baseline evidence in 1A. Depend on phase 3 for controlled
prompt construction. Use `ContextDomain`, `WorkbenchProjectionService` and
`frontend/src/app/runs/[executionId]/EfficiencyTab.tsx`. Follow the provider's
[prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching).

1. **Measure, completed locally.** Run `pnpm --silent backend:baseline` for
   the [frozen workload](../../../reference/efficiency-baseline-v1.json).
   Scripted reports verify accounting. Live provider savings remain unverified.
2. **Prompt layout, completed locally.** The [pinned replay](../../../reference/efficiency-prefix-replay-v1.json)
   verifies a stable prefix through the system message. Changes to tool
   permissions or safety instructions must change that prefix.
3. **Selective context, completed locally.** The [Phase 4C replay](../../../architecture/executors/invocation-efficiency.md#phase-4c-replay)
   exercises independent switches for tool history compaction and
   operator-selected project facts. The local HTTP account label is explicit.
4. **Report, completed locally.** The [Efficiency tab](../../../architecture/workbench.md#efficiency-tab)
   separates roles, providers, models, runtime-reported bills, estimates
   and quota. The [paired report](../../../reference/efficiency-paired-v1.json)
   covers the scripted workload. Live provider comparisons are outstanding.

**Exit gate.** Compare paired cold and warm runs for uncached input per
accepted task, latency and correctness. Publish sample size and exclusions.
Reject regressions in authority or task success. Disable compaction and
memory independently if evidence goes stale. Never promise a cache hit.

## Phase 5 · Desktop and packaging · 15–25 days

Depends on a stable local run API and CLI lifecycle. Retain the server mode.
Use the [Tauri Next.js guide](https://v2.tauri.app/start/frontend/nextjs/),
`frontend/next.config.js`, `frontend/src/app/api/fs/dirs/route.ts` and
[local development](../../../operations/local-development.md).

1. **Packaging spike, completed locally.** The [three isolated Linux runs](../../../reference/desktop-probe-v1.json)
   measure cold start and resident memory through native team completion.
   [Retain PostgreSQL](../../../operations/desktop-packaging.md#storage-decision)
   until an alternative demonstrates transaction, recovery and concurrency
   parity. A clean installation on each target OS remains a distribution gate.
2. **Desktop shell, Linux development build.** The [Tauri shell](../../../operations/desktop-shell.md)
   shares static React views and the typed client. Three scoped IPC commands
   provide paired gateway requests, native folder selection and notifications.
   The window attaches to independently running services.
3. **Local lifecycle, Linux x86-64.** The [launcher](../../../operations/desktop-shell.md#managed-services)
   checks service ownership, version and namespace before reattachment.
   Tests cover concurrent starts, live work, gateway recovery and restart.
   WSL and Windows support remain unverified.
4. **Distribution, Linux x86-64.** The [installed smoke test](../../../operations/desktop-shell.md#verification)
   checks the signed package, native window, offline connections, decisions,
   worktree changes, upgrade, rollback and uninstall. The two versions share
   a migration set and use a disposable signer. Public release and production
   signing remain separate. Server and CLI entry points stay available.

**Exit gate.** From a clean install, connect, run, deny, resume, inspect a
diff and upgrade without a second terminal. Record measured startup and
resource costs. Retain the web/CLI entry points until desktop parity is proven.

## Verification and handoff for every milestone

1. Run the smallest offline regression first. For Java use
   `sh scripts/backend-build.sh && sh scripts/backend-checks.sh pure`.
   Run `sh scripts/backend-checks.sh --integration` against disposable
   infrastructure for database, callback or recovery changes.
2. For UI changes run `pnpm --filter frontend test` and
   `pnpm --filter frontend typecheck`. Verify the actual request and receipt.
3. Check that logs and callbacks contain no credentials, raw protocol traces
   or invented usage. Treat real paid smoke tests as separate opt-in evidence.
4. Update current documentation and `docs/reference/implementation-status.json`.
   Run `pnpm verify:docs` and `pnpm verify:identity`. Record remaining gaps.
5. After all gates pass, move the completed plan into `docs/archive/` and
   update the documentation index. Keep the next incomplete milestone visible.
