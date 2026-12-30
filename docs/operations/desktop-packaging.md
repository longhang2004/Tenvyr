---
title: Desktop packaging feasibility
status: current
audience:
  - developer
  - operator
last_verified: 2026-12-30
sources:
  - scripts/desktop-probe.sh
  - scripts/desktop-probe.mjs
  - scripts/java-backend.sh
  - docs/reference/desktop-probe-v1.json
  - backend/control-plane/src/main/java/io/tenvyr/control/Main.java
  - backend/control-plane/src/main/java/io/tenvyr/control/engine/KafkaAgentAdapter.java
  - backend/control-plane/src/main/java/io/tenvyr/control/engine/ResultInboxService.java
  - backend/control-plane/src/main/java/io/tenvyr/control/engine/DispatchOutboxService.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/WorkspaceExecutionService.java
  - backend/executor-host/src/main/java/io/tenvyr/executorhost/Main.java
  - backend/executor-host/src/test/java/io/tenvyr/executorhost/FakeProcess.java
  - backend/platform/src/main/resources/db/migrations.json
  - backend/gateway/src/main/java/io/tenvyr/gateway/GatewayRoutes.java
  - docker-compose.yml
  - frontend/next.config.js
  - frontend/src/app/api/fs/dirs/route.ts
  - frontend/src/lib/tenvyr-api/client.ts
---

# Desktop packaging feasibility

**Keep PostgreSQL and the Java control plane and executor host.** With Git
and the Go launcher, these services completed a local team run in all three
[Phase 5A samples](../reference/desktop-probe-v1.json). The current Workbench
also needs the gateway. Server, CLI and Compose startup remain unchanged.

## Reproduce

