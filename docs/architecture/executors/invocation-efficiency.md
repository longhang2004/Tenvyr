---
title: "Invocation Efficiency and Context Projection Baseline"
status: current
audience:
  - developer
  - operator
last_verified: 2026-12-30
sources:
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/EfficiencyMetrics.java
  - backend/control-plane/src/test/java/io/tenvyr/control/EfficiencyProjectionCheck.java
  - frontend/src/app/runs/[executionId]/UsageBreakdown.tsx
  - frontend/src/lib/tenvyr-api/efficiency.test.mjs
  - docs/reference/efficiency-paired-v1.json
  - scripts/backend-capsule-oracle.mjs
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/HarnessMemory.java
  - backend/control-plane/src/test/java/io/tenvyr/control/HarnessMemoryCheck.java
  - backend/worker/src/main/java/io/tenvyr/worker/WorkspaceTools.java
  - docs/reference/efficiency-context-replay-v1.json
  - backend/control-plane/src/main/java/io/tenvyr/control/authority/ContextDomain.java
  - backend/control-plane/src/main/java/io/tenvyr/control/engine/ResultInboxService.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/WorkbenchProjectionService.java
  - backend/worker/src/main/java/io/tenvyr/worker/Harness.java
  - backend/control-plane/src/test/java/io/tenvyr/control/EfficiencyBaselineCheck.java
  - backend/control-plane/src/test/java/io/tenvyr/control/HarnessWorkspaceIntegrationCheck.java
  - scripts/backend-checks.sh
  - docs/reference/efficiency-baseline-v1.json
  - docs/reference/efficiency-prefix-replay-v1.json
  - backend/worker/src/test/java/io/tenvyr/worker/HarnessCheck.java
  - backend/worker/src/main/java/io/tenvyr/worker/LocalChatModel.java
  - backend/platform/src/main/java/io/tenvyr/platform/WorkspaceToolSchema.java
  - backend/executor-host/src/main/java/io/tenvyr/executorhost/CodexSession.java
  - services/orchestrator/src/domain/context-bundle.ts
  - services/orchestrator/src/executors/context-projection-cache.ts
  - services/orchestrator/src/services/execution.service.ts
  - services/orchestrator/src/services/execution-claim.ts
  - services/orchestrator/src/services/result-inbox.service.ts
  - services/orchestrator/src/services/workbench-projection.service.ts
  - contracts/schemas/agent-result.v1.schema.json
---

# Invocation Efficiency and Context Projection Baseline

The P3 baseline makes every runtime invocation able to answer, from bounded
telemetry only (hashes, sizes, counts, ids, observed usage numbers):

```text
What exact bounded context bundle did this agent receive?
Was this Tenvyr context projection rebuilt or reused?
How large was it?
Which runtime/model executed it?
Was the runtime session fresh/reused/resumed?
Did the runtime/provider report any cache/token usage?
How long did execution take?
```

## Phase 4A workload

The [redacted sample](../../reference/efficiency-baseline-v1.json) covers three
accepted tasks, nine applied attempts and seven model requests. The peer uses
scripted usage reports. Request sizes, signed callbacks, approval decisions,
Git changes and attempt durations come from the running system. These token
figures exercise accounting only. They cannot establish provider savings.

