---
title: Phase 3 · Harness and tool calling
status: historical
completion: completed
superseded_by:
  - docs/architecture/workers/tenvyr-harness.md
  - docs/architecture/workbench.md
audience:
  - developer
  - operator
  - product
last_verified: 2026-12-29
sources:
  - contracts/schemas/agent-invocation.v1.schema.json
  - contracts/schemas/agent-result.v1.schema.json
  - backend/worker/src/main/java/io/tenvyr/worker/Worker.java
  - backend/control-plane/src/main/java/io/tenvyr/control/engine/ExecutionService.java
  - backend/control-plane/src/main/java/io/tenvyr/control/authority/PolicyDomain.java
  - backend/control-plane/src/main/java/io/tenvyr/control/authority/ApprovalService.java
  - backend/executor-host/src/main/java/io/tenvyr/executorhost/Main.java
---

# Phase 3 · Harness and tool calling

**Completed for local use.** See the [verification report](PHASE_3_REPORT.md)
for the tested scope, remaining release checks and limitations. This plan
records the work after [Phase 2](PHASE_2_REPORT.md) in the
[orchestrator roadmap](../../../plans/active/multi-agent-orchestrator/PLAN.md).
Use the [ledger](../../../reference/implementation-status.json) for current
capabilities.

A user should be able to choose a Tenvyr-managed model, ask it to inspect a
project, approve a specific change, review the resulting diff and stop further
work. The same installation must still run external agents independently.
Keep automatic subscription rotation, desktop packaging, memory and cache
optimization outside this phase.

## Authority and constraints

- Use the existing [HTTP v1 transport](../../../architecture/transports/http-agent-adapter-v1.md)
  with one explicitly mapped agent. Preserve bearer admission, invocation IDs,
  signed callbacks, event sequencing and the engine's terminal result inbox.
  Keep the worker off by default. No change to existing Codex threads or CLI flags.
- `ExecutionService` freezes the attempt and checks dispatch policy and optional
  budget. The invocation carries a deadline but no spend allowance. A dispatch
  approval alone grants no workspace action. Keep the first endpoint local until
  an authenticated per-turn allowance exists.
- A model can propose an action. Only the control plane can resolve the active
  attempt, role, account, frozen connection, policy, budget and lease. Derive
  those from persisted records. Ignore claims in prompts, metadata authored by
  a model and tool output. Prevent unknown actions even when no policy rule matches.
- Keep file bytes, partial responses, model reasoning, secrets and raw arguments
  out of progress, audit summaries and errors. Treat retrieved content as data.
  Authorized final output and artifacts follow normal pipeline retention.
- Context, results and usage retain [v1 semantics](../../../architecture/contracts/agent-protocol-v1.md).
  Keep absent measurements unknown. Split internal tool calls from observed
  external runtime activity. Never imply control over an opaque provider tool.

## 3A · Local loop and first tools · 4–6 days

| Order | Deliverable and ownership | Acceptance |
| --- | --- | --- |
| A1 | Add an opt-in `tenvyr-harness` entry point to `backend/worker`. Reuse `Worker.Agent`, `WorkerConfig` and `Cancellation`. Pin the model and numeric loopback endpoint at startup. | Route one ordinary pipeline step via `AGENT_TRANSPORT_CONFIG`. Reject model overrides and unexpected input. Existing agents start unchanged. |
| A2 | Implement one non-streaming Chat Completions subset and a scripted test peer. Send stable instructions, a sorted tool list, the goal and available names. Append each validated assistant call followed by a matching tool message. | Complete a direct answer and a multi-turn call. Refuse malformed replies, mixed outcomes, multiple calls, redirects, repeated IDs and unknown tools. |
| A3 | Provide `read_file` and literal `search` over a bounded map of input strings. Read a single exact key or return matching names. Disable either tool at startup. No host path resolution. | Reject traversal, unlisted names, extra arguments and disabled tools. A file containing a forged command cannot enable a tool or change the model. |
| A4 | Enforce serial calls, turn, UTF-8 byte and wall-clock ceilings. Abort in-flight HTTP on cancellation or deadline. Report bounded progress and provider usage totals only for counters present on every turn. | Script slow headers and body, oversized Unicode, missing usage and a duplicate submission. Confirm one terminal delivery owner, zero further calls after stop and no raw output in progress. |
| A5 | Register checks in `scripts/backend-checks.sh`, document a local launch and exercise a real Java control plane and disposable PostgreSQL with a scripted HTTP model. | One signed result in `result_inbox`, measured usage survives, a denied tool fails closed. No model account or paid traffic required. |