Use a non-root account on x86-64 Linux with a merged `/usr`, Git in
`/usr/bin`, readable `/proc/net/tcp{,6}` and `smaps_rollup`, and
`bwrap` with user, mount, PID and network namespace support. Follow the
[build prerequisites](local-development.md#requirements) for Node 22+, pnpm 9,
JDK 17+, Maven and Go 1.23+. Install PostgreSQL 16 with `uuid-ossp` and
point the probe at its server binaries. Use an absolute path to a dedicated
PostgreSQL installation if `pg_config` selects another version.

```sh
export JAVA_HOME=/path/to/jdk
export TENVYR_PROBE_PG_BIN="$(pg_config --bindir)"
pnpm backend:build
pnpm --silent desktop:probe > desktop-probe.json
```

Build first, then allow about four minutes on a comparable host. The probe
creates a private directory under `TMPDIR` (default `/tmp`) and removes it
on exit. Use a disk-backed directory for comparable database timings. The
runner clears the environment, exposes only loopback and mounts the service
payloads, fixture and runtime dependencies read-only. It shares the host
kernel, system tools in `/usr` and OS page cache. It has no checkout, existing
database, user home or provider credentials mounted from the developer
environment. Use a separate runtime prefix if installing PostgreSQL outside
`/usr`, as the probe mounts that prefix read-only.

Each sample starts with fresh processes, credentials, Git repository, data
directory and empty cluster. A failed check stops the command before it
publishes a report.

1. Start PostgreSQL with SCRAM authentication. Start the executor and control
   plane together. Wait for executor liveness, migrations and control-plane
   readiness. Verify only ports 5432, 3002 and 3001 listen on `127.0.0.1`.
2. Create and test three `generic-cli` connections. Start a planner, worker
   and verifier via the Workbench API. The Go helper launches the existing
   deterministic Java fixture. The worker must report its leased worktree
   as its working directory and must omit a parent-only secret.
3. Require three successful attempts, an `ACCEPTED` team and a preserved
   worktree. Stop both Java processes and PostgreSQL. Restart against the
   same cluster, then verify the same three attempt IDs, statuses, team
   decision and lease state.
4. Add the gateway on `127.0.0.1:3000`. Read the saved execution through
   `/api/workbench/executions/{id}` and check for `COMPLETED`. Recheck
   the full set of listening sockets.

## Measurements

Measured on 2026-12-30 from the Phase 4D backend at `87d3c7b` on Debian 13,
Linux 6.18.64 x86-64, Intel Xeon Platinum 8573C, two CPUs of quota and an
8 GiB memory limit. The probe used bubblewrap 0.12.0, OpenJDK 21.0.13.1,
Go 1.24.7, PostgreSQL 16.4, Git 2.47.3 and Node 24.22.3. Each service JVM
used `-XX:ActiveProcessorCount=2 -Xmx256m`. These are measurement settings.
The runs share an isolated Linux environment. A clean OS install, cold disk
cache, desktop window and live model requests remain unmeasured.

| Interval (seconds) | Run 1 | Run 2 | Run 3 | Median |
| --- | ---: | ---: | ---: | ---: |
| Initialize database | 4.415 | 4.971 | 3.095 | 4.415 |
| Cold readiness | 10.340 | 8.766 | 10.889 | 10.340 |
| Database start within cold readiness | 0.177 | 0.141 | 0.247 | 0.177 |
| Create connections and complete team | 35.196 | 39.730 | 43.617 | 39.730 |
| Restart readiness | 9.675 | 6.924 | 8.343 | 8.343 |
| Start gateway and read execution | 6.457 | 6.347 | 6.365 | 6.365 |

Cold readiness starts at `pg_ctl start` after `initdb` and includes the first
database start, both JVMs and 32 migrations. Health checks poll every 100 ms.
The team interval includes connection probes, workspace creation, callbacks
and the final evidence read. Restart ends at readiness before the persistence
read. Gateway time starts with a running backend after restart and ends with
the first successful proxied execution read.

| Snapshot | Process | Median RSS (MiB) | Median PSS (MiB) |
| --- | --- | ---: | ---: |
| Ready | control-plane | 123.9 | 112.3 |
| Ready | executor-host | 66.8 | 55.2 |
| Ready | postgres | 51.6 | 21.6 |
| Ready | Total | 241.4 | 188.2 |
| Accepted | control-plane | 163.3 | 150.4 |
| Accepted | executor-host | 137.7 | 124.8 |
| Accepted | postgres | 68.2 | 28.0 |
| Accepted | Total | 367.1 | 301.9 |
| After proxied read | Gateway only | 109.5 | 93.8 |

Values are sample medians in MiB. RSS counts shared pages in each process.
PSS divides those pages among mappings. PostgreSQL includes the postmaster
and its live direct children. Totals use each sample's sum before taking the
median. Snapshots exclude the probe driver and transient Git, Go and CLI
processes. Peak memory and sustained load remain unmeasured.

The uncompressed service payload totals **58.3 MiB** for control plane
(36.5), executor host (18.2) and Go launcher (3.6). The gateway adds 21.2 MiB.
This counts each service's classes and runtime JARs separately, including
duplicate libraries. The JRE, PostgreSQL, Git, UI, scripts, test fixture and
build tools are outside that count. Installer size remains unknown.

## Runtime dependencies

| Component | Role and packaging consequence |
| --- | --- |
| Java, Go launcher and Git | The JVM runs both services. The native helper supervises CLI processes. Git, the repository and executor need a shared filesystem for leased worktrees. The Go toolchain is build-only. |
| PostgreSQL | Both services use the database. Include compatible server binaries, migrations and extensions or attach to a version-checked instance. |
| Redis | No server was present during this flow. Keep existing Compose dependencies for deployments that use them. |
| Kafka | The adapter stays idle with no Kafka agents and blank `ORCHESTRATOR_EVENT_TOPICS` and `ORCHESTRATOR_RESULT_TOPICS`. Configured Kafka transports still need a broker. The control-plane payload includes Kafka client libraries. This trial used no broker, ZooKeeper or Kafka UI. |
| Gateway and Next.js | Direct commands and polling worked with the gateway absent. The existing UI uses gateway API routing and live execution updates. A successful proxied read checks only the HTTP read path. |

## Storage decision

Keep PostgreSQL for the first desktop lifecycle. The migrations use JSONB
and `uuid-ossp`. `ResultInboxService` locks the attempt and commits inbox
identity with terminal state. `DispatchOutboxService` claims work with
`FOR UPDATE OF o SKIP LOCKED`. The executor and `WorkspaceExecutionService`
coordinate worktree access and release with transaction-scoped advisory
locks. These operations span processes.

A clean restart demonstrates persistence. Before proposing SQLite or another
store, prove rollback and duplicate-callback behavior, concurrent claims,
lease exclusion during release, crash recovery with in-flight work, migration
and backup/restore against the same invariants. The current evidence supports
retaining one storage implementation.

## Desktop handoff

1. **5B** Share the React views and typed API client. Next.js currently
   rewrites `/api/:path*` and `/health` to the gateway. Resolve dynamic run
   routes and replace the server-side `/api/fs/dirs` picker with scoped
   native selection before static export. The gateway also exposes directory
   browsing. Restrict that route, Tauri commands and authenticated origins.
   Loopback alone does not authenticate a client.
2. **5C** Define ownership, version checks, logging, recovery and shutdown
   for the local services. Preserve ongoing work when a window closes and
   verify filesystem boundaries, including WSL.
3. **5D** Measure an installed build on each supported OS. Check signing,
   upgrade, rollback and uninstall while preserving user data and worktrees.
