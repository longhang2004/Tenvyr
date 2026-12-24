---
title: Phase 2 verification report for the terminal and Workbench
status: historical
completion: completed
superseded_by:
  - docs/operations/tenvyr-cli.md
  - docs/architecture/workbench.md
audience:
  - developer
  - operator
last_verified: 2026-12-23
sources:
  - docs/archive/plans/multi-agent-orchestrator/PHASE_2.md
  - packages/cli/src/main.mjs
  - packages/cli/test/main.test.mjs
  - packages/cli/test/stack.test.mjs
  - packages/cli/test/session.test.mjs
  - scripts/dev.mjs
  - scripts/self-hosted/recovery.test.mjs
  - backend/control-plane/src/test/java/io/tenvyr/control/ControlKafkaIntegrationCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/WorkerSdkIntegrationCheck.java
  - backend/agents/src/test/java/io/tenvyr/agents/AgentIntegrationCheck.java
  - frontend/src/app/runs/new/page.tsx
  - frontend/src/app/runs/[executionId]/page.tsx
  - frontend/src/app/runs/[executionId]/RunTimeline.tsx
  - frontend/src/app/globals.css
  - frontend/src/lib/tenvyr-api/client.test.mjs
  - backend/control-plane/src/test/java/io/tenvyr/control/RuntimeIntegrationCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/engine/EngineIntegrationCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/NativeRuntimeIntegrationCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/CodexAccountsIntegrationCheck.java
---

# Phase 2 verification report

[Run the CLI](../../../operations/tenvyr-cli.md) · [Acceptance plan](PHASE_2.md) · [Roadmap](../../../plans/active/multi-agent-orchestrator/PLAN.md)

**Phase 2 passed local acceptance on WSL2.** The Docker cold start,
backend integration suite and Chromium Workbench checks used a local
provider fixture without a subscription.
The starting tree on `main` at `fa33bab` included uncommitted Phase 1 code
and partial Phase 2 changes. Reproducing these checks requires the complete
tree, including the new migrations, Java classes and CLI package.

## What changed

| Slice | Implementation and evidence |
| --- | --- |
| 2A | `packages/cli/src/{repo,stack}.mjs` resolves a separate installation and target, checks three services, validates Compose ownership and serializes startup. The linked executable ran from a nested path with spaces. Two simultaneous launches produced one build and three service processes with Docker Desktop. |
| 2B | `team.mjs`, `record.mjs`, `client.mjs` and `WorkbenchCommandService` bind requests to the reviewed team. Tests drop the start response, restart, recover from history after readiness changes and distinguish an intentional new run with the same goal. The parity suite imports the actual TypeScript client. |
| 2C | `RuntimeCoordinationService`, `ExecutionService`, `DispatchOutboxService` and the local host coordinate claims and process lifetime. The CLI and Workbench use the same wait, cancel, projection and diff surfaces. Tests exercise competing writers, restart, cancellation, a stale wait, approval, denial, and two events in one millisecond. |
| 2D | `HandoffService` and `WorkspaceExecutionService` preserve the original bundle and transfer the path under lock. Tests cover omission, invalid goals, conflicting teams, concurrent retries, lost receipts after transfer, a busy or removed lease, two edits and a clean source. The parent loses access to the child's live diff. |

## Evidence

On Ubuntu under WSL2 the local checks used Node 24.22.0, pnpm 9.0.0,
OpenJDK 17.0.20.1, Go 1.23.12 and a temporary PostgreSQL 14.25 cluster bound
to loopback. Each database run used a fresh test database and temporary
operator directories. Logs and authentication material are excluded.

1. `pnpm test:dev-ux` passed 25 tests. `pnpm --filter @tenvyr/cli test`
   passed 87 tests with no skips. Local offline npm linking was checked in
   a temporary prefix.
2. `pnpm --dir frontend test` passed 54 tests. The frontend TypeScript check
   and targeted ESLint covered the run pages and API client.
3. `TENVYR_MAVEN_OFFLINE=true pnpm backend:build` and `pnpm backend:test`
   passed. Eleven Java check programs ran. The loopback gateway and
   executor integration programs exercise 51 forwarded routes and native
   process handling. The WebSocket test now responds to interleaved
   Engine.IO heartbeats. Three consecutive gateway runs passed after the fix.
   Documentation, product identity and Git whitespace checks also passed.
4. PostgreSQL checks passed for engine claims (48), runtime coordination (81),
   control-plane HTTP and restart (77), native execution (23) and managed
   accounts (103). The read-model comparison
   validates the new fields against the actual rows alongside the previous
   capsule and projection contract. A two-round CONTINUE → ACCEPT check
   proved the second planner received the previous decision and remaining
   worker count. Both rounds enforced task dependencies. An expired human
   wait terminated without approval.