**Boundary.** Invocation deduplication lives in the worker process. Tool IDs
in 3A are scoped to one loop. A restart can repeat inference. Support only
pure operations on supplied data until 3B. An HTTP agent does not automatically
receive the native executor's interrupt channel.

**Local evidence, 2026-12-24.** The [harness guide](../../../architecture/workers/tenvyr-harness.md)
describes the supported subset. A scripted loopback model produced a signed
read result across two turns with 20 input, six output and four cached input
tokens. A second execution rejected a patch request. Each left exactly one
applied PostgreSQL inbox entry. A separate launcher smoke returned the same
202 receipt for an in-flight replay and 409 for changed data, with one tool
progress event and one signed result. These measurements use fixture values.
No live model, subscription or user checkout was involved.

## 3B · Leased workspace and durable actions · 4–6 days

1. **Establish the boundary.** Add an authenticated internal tool request
   with attempt identity, call ID, schema revision, tool and typed arguments.
   Load the frozen invocation, execution state, role, connection and current
   lease server-side. Bind the worker credential to its agent and attempt.
   Reject stale leases, expired attempts and cross-run replay. Enforce the
   intersection of registered capabilities, role and policy before each tool.
2. **Record and reconcile.** Add a forward migration and uniqueness on
   (attempt, call ID). Hash canonical validated arguments together with tool
   revision, effective role, workspace lease/revision, policy and input digest.
   Persist the decision and action hash before dispatching any effect. Same ID
   and hash returns the stored result or pending state. Conflicting reuse fails.
   Claim execution once with a transaction. On crash after claim, reconcile by
   checked pre/post state or require human review. Never retry an uncertain write.
3. **Read safely.** Extend the supervised executor boundary, reusing
   `WorkspaceExecutionService` and the host's lease checks. Allow only relative
   paths opened beneath the lease with descriptor-relative no-follow semantics.
   Exclude secrets, control directories, devices, links and oversized or binary
   files. Add bounded literal search and diff with deterministic order, line
   ranges, truncation markers and artifact references. Validate again on open.
4. **Prepare changes.** Validate patch size, target list and expected file
   hashes. Present a preview. Serialize shared writes and recheck the lease,
   deny path changes and detect dirty baselines. Run only fixed test and command
   profiles through the Go launcher with isolated cwd, cleared environment,
   timeout, output cap, process group cleanup and explicit network policy.
   Keep all effects disabled until the 3C authorization gate passes.
5. **Check.** Exercise symlink swaps, absolute paths, forged roles, overlapping
   writers, duplicate delivery during execution, restart at each claim boundary,
   edited files after preview and interrupted tests that spawn grandchildren.

**Local evidence, 2026-12-24.** A [leased harness](../../../architecture/workers/tenvyr-harness.md)
ran in a temporary Git worktree through the real coordinator, PostgreSQL
and a scripted loopback model. It read and searched text, compared the
checkout to the pinned Git blob, and previewed a one-file replacement.
The final callback produced four artifact references. A preserved lease,
an invalid grant, a conflicting ID, a stale file hash, a competing writer
and an explicit policy denial all blocked access or execution. A simulated
interrupted claim returned pending and then became uncertain on restart.
A completed call replayed the original text after the file changed.

