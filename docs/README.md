---
title: Tenvyr Documentation
status: current
audience:
  - developer
  - operator
  - product
last_verified: 2027-01-01
sources:
  - package.json
  - docs/reference/implementation-status.json
  - docs/architecture/workers/java-worker-sdk.md
  - docs/architecture/workers/cpp-worker.md
  - docs/architecture/workers/review-worker.md
  - docs/plans/active/polyglot-http-workers/GOAL.md
  - services/orchestrator/src/agent-adapters/http-java-worker.integration.spec.ts
---

# Tenvyr Documentation

Use this index after executable sources. Documentation is divided by purpose so
planned or historical material cannot be mistaken for current behavior.

## Source-of-truth hierarchy

1. Executable contracts and schemas.
2. Production code.
3. Executable tests and conformance fixtures.
4. Current architecture and operations documentation.
5. Product decisions.
6. Roadmap documents.
7. Historical plans, specifications, migrations, and decisions.

When these disagree, code, executable contracts, and tests take precedence over
prose. The conflict must still be corrected rather than ignored.

## Current architecture

- [Java and Go backend and acceptance checks](development/java-backend.md)

- [System overview](architecture/overview.md)
- [Control plane](architecture/control-plane.md)
- [Review service architecture seam](architecture/review-service.md) and
  [review worker architecture](architecture/workers/review-worker.md)
- [Coordinator loop domain](architecture/coordination-loop.md)
- [Operator Workbench](architecture/workbench.md),
  [workspace execution / isolation](architecture/workspace-execution.md),
  the [attention queue](architecture/attention.md), and the
  [portable handoff](architecture/handoff.md)
- Operations: [self-hosted deployment](operations/self-hosted.md), [runbooks](operations/self-hosted-runbooks.md), [supervised coding team runs](operations/supervised-coding-team.md), [review showcase operations](operations/review-showcase.md)
- [Agents and runners](architecture/agents-and-runners.md)
- Contracts: [agent protocol v1](architecture/contracts/agent-protocol-v1.md)
  and [JSON interoperability](architecture/contracts/json-interoperability.md)
- Transports: [adapter model](architecture/transports/adapter-model.md),
  [Kafka runtime v1](architecture/transports/kafka-runtime-v1.md), and
  [HTTP adapter v1](architecture/transports/http-agent-adapter-v1.md)
- Executors: [local executor host](architecture/executors/local-executor-host.md),
  [runtime connections](architecture/executors/runtime-connections.md),
  [model sources and runtime targets](architecture/provider-connections.md),
  the [native integration matrix](architecture/executors/native-integrations.md),
  and the
  [invocation efficiency / context projection baseline](architecture/executors/invocation-efficiency.md)
- Workers: [local Tenvyr harness](architecture/workers/tenvyr-harness.md),
  [TypeScript](architecture/workers/typescript-worker-sdk.md),
  [Python](architecture/workers/python-worker-sdk.md),
  [Java](architecture/workers/java-worker-sdk.md),
  [C++](architecture/workers/cpp-worker.md),
  [review worker](architecture/workers/review-worker.md), and the
  [machine parity ledger](architecture/workers/worker-sdk-parity.json)

## Operations

- [User manual (English)](user-manual.md)
- [Sổ tay người dùng (Tiếng Việt)](user-manual.vi.md)
- [Local development](operations/local-development.md)
- [Monitoring and alerts](operations/monitoring.md)
- [Linux desktop shell](operations/desktop-shell.md)
- [Desktop packaging feasibility](operations/desktop-packaging.md) and [Linux measurements](reference/desktop-probe-v1.json)
- [Interactive `tenvyr` CLI](operations/tenvyr-cli.md)
- [Configuration reference](operations/configuration.md)
- [Testing and verification](operations/testing-and-verification.md)
- [Package verification](operations/package-verification.md)

## Showcase

- [Review service & showcase demo guide](showcase/demo-guide.md)
- [Portfolio case study](showcase/case-study.md)
- [Review showcase operations](operations/review-showcase.md)
- [Using model providers](showcase/using-model-providers.md)

## Development and tooling

- [Agent rules](development/agent-rules.md)
- Optional local tooling: [CodeGraph](development/tooling/codegraph.md),
  [agent skills](development/tooling/agent-skills.md),
  [persistent memory](development/tooling/persistent-memory.md), and
  [output compression](development/tooling/output-compression.md)

Developer tooling is not a Tenvyr production runtime feature.

## Product and reference

