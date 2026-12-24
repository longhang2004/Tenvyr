---
title: Tenvyr Phase 2 implementation plan for CLI, chat and automatic teams
status: historical
completion: completed
superseded_by:
  - docs/operations/tenvyr-cli.md
  - docs/architecture/workbench.md
audience:
  - developer
  - product
last_verified: 2026-12-23
sources:
  - docs/plans/active/multi-agent-orchestrator/PLAN.md
  - docs/archive/plans/interactive-cli/PLAN.md
  - scripts/dev.mjs
  - frontend/src/lib/tenvyr-api/client.ts
  - backend/gateway/src/main/java/io/tenvyr/gateway/GatewayRoutes.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/WorkbenchCommandService.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/HandoffService.java
  - backend/control-plane/src/test/java/io/tenvyr/control/CodexAccountsIntegrationCheck.java
---

# Phase 2 · CLI, chat and automatic teams

[Roadmap](../../../plans/active/multi-agent-orchestrator/PLAN.md) · [CLI user story](../interactive-cli/PLAN.md) · [DeepSeek handoff](DEEPSEEK_PHASE_2.md)

**Target outcome** — From a trusted Git subdirectory on Ubuntu or WSL2, run
`tenvyr`, review the proposed team once, enter a goal, watch workers and
evidence, detach, reconnect and submit a follow-up against the preserved
changes. The Next.js Workbench can observe and control the same run.
The existing New Run form stays usable throughout.

Results are in the [implementation report](PHASE_2_REPORT.md). The original estimate was **10–15 developer days** for one engineer,
including discovery in 2A and final verification in 2D. Re-estimate after
the cold-start and write-capability proofs. The four slices below cover
the six stages of the [earlier CLI proposal](../interactive-cli/PLAN.md).
Use this file for implementation order and the current code for API truth.

| Slice | Time | Demonstrable result | Depends on |
| --- | --- | --- | --- |
| 2A | 2–3 days | Installed CLI recognizes the checkout and attaches to or starts one healthy stack | Phase 1 files present |
| 2B | 2–3 days | One goal selects a bounded team and creates one execution, including after transport loss | 2A |
| 2C | 3–5 days | Terminal and Workbench agree on worker progress, decisions and actual changes | 2B |
| 2D | 3–4 days | One follow-up creates one linked child and keeps uncommitted changes | 2C |

## Phase 0 · Verify the starting point

At discovery, the repository was on `main` at `fa33bab` with local Phase 1
changes, including untracked Java classes, migrations, frontend components
and plan files. A fresh checkout of that commit alone lacks the required
baseline. Work in the complete tree or an equivalent reviewed snapshot.
Never discard edits or upload the checkout, credentials or provider homes.

