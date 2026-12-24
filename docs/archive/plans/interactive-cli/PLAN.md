---
title: Interactive Tenvyr CLI and automatic team selection
status: historical
completion: superseded
superseded_by:
  - docs/operations/tenvyr-cli.md
  - docs/architecture/workbench.md
audience:
  - developer
  - product
last_verified: 2026-12-17
sources:
  - frontend/src/lib/tenvyr-api/client.ts
  - frontend/src/app/runs/new/page.tsx
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/RuntimeCoordinationService.java
  - backend/executor-host/src/main/java/io/tenvyr/executorhost/NativeOutput.java
---

# Interactive Tenvyr CLI

The [Phase 2 report](../multi-agent-orchestrator/PHASE_2_REPORT.md) records the delivered scope. See the [CLI guide](../../../operations/tenvyr-cli.md) for current behavior.

## User acceptance

After one local installation and runtime login, open a terminal in any trusted Git checkout or subdirectory. Run `tenvyr`, type a goal and press Enter. No browser, role form, second terminal or manual task breakdown is required. First use explains the repository boundary, runtime access and possible charges before enabling automatic execution. A subsequent launch with the stack stopped must also work.

Illustrative terminal transcript with one eligible connection

~~~text
$ tenvyr
orders-api  ·  isolated worktree  ·  Codex (only ready runtime)
> Fix duplicate order creation and add a regression test.
Planning  ·  Codex
Worker 1  ·  Reproduce the duplicate order     done
Worker 2  ·  Fix retry handling                done
Verifier  ·  Accepted                         1 iteration
Changes   ·  <worktree path>                  <execution ID>
Tests     ·  <reported evidence or unknown>
> Also cover simultaneous requests.
~~~

The CLI owns terminal input, selection defaults and display. The Java control plane owns authorization, limits, state, workspace leases and dispatch. A subagent is a worker attempt executed through the existing host. Multiple attempts can use one runtime and may run sequentially. No new scheduler, provider SDK, automatic merge or native nested-agent requirement.

## Phase 0 — Discovery and first proof (1–2 days)

Static discovery complete. Before building the UI, read these contracts again at the implementation commit and prove the smallest real run.

| Existing source | Allowed reuse and limits |
|---|---|
| `frontend/src/lib/tenvyr-api/client.ts:32–67,122–245,444–540` | TenvyrApiClient, loopback gateway, onboarding, connection tests, templates, start, execution projection, waits, cancel, continue and capsule. Check command outcomes as well as HTTP status. |
| `frontend/src/lib/tenvyr-api/types.ts:361–390` and `frontend/src/app/runs/new/page.tsx:120–145,207–256` | StartTeamRunRequest, template bounds, role targets, allowed workers and executors, idempotency key. |
| Java control plane under `backend/control-plane/src/main/java/io/tenvyr/control/runtime/` | WorkbenchCommandService.startTeamRun checks the 4096-character goal bound and rejects dirty sources in worktree mode. RuntimeCoordinationService.java:21–33 and Coordination.parseBatch/parseDecision define the loop. |
| `backend/executor-host/src/main/java/io/tenvyr/executorhost/NativeOutput.java:13–28` and `Main.java:33` | Check structuredResult, native output parsing and profile queue limits. Successful process exit alone proves no valid decision. |
| `backend/control-plane/src/test/java/io/tenvyr/control/RuntimeIntegrationCheck.java:36–55` | Copy the HTTP fixture for deterministic proposals, ACCEPT and WAIT. It does not prove native CLI behavior. |

Use a disposable clean repository and one explicitly enabled local runtime. Trace goal → native planner input → valid batch → actual file edit → verifier decision. Capture sanitized execution and attempt IDs. Check whether allowed targets, task schema, remaining limits and prior verifier feedback actually reach the planner. Record missing fields and repair in phase 3 before claiming autonomy. Keep this probe opt-in because it can incur charges.

## Phase 1 — Install and start from a checkout (2–3 days)

- Add a Node CLI under `packages/cli` using the existing pnpm workspace, package bin named `tenvyr`, readline and fetch. Provide a tested local install/link command. First target Ubuntu/WSL2 with Git and executor in the same filesystem namespace.
- Follow `scripts/dev.mjs:292–369` and `docs/development/java-backend.md`. Reuse the Java launcher and infrastructure setup from the installed Tenvyr location. Keep the caller's working directory separate. Probe gateway, control plane and host first. If down, start only missing owned services after setup consent, wait with a finite timeout and show actionable dependency errors. Avoid starting the frontend, watch mode or a duplicate stack. Keep active runs alive on terminal exit.
- Resolve Git root from cwd, show branch and trust boundary, match a registered workspace or use workspace.path. Explicitly request git-worktree. For dirty trees stop and explain clean checkout or explicit shared opt-in. Never stash, widen host roots or silently switch to shared. Treat non-Git directories as unsupported in MVP.

Verify from a nested directory with spaces, a cold stack, a warm stack, two terminals, a port conflict, a dirty tree and a denied path. Confirm no code from the target checkout is used to start Tenvyr.

## Phase 2 — Select the team without a form (2–3 days)

