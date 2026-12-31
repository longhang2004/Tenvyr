---
title: Interactive Tenvyr CLI
status: current
audience:
  - developer
  - operator
last_verified: 2026-12-31
sources:
  - packages/cli/bin/tenvyr.mjs
  - packages/cli/src/main.mjs
  - packages/cli/src/stack.mjs
  - packages/cli/src/team.mjs
  - packages/cli/src/session.mjs
  - packages/cli/src/view.mjs
  - packages/cli/test/stack.test.mjs
  - scripts/dev.mjs
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/WorkbenchCommandService.java
  - backend/control-plane/src/main/java/io/tenvyr/control/runtime/HandoffService.java
---

# Interactive Tenvyr CLI

Use `tenvyr` inside a trusted Git checkout to launch a supervised team, inspect
the run and continue work in its preserved workspace. The Java control plane
authorizes commands, records receipts and owns leases. The terminal uses the
same gateway as [Workbench](../architecture/workbench.md).

## Install the local link

Use Ubuntu or WSL2, Node 22.18+ or Node 24, Git and pnpm. Run these commands
once from the Tenvyr installation, outside the repository you want to edit.

```sh
pnpm install
prefix="$HOME/.local"
npm install --global --prefix "$prefix" --offline --ignore-scripts --no-audit --no-fund "$PWD/packages/cli"
export PATH="$prefix/bin:$PATH"
tenvyr --version
```

The link runs `packages/cli/bin/tenvyr.mjs` directly. Preserve its executable
bit when copying the installation. The link needs the installation checkout
and its `scripts/dev.mjs`. Keep
`$HOME/.local/bin` on PATH in future shells. Use a separate target checkout.

```sh
cd "$HOME/src/orders api/packages/server"
tenvyr
tenvyr --help
```

## Startup and consent

1. The CLI resolves the source Git root, branch or detached HEAD, dirty state
   and executor scope. It loads settings from the installation. It does not
   source the target's `.env` or run the target's package scripts.
2. A warm launch checks gateway and control-plane `/health` plus executor
   `/health/ready`. When all three pass, the terminal attaches immediately.
   A partial stack or foreign listener requires restoring the original
   services and credentials. Existing services stay up.
3. Cold startup requires Java 17, Maven, Go 1.23+, Docker with Compose v2
   supporting `!override`, and the local Java manifest. It needs PostgreSQL
   and, for a Kafka configuration, Kafka and ZooKeeper. The local launcher
   uses `127.0.0.1:29092` for Kafka. If the installation's old `.env` sets
   `KAFKA_BROKERS=localhost:9092`, remove that override or change the port
   to `29092`. Port `9092` advertises a Docker-only hostname. Setup may download
   images, build services, migrate the local database and recover jobs that
   incur charges. Check existing container port exposure before consenting.
   A Linux abstract socket serializes startup per installation. Inspect
   `.tenvyr/logs` in the installation if the build or a service fails.
4. Register the exact repository path when prompted. A clean source defaults
   to `git-worktree`. Use `--shared` only if you intend to let workers operate
   directly in the source, including any uncommitted changes. Tenvyr does
   not automatically stash, merge or clean the checkout.
5. Review the team and enter a goal of 1–4096 characters. The terminal
   leaves the stack running on exit. `--yes` accepts setup, registration and
   team selection. It cannot approve a coordinator wait. On a healthy stack
   `--dry-run` previews a redacted request without refreshing accounts,
   registering workspaces or submitting work.

## Team policy

Each role uses an explicit `--planner`, `--verifier` or comma-separated
`--workers` choice first, then a saved selection for this installation,
operator and checkout, then eligible connection IDs in stable order. The
CLI refuses unavailable explicit choices. Use **Runtimes** in Workbench to
link subscriptions or resolve sign-in and identity changes. Authentication
stays with the runtime.

