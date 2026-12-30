---
title: Tenvyr desktop shell
status: current
audience:
  - developer
  - operator
last_verified: 2026-12-30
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

## Verification

The `desktop-shell` job in Release CI uses a disposable PostgreSQL 16
database, Java control plane and paired gateway. Rust tests check the
renderer request boundary. WebKitWebDriver exercises the built Tauri app,
workspace submission and receipt, saved workspace, new-run selection,
blocked filesystem request and gateway availability after closing the session.
The Java gateway suite also checks missing and incorrect credentials, origins,
loopback binding, allowed routes and blocked paths.

For the same automated check, use a disposable Linux runner with
`webkit2gtk-driver`, Xvfb, D-Bus and a fresh `tenvyr_desktop_test` database
on the default local port with user `postgres`. Set `POSTGRES_PASSWORD`
privately. Leave ports 3001, 4444 and 7315 free. After building, run

```sh
cargo test --locked --manifest-path desktop/Cargo.toml
POSTGRES_DB=tenvyr_desktop_test xvfb-run -a dbus-run-session -- node scripts/desktop-smoke.mjs
```

Native chooser interaction and OS notification delivery require manual
desktop checks. Installers, signing, upgrades,
Windows, WSL and macOS support remain outside this build.