- [Product principles](product/principles.md)
- [Product identity and publication blockers](product/identity.md)
- [Implementation status](reference/implementation-status.md) and its
  [machine-readable ledger](reference/implementation-status.json)
- [Product-name inventory](reference/product-name-inventory.json)

## Roadmap, plans, and history

- [Multi-agent orchestrator, five-phase plan](archive/plans/multi-agent-orchestrator/PLAN.md) (completed for local use)
  - Phase 5D verifies [signed Linux installation and upgrades](operations/desktop-shell.md#signed-linux-distribution).
  - Phase 5C adds [managed local services](operations/desktop-shell.md#managed-services).
  - Phase 5B adds a [Tauri Workbench window](operations/desktop-shell.md).
  - Phase 5A measures the [local desktop backend](operations/desktop-packaging.md).
  - Phase 4D adds [usage accounting](architecture/executors/invocation-efficiency.md#workbench-usage-accounting) and a [paired replay](architecture/executors/invocation-efficiency.md#phase-4d-paired-replay).
  - Phase 4C includes [selective context and opt-in memory](architecture/workers/tenvyr-harness.md#selective-context-and-project-memory) and the [replay matrix](architecture/executors/invocation-efficiency.md#phase-4c-replay).
  - Phase 4B verifies the [prompt prefix and replay results](architecture/executors/invocation-efficiency.md#phase-4b-prompt-prefix).
  - Phase 4A has a [reproducible workload](architecture/executors/invocation-efficiency.md#phase-4a-workload) and [redacted sample](reference/efficiency-baseline-v1.json).
  - Phase 3 completed locally. See the [harness guide](architecture/workers/tenvyr-harness.md), [plan](archive/plans/multi-agent-orchestrator/PHASE_3.md) and [verification report](archive/plans/multi-agent-orchestrator/PHASE_3_REPORT.md).
  - Phase 2 completed locally. See the [CLI guide](operations/tenvyr-cli.md), [Workbench](architecture/workbench.md) and [verification report](archive/plans/multi-agent-orchestrator/PHASE_2_REPORT.md).

- Planned work: [roadmap index](roadmap/README.md), the accepted
  [M8–M11 productization roadmap](plans/active/tenvyr-productization-roadmap/ROADMAP.md) (M8–M10 plans archived; M11 remains active),
  its [DeepSeek entrypoint](plans/active/tenvyr-productization-roadmap/DEEPSEEK_LONG_RUN.md),
  the [P2 runtime model sources + model selection slice](plans/active/tenvyr-productization-roadmap/P2-runtime-model-sources/GOAL.md),
  the [PP1 coding-agent wedge slice](plans/active/tenvyr-productization-roadmap/PP1-coding-agent-wedge/GOAL.md) ([report](plans/active/tenvyr-productization-roadmap/PP1-coding-agent-wedge/IMPLEMENTATION_REPORT.md)),
  the [P3 runtime harness optimization + context efficiency slice (implemented; plan archived)](archive/plans/tenvyr-productization-roadmap/P3-runtime-harness-optimization/GOAL.md),
  the [polyglot HTTP workers slice](plans/active/polyglot-http-workers/GOAL.md)
  (Java Worker SDK, C++ worker, truthful Rust host; original slice scope),
  and the [Product Phase 1 plan](plans/active/supervised-coding-team/PLAN.md)
- Completed portfolio plan: [Spring review-service portfolio plan](archive/plans/spring-review-portfolio/README.md)
  (fixed asynchronous review workflow on the Java engine; all 9 of 9 tasks accepted; archived implementation history).
- The older [observability/provenance roadmap](roadmap/observability-provenance.md)
  is thematic research; current M0–M7 contracts and the accepted roadmap take
  precedence where its assumptions are stale.
- Plan policy: [plan lifecycle](plans/README.md)
- Closed M3–M7 evidence: [independent review](archive/reviews/2026-08-12-m3-m7-independent-closure.md)
  and [historical execution roadmap](archive/plans/tenvyr-roadmap/ROADMAP.md)
- Closed M2 evidence: [independent review](archive/reviews/2026-08-11-m2-independent-closure.md)
  and [historical execution program](archive/plans/m2-program/README.md)
- Open release boundary: the
  [External Production Exposure Gate](archive/plans/tenvyr-roadmap/EXTERNAL_PRODUCTION_EXPOSURE_GATE.md)
- Historical records: [archive policy and index](archive/README.md)

Roadmap entries are not implementation claims. Active accepted plans belong in
`docs/plans/active/`; completed records belong in `docs/archive/`; local scratch
work belongs in ignored `docs/_scratch/`.