5. A separate warm-stack smoke test used the real terminal executable, Java
   gateway, control plane, executor and Go launcher. One local generic CLI
   connection covered three isolated roles. Each iteration dispatched two
   ordered tasks. The first worker appended a line and the second checked
   it. The operator detached, reattached, inspected the untracked file and
   approved a coordinator wait. A second message created a child. The same
   path ended with four verified lines across both runs and the original
   checkout had empty Git status.

## Docker Desktop and SDK verification

The second pass used Docker Engine 29.9.3 and Compose 5.7.0 on Ubuntu
under WSL2. A temporary installation used separate container names, network,
volume, application ports and PostgreSQL port. No frontend was running.

1. Two terminals started a fresh PostgreSQL 15, Kafka and ZooKeeper stack
   together. Each reached all three readiness endpoints. With no connection
   registered, both stopped at account selection with exit code 4. A separate
   start with the example configuration created only PostgreSQL in 24 seconds.
2. One local connection handled planner, worker and verifier roles. The
   operator detached and resumed the accepted run. A follow-up with a reused
   task ID was rejected in round two. With fresh task IDs, a child reached
   `WAITING_FOR_HUMAN`, advanced on `/approve` and finished `ACCEPTED`.
   The original checkout stayed clean and the same worktree held all edits.
3. Omitting `KAFKA_BROKERS` reproduced a consumer assignment timeout.
   The launcher now uses the Compose host listener. An explicit local
   `9092` override fails before Docker starts. After recreating containers
   with the existing PostgreSQL volume, two simultaneous `resume` commands
   saw the accepted child and its diff in 44 seconds. Both timings used
   cached images and Maven dependencies.
4. The integration runner passed 14 Kafka control-plane checks, 11 Kafka
   agent checks and 68 public SDK checks against PostgreSQL. The separate
   SDK suites passed 199 Node tests, 261 Python tests, 6 Java tests and
   2 C++ tests. The [backend guide](../../../development/java-backend.md)
   lists the prerequisites and test command.
5. `pnpm backend:integration` completed all 24 Java check programs plus the
   Node comparisons and Socket.IO client checks. All 17 self-hosted recovery
   tests passed, including concurrent promotions, crash reconciliation and
   rollback. The 42 self-hosted contract tests also passed. After teardown
   the original gateway and orchestrator `v0.1.0` image IDs were unchanged.

## Workbench browser verification

Playwright drove Chromium 159 against Next.js 15.5.18 in development and
production mode. A separate PostgreSQL 15 container, Java gateway, control
plane, executor and Go launcher served the actual requests. A generic CLI
fixture supplied the planner, writer and verifier. The browser used the
same gateway as the linked terminal client.

1. With no eligible connection the compact form blocked launch. With one
   available connection both the automatic and full forms launched runs.
   The full form used explicit planner, verifier and worker selections.
   The mobile sidebar had covered the entire viewport and two-column fields
   had overflowed. After the fix, the form fit at 320 and 390 CSS pixels.
   Chromium launched a full-form run and opened its diff at 390 pixels.
2. The CLI attached to the browser's waiting execution. Both clients saw
   the same untracked file. Dismissing the confirmation sent no wait
   command. Approving advanced the loop to round two. Denial and active
   worker cancellation ended in the expected failure and cancellation states.
3. Blocking a projection read disabled decisions until reconnection. The
   timeline resumed from its cursor and retained six distinct events.
   Dropping committed start and follow-up responses produced duplicate
   receipts for the same IDs on retry. `/new` cleared the goal.
4. A child verified both previous lines before appending a third. The
   source checkout stayed clean and the parent lost live diff access.
   An incompatible second prompt returned HTTP 201 with `success: false`.
   The client now shows the existing child's ID and the reason for rejection.
5. PostgreSQL recorded 13 executions across the checks. Ten were accepted,
   two were deliberately denied and one was cancelled. Three handoffs
   transferred ownership. No path had multiple remaining leases.

See the [browser check procedure](../../../operations/testing-and-verification.md#workbench-browser-check).

## Limits and recovery

- No live subscription was used. Codex App Server
  stays read-only. Changes are shown as Git metadata, without file contents.
  External workers cannot prove process drain after losing connectivity.
- To fall back, use the full New Run form, omit `followUpGoal` on legacy
  continuations and leave existing executions and preserved worktrees intact.
  Phase 2 adds no database migration. Keep Phase 1 migrations installed.