Run on Linux with Git, Java 17+, Maven, Go 1.23+, pnpm and a disposable
PostgreSQL database whose name includes `test`, `scratch` or `disposable`.
Set `TEST_DATABASE_URL` as in the [backend guide](../../development/java-backend.md#real-acceptance-checks).
The command creates and drops its own schema and uses loopback HTTP.

```sh
pnpm backend:build
pnpm --silent backend:baseline > baseline.json
```

All scenarios use the same pinned fixture commit, provider, model and
connection revision in the report header. The revision hashes the HTTP
profile with its ephemeral port set to zero, model ID and enabled tools.
This agent uses a local HTTP profile without a saved provider account.
Every task must reach `ACCEPTED` and pass its evidence check.

| Scenario | Required evidence |
| --- | --- |
| REPEAT | Two distinct tool calls return the pinned line. |
| EDIT | The requested patch has no effect before approval. The worktree contains the exact reviewed edit and the source stays unchanged. |
| HANDOFF | The verifier receives the successful worker's line count through the bounded iteration context. |

The report counts a single applied result per invocation. It excludes
unapplied attempts and counts duplicate rows separately. HTTP redeliveries
already deduplicated by the inbox do not produce another row. The planner
and verifier are deterministic callbacks with no model calls. Durations
cover 9/9 attempts from dispatch to result application, including the wait
for approval. The per-turn `requestBytes` array measures UTF-8 HTTP bodies.
Timing varies across runs.

Token coverage uses the three model attempts as its denominator. Input,
output and cache reads each cover 3/3. Writes cover 2/3. A missing counter
on any turn leaves that total `null`. Reported zero counts toward coverage.
The peer reports inclusive input. Cache share divides reads by positive
input. Uncached input per accepted task divides input minus reads, including
work on rejected tasks, by the positive accepted count. Missing or incompatible
input and reads invalidate both ratios. The report omits prompt text, file
contents, IDs of individual invocations, workspace paths and credentials.

`pnpm backend:test` checks missing evidence, redelivery, rejection and zero
denominators. `pnpm backend:integration` also runs the leased workload.
For live comparisons, collect new paired cold and warm runs with the same
provider, model and connection revision.

## Phase 4B prompt prefix

The [replay](../../reference/efficiency-prefix-replay-v1.json) used the
[4A workload](#phase-4a-workload) with the same Git fixture, provider,
model, connection revision and acceptance rules. Run the same commands
above to repeat it. The peer compares the UTF-8 bytes from the start of
each HTTP body through the closing brace of the system message. All seven
requests contained the same 2,885 bytes in both runs. The report records
only the length in `staticPrefixBytes`.

The [harness](../workers/tenvyr-harness.md#model-interface-and-limits)
places the sorted tool definitions before the messages. The worker checks
vary IDs, deadlines, tasks, tool order, results and output limits. They also
check the exact safety text, role boundaries and rejection of disabled tools.
Changing the safety text or tool permissions changes the prefix.

Worker attempt durations in milliseconds include dispatch and approval.
The delta compares the first 4B run with a fresh 4A run on the same host
at commit `4ec2f82`. The original published 4A sample is included for context.

| Scenario | Published 4A | Fresh 4A | 4B | Delta | 4B repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| REPEAT | 2,525 | 1,536 | 1,547 | +11 | 1,553 |
| EDIT | 1,629 | 1,508 | 1,455 | −53 | 1,368 |
| HANDOFF | 853 | 787 | 827 | +40 | 733 |
| Worker sum | 5,007 | 3,831 | 3,829 | −2 | 3,654 |

Each run accepted 3/3 tasks, applied 9/9 attempts, excluded none and sent
23,664 bytes. Duration coverage was 9/9. The scripted reports were identical
across runs with 1,200 inclusive input tokens, 76 output tokens and 256
cache reads, each covering 3/3 model attempts. Two attempts reported 64
cache writes each. The handoff left writes unknown. The observed token
deltas were zero for every reported field.

The small sample and timing variation preclude a speedup claim. A provider
can reformat chat requests before tokenization. Matching HTTP bytes alone
cannot establish a cache hit or a reduction in billed usage.

## Phase 4C replay

The [recorded runs](../../reference/efficiency-context-replay-v1.json)
use the [4A workload](#phase-4a-workload) with the same pinned revision,
provider, model, connection revision and acceptance checks. Follow the
database and build steps above, then run each configuration separately.

```sh
pnpm --silent backend:baseline
pnpm --silent backend:baseline --compact
pnpm --silent backend:baseline --memory
pnpm --silent backend:baseline --compact --memory
```

Each run accepted 3/3 tasks and applied 9/9 attempts with durations for all
nine, no exclusions and no duplicates. Each sent seven HTTP requests with
the same 2,885-byte static prefix. The table sums the UTF-8 request bodies
and the three worker attempt durations, including approval time.

| Features | Request bytes | Change vs both off | Worker time (ms) |
| --- | ---: | ---: | ---: |
| Both off | 23,664 | 0 | 7,439 |
| Compaction only | 23,619 | -45 | 6,575 |
| Memory only | 24,189 | +525 | 11,456 |
| Both on | 24,144 | +480 | 8,666 |

Compaction shortened the earlier read in the third REPEAT request. The
fixture opted in to two facts, `language` and `buildTool`, which added
bytes to each request with memory enabled. See
[selective context and project memory](../workers/tenvyr-harness.md#selective-context-and-project-memory)
for the access checks, limits and operator controls.

The scripted peer reported 1,200 inclusive input tokens, 76 output tokens
and 256 cache reads in every run, with coverage of 3/3 model attempts.
Only 2/3 reported cache writes. The handoff left writes unknown. These
measurements establish request sizes and correctness on this fixture.
Timing varies, and scripted counts cannot establish provider savings.

## Phase 4D paired replay

The [redacted exit report](../../reference/efficiency-paired-v1.json) records
three cold/warm pairs using the [4A setup](#phase-4a-workload). After the
build, run the following with a disposable database.

```sh
pnpm --silent backend:baseline --paired > paired.json
```

For each scenario, the scripted loopback peer starts with an empty prefix
and retains the observed bytes for the immediate warm repeat. Both sides
use the same running worker, model, connection revision, tools, Git commit
and acceptance rules. Each execution gets a separate lease and idempotency
key. The peer checks the 2,885-byte prefix on all fourteen requests. Each
side sent 23,664 bytes. The peer has no provider KV cache.

Task latency in milliseconds runs from submission through acceptance. It
includes approval and polling. The JSON also gives per-attempt durations.

| Run | REPEAT | EDIT | HANDOFF | Mean ms | Accepted | Uncached input / accepted task |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold | 8,497 | 6,312 | 4,484 | 6,431.0 | 3/3 | 314.67 |
| Warm | 6,217 | 6,471 | 6,870 | 6,519.3 | 3/3 | 314.67 |

Each side applied 9/9 attempts, excluded zero and counted zero duplicates.
Duration coverage was 9/9. The three model attempts reported 1,200 inclusive
input tokens, 256 cache reads and 76 output tokens. Cache writes covered
2/3 because HANDOFF omitted them. The reported share was 256 / 1,200
(21.33%). Uncached input per accepted task was (1,200 − 256) / 3.
Rejected work stays in the numerator. Zero accepted tasks leave this
metric unknown.

**Interpretation.** The token counts are scripted on both sides. The
measured latencies come from one pair per scenario, always cold first.
These runs verify the accounting and acceptance path. They cannot establish
a speedup, a provider cache hit or lower bills. A live comparison still
requires a pinned provider account and model with measured usage.

**Release checks.** The command fails if either side misses a task, changes
the approved edit or source checkout, loses the verifier evidence, changes
the request sizes between sides, or reports inconsistent usage. The
integration suite also checks expired and revoked leases, denied changes,
cross-attempt artifact access and independent feature switches. To stop
compaction, unset `TENVYR_HARNESS_COMPACTION` on the worker and restart it.
To stop recall for one project use `project_memory disable`. For global
disablement remove `TENVYR_HARNESS_MEMORY_ACCOUNT` from the control plane
and restart it. See the [operator controls](../workers/tenvyr-harness.md#selective-context-and-project-memory)
for deletion and retention behavior.

## Workbench usage accounting

The execution aggregate includes `usageGroups` and `subscriptionQuotas`.
Groups use the role in the attempt input, the frozen runtime or local
adapter, and the observed model. Requested model IDs are labelled and kept
separate. An unknown provider stays unknown. The local chat adapter cannot
identify an upstream service behind a proxy.

| Runtime | Input convention | Inclusive input |
| --- | --- | --- |
| Local Chat Completions, Codex | Reads included | Reported input, without adding reads or writes |
| Claude native counters | Reads and writes separate | Input + cache reads + cache writes, requiring all three |
| Other or unknown | Unspecified | Unknown |

The projection counts one row per invocation in the latest 200 attempts,
including retries and failures. Redelivery cannot add a second charge.
Coverage counts reported fields, including explicit zeros. Raw reads,
writes and output have independent coverage. An invalid counter, a
missing bucket, or a sum beyond the safe integer limit prevents a complete
normalized total. A group needs compatible input and reads for every
attempt and positive summed input to show a share. It divides summed
reads by summed inclusive input. It never averages percentages or adds
`totalTokens` to the input.

An applied runtime result may supply a nonnegative `metadata.billedApiUsd`
for its own API charge. This optional report is display-only and does
not reconcile an invoice or mutate a budget. Managed Codex subscriptions
show their latest account-wide primary and secondary usage percentages
with the time checked. The projection never converts quota into dollars.
`usage.costUsd` remains an estimate under the existing budget contract.
If absent, the local harness can show the sum of committed operator turn
allowances from `TENVYR_HARNESS_TURN_MICROS`. The display names the source
and withholds incomplete totals. Billed and estimated amounts stay separate.

## ContextBundle identity (Deliverable A)

`ContextBundleV1` is the deterministic identity of the exact bounded context
projection supplied to one invocation. The fingerprint is SHA-256 (hex) over
the canonical serialization (`domain/canonical-json.ts`) of:

```text
bundleSchemaVersion (1)
contextSchemaVersion (1)            # the frozen Tenvyr context envelope schema
stateProjection { version, values } # exactly the selected state keys, isolated
                                    # clones, lexicographic key order
artifacts [ArtifactContextReference]  # canonical resolved references
harness { agent, executorKind, configHash, connectionId?, connectionRevision?,
          requestedModelId? }        # frozen at claim; secret-free
planHash                              # active immutable plan revision hash
workspace? { workspaceId, branch, headSha, dirty }   # coordinated runs only
```

Random invocation ids, timestamps, attempt ids, and workspace capture times
NEVER participate (they do not semantically alter the projected context). The
fingerprint is a provenance/optimization primitive, NOT execution authority.

## Context projection metrics (Deliverable B)

`ContextMetricsV1` measures the final context envelope reliably:
`projectedBytes` (canonical UTF-8 bytes — the same measure as the M2 65,536
byte bound), `projectedCharacters`, `selectedContextItemCount`,
`selectedArtifactCount`, and `executionStateBytes` (the full bounded
execution state the projection drew from). Tenvyr does NOT fabricate token
counts — it has no tokenizer/model semantics.

## Provider/runtime usage evidence (Deliverable C)

`AgentResultV1.usage` supports optional bounded integers:
`inputTokens`, `outputTokens`, `totalTokens`, `costUsd`, and (P3)
`cachedInputTokens` / `cacheWriteTokens`. Semantics:

- absence means NOT REPORTED — never synthesized zero;
- a ContextBundle hash match never implies provider cache evidence — Tenvyr
  reuse (`contextBundle.reused`) and provider cache evidence (observed usage
  numbers) are recorded separately;
- the budget ledger continues to consume only `totalTokens`/`costUsd`.

## Invocation efficiency evidence (Deliverable D)

`InvocationEfficiencyEvidenceV1` is an immutable bounded record on the
attempt row (`step_attempts.efficiency` jsonb — one column, no duplicate
execution table). Written ONCE at claim time, completed ONCE at result
acceptance (observed usage + terminal timing) in the same transaction as the
terminal attempt transition. Records carry: invocationId, contextBundle
`{hash, reused}`, frozen harness identity, workspace structural identity,
context metrics, session mode, usage, timing.

The Capsule and the Workbench projection reconstruct it from the frozen
attempt rows; nothing depends on the projection cache.

## Session strategy

Claims with a dispatchable outbox record start as `fresh`. Pre-dispatch
terminal or waiting attempts use `unknown`. With [Codex session consent](./native-integrations.md)
the Java host records `resumed` when it submits a new turn on a verified
existing thread. Each invocation still gets its own local process.
`reused` remains reserved. A resume alone makes no claim about cache hits.
The first turn starts at zero. Later successful attempts report differences
between consecutive cumulative snapshots, excluding missing fields.
A missing baseline or a counter decrease leaves usage unknown for that turn.

## Context Projection Reuse (Deliverable F — the ONE optimization)

`ContextProjectionCache` is a bounded in-memory, content-addressed store of
already-materialized immutable context envelopes, keyed by the ContextBundle
hash. Identical deterministic projection inputs → identical hash → the
already-materialized projection is reused instead of rebuilding the
envelope + the 65,536-byte validation pass. Properties:

- deterministic, fail-closed by content identity: any load-bearing input
  change misses; no wall-clock TTL plays a correctness role;
- immutable: callers receive isolated deep clones;
- NOT authority: approvals, revocation, budget, deadline, policy, plan
  authority, health, and auth readiness NEVER enter the cache; every
  authority gate executes on every claim regardless of hit/miss;
- process-local and disposable: PostgreSQL attempts + Capsule are the
  durable record; a restart starts an empty cache;
- artifact resolution still executes per claim — resolved references are a
  load-bearing fingerprint input and exposure edges are built from live
  resolution.

Invalidation is by content/version identity: ContextSnapshot values/version,
workspace structural identity (including clean↔dirty transitions), plan
revision hash, artifact references, harness configuration, and the bundle
schema versions.

### Workspace execution boundary

PP1 makes workspaces EXECUTION boundaries (shared or isolated git
worktree), not just provenance — see
[workspace execution / isolation](../workspace-execution.md). The bundle
fingerprint still contains only bounded workspace STRUCTURAL identity;
execution-workspace paths never enter fingerprints.

### Workspace dirty-state tradeoff

`dirty` participates in the fingerprint (a clean↔dirty transition misses,
failing closed). Dirty file CONTENT is NOT scanned/hashed per invocation: no
production path projects workspace file bytes into the context envelope, and
hashing the whole repository per claim is not acceptable. Documented
tradeoff; a future bounded dirty-state fingerprint needs measured evidence
first.

## Harness profile (design only)

`HarnessProfileV1` is NOT built as a system. The frozen harness identity in
each evidence record (agent, executor kind, config hash, connection
revision, requested model) is the immutable per-execution harness boundary.
A larger profile (contextProjectionPolicy, stableInstructionsRevision,
nativeSkillRefs, sessionStrategy, outputCompactionPolicy) is a future design
only; native runtime integration (Codex AGENTS.md/skills/hooks,
Claude Code CLAUDE.md/skills/hooks, OpenCode rules/skills/agents) is a later
mapping exercise and is NOT reimplemented here.

## Tool output compaction

The [Phase 4C replay](#phase-4c-replay) exercises the leased worker's
optional deterministic compaction. It preserves provenance and keeps
the original evidence under the existing retention policy. It does not
write project memory or invoke another model. `rtk-compress` remains a
[developer tool](../../development/tooling/output-compression.md).

## Operator projection (Deliverable E)

The Workbench execution projection carries a bounded per-attempt
`efficiency` block and an execution-level aggregate (context projected
bytes, bundles reused/built, provider cached-input evidence attempts/hits,
runtime duration). The frontend run detail page shows an "Efficiency" tab.
Missing provider usage renders as "Not reported by runtime" — never zero.

## Explicit non-goals

- NO agent result cache / worker-result reuse / semantic answer cache (a
  previous agent result must never be presented as a newly executed worker;
  requires a separate future authority/provenance design);
- NO generic memory system (vector DB, embeddings, autonomous memory agent,
  knowledge graph);
- NO provider KV cache ownership; NO prompt-cache hit guarantee; Tenvyr
  only optimizes context CONSTRUCTION so native runtimes/providers can reuse
  stable prefixes where possible;
- NO analytics dashboard; NO new agent runtime; NO LLM summarization;
- coordination worker inputs remain planner-authored (no execution-state
  projection is added to the M9 worker path in this baseline — extending the
  bundle to planner-authored inputs / verifier aggregation is a follow-up).
