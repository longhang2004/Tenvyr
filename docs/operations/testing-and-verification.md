---
title: Testing and Verification
status: current
audience:
  - developer
last_verified: 2026-12-23
sources:
  - package.json
  - frontend/src/app/runs/new/page.tsx
  - frontend/src/app/runs/[executionId]/page.tsx
  - frontend/src/lib/tenvyr-api/client.test.mjs
  - packages/worker/package.json
  - services/orchestrator/package.json
  - services/orchestrator/src/agent-adapters/http-java-worker.integration.spec.ts
  - services/agent-runner/pom.xml
  - sdks/python-worker/pyproject.toml
  - sdks/java-worker/pom.xml
  - sdks/cpp-worker/CMakeLists.txt
  - .github/workflows/release-ci.yml
  - scripts/verify-product-identity.mjs
  - scripts/verify-package-packs.mjs
  - scripts/verify-python-worker-package.py
  - services/local-executor-host-rs/Cargo.toml
---

# Testing and verification

Run gates separately and report the result of each command. A passing aggregate command does not prove an environment-specific gate that was not run.

Start release verification with the non-mutating prerequisite report:

```bash
pnpm setup:check
```

## Workspace checks

```bash
pnpm test:all
pnpm build:all
```

`test:all` builds Java/Go, runs backend pure checks, then each pnpm workspace
package's tests. `build:all` builds Java/Go before the pnpm workspace. The Python SDK and Java Agent Runner are outside the pnpm workspace and require their own commands.

For the TypeScript Worker, run its normal suite and a leak-focused Jest pass:

```bash
pnpm --filter @tenvyr/worker test
pnpm --filter @tenvyr/worker exec jest --runInBand --detectOpenHandles
pnpm --filter @tenvyr/example-typescript-http-worker test
```

## Java/Go backend acceptance

```sh
pnpm backend:build
pnpm backend:test
# After preparing disposable PostgreSQL, Kafka and all public SDKs:
pnpm backend:integration
pnpm backend:dev-check
pnpm backend:showcase
pnpm backend:upgrade-check
```

The Maven package step compiles the check programs; the shell check runner
actually executes them. Integration requires real infrastructure and fails
when prerequisites are unavailable. The retained Node services supply original
compatibility comparisons; default production images run Java without Node.
See [backend development](../development/java-backend.md) for setup and
[verification evidence](../reference/backend-migration-verification.md).

## Python Worker

Install the development extra into the selected Python 3.11+ environment, then keep the marker groups distinct:

```bash
python -m pytest sdks/python-worker/tests -m conformance
python -m pytest sdks/python-worker/tests -m 'not conformance and not stress and not lifecycle'
python -m pytest sdks/python-worker/tests -m stress
python -m pytest sdks/python-worker/tests -m lifecycle
python -m pytest examples/python-http-worker/tests
```

Static checks use the same paths as the Python Worker workflow:

```bash
python -m ruff check sdks/python-worker/src sdks/python-worker/tests examples/python-http-worker scripts/sync-python-worker-schemas.py scripts/verify-python-worker-package.py
python -m ruff format --check sdks/python-worker/src sdks/python-worker/tests examples/python-http-worker scripts/sync-python-worker-schemas.py scripts/verify-python-worker-package.py
(cd sdks/python-worker && python -m mypy)
```

The repository workflow declares Python 3.11, 3.12, 3.13, and 3.14 jobs. Do not claim a version passed until its job or a local run on that interpreter actually succeeds.

## Cross-language and repository guards

```bash
TENVYR_PYTHON_EXECUTABLE=/absolute/path/to/python pnpm --filter orchestrator test:python-worker-loopback
TENVYR_JAVA_EXECUTABLE=java pnpm --filter orchestrator test:java-worker-loopback
pnpm test:identity
pnpm verify:identity
pnpm test:docs
pnpm verify:docs
pnpm verify:package-packs
python scripts/verify-python-worker-package.py
python scripts/sync-python-worker-schemas.py check
pnpm test:executor-host-rs
```

The Python loopback intentionally fails when `TENVYR_PYTHON_EXECUTABLE` is absent. The Java loopback intentionally fails when `TENVYR_JAVA_EXECUTABLE` is absent or the Worker classpath has not been compiled. Identity and documentation tests exercise their verifiers with adversarial fixtures; the verifier commands audit the real repository.

Run Java assertions separately:

```bash
cd services/agent-runner
mvn test
```