Planning and verification require structured results. Workers require
invocation support. The CLI freezes selected executors and workers, uses
runtime default models and requests role isolation for shared roles or
managed accounts. Use the full web form to choose specific models. Review
the alias, quota state, budget, deadline and workspace before launch.
Managed accounts refresh before selection and are checked again before
submission. Automatic selection excludes exhausted profiles. Choosing one
explicitly requires a separate confirmation to wait, including with
`--yes`. A submitted run never rotates to another subscription.

Codex App Server starts read-only. Persistent sessions are off by default.
`--codex-session-hours 2` explicitly consents to retention for two hours on
the initial run only. Valid values are 1–24 whole hours. Neither a follow-up
nor `/new` inherits this consent.

## Worker write access

1. Choose a clean Git checkout with its own `.git` directory. Set
   `TENVYR_CODEX_WRITE_REPO` to that exact canonical root on the Java
   control plane and executor host **before startup**. The terminal
   launcher passes it on cold startup. Restart both services when changing
   or removing the setting. An attached terminal cannot update it.
2. From that checkout use the ID of one connected Codex App Server worker.
   Specify a short session and the test to run in the goal. For example

   ```sh
   export TENVYR_CODEX_WRITE_REPO="$(realpath "$(git rev-parse --show-toplevel)")"
   tenvyr --workers conn:codex-personal --codex-session-hours 1 --codex-worker-write
   ```

   In the full **New run** form choose Git worktree isolation, clear
   worker agent names, select one App Server worker, limit workers per
   iteration to one, then check both retention and worker write consent.
   Use ChatGPT login for persistent sessions. Only enable trusted tools.
3. Inspect `/diff`, review the files including untracked files in the
   execution worktree, and verify tests there before applying changes.
   Coordinator approval only continues a run. It never merges the worktree.
   Neither follow-ups nor `/new` carry forward the permission. To disable
   access cancel active work, unset the variable and restart both services.

## Supervise and reconnect

| Input | Result |
| --- | --- |
| `/status` | Read current iteration, decisions, active attempts, quota pauses and workspace |
| `/diff` | Read up to 128 changed paths, Git status columns and counts when available |
| `/approve`, `/deny` | Recheck the coordinator run, iteration and wait reason before resolving that decision |
| `/allow-tool <hash>`, `/deny-tool <hash>` | Use the full action digest from `/status` for one pending [harness request](../architecture/workers/tenvyr-harness.md#operator-decisions) |
| `/cancel` | Request cancellation by execution ID and read the observed state |
| Ctrl+C, EOF, `/exit` | Detach and show the reconnect command. The run and workspace stay unchanged. |
| `tenvyr resume <executionId>` | Check the source checkout and reattach without launching a provider |
| A message after completion | Send a follow-up to a new child using the same team and preserved workspace |
| `/new` | Detach, clear the association and review a new independent run |

During active work a message cannot start a second run. Tool and policy
approvals stay separate. Missing tool evidence is shown as unknown. Event
summaries exclude raw payloads. The [diff contract](../architecture/workspace-execution.md#bounded-diff-evidence-phase-2)
returns metadata only. Inspect actual file contents in the authorized worktree.

## Lost responses

The private recovery directory is under `$XDG_STATE_HOME/tenvyr` or
`~/.local/state/tenvyr`, scoped by installation and checkout. Its
`.tenvyr/cli-state.json` stores selected IDs, intent hashes and receipts.
A pending file reserves the submission key before the POST. Goals and login
codes stay out of these files. A lost response triggers one same-key retry.
After a restart, repeat the same goal with the original settings. The CLI
checks recent start receipts and otherwise reuses the key only for an exact
request match. To retry a follow-up, reattach to its source and repeat the
message. A changed team or intent cannot acquire the same exclusive worktree.

Only a matching executed or duplicate receipt advances the conversation.
A completed request releases its pending key, so a deliberate new run can
reuse the same goal. See the [verification report](../archive/plans/multi-agent-orchestrator/PHASE_2_REPORT.md)
and run `pnpm --filter @tenvyr/cli test` for the offline checks.
