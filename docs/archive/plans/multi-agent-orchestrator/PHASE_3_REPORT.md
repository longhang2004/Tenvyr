---
title: Phase 3 verification report for the local harness
status: historical
completion: completed
superseded_by:
  - docs/architecture/workers/tenvyr-harness.md
  - docs/architecture/workbench.md
  - docs/operations/tenvyr-cli.md
audience:
  - developer
  - operator
last_verified: 2026-12-29
sources:
  - docs/archive/plans/multi-agent-orchestrator/PHASE_3.md
  - backend/control-plane/src/test/java/io/tenvyr/control/HarnessIntegrationCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/HarnessWorkspaceIntegrationCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/runtime/HarnessMcpCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/NativeRuntimeIntegrationCheck.java
  - backend/executor-host/native/workspace_linux_test.go
  - backend/worker/src/test/java/io/tenvyr/worker/HarnessCheck.java
  - backend/operations/src/test/java/io/tenvyr/operations/OperationsIntegrationCheck.java
  - packages/cli/test/session.test.mjs
  - frontend/src/lib/tenvyr-api/client.test.mjs
  - scripts/backend-checks.sh
---

# Phase 3 verification report

The [local harness](../../../architecture/workers/tenvyr-harness.md) used a scripted
loopback model, a temporary Git repository, a real PostgreSQL database and signed
worker callbacks. All workspace tools default to disabled. A workspace dispatch
alone granted no permission to change a file.

## Operator evidence

In the leased runs the actor was `tenvyr-harness`, role `worker`, executor
`agent:tenvyr-harness`. The decision maker was `local-operator`. This path
pins the HTTP descriptor and has no native connection revision. The separate
native run used `conn:worker` revision 1. Both ran the same inspection goal.
The native planner, worker and verifier completed with the harness disabled
and created no harness calls.

The identifiers below are redacted labels for the tool-call UUIDs. A completed
call uses its own ID in `urn:tenvyr:harness-tool:<id>`. The run with four
successful read, search, diff and preview calls published four artifact records.
This report omits source, prompts, grants, operator keys and local paths.

| Tool or request | Decision and evidence | Artifact ID |
| --- | --- | --- |
| `read_file` | A duplicate after restart returned the saved bytes. A conflicting request failed. | `<read-id>` |
| `apply_patch` | Approve once changed the isolated file to the exact preview. Repeating the command returned the original receipt. | `<patch-id>` |
| `apply_patch` | Denial, expiry, cancellation, a changed file or a new Git commit prevented replacement. The concurrent edit survived. | None |
| `check_patch` | The approved built-in trailing whitespace check completed without writing. | `<check-id>` |
| `delegate` | One approved summary reached a child with no tools. The signed result charged 17 tokens. Exhausted worker slots prevented child creation. | `<child-id>` |
| `mcp_lookup` | The approved peer returned untrusted text. A denied request produced no result. A disconnect after sending the request left the claim uncertain. | `<lookup-id>` on success only |

After reconnecting in Chromium, the operator approved one run and denied
another. Both Next.js commands returned HTTP 201. The browser test forwarded
the Workbench API to a real loopback control plane. Gateway routing and
Socket.IO reconnect were tested separately. CLI tests checked selection
by exact digest and separation from coordinator approvals. The server
integration check exercised duplicate submission after a lost receipt.

## Boundaries and checks

- Policy, lease ownership, frozen input, tool selection and time limits are
  server-side checks. A busy writer and a stale lease both blocked access.
  The isolated patch requires a small, tracked, non-executable text target.
  The Go checks covered link swaps, hard links and repeated replacement.
- Token exhaustion stopped inference. Turn reservations closed on the tested
  terminal paths. Missing usage retains a conservative charge. Optional
  currency amounts are operator estimates. No paid provider or subscription
  was exercised.
- A pinned stdio executable exposed one closed lookup schema. The failure
  matrix covered identity and schema drift, duplicate names, unsolicited
  frames, oversized input, cancellation, timeout, binary replacement and
  disconnects on either side of tool dispatch. A follow-up leased run
  checked a five-second reservation, actual elapsed time and refusal of
  an approved lookup with less than five seconds available. The operator controls OS
  isolation and network access for that executable.
- `pnpm backend:build`, `pnpm backend:test`, the native Go suite, frontend
  typecheck, 55 frontend tests and 88 CLI tests passed. On this host the
  Java runner used a child subreaper to collect orphaned process fixtures.
  No process assertions were skipped. The review API passed 44 unit tests
  and the six PostgreSQL checks in `ReviewSchemaIT`. ESLint passed on the
  changed frontend files.
- `pnpm backend:integration` passed the checks through executor-host, including
  the 31 TypeORM and Java migration pairs, PostgreSQL, Kafka, the four public
  SDKs, the leased harness, MCP, 52 Gateway routes and real Socket.IO clients.
  The final Docker recovery step ran out of space while unpacking the Maven
  builder on this host's 7.9 GiB filesystem with the Docker VFS driver.

**All 17 Docker recovery tests passed separately.** A temporary staging directory used the
repository's unmodified recovery test, Compose file and Java maintenance
runner. To avoid the Maven builder layers, a temporary Dockerfile put the
locally packaged control plane, Gateway, launcher and a JDK 21 runtime in
one image layer. The stack used PostgreSQL 15 Alpine. No release Dockerfile
or Compose changes were committed. The recovery checks exercise backup,
promotion and crash recovery with harness tools disabled. The later heartbeat
and lookup budget changes were rebuilt and tested in the worker and leased
harness checks.

The stock multi-stage Docker build remains unverified here. Run the unmodified
`pnpm backend:integration` on a runner with enough Docker storage before a
release. There was no live-provider run or production deployment.

See the [phase plan](PHASE_3.md) for rollback order and the
[implementation ledger](../../../reference/implementation-status.json)
for the current limits.