The supported release path uses JDK 17. Java tests mock provider HTTP and cover
mock/OpenAI/Anthropic/Ollama selection, `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL`
compatible prefixes, required configuration, explicit `fail|mock` behavior,
metadata, and safe logging; they do not call live models.
The checked-in Mockito subclass mock maker avoids inline-mock self-attachment
and keeps this JDK 17 path deterministic.

## Java Worker SDK

```bash
python3 scripts/sync-java-worker-schemas.py check
mvn -B -f sdks/java-worker/pom.xml test
```

HMAC tests load `contracts/conformance/callback-signatures/vectors.json`.
The protocol suite uses an in-process mock orchestrator callback server.
The Orchestrator loopback is a separate gate:

```bash
TENVYR_JAVA_EXECUTABLE=java pnpm --filter orchestrator test:java-worker-loopback
```

## C++ HTTP Worker

```bash
cmake -S sdks/cpp-worker -B sdks/cpp-worker/build -DCMAKE_CXX_COMPILER=g++
cmake --build sdks/cpp-worker/build
ctest --test-dir sdks/cpp-worker/build --output-on-failure
```

Requires a C++17 compiler and OpenSSL. Same HMAC fixture as Java.

## Frontend and showcase

Frontend checks are non-interactive:

```bash
pnpm --filter frontend lint
pnpm --filter frontend typecheck
pnpm --filter frontend test
pnpm --filter frontend test:safe-preview
pnpm --filter frontend build
```

Validate both Compose layers, then run the actual offline showcase where Docker
is available:

```bash
docker compose -p tenvyr-showcase -f docker-compose.yml -f docker-compose.showcase.yml config
pnpm showcase:up
pnpm showcase:smoke
pnpm showcase:down
```

Static Compose output alone does not prove the golden path. On failure, capture
the named project's service logs before shutdown. The smoke verifies health,
idempotent seed, success, retry-once, expected Python and Java-backed steps,
attempt counts, and dashboard/API URLs.

### Workbench browser check

Use an isolated stack, an unrelated clean Git repository and an offline
worker that writes only in its assigned worktree. Keep live accounts out
of this check. Use the [CLI guide](tenvyr-cli.md) for setup.

1. Open `/runs/new` with no ready connection. Confirm launch is disabled.
   Register and test a local connection supporting invocation and structured
   results. Reload and check the proposed team.
2. At 390 px, open **Full New Run form**, choose the connection for all
   three roles and remove any unused worker adapter. Expand **Advanced
   Guardrails**. Check both 320 and 390 px widths with this browser console
   assertion, then launch the run and open **View changes**.

   ```js
   const content = document.querySelector(".main-content")
   console.assert(content.clientHeight > 0 && content.scrollWidth === content.clientWidth)
   ```

3. In **Automatic team**, start a goal that waits for human review. Attach
   with `tenvyr resume <executionId>`. Interrupt a projection request and
   check that decisions are disabled until reconnection. Dismiss the first
   confirmation, then approve. Exercise denial and cancellation in separate runs.
4. Send a follow-up that reads the previous edit and adds a line. Check the
   source and destination IDs, child diff, clean source and loss of parent
   diff access. Submit a different goal from the parent and confirm the
   existing child ID appears. Use `/new` to start independently.
5. For a retry check, intercept a start or continuation in Playwright.
   Let the server commit with `route.fetch()`, then drop only that response
   with `route.abort()`. Retry the unchanged request from the same page.
   Check that the key and execution ID match and the outcome is `duplicate`.

## Docker and formatting

Static Compose validation does not require starting the stack, but it does require a compatible Docker Compose CLI:

```bash
docker compose config
docker compose -f docker-compose.yml -f docker-compose.no-host-ports.yml config
node --test scripts/setup-check.test.mjs
pnpm exec prettier --check <touched-non-python-files>
git diff --check
```

The static setup test verifies that every Node service image which builds
`@tenvyr/contracts` copies `scripts/copy-contract-schemas.mjs` into its shared
base stage before either development or production compilation inherits it.
The retained reference Orchestrator TypeScript build excludes test-only `*.spec.ts`
imports; Jest still compiles those files in the test gate.

The pinned Confluent 7.3 Zookeeper and Kafka images receive
`KAFKA_OPTS=-XX:-UseContainerSupport`. Both images launch through
`kafka-run-class`; this image-supported generic JVM option avoids the bundled
JDK's cgroup v2 startup failure without replacing its heap or GC defaults.

Known environment blockers include an unavailable Docker daemon or CLI, occupied
loopback ports, restricted socket binding, missing external package caches, or
an unsupported JVM. Do not report an unavailable gate as passed.
