---
title: "Tenvyr Operator Workbench (M10)"
status: current
audience:
  - developer
  - operator
last_verified: 2027-01-01
sources:
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/EfficiencyMetrics.java
  - frontend/src/app/runs/[executionId]/UsageBreakdown.tsx
  - frontend/src/lib/tenvyr-api/efficiency.test.mjs
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/CodexAccounts.java
  - frontend/src/app/runtimes/CodexAccounts.tsx
  - services/orchestrator/src/services/workbench-projection.service.ts
  - services/orchestrator/src/services/workbench-command.service.ts
  - services/orchestrator/src/services/workbench-release-workspace.ts
  - services/orchestrator/src/workbench.controller.ts
  - services/gateway/src/app.controller.ts
  - frontend/src/lib/tenvyr-api/client.ts
  - frontend/src/app/runs/new/page.tsx
  - frontend/src/app/runs/[executionId]/RunTimeline.tsx
  - frontend/src/app/globals.css
  - services/orchestrator/src/services/runtime-connection.service.ts
---

# Operator Workbench (M10)

## Purpose

A single trusted operator's local control plane for M3–M9 authority:
connections, supervised team runs, live loop state, WAIT actions, and
inspection — without service calls or database knowledge. Loopback /
private trusted-operator only: the External Production Exposure Gate stays
OPEN, so the Workbench surface is internal and must display that
limitation.

## Codex accounts

Use **Runtimes → Codex accounts** to link each subscription by alias.
The Java control plane and gateway support three JSON POSTs under
`/workbench/codex/accounts` (add `/api` through the gateway).

| Operation | Request fields | Response fields |
| --- | --- | --- |
| `start` | `alias` | `connectionId`, `flowId`, `verificationUrl`, `userCode`, `expiresAt` |
| `cancel` | `connectionId`, `flowId` | `connectionId` |
| `refresh` | `connectionId` | `connectionId` |

Device authorization is transient. Keep the tab open while signing in.
The browser polls `GET /workbench/connections` for the public `codexAccount`
state. A successful login binds the connection to that account. Lost login
flows expire and can be restarted. Revocation disables the connection in
Tenvyr and leaves provider-side credentials under Codex control.