- Reuse the Node-compatible Workbench client and guards from phase 0. Share only the required client code through the build if needed. Compare payloads with `frontend/src/lib/tenvyr-api/client.test.mjs`. Keep credentials in the runtime.
- Follow `docs/operations/supervised-coding-team.md` and `client.ts:127–203,340–386`. Discover connections, probe known local runtimes on first use, obtain consent before onboarding and validate readiness. Exclude revoked, unreachable, unauthorized and incompatible targets. Require structured role support for planner/verifier. Use runtime-default model unless an approved tested target is configured.
- Proposed deterministic order per role — explicit session choice, saved user preference, then eligible connections sorted by stable ID. Give the planner the eligible worker set within the approved scope. One connection can fill all roles if verified. When none qualify, show the failed readiness step and retry after login. Never change provider mid-run silently. Display selection and reason before dispatch. No unverified cost or quality ranking.
- Copy Software Engineering template bounds and role configuration from the New Run page. Validate the goal before sending. Generate one key per submission and reuse on transport retry. Handle duplicate and rejected receipts without launching another execution.

Verify zero, one and multiple connections, shuffled input order, stale preferences, revoked targets, oversized prompts and a lost start response. Assert exactly one execution for one submitted goal.

## Phase 3 — Prove autonomous task execution (3–5 days)

- Trace `createPlannerStep` through host prompt construction. If missing, provide a bounded list of approved worker identifiers, remaining limits, dependency rules, prior decision summary and a valid example matching `Coordination.parseBatch`. Keep secrets and raw logs out. Validate every response server-side through `submitIterationBatch` and `consumeDecision`. Reject invented targets, cycles, invalid revisions and malformed output before dispatch.
- Ask for the smallest useful batch. One task is valid. Use existing dependencies for ordered work. All children share one run workspace. Enforce sequential writes at admission or scheduling when conflicts cannot be excluded. Start conservatively with serial workers if the engine lacks reliable write scopes. Never infer safe parallelism from worker count.
- Verify structured planner and verifier output per enabled runtime using NativeOutput and existing host checks. Ensure worker tasks receive the necessary goal context and authorized path. On CONTINUE pass bounded corrective feedback into the next iteration. Stop at existing limits. Do not execute acceptance metadata in the CLI.

Verify one trivial task and a two-task fixture with distinct worker attempts, dependency order, real edits in the worktree and an unchanged source tree. Exercise CONTINUE → ACCEPT, invalid JSON, unauthorized selection, worker failure and deadline exhaustion. Require an opt-in real runtime pass before advertising support for that runtime.

## Phase 4 — Supervise, recover and inspect results (2–3 days)

- Use `client.ts:444–540` and `docs/architecture/attention.md`. Poll getWorkbenchExecution with bounded backoff. Show iteration, task status, runtime, pending decision and summary only when observed. Use getAttention and resolveWait with the correct run ID. Require explicit approve/deny. Never approve on timeout.
- Provide proposed commands `/status`, `/cancel`, `/exit` and `tenvyr resume <executionId>`. Ctrl+C during a run detaches with a resume instruction. Explicit cancellation uses cancelWorkbenchExecution. On reconnect read server state first. Show preserved worktree path, evidence, changed files when available and safe inspection instructions. Report unknown test status if no evidence exists.

Verify WAIT approval and denial, cancellation, disconnect during work, restart and reattach without redispatch, and preserved uncommitted changes. Check terminal output for secret leakage and escape-sequence injection.

**MVP exit** — phases 0–4 deliver one autonomous goal per run. Keep the prompt open for a fresh goal and clearly label its context. Do not imply follow-up memory yet.

## Phase 5 — Conversational follow-ups (2–4 days)

Read `client.ts:510–534` and `docs/architecture/handoff.md`. Existing continueWorkbenchExecution accepts config and idempotencyKey only. Resume observes an execution. Continue creates another execution. Neither currently supplies a new user instruction through that client.

Design a backward-compatible optional follow-up goal across gateway, command validation, idempotency hash, persisted execution input and client. Preserve bounded handoff provenance and old behavior when omitted. Verify separately that the next execution sees prior edits. If existing lease rules cannot safely reuse the preserved worktree, add an explicit server-authorized transfer after the prior run terminates or block with a clear explanation. Never drop uncommitted changes or allow two writers. Provide `/new` to clear the association.

Verify a second prompt changes the first run's output, an old client still works, repeated submission creates one child, and a different repo cannot inherit context. Persist only minimal session references, never runtime credentials.

## Phase 6 — Release verification (1–2 days)

1. Add CLI checks with node:test and run them alongside the frontend client tests, Java coordination integration checks and executor host checks per `docs/development/java-backend.md`. Keep paid smoke tests separate from offline CI.
2. From a clean install run the transcript twice, cold then warm, with no dashboard. Require visible worker attempt IDs, isolated diff, verifier outcome, approval recovery and follow-up evidence. Record runtime versions and unsupported combinations.
3. Review CLI sources for direct runtime spawning, arbitrary shell interpolation, direct database access, implicit shared mode and automatic approval. Reconcile request types against gateway and Java handlers.
4. In each implementation change update current docs and `docs/reference/implementation-status.json`. Run `pnpm verify:docs` and `pnpm verify:identity`. Document setup, trust, costs, recovery and known limits. Archive this plan when complete.

Estimated effort for one developer is 10–16 working days through phase 4 and 13–22 days including follow-ups and release checks. Re-estimate after the native runtime proof, especially if host packaging or workspace transfer requires engine changes.