The Go reader passed link-swap and special-file tests on Linux. The
existing executor process tests cover group cleanup including grandchildren.
The only Git commands the harness can request indirectly inspect pinned
objects. No arbitrary argv, test execution or file writes are enabled.
Wire effectful profiles to the approval gate in 3C and repeat interruption
and reconciliation tests before enabling them.

## 3C · Policy, Attention, budgets and delegation · 4–7 days

1. Extend `PolicyDomain` and `ApprovalService` for `executor_action`. Require
   explicit authorization for the exact tool, arguments, actor and lease.
   Store allow, deny or pending with reason and expiry. Wait without holding
   a DB lock or a model request. Bind approval to the stored digest and
   revalidate policy, deadline, cancellation and revision in the claim transaction.
2. Surface pending actions through `AttentionService`, Workbench and CLI.
   Show actor, role, paths, bounded diff or command profile, budget and expiry.
   Approve or deny idempotently. On reconnect restore the pending decision.
   Denial, expiry or cancellation must leave the checkout unchanged.
3. Reuse `BudgetLedgerService` for authenticated token, currency and time
   reservations. Check remaining allowance before each turn and delegation,
   cap model output, settle once with measured usage and release unused
   reservations on every terminal path. Define handling for unreported usage
   before enabling paid endpoints. Propagate execution cancellation to active
   requests and supervised processes. Verify late results cannot resume work.
4. Delegate via `RuntimeCoordinationService` and `DelegationService`. Restrict
   depth, worker count, model, connection and remaining budget. Intersect child
   rights with parent permissions. Share only approved summaries and artifact
   IDs. Keep shared writes serialized and make child cancellation recursive.
5. Run end-to-end allow, deny, expiry, changed arguments, invalidated lease,
   exhausted budget, lost receipt, retry and child escalation scenarios.
   Enable patch and command profiles individually only after their gates pass.

## 3D · Trusted MCP and release · 3–6 days

1. Pin one operator-configured stdio executable, argv, environment allowlist,
   protocol version and server identity. Use supervised process cleanup and
   bounded framing. Refuse arbitrary server installation or network discovery.
2. Validate the tool catalogue against a supported schema subset. Freeze the
   digest of each definition and reject name collisions. Namespace tools and
   filter by role. Revoke affected grants on drift, reconnect or replacement.
3. Route calls through the same validation, ledger, approval, budget and
   cancellation checks. Bound and label untrusted text, reject unsolicited
   access to other resources and quarantine uncertain effects on disconnect.
4. Verify malicious tool content, changed schemas, denial, timeouts and
   disconnect before and after an effect. Run the same task with the worker
   disabled and an external runtime. Confirm independent tool kill switches.
5. Publish redacted evidence under the plan, update current docs and ledger,
   run the checks below and archive the completed phase with a linked report.

## Verification and rollback

| Gate | Evidence required |
| --- | --- |
| Each slice | `pnpm backend:build`, `pnpm backend:test`, relevant real loopback checks, `pnpm verify:docs`, `pnpm verify:identity`, `git diff --check`. |
| Workspace and effects | Disposable PostgreSQL and temporary checkout. Check audit rows, byte-for-byte file state, lease transfer and zero duplicate effects across restart. Run `go test ./...` in the native launcher. |
| Operator flow | CLI tests, frontend typecheck and tests, browser approve/deny/reconnect journey. Include role, connection revision, tool, decision and artifact IDs in redacted evidence. |
| Release | Run `pnpm backend:integration` with isolated Kafka and PostgreSQL, plus the MCP failure matrix. Record remaining gaps and any optional live-provider smoke separately. |

Disable a tool before draining its outstanding actions. Disable new harness
dispatches, cancel or reconcile pending actions, then stop the worker and
remove its HTTP mapping and pipeline selection together. An unmapped agent
defaults to Kafka. Keep audit history and existing external connections intact.
