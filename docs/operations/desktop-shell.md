---
title: Tenvyr desktop shell
status: current
audience:
  - developer
  - operator
last_verified: 2026-12-31
sources:
  - desktop/src/main.rs
  - desktop/runtime.mjs
  - scripts/desktop-lifecycle.test.mjs
  - desktop/tauri.conf.json
  - desktop/build.rs
  - desktop/capabilities/workbench.json
  - frontend/desktop
  - frontend/src/components/app-shell/AppShell.tsx
  - frontend/src/lib/tenvyr-api/client.ts
  - backend/gateway/src/main/java/io/tenvyr/gateway/Gateway.java
  - backend/gateway/src/main/java/io/tenvyr/gateway/GatewayRoutes.java
  - scripts/desktop-journey.mjs
  - scripts/desktop-release.mjs
  - scripts/desktop-smoke.mjs
  - .github/workflows/release-ci.yml
---

# Tenvyr desktop shell

Run Workbench in one Tauri 2 window with a managed local backend or attach
to a dedicated Java gateway. Use a trusted
single-user machine with the repository and executor in the same filesystem.
The [packaging measurements](desktop-packaging.md) cover backend processes
only. The existing web and CLI entry points remain available.

## Build and run

1. Install the [local build prerequisites](local-development.md#requirements),
   stable Rust with Cargo, GTK 3 and WebKitGTK 4.1 development libraries.
   On Ubuntu 24.04 the webview development package is `libwebkit2gtk-4.1-dev`.
   Run these commands from the repository root before starting services.

   ```sh
   pnpm install --frozen-lockfile
   pnpm backend:build
   pnpm desktop:build
   ```

2. For managed startup, install PostgreSQL 16 with `uuid-ossp` and run
   `pnpm desktop:start`. On systems with a different PostgreSQL prefix,
   set `TENVYR_DESKTOP_PG_BIN` to the absolute server bin directory.
   See [managed services](#managed-services) for shutdown and recovery.

## Managed services

The launcher takes an exclusive Linux startup lock and checks Node 22+,
Java 17+, Git, PostgreSQL 16 and the build fingerprint. It owns a private
cluster on 127.0.0.1 port 17315. The control plane, executor and paired
gateway use ports 3001, 3002 and 7315 respectively. Stop conflicting
development services first. Existing web and CLI commands remain available
separately. The launcher refuses WSL, root and unsupported architectures.

- `pnpm desktop:status` shows recorded live PIDs. Startup checks the boot
  ID, PID start time, command marker, user, mount and network namespaces,
  listening socket ownership and health before reusing services.
- Closing the window leaves work running. Reopen with `pnpm desktop:start`
  to reuse healthy services or recover missing processes. Keep repositories
  under your home directory in the same Linux filesystem namespace.
- Close all windows before `pnpm desktop:stop`. Active or waiting executions
  block ordinary shutdown. Resolve or cancel them in Workbench first.
  Only processes owned by this installation receive a stop signal.
- Data lives under `~/.local/share/tenvyr-desktop`. Keep `runtime.json`
  private. It contains database, callback and pairing secrets. Logs are
  in `.tenvyr/logs/`. Preserve the entire directory including `postgres/`,
  `executor/` and `worktrees/` along with the original repositories.
  Back up the stopped installation before maintenance.
- Run `pnpm desktop:test` with the four ports free to exercise a disposable
  home, competing starts, conflicting listeners, stale process records,
  interrupted gateway, decisions, Git changes and a full restart.

## Attach to a separately managed gateway

1. Start PostgreSQL and the Java control plane on `127.0.0.1:3001` with
   your [local configuration](configuration.md). For native runs start
   the executor host and configure callbacks as in [local development](local-development.md).
   An existing local development stack works if it uses that control plane.
   Leave `TENVYR_DESKTOP_TOKEN` unset for these services.

2. Start a dedicated Java gateway in a trusted terminal with shell tracing
   off. Use a fresh private token for this pair. Confirm that the new process
   reports port 7315. Stop if that port is occupied.

   ```sh
   pairing=$(openssl rand -hex 32)
   TENVYR_DESKTOP_TOKEN="$pairing" sh scripts/java-backend.sh gateway &
   gateway_pid=$!
   ```

3. Launch the built window from the same terminal. Choose **Workspaces**,
   **Browse…**, select a Git repository and click **Add Workspace**. Use the
   new run link on the workspace card to check the preselected repository.

   ```sh
   TENVYR_DESKTOP_TOKEN="$pairing" pnpm desktop:attach
   ```

4. Closing the last window exits the shell. The backend and gateway stay
   running. Reopen with the same pairing while that gateway is alive.
   When finished, stop the gateway you started and clear the local variables.

   ```sh
   kill "$gateway_pid"
   wait "$gateway_pid"
   unset pairing gateway_pid
   ```

Keep the token out of shared environment files, command arguments, client
bundles and logs. A missing or malformed token prevents shell startup.
For an offline badge verify that the dedicated gateway is running with the
same token. Check control-plane health separately if the API rejects work.

## Window and API boundaries

- `pnpm desktop:assets` builds the shared React views, CSS and typed API
  client into `frontend/out/desktop`. The desktop entry point replaces
  Next navigation with hash routes, including `#/runs/{id}` and
  `#/runs/new?workspaceId=…`. It needs no Next.js server or remote font.
- Only the local `main` window gets `gateway_request`, `choose_folder` and
  `notify_attention`. External navigation and popups are blocked. Use the
  web Workbench for sign-in flows that require opening external links.
  The native picker returns one absolute UTF-8 path or cancellation. It
  grants no filesystem IPC commands. Operators can still type a path.
- Rust sends allowed requests to `http://127.0.0.1:7315/desktop` with the
  paired bearer and exact `tauri://localhost` origin. The renderer supplies
  neither. Proxies and redirects are disabled on this hop. Limits are
  4,096 path bytes, 100 KiB request body, 8 MiB response and 35 seconds.
  The Java gateway checks authentication before handling requests. Only
  health and the existing API route table are available. Directory listing,
  Socket.IO and webhook ingress stay off this listener.
- This protects the desktop listener. Existing control-plane and server
  listeners retain their own access policies. Pair only with a trusted
  process on the local machine. Use managed mode for ownership checks.
- The sidebar refreshes on focus and polls every five seconds. After the
  first successful poll, new waiting runs on the first page can trigger a
  generic system notification while the window is unfocused. OS settings
  control delivery. Check **Attention** for the full list.

## Signed Linux distribution

Use a trusted checkout for the first installation and independent verification. Install as the desktop user
on x86-64 Linux. The tested target is Ubuntu 24.04 with a graphical session,
GTK 3, WebKitGTK 4.1, Node 22+, Java 17+, Git and PostgreSQL 16 with
`uuid-ossp`. Keep Java, Git and the PostgreSQL binaries available to the
desktop session. The package includes the Tauri executable, static Workbench,
Node launcher, JVM classes and dependencies and the Go process launcher.

1. Build on a trusted machine from a clean revision with the prerequisites
   above. Supply a private Ed25519 PKCS#8 PEM file readable only by the
   signer, outside the repository and output directory. Choose an unused
   directory and an increasing numeric version `X.Y.Z`.

   ```sh
   pnpm install --frozen-lockfile
   pnpm backend:build
   pnpm desktop:release
   node scripts/desktop-release.mjs pack /path/to/first 0.1.0 /private/signer.pem
   ```

2. Transfer the release directory intact. Obtain the trusted Ed25519
   public key in SPKI PEM format through a separate authenticated channel.
   Run the verifier from your trusted checkout. Never execute code from
   an incoming package before verification.

   ```sh
   pnpm desktop:install /path/to/first /trusted/signer.pub
   pnpm desktop:verify
   ```

   The first installation pins the key and migration digest in `trust.json`.
   The verifier checks the signature over product, platform, format, version,
   Git revision, database migration digest and payload digest. It verifies
   file paths, contents and executable bits again after staging. It rejects
   links and special files. The revision is the signer's build assertion.

3. Choose **Tenvyr Workbench** in the application menu or start it from the
   same terminal. The window runs independently. Close it before stopping.
   The private directory and service ports are shared with managed source
   builds. Stop those builds before switching.

   ```sh
   launcher="$HOME/.local/share/tenvyr-desktop/current/app/desktop/runtime.mjs"
   node "$launcher" start
   node "$launcher" status
   node "$launcher" stop
   ```

4. Close the window, stop services and back up the private data directory
   and repositories. Stage complete signed packages under their exact
   numeric version names, for example `/srv/tenvyr/releases/0.1.10`. Keep
   staging separate from the installation. From a trusted checkout use
   `pnpm desktop:update /srv/tenvyr/releases` or run the previously
   verified installed updater without a build toolchain.

   ```sh
   updater="$HOME/.local/share/tenvyr-desktop/current/app/scripts/desktop-release.mjs"
   node "$updater" update /srv/tenvyr/releases
   node "$updater" verify
   node "$launcher" start
   node "$launcher" status
   ```

   Update checks the active payload and selects the highest newer version
   in the absolute staging directory. It refuses an invalid newest release
   or a different migration set, verifies the staged copy and atomically
   switches `current`. An up-to-date install reports `updated: false`.
   No network download or background job is involved. For one exact package
   use `node scripts/desktop-release.mjs upgrade /path/to/second`. Check the
   Workbench and a saved run after startup. If validation fails, close and
   stop the app, run `pnpm desktop:rollback` or `node "$updater" rollback`
   and restart. This selects the highest earlier verified installed version.
   Use the trusted checkout if installed files may have been altered.

5. To remove the stopped application and menu entry, run
   `node scripts/desktop-release.mjs uninstall`. Verified application
   versions are removed. The private database, credentials, key pin,
   logs, original repositories and worktrees remain. Keep them private.

The installer supports offline, per-user packages. Public publication,
production signing, key rotation, database migration between releases,
Windows, WSL and macOS are outside this scope.

## Verification

Release CI runs `desktop-shell` on Ubuntu 24.04. For the same check use
a disposable user with the build prerequisites, `webkit2gtk-driver`, Xvfb
and D-Bus. Leave ports 3001, 3002, 4444, 7315 and 17315 free. After
`pnpm backend:build` and `pnpm desktop:release`, run

```sh
cargo test --release --locked --manifest-path desktop/Cargo.toml
pnpm desktop:test
xvfb-run -a dbus-run-session -- node scripts/desktop-smoke.mjs
```

The test signs two package versions of the same build with a disposable
key. It rejects an unknown signer, tampering, links, incompatible migrations,
live upgrades and downgrades. WebKitWebDriver opens the installed executable,
submits a workspace, checks the receipt and saved selection and exercises
the filesystem IPC denial. Three deterministic CLI connections use the
paired API and a real Git worktree. The window shows the diff, denies one
run, then closes and reopens before approving another. The test checks both
outcomes after upgrade, rolls back and checks retained files after uninstall.

The job logs first backend readiness including cluster creation, WebDriver
session creation through Workbench navigation and one RSS/PSS snapshot
for each service and the window process. These samples exclude child
processes such as WebKit renderers. They are diagnostic measurements on a
CI host. See the [backend probe](desktop-packaging.md) for repeated samples.

Native folder selection and OS notification delivery require manual checks.
The CLI test connections use no paid model accounts.