1. Read `AGENTS.md`, [the docs index](../../../README.md), the [implementation ledger](../../../reference/implementation-status.json), the [Java stack guide](../../../development/java-backend.md) and the [managed account contract](../../../architecture/executors/native-integrations.md#managed-codex-accounts). Record HEAD, dirty paths and tool versions. Confirm the active implementation is Java with the Go launcher.
2. Confirm `CodexAccount.java`, `CodexSession.java`, `CodexAccountsIntegrationCheck.java`, the account migration, `roleIsolation` and `quotaPaused` exist. If a dependency is absent, name it and continue independent work. Avoid reconstructing Phase 1 from historical plans.
3. Capture a baseline with `pnpm test:dev-ux`, `pnpm --dir frontend test` and, where installed, `pnpm backend:build && pnpm backend:test`. Use a disposable database for integration. Distinguish pre-existing failures from new ones.
4. Trace a scripted planner → worker → verifier loop in a disposable Git repo. Copy `backend/control-plane/src/test/java/io/tenvyr/control/CodexAccountsIntegrationCheck.java:26–115` for one and two accounts, and `RuntimeIntegrationCheck.java:36–77` in the same directory for waits and lease transfer. Prove a real file change separately using a trusted fixture inside a disposable worktree.

### Existing APIs and gaps

Paths below are repository-relative. Java filenames without a prefix refer to
`backend/control-plane/src/main/java/io/tenvyr/control/`. Recheck symbols if
line numbers drift. The browser and CLI address the gateway with `/api`.

| Existing source | Safe reuse | Gap or trap |
| --- | --- | --- |
| `pnpm-workspace.yaml:1–3`, `scripts/dev.mjs:181,291–369,406,756` | `packages/*`, `loadDotEnv(root, env)` and `buildManifest(env)` | `packages/cli` is new. The interactive dev launcher starts extra services and owns teardown. Fresh manifests can generate different bearer and callback secrets. |
| `frontend/src/lib/tenvyr-api/client.ts:38–121,169–176,255–268,467–559` and `guards.ts:382–425` | `getTeamTemplates`, `getWorkspaces`, `getWorkbenchConnections`, `pickerReadiness`, `startTeamRun`, `getWorkbenchExecution`, `resolveWait`, `cancelWorkbenchExecution`, `continueWorkbenchExecution` | A successful HTTP response can contain a rejection. Some reads return plain projections. Command results are wrapped by the typed client. |
| `runtime/TeamTemplates.java:8–9`, `runtime/Coordination.java:12–56`, `runtime/RuntimeCoordinationService.java:21–33` | `software-engineering` bounds, role binding, batch and decision validation, coordinator reconciliation | Isolated planners already get approved workers and targets. Check remaining bounds and corrective feedback before adding fields. |
| `ControlRoutes.java:24,31,61–75`, `backend/gateway/src/main/java/io/tenvyr/gateway/GatewayRoutes.java:109–123` | Execution projection and paged `GET /api/executions/:id/events` | The typed client and Java controller expose continuation. The Java gateway allowlist currently omits its POST route. There is no assumed chat, diff or tool stream endpoint. |
| `runtime/WorkbenchCommandService.java:17–21,50–66`, `runtime/HandoffService.java:15–17`, `runtime/WorkspaceExecutionService.java:31–40` | Audited commands, terminal source bundle, preserved worktree and destination lease | Continue currently reuses the source goal. `services/orchestrator/src/entities/handoff.entity.ts:19` enforces uniqueness on source and bundle hash. Changing only the UI can return the wrong child. |

## 2A · Install, locate and connect

**Deliver** a locally installable Node package at `packages/cli` with the
proposed name `@tenvyr/cli` and bin `tenvyr`. Use existing Node facilities
for argument parsing, readline, fetch and subprocesses. Document a tested
local link or install command. Defer desktop packaging to Phase 5.

1. Resolve the trusted installation root from the executable and the target repo from the caller's cwd using fixed Git argv. Resolve symlinks, show root, branch or detached HEAD, dirty status and authorized scope. Reject non-Git, inaccessible and unauthorized targets. Never source the target's `.env` or run its package scripts during bootstrap.
2. Import the manifest from the installed Tenvyr tree. Use its configured ports. Validate the JSON from gateway `/health` (`data.service=gateway` and `data.status=UP`), control plane `/health` (`data.ready=true`) and executor `/health/ready` (HTTP 200 and `status=ok`). See `backend/worker/src/main/java/io/tenvyr/worker/Worker.java:70–71`. Use bounded timeouts, friendly dependency errors and an overall deadline.
3. On cold start explain services, paths, network and potential charges. Obtain setup consent before starting missing owned infrastructure or backend processes. Serialize starts per installation, re-probe under the lock and reuse one consistent manifest. For partial startup, reuse verified configuration or explain how to recover when secrets cannot be matched. Refuse unrelated listeners. Keep healthy processes and active work alive when the terminal exits.
4. Match a registered workspace by canonical identity or offer its exact path. Default to `git-worktree` for clean sources. On dirty input offer cleanup instructions or explicit shared mode only where policy allows. Never silently stash, widen allowed roots or switch isolation.

**Gate** — From an unrelated nested path containing spaces, run the linked
binary cold and warm with no frontend. Test denied consent, missing Git,
dirty and detached trees, wrong service on a port, slow startup, partial
stack, two simultaneous launches and a second terminal after detach.
Assert a single owned backend stack and an unchanged source checkout.
Use `scripts/dev-ux.test.mjs` as the launcher test pattern.

## 2B · Pick the team and submit once

**Deliver** a goal prompt, an explainable team preview and a recoverable
submission. Copy the payload from `frontend/src/app/runs/new/page.tsx:181–283,319–400`
and the response checks from `frontend/src/lib/tenvyr-api/client.test.mjs`.
Verify the import graph works in Node. Share the existing typed client or
extract its portable subset with parity tests. Keep React and Next.js out of the CLI.

1. Resolve each role from an explicit session choice, then a saved user preference, then eligible connections sorted by stable connection ID. Scope saved selections to the local operator and canonical repo. Save identifiers and bounds only. Show the account alias, model or runtime default, choice reason, quota, budget, deadlines, workspace and read/write capability before dispatch. A stale explicit choice needs a visible decision.
2. Use the current readiness guard and revalidate before launch. Exclude revoked, unauthenticated, changed, stale and incompatible connections. Refresh managed Codex via `refreshCodexAccount`. Show unknown quota accurately. Exclude exhausted profiles from automatic selection. An explicitly chosen exhausted profile may wait with informed consent. Never rotate subscriptions after submission. Offer setup when no team qualifies. Keep login runtime-owned.
3. Apply template bounds, freeze allowed workers, models and executors, and enable `config.roleIsolation` for shared connections. Let Java derive transport aliases. Require structured planner and verifier support. Keep optional `codexSession` consent off by default. Validate a nonblank goal up to 4096 characters. Do not advertise writes for read-only Codex App Server.
4. Before the first POST, create one key per user submission. Retain the key, repo identity and request fingerprint in an operator-private record. Keep the exact request in memory for retry. Reconcile a lost receipt with authoritative history or a narrowly scoped receipt lookup if needed. After a crash, require the same intent before retrying. Never create another key automatically. Test the server's duplicate path even if quota, workspace or readiness changed between calls.
5. Parse `parseWorkbenchCommandResult(res.data)`. Only `executed` or `duplicate` with valid IDs advances to observation. Keep the same key for identical retries. Surface conflicting payloads and rejected results. Never put raw goals, device codes, secrets or provider transcripts into diagnostics or the local recovery record.

**Gate** — Test zero accounts, a shared three-role account, two managed
accounts, a mixed-provider fixture, shuffled lists, duplicate worker targets,
stale preference, changed identity, revoked access, unknown quota, a quota
pause and refresh, and an oversized goal. Drop the successful start response
and restart the CLI. Verify one execution, one lease and no duplicated dispatch.

## 2C · Coordinate, observe and control

**Deliver** an interactive terminal conversation plus a compact Workbench
goal composer and run timeline. Reuse New Run validation and the existing
execution detail view. Keep the full form available. The control plane owns
all transitions. The CLI and browser may attach simultaneously.

1. Extend `createPlannerStep` only for missing evidence. Supply the approved workers, exact model restrictions, remaining iterations, worker and time limits, available budget evidence, dependency rules, a valid task example and bounded previous verifier feedback. Use `Coordination.parseBatch`, `validateBatch` and `parseDecision` unchanged as authority unless a focused failing test proves a contract gap. One task is valid. Reject cycles, coordinator impersonation, invented targets and malformed or stale plans before dispatch.
2. Serialize workers that might write on the same physical workspace, including competing runs on a shared path. Start conservatively with one worker at a time per workspace if access is unknown. Enforce this at durable claim and dispatch boundaries, across restart, cancellation and process drain. Reuse `engine/ExecutionService.java` and lease exclusion patterns. Do not rely on a CLI lock or planner-supplied access claims. Parallelize only proven independent reads or distinct authorized checkouts.
3. Begin with the projection and polling pattern in `frontend/src/app/runs/[executionId]/page.tsx:48–90`. Add an incremental event reader using the returned `next.receivedAt` and `next.id` as `afterReceivedAt` and `afterId`. Deduplicate, bound pages and back off on disconnect. Re-read authoritative state on reconnect, gaps and terminal transitions. Show roles, iteration, attempt ID, alias, quota waits and decision status. Preserve the source's truncation indicators.
4. Render only observed safe tool summaries and bounded diff evidence. Check the event schema first. If a source cannot supply evidence, show `unknown`. If needed, add a bounded server-side diff read tied to the execution's authorized lease, with typed client, gateway and controller tests. Cover staged, unstaged, untracked, binary and truncated cases. Disable external diff drivers, reject path escape and suppress secrets, control sequences and raw provider data. Never execute agent output or acceptance metadata.
5. Implement the proposed commands below. Use the same underlying operations in Workbench. Keep decision controls disabled while pending. Distinguish a coordinator wait from a separate tool or policy approval. Timeouts, disconnects and model output cannot grant permission.

| Proposed interaction | Required behavior |
| --- | --- |
| `/status` and `/diff` | Read the current execution and its authorized evidence. |
| `/approve` or `/deny` | Show the exact pending coordinator decision. Re-read state and call `resolveWait(runId, approve, key)` only after explicit choice. |
| `/cancel` | Call `cancelWorkbenchExecution(executionId, key)` and wait for observed state. Preserve Phase 1 interrupt and uncertain-turn review. |
| Ctrl+C, `/exit` or EOF during work | Detach, print the execution ID and reconnect command. Leave all active work and owned services intact. |
| `tenvyr resume <executionId>` | Reattach after checking repo identity. Never submit, replay or resume a provider thread to view a run. |

**Gate** — Prove a two-task ordered run, malicious or malformed proposals,
`CONTINUE → ACCEPT`, wait approval and denial, cancellation, retry, deadline,
two competing writers, reconnect without duplicate events, escape-sequence
handling and a preserved worktree. Demonstrate an actual edit with a trusted
write-capable fixture. Keep a live provider run separate and explicitly authorized.
A simulated tool event or a verifier answer alone cannot prove a file changed.

## 2D · Follow up without losing work

**Deliver** a second user message in the CLI and Workbench after a terminal
run. Label the source and destination. `/new` clears the association. A
message during active work must never silently start another execution.

1. Complete the existing gateway path `POST /api/workbench/commands/executions/:executionId/continue`. Update `GatewayRoutes.java` and its route checks, `ControlRoutes.java`, `WorkbenchCommandService.continueRun`, `HandoffService.continueRun`, client types and both UIs. Add the proposed optional `followUpGoal`. Preserve old behavior when omitted. Reject blank, non-string and oversized values. Normalize once before hashing and submission.
2. Keep the source bundle and its original goal immutable. Persist the new instruction as the destination execution's goal and pass the original bounded handoff as context. Bind the command fingerprint to source, config, goal intent and immutable evidence. On identical retry recover the original receipt before rebuilding mutable worktree state. A changed payload under the same key must conflict.
3. Handle existing `UQ_handoff_source_bundle` explicitly. Never return a prior child for a different goal or team. For an already transferred exclusive lease, return an actionable conflict pointing to the current child. Retain legacy deduplication when the goal is omitted. If supporting multiple distinct successors requires a new intent key, migrate the Java and TypeORM ledgers together, retain the original bundle hash, and test upgrade and rollback.
4. Recheck terminality, exact workspace and lease ownership under lock. Coordinate transfer with the release guard and any draining executor. Reuse the preserved path and create the authorized child lease atomically. Block an active, released, conflicting or cross-repo transfer. Never reset, clean, stash, merge or silently reuse a provider thread. Existing continuation rejects session consent.

**Gate** — Extend `backend/control-plane/src/test/java/io/tenvyr/control/RuntimeIntegrationCheck.java:62–77`.
Run a second prompt that reads and changes the first uncommitted edit. Prove
the original checkout stayed clean, the original evidence is unchanged and
only one child owns the worktree. Test concurrent identical retries, a lost
response, changed intent, old-client omission, transfer versus release,
cross-repo attach and `/new`.

## Final verification and handoff

At each slice record files, commands, pass/fail/skip, sanitized evidence,
remaining limits and the next unchecked item in `PHASE_2_REPORT.md` beside
this plan. Create it during implementation with the required frontmatter.
Use the [testing guide](../../../operations/testing-and-verification.md).
The implementer should run the following checks.

~~~sh
pnpm test:dev-ux
pnpm --filter @tenvyr/cli test
pnpm --dir frontend test
pnpm --dir frontend typecheck
pnpm backend:build && pnpm backend:test
pnpm verify:docs && pnpm verify:identity
git diff --check
~~~

The CLI test command becomes available in 2A. Run targeted lint and
`pnpm backend:integration` with the documented disposable infrastructure and
SDK prerequisites. Do not point integration tests at a user database. When
dependencies are missing, run the independent checks and name each skipped
gate. A missing live login never justifies using the operator's credentials.

1. Run cold and warm from a nested checkout containing spaces with no dashboard. Capture the selected team, IDs, wait decision, diff and follow-up lineage. Repeat with two terminals and a deliberately lost receipt.
2. Inspect `packages/cli` for direct database access, provider process launches, shell interpolation, automatic approvals, accidental secret storage and implicit fallback. Verify the existing form still starts and monitors an execution.
3. Update current docs, `docs/reference/implementation-status.json` and the roadmap with verified behavior only. Keep the plan active until the checks pass. Archive completed plans following repo conventions without moving the five-phase roadmap prematurely.
4. Rollback must allow the existing web form and previous command payloads to work while preserving active runs, receipts and worktrees. Keep Phase 3 tools, Phase 4 token optimization and Phase 5 desktop packaging outside this change.