The execution projection includes `quotaPaused` for affected connections and
`attempts[].codexAccountAlias` for managed attempts. **Evidence & Attempts**
shows which alias was selected. See [quota behavior and isolation](./executors/native-integrations.md#managed-codex-accounts).

## Efficiency tab

Open a run and choose **Efficiency**. The usage table separates roles,
runtime providers and models. Check coverage before comparing groups.
For example, 1/2 cache reads means only one of two attempts reported a
count. A missing count leaves the total unknown, while a reported zero
counts toward coverage. Requested models remain labelled even when the
runtime omits its observed model.

API charges, sourced cost estimates and account-wide subscription quota
are separate. Quota percentages can include activity from other runs.
See [usage accounting](./executors/invocation-efficiency.md#workbench-usage-accounting)
for counter semantics and the [paired replay](./executors/invocation-efficiency.md#phase-4d-paired-replay)
for reproducible checks.

## Leased tool requests

In the Java stack, Attention links pending harness actions to the run detail.
The Next.js run page and the [CLI](../operations/tenvyr-cli.md) display up to
eight pending actions, including the digest, lease, agent, role, budget ceilings,
expiry and bounded preview. Replacement previews show deleted and added
lines with the starting line number. Expand **Exact preview and file hashes**
to check line endings and both digests. Previews can contain source lines.
Limit access to the trusted single operator. Approval of a coordinator wait
does not authorize a tool.

`POST /api/workbench/commands/decide-tool` takes `proposalId`, `actionHash`,
`approve` (boolean) and `idempotencyKey`. The receipt records the human
decision. The [worker](workers/tenvyr-harness.md#operator-decisions) must
still claim the action against current authority before executing it.

## Authoritative projection

Workbench read models are bounded projections assembled from current
services and PostgreSQL records — cache, Socket.IO, polling, browser
storage, and telemetry never decide authority. Every response carries
stable ids, a server timestamp, per-section bounds with truncation
metadata, and NO raw secrets, credential refs, unselected context, raw
logs, chain of thought, or artifact bytes.

## Implemented (slice 1 — read projections)

- `GET /workbench/connections` — connection cards: id, name, runtime kind,
  executor, tested version, status, reason code, last test time, bounded
  declared capabilities, revoked flag. Detection ≠ authentication;
  connection ≠ provider account.
- `GET /workbench/executions?page=N` — bounded execution summaries with
  coordination phase and current iteration number, pagination bounds and
  truncation flags.
- `GET /workbench/executions/:id` — the full projection: execution summary
  with bounded goal preview (truncation metadata), coordination run
  (phase, iteration, cumulative workers, hard limits, remaining deadline,
  budget account, wait reason), iterations (planner step, worker manifest
  with required flags and statuses, verifier step, consumed decision
  action + hash, outcome), bounded attempt summaries (never raw snapshots
  or results), approval counts, bounded artifact references, and declared
  bounds.
- Gateway proxies Workbench reads and commands under `api/workbench/*`, including `GET /api/workbench/attention` → orchestrator `GET /workbench/attention`. Command JSON stays unwrapped at the Gateway (the HTML Workbench page reads `outcome` at the top level); the Next.js client wraps a command envelope as `{ success, data }` so pages parse `res.data`.

## Implemented (slice 1 — read projections)

- `GET /workbench/connections` — connection cards: id, name, runtime kind,
  executor, tested version, status, reason code, last test time, bounded
  declared capabilities, revoked flag. Detection ≠ authentication;
  connection ≠ provider account.
- `GET /workbench/executions?page=N` — bounded execution summaries with
  coordination phase and current iteration number, pagination bounds and
  truncation flags.
- `GET /workbench/executions/:id` — the full projection: execution summary
  with bounded goal preview (truncation metadata), coordination run
  (phase, iteration, cumulative workers, hard limits, remaining deadline,
  budget account, wait reason), iterations (planner step, worker manifest
  with required flags and statuses, verifier step, consumed decision
  action + hash, outcome), bounded attempt summaries (never raw snapshots
  or results), approval counts, bounded artifact references, and declared
  bounds.
- Gateway proxies Workbench reads and commands under `api/workbench/*`, including `GET /api/workbench/attention` → orchestrator `GET /workbench/attention`. Command JSON stays unwrapped at the Gateway (the HTML Workbench page reads `outcome` at the top level); the Next.js client wraps a command envelope as `{ success, data }` so pages parse `res.data`.

## Implemented (slice 2 — command surface)

- `WorkbenchCommandService` + `WorkbenchCommandsController`
  (`/workbench/commands`): idempotent local operator commands through
  EXISTING authority services —
  `POST start-team-run` (pipeline + execution + coordination run +
  iteration 1 from a validated team template; the recovery tick drives the
  engine), `POST waits/:runId` (approve/deny through `resolveWait`),
  `POST executions/:id/cancel` (existing whole-execution authority),
  `POST executions/:id/replay` (Capsule replay → new execution + fresh
  run), `GET audit` (bounded trail).
- Exactly-once delivery: the audit row (`operator_actions`, migration
  `1722270016000-MilestoneTenOperatorActions`, UNIQUE (action,
  idempotencyKey)) is inserted FIRST — a concurrent duplicate blocks on
  the unique index and returns the stored outcome WITHOUT re-executing
  authority. Outcome is CAS-updated in the same transaction: a crash can
  never leave an executed command without evidence.
- Every command records durable audit evidence (actor, action, key,
  target, redacted payload, outcome). The UI never dispatches a Worker,
  applies a PlanPatch, advances an iteration, or marks completion
  directly.
- M10 closure hardening: Runtime Connection operations (create / revise /
  test / revoke) run through the SAME audited command layer — the
  operator-action evidence row and the authority mutation commit in ONE
  transaction (manager-aware service variants), a retry with the same
  idempotency key returns the stored outcome (never a second revision,
  never a second revocation), and the same key with a CONFLICTING payload
  is rejected (`IDEMPOTENCY_CONFLICT`). The Workbench page and the gateway
  proxies send idempotency keys on every connection mutation; no
  un-audited lower-level mutation path is reachable from the Workbench
  surface. Test-connection evidence is a bounded secret-free receipt;
  credentials never enter audit payloads.

## Implemented (slice 3 — Workbench shell)

- `GET /workbench` on the gateway serves a self-contained accessible page
  (no framework, no build step): connection cards, the launch form
  (goal + planner/verifier/workers + VISIBLE hard limits — max
  iterations, per-iteration workers, total workers, deadline, optional
  budget account), execution list with live phase/iteration, and an
  execution detail with the supervised team loop (phase, iteration N of
  max, workers with required/optional and statuses, verifier step,
  decision), WAIT approve/deny buttons, cancel, and replay-as-new.
- Bounded polling (3s) reconstructs the same view from server state;
  duplicate clicks are idempotent via the command idempotency keys;
  terminal state never regresses in the UI.
- Accessibility gate (the smallest recorded gate): labels for every
  input, semantic tables for workers/attempts (screen-reader
  equivalents), status shown as text — never color-only, `aria-live`
  region, `aria-labelledby` sections, keyboard-operable native buttons,
  viewport/zoom-safe layout, no remote scripts, no `eval`.
- The external-production limitation is displayed in the page itself.

## Implemented (slice 4 — inspection)

- Delegation counts in the execution projection (bounded, truncation
  flag; unavailable sections are never invented).
- `GET /workbench/executions/:id/capsule` — bounded Capsule summary
  (header counts, budget/policy/approvals/delegation/artifacts,
  coordination projection, evidence-completeness warnings).
- `POST /workbench/commands/compare` — bounded structural comparison of
  two executions (idempotent, audit-recorded); live captures report
  `unavailable` for outcome drift — no invented conclusion.
- Workbench page sections: artifact references (labeled references —
  never bytes), delegation, Capsule view, compare form, operator action
  audit trail — all bounded and truncated with explicit notes.

## Implemented (slice 5 — Canonical Next.js Operator Workbench)

- Canonical Operator Workbench UI hosted via Next.js on port 4000:
  - `/monitoring` shows [operational health and alerts](../operations/monitoring.md) from the Java control plane through `GET /api/workbench/monitoring`.
  - `/dashboard`: System readiness, runtime connection summary, active/recent runs, pending approvals attention, New Team Run CTA.
  - `/runtimes`: Two tabs — **Agent Runtimes** (guided onboarding for Codex, Claude Code, OpenCode: CLI auth guidance, runtime-owned provider rows, connection testing, revision, revocation) and **Advanced Catalogs** (P2).
  - `/workspaces`: Workspace repository management, frozen snapshot views, execution isolation (shared | git-worktree), preserved execution workspaces.
  - `/runs/new`: Progressive team run wizard (Goal -> Workspace -> Team selection with template defaults -> Guardrails -> Acceptance evidence -> Client-side UUID idempotency launch).
  - `/runs/[executionId]`: Supervised loop visibility (phase pipeline, iteration history, planner proposal cards, worker manifests, verifier decision outcome/reason/recommendation, WAITING_FOR_HUMAN approval/denial banner, Capsule drawer/tab, replay/cancel actions).
  - `/runs`: All executions table with filter and pagination.
  - `/approvals`: Dedicated human approval queue with one-click decision resolution.
  - `/advanced/pipelines`: Migrated legacy pipeline YAML registration, execution triggering with reliable local default payload, DAG visualizer.
  - `/advanced/audit`: Operator action audit log and execution comparison.
  - `/workbench`: Canonical route parity redirecting to `/dashboard`.
- Strongly-typed API client in `frontend/src/lib/tenvyr-api/` with typed DTOs, normalized error handling, and unit test coverage.
- Bounded planner proposal, decision reason, and recommendation projection fields in `WorkbenchExecutionProjectionV1`.
- Gateway proxying and Next.js route rewrites for seamless local and production operations.

## Implemented (P2 — runtime-owned provider connections + auth UX)

- `/runtimes` is now two tabs:
  - **Agent Runtimes** — guided runtime cards per CLI (Codex, Claude Code,
    OpenCode): Installed / Version / Authentication / Connection status /
    Default Model, with **Test Runtime**, **Models**, and **Manage** actions.
    Cards expand into runtime-owned **Provider Connections**:
    - **OpenCode** — first-class provider management: one row per provider
      (provider id, Connected / Not connected, **Models** and **Test** per
      connected provider). A not-connected provider offers **[Connect]**,
      which copies the OFFICIAL `opencode auth login --provider <id>`
      command with **Copy Command** / **Check Again** — Tenvyr never
      collects provider credentials, never executes the command itself,
      and only re-probes after the operator reports they ran it.
    - **Codex / Claude Code** — a single implied provider (OpenAI /
      Anthropic) whose auth status comes from the runtime onboarding
      probe.
  - **Advanced Catalogs** (renamed from Model Sources) — generic
    OpenAI-compatible endpoints only; an existing 9Router instance is just
    such an endpoint, not a Tenvyr product concept.
- New audited Workbench command actions — `model-source-create/update/
delete/test/refresh` — idempotent and audit-recorded exactly like the M10
  connection commands (create / revise / test / revoke): one transaction for
  the evidence row + authority mutation, same idempotency-key replay and
  `IDEMPOTENCY_CONFLICT` handling. Catalogs are bounded on-demand
  projections and are never persisted. These commands run through the
  runCommand EntityManager (M10 atomicity invariant restored), and
  `WorkbenchCommandService` received the real `ModelSourceService`
  dependency — the P2 DI crash is fixed.
- Connection-test contract: the test receipt is nested under
  `data.result.receipt`; the frontend parses it with typed guards and never
  fabricates readiness — a malformed or missing receipt renders
  `Unknown / malformed response`, never `READY`. All workbench command
  envelopes are parsed with `parseWorkbenchCommandResult`
  (executed / duplicate / rejected / malformed) — never optimistic
  defaults.

## Phase 2 · terminal client parity

**Automatic team** provides a compact goal composer with a registered
worktree and a proposed team. **Full New Run form** retains explicit model,
workspace and session choices. The run page shows attempts, quota waits,
decisions, bounded event history and a manual changes view. A terminal
run accepts a same-team follow-up. `/new` returns to a fresh run.

At widths up to 768 px the navigation scrolls horizontally above the
content. The full form stacks role selectors and evidence fields when
space is limited. A disconnect disables coordinator decisions until the
browser reloads the execution.

The gateway can return a failed Workbench response with HTTP 200 or 201.
The client checks `success: false` before interpreting a projection or
command receipt. A conflicting follow-up shows the existing child ID.
Open that run to continue editing the transferred worktree.

The browser and [CLI](../operations/tenvyr-cli.md) use the gateway paths
`POST /api/workbench/commands/executions/:executionId/continue` and
`GET /api/workbench/executions/:executionId/diff`. The execution projection
adds the attempt ID, original team config and optional source execution ID.
Event pages retain PostgreSQL timestamp precision. Clients advance by
`afterReceivedAt` and `afterId`, suppress duplicates and refresh authoritative
state on reconnect. Tool summaries remain unknown without trusted evidence.
The CLI parity tests import the frontend guards and client directly.
