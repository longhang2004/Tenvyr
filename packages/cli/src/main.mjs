/**
 * `tenvyr` entry point: locate the checkout, attach to or start one stack,
 * propose one bounded team, submit once, then supervise from the terminal.
 *
 * Exit codes: 0 ok · 2 usage · 3 refused/denied · 4 no team · 5 not ready ·
 * 6 transport · 7 repository/state problem.
 */
import { randomUUID } from "node:crypto";
import readline from "node:readline";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { quotaExhausted, sanitizeText } from "./guards.mjs";

import { GatewayClient, GatewayError } from "./client.mjs";
import {
  attachExecution,
  beginSubmission,
  loadState,
  pendingSubmission,
  reserveIntent,
  preferencesFor,
  savePreferences,
  saveState,
} from "./record.mjs";
import { assertExecutionScope, LocalError, repoIdentity, resolveRepo, samePath } from "./repo.mjs";
import { Conversation } from "./session.mjs";
import {
  TEMPLATE_BOUNDS,
  buildTeamRunRequest,
  goalHash,
  normalizeGoal,
  requestFingerprint,
  selectTeam,
} from "./team.mjs";
import { ensureStack, loadManifest, manifestFingerprint, resolveInstallRoot } from "./stack.mjs";
import { formatRepo, formatStackPlan, formatTeam, formatTeamBounds, useColor } from "./view.mjs";

export const EXIT = {
  OK: 0,
  USAGE: 2,
  REFUSED: 3,
  NO_TEAM: 4,
  NOT_READY: 5,
  TRANSPORT: 6,
  STATE: 7,
};

const USAGE = `tenvyr — run one bounded agent team from a Git checkout

usage:
  tenvyr [options]                 propose a team, then run one goal
  tenvyr resume <executionId>      reattach to a run started elsewhere
  tenvyr --help | --version

options:
  --goal <text>            goal to run (prompted when omitted)
  --yes                    accept the setup and team prompts (never the goal)
  --shared                 opt in to the shared workspace for a dirty checkout
  --template <id>          team template (default software-engineering)
  --planner <id>           explicit planner connection ID
  --verifier <id>          explicit verifier connection ID
  --workers <id,id>        explicit worker connection IDs
  --budget <id>            budget account ID
  --codex-worker-write     allow one named App Server worker to edit an isolated worktree
  --codex-session-hours N  consent to retain App Server sessions for 1–24 hours on this run
  --max-iterations <n>     tighten the template iteration bound
  --workers-per-iteration  tighten the per-iteration worker bound
  --total-workers <n>      tighten the total worker bound
  --deadline-minutes <n>   tighten the loop deadline
  --install-root <path>    Tenvyr checkout that owns this CLI
  --gateway-url <url>      require this exact manifest gateway URL
  --dry-run                print the frozen request without submitting
  --no-color               disable terminal colour
`;

export function parseArgs(argv) {
  const options = {
    goal: null,
    yes: false,
    shared: false,
    template: "software-engineering",
    planner: null,
    verifier: null,
    workers: [],
    budget: null,
    bounds: {},
    installRoot: null,
    gatewayUrl: null,
    dryRun: false,
    color: null,
  };
  const positional = [];
  const numeric = {
    "--max-iterations": "maxIterations",
    "--workers-per-iteration": "maxWorkersPerIteration",
    "--total-workers": "maxTotalWorkers",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const [flag, inline] = token.includes("=") ? token.split(/=(.*)/s, 2) : [token, null];
    const value = () => {
      if (inline !== null) return inline;
      index += 1;
      if (index >= argv.length) throw new LocalError("USAGE", `${flag} requires a value`);
      return argv[index];
    };
    switch (flag) {
      case "-h":
      case "--help":
        return { command: "help", options };
      case "-V":
      case "--version":
        return { command: "version", options };
      case "--goal":
        options.goal = value();
        break;
      case "-y":
      case "--yes":
        options.yes = true;
        break;
      case "--shared":
        options.shared = true;
        break;
      case "--template":
        options.template = value();
        break;
      case "--planner":
        options.planner = value();
        break;
      case "--verifier":
        options.verifier = value();
        break;
      case "--workers":
        options.workers = value()
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean);
        break;
      case "--codex-worker-write":
        options.workerWrite = true;
        break;
      case "--codex-session-hours":
        options.retentionHours = parsePositiveInt(flag, value());
        if (options.retentionHours > 24) throw new LocalError("USAGE", "Codex retention must be 1–24 hours");
        break;
      case "--budget":
        options.budget = value();
        break;
      case "--deadline-minutes":
        options.bounds.loopDeadlineMs = parsePositiveInt(flag, value()) * 60_000;
        break;
      case "--install-root":
        options.installRoot = value();
        break;
      case "--gateway-url":
        options.gatewayUrl = value();
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--no-color":
        options.color = false;
        break;
      default:
        if (flag.startsWith("--") && numeric[flag]) {
          options.bounds[numeric[flag]] = parsePositiveInt(flag, value());
        } else if (flag.startsWith("-")) {
          throw new LocalError("USAGE", `unknown option ${flag}`);
        } else {
          positional.push(token);
        }
    }
  }
  if (options.workerWrite) {
    if (options.shared || !options.retentionHours || options.workers.length !== 1 ||
        (options.bounds.maxWorkersPerIteration ?? 1) !== 1) {
      throw new LocalError("USAGE", "Worker writes require --codex-session-hours, one --workers ID and an isolated worktree");
    }
    options.bounds.maxWorkersPerIteration = 1;
  }
  if (positional[0] === "resume") {
    if (options.retentionHours) throw new LocalError("USAGE", "Session consent applies only to a new run");
    if (!positional[1]) throw new LocalError("USAGE", "resume requires an execution ID");
    if (positional.length !== 2 || !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,254}$/.test(positional[1])) {
      throw new LocalError("USAGE", "Invalid execution ID");
    }
    return { command: "resume", executionId: positional[1], options };
  }
  if (positional.length > 0) {
    throw new LocalError("USAGE", `unexpected argument ${positional[0]}`);
  }
  return { command: "run", options };
}

function parsePositiveInt(flag, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new LocalError("USAGE", `${flag} expects a positive integer`);
  }
  return value;
}

/** Never widen a template bound. */
export function tightenBounds(base, overrides) {
  const bounds = { ...base };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!(key in base)) throw new LocalError("USAGE", `unknown bound ${key}`);
    if (!(value >= 1)) throw new LocalError("USAGE", `${key} expects a positive integer`);
    if (value > base[key]) {
      throw new LocalError(
        "USAGE",
        `${key}=${value} exceeds the template bound ${base[key]}`,
        "Template bounds may only be tightened.",
      );
    }
    bounds[key] = value;
  }
  return bounds;
}

/** Terminal IO. Tests inject their own `{say, ask, onSignal}`. */
export function createIo({ stdin = process.stdin, stdout = process.stdout } = {}) {
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  let interrupted = false;
  const interrupt = () => { interrupted = true; rl.close(); };
  process.once("SIGINT", interrupt);
  return {
    say(line) {
      stdout.write(sanitizeText(String(line), 16384) + "\n");
    },
    async ask(prompt) {
      if (interrupted) return null;
      stdout.write(prompt);
      const { value, done } = await lines.next();
      return done ? null : value;
    },
    close() {
      process.off("SIGINT", interrupt);
      rl.close();
    },
  };
}

function matchWorkspace(workspaces, repo) {
  return workspaces.find(workspace => samePath(workspace.path, repo.root)) ?? null;
}

function localErrorCode(error) {
  if (error instanceof LocalError) {
    switch (error.code) {
      case "USAGE":
        return EXIT.USAGE;
      case "INSTALL_ROOT_NOT_FOUND":
      case "INSTALL_ROOT_INVALID":
      case "NOT_A_GIT_REPOSITORY":
      case "EMPTY_REPOSITORY":
      case "TARGET_UNREADABLE":
      case "GIT_UNAVAILABLE":
      case "BACKEND_BUILD_FAILED":
        return EXIT.STATE;
      case "PORT_IN_USE":
      case "STACK_NOT_READY":
      case "STACK_START_IN_PROGRESS":
        return EXIT.NOT_READY;
      default:
        return EXIT.STATE;
    }
  }
  return EXIT.STATE;
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const io = deps.io ?? createIo({ stdin: deps.stdin ?? process.stdin, stdout });
  try {
    const env = deps.env ?? process.env;
    const cwd = deps.cwd ?? process.cwd();
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

    let parsed;
    try {
      parsed = parseArgs(argv);
    } catch (error) {
      io.say(`error: ${error.message}`);
      io.say(USAGE);
      return EXIT.USAGE;
    }

    if (parsed.command === "help") {
      io.say(USAGE);
      return EXIT.OK;
    }
    if (parsed.command === "version") {
      io.say("tenvyr 0.1.0");
      return EXIT.OK;
    }

    const options = parsed.options;
    if (options.color === null) options.color = useColor(env, stdout);

    try {
      return await run(parsed, options, { io, env, cwd, fetchImpl });
    } catch (error) {
      if (error instanceof GatewayError) {
        io.say(`gateway     ${error.message}`);
        if (error.code === "NETWORK_ERROR") {
          io.say("the stack may still be starting; retry the same command — the submission key is reused");
        }
        return EXIT.TRANSPORT;
      }
      io.say(`error: ${error.message}`);
      if (error.hint) io.say(`hint: ${error.hint}`);
      return localErrorCode(error);
    }
  } finally { io.close?.(); }
}

async function run(parsed, options, { io, env, cwd, fetchImpl }) {
  const repo = resolveRepo(cwd);
  for (const line of formatRepo(repo)) io.say(line);

  const installRoot = resolveInstallRoot(options.installRoot ?? env.TENVYR_HOME ?? null);
  const { manifest, services, backend } = await loadManifest(installRoot, env, repo.root);
  io.say(`install     ${installRoot} (${backend} backend, manifest ${manifestFingerprint(manifest)})`);

  const gatewayUrl = services.get("gateway").url;
  if (options.gatewayUrl && options.gatewayUrl !== gatewayUrl) throw new LocalError("USAGE", "Gateway must match the probed installation");
  if (parsed.command !== "resume") io.say("scope       " + assertExecutionScope(repo, services.get("host").env, options.shared));
  const client = new GatewayClient(gatewayUrl, { fetchImpl });

  let stack = await ensureStack({
    root: installRoot,
    manifest,
    services,
    consent: false,
    io,
    fetchImpl,
  });
  if (stack.needsConsent) {
    for (const line of formatStackPlan(stack.plan)) io.say(line);
    io.say("  network     may download builds and images. Check existing Docker port exposure.");
    io.say("  database    startup may migrate data and resume active jobs with provider charges.");
    if (options.dryRun) return EXIT.NOT_READY;
    const answer = options.yes ? "y" : await io.ask("Start the missing services? [y/N] ");
    if (!/^y(es)?$/i.test(String(answer ?? "").trim())) {
      io.say("no changes made — the stack was not started.");
      return EXIT.REFUSED;
    }
    stack = await ensureStack({ root: installRoot, manifest, services, consent: true, io, fetchImpl });
  }
  for (const entry of stack.status.services) {
    io.say(`service     ${entry.name.padEnd(12)} ${entry.state}  ${entry.url}`);
  }

  const base = isAbsolute(env.XDG_STATE_HOME ?? "") ? env.XDG_STATE_HOME : join(homedir(), ".local", "state");
  const root = join(base, "tenvyr", requestFingerprint({ installRoot, repo: repo.root }));
  const context = { io, client, root, options, repo, host: services.get("host").env };
  let active;
  if (parsed.command === "resume") {
    active = await resume(client, parsed.executionId, repo, io);
  } else {
    active = await startGoal(context, options.goal);
  }
  if (typeof active === "number") return active;
  const conversation = new Conversation({
    client, io, ...active,
    startNewRun: async goal => {
      const current = resolveRepo(cwd);
      if (current.root !== repo.root) throw new LocalError("STATE", "Repository identity changed");
      const next = await startGoal({ ...context, repo: current, options: { ...options, retentionHours: undefined, workerWrite: false } }, goal);
      return typeof next === "number" ? null : next;
    },
    submitFollowUp: (source, request) => submit(context, loadState(root), request, source),
  });
  await conversation.start();
  return conversation.loop();
}

async function startGoal(context, goal) {
  const { client, repo, root, options, io, host } = context;
  const state = loadState(root);
  const unresolved = state.submissions.filter(entry => !entry.executionId && !entry.source && entry.repoRoot === repo.root);
  const pending = goal === null ? unresolved[0] : unresolved.find(entry => entry.goalDigest === goalHash(normalizeGoal(goal).goal));
  if (pending && !options.dryRun) {
    goal ??= await io.ask("Previous submission unresolved. Repeat your goal to reconcile it> ");
    if (goal === null) return EXIT.REFUSED;
    if (goalHash(normalizeGoal(goal).goal) === pending.goalDigest) {
      const result = await client.findStart(pending.key).catch(() => null);
      if (result?.executionId && result?.runId) {
        const active = await resume(client, result.executionId, repo, io);
        if (typeof active === "number") return active;
        const release = reserveIntent(root, pending);
        pending.executionId = result.executionId;
        saveState(root, state);
        release();
        return active;
      }
    }
  }
  if (repo.dirty && !options.shared) {
    io.say("checkout    dirty. Git worktree isolation needs a clean source.");
    io.say("            commit or stash outside Tenvyr, or re-run with --shared to use this working tree directly.");
    return EXIT.REFUSED;
  }
  const isolation = options.shared ? "shared" : "git-worktree";
  assertExecutionScope(repo, host, options.shared);
  const workspaces = await client.getWorkspaces();
  let workspace = matchWorkspace(workspaces, repo);
  if (!workspace && options.dryRun) workspace = { path: repo.root };
  if (!workspace) {
    io.say(`workspace   not registered yet: ${repo.root}`);
    const answer = options.yes ? "y" : await io.ask("Register this exact path as a Tenvyr workspace? [y/N] ");
    if (!/^y(es)?$/i.test(String(answer ?? "").trim())) {
      io.say("no run started — register the workspace in the Workbench or re-run with --yes.");
      return EXIT.REFUSED;
    }
    const created = await client.createWorkspace(
      { name: repo.root.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 255) ?? "checkout", path: repo.root },
      randomUUID(),
    );
    io.say(`workspace   registered ${created.result?.workspaceId ?? "(unknown id)"}`);
    workspace = matchWorkspace(await client.getWorkspaces(), repo);
    if (!workspace) {
      io.say("workspace   registration did not resolve back to this checkout; refusing to guess");
      return EXIT.STATE;
    }
  }

  const templates = await client.getTeamTemplates();
  const template = templates.find((entry) => entry.templateId === options.template);
  if (!template) {
    io.say(`template    unknown template ${options.template} (have ${templates.map((entry) => entry.templateId).join(", ")})`);
    return EXIT.USAGE;
  }
  const bounds = tightenBounds(template.defaultBounds ?? TEMPLATE_BOUNDS, options.bounds);

  let cards = await client.getConnections();
  if (!options.dryRun) cards = await refreshManagedAccounts(client, cards, io);
  if (cards.length === 0) {
    io.say("connections none registered. Sign in through Runtimes in the Workbench, then re-run tenvyr.");
    return EXIT.NO_TEAM;
  }

  const preferences = preferencesFor(state, repoIdentity(repo)) ?? {};
  const team = selectTeam({
    cards,
    explicit: { planner: options.planner, verifier: options.verifier, workers: options.workers },
    preferences,
    bounds,
  });

  io.say("team");
  for (const line of formatTeam(team, cards)) io.say(line);
  for (const line of formatTeamBounds(bounds, {
    roleIsolation: team.roleIsolation,
    isolation,
    workspaceLabel: workspace.path, templateId: template.templateId, budget: options.budget,
  })) io.say(line);
  for (const entry of team.rejected.slice(0, 6)) {
    io.say(`  skipped   ${entry.connectionId} — ${entry.reason}`);
  }

  if (!team.ok) {
    for (const entry of team.blocked) io.say(`blocked     ${entry.role}: ${entry.reason}`);
    io.say("no team qualifies — fix the readiness above (Runtimes sign-in, provider auth) and retry.");
    return EXIT.NO_TEAM;
  }

  const selected = [team.planner, team.verifier, ...team.workers];
  if (options.retentionHours && !selected.some(card => card.codexTransport === "app-server")) {
    throw new LocalError("USAGE", "Select a Codex App Server connection to retain sessions");
  }
  if (options.workerWrite) {
    if (team.workers.length !== 1 || team.workers[0].codexTransport !== "app-server" ||
        team.workers[0].connectionId !== options.workers[0]) {
      throw new LocalError("USAGE", "Choose one Codex App Server worker for write access");
    }
    io.say("writes      " + options.workers[0] + " can edit and run commands in the isolated worktree");
  }
  io.say(options.retentionHours ? "sessions    consent for " + options.retentionHours + " hours on this run" : "sessions    persistence off");
  if (selected.some(quotaExhausted) && !options.dryRun) {
    const answer = await io.ask("Quota exhausted. Wait on the selected account without switching? [y/N] ");
    if (!/^y(es)?$/i.test(answer?.trim() ?? "")) return EXIT.REFUSED;
  }
  if (!options.yes && !options.dryRun) {
    const answer = await io.ask("Proceed with this team? [y/N] ");
    if (!/^y(es)?$/i.test(String(answer ?? "").trim())) {
      io.say("no run started.");
      return EXIT.REFUSED;
    }
  }

  if (goal === null) {
    goal = await io.ask("goal> ");
    if (goal === null) {
      io.say("no goal entered — nothing submitted.");
      return EXIT.REFUSED;
    }
  }
  const normalized = normalizeGoal(goal);
  if (!normalized.ok) {
    io.say(normalized.error);
    return EXIT.USAGE;
  }

  savePreferences(state, repoIdentity(repo), {
    planner: team.planner.connectionId,
    verifier: team.verifier.connectionId,
    workers: team.workers.map((card) => card.connectionId),
    templateId: template.templateId,
    isolation,
  });

  const request = buildTeamRunRequest({
    goal: normalized.goal, team, repo, workspaceId: workspace.workspaceId,
    isolation, bounds, budgetAccountId: options.budget, cards,
  });
  if (options.retentionHours) request.codexSession = {
    consent: true, retentionHours: options.retentionHours, ...(options.workerWrite ? { workerWrite: true } : {}),
  };
  if (options.dryRun) {
    io.say(JSON.stringify({ ...request, goal: "[omitted]" }, null, 2));
    io.say("dry run — nothing was submitted.");
    return EXIT.OK;
  }
  const latest = await client.getConnections();
  const fresh = await refreshManagedAccounts(client, latest.filter(card => selected.some(choice => choice.connectionId === card.connectionId)), io);
  for (const card of selected) {
    const current = fresh.find(value => value.connectionId === card.connectionId);
    const identity = ({ status, revoked, runtimeKind, executorId, testedVersion, codexAccount, capabilities, codexTransport }) =>
      requestFingerprint({ status, revoked, runtimeKind, executorId, testedVersion, capabilities, codexTransport,
        alias: codexAccount?.alias, state: codexAccount?.state });
    if (!current || quotaExhausted(card) !== quotaExhausted(current) || identity(current) !== identity(card)) {
      io.say("team        readiness or identity changed. Review the team again.");
      return EXIT.NO_TEAM;
    }
  }
  const receipt = await submit(context, state, request);
  if (!receipt) return EXIT.TRANSPORT;
  const { executionId, executionWorkspace } = receipt.result;
  io.say("execution   " + executionId + " · " + receipt.outcome);
  if (executionWorkspace?.path) io.say("worktree    " + executionWorkspace.path);
  return { executionId, config: request.config };
}

async function refreshManagedAccounts(client, cards, io) {
  const managed = cards.filter((card) => card.codexAccount && !card.revoked);
  if (managed.length === 0) return cards;
  const failed = new Set();
  for (const card of managed) {
    try {
      await client.refreshCodexAccount(card.connectionId);
    } catch {
      failed.add(card.connectionId);
      io.say("refresh     " + card.connectionId + " unavailable. Excluded from this selection.");
    }
  }
  return (await client.getConnections()).filter(card => !failed.has(card.connectionId));
}

async function submit({ repo, client, root, io }, state, request, source = null) {
  const fingerprint = requestFingerprint({ ...request, source });
  const pending = pendingSubmission(state, repo.root, fingerprint);
  const entry = beginSubmission(state, {
    repoRoot: repo.root, repoHead: repo.headSha, fingerprint, key: pending?.key ?? randomUUID(),
    goalDigest: goalHash(source ? source + "\n" + request.followUpGoal : request.goal),
  });
  entry.source = source;
  const release = reserveIntent(root, entry);
  saveState(root, state);
  const payload = { ...request, idempotencyKey: entry.key };
  const send = () => source ? client.continueExecution(source, payload) : client.startTeamRun(payload);
  let receipt;
  for (let i = 0; i < 2; i++) {
    try {
      receipt = await send();
      break;
    } catch (error) {
      if (error.code !== "NETWORK_ERROR") {
        if (error.status === 400 || error.code === "COMMAND_REJECTED") {
          state.submissions = state.submissions.filter(item => item.key !== entry.key);
          saveState(root, state);
          release();
        }
        throw error;
      }
      if (!i) io.say("transport   lost the response; retrying the same idempotency key once");
    }
  }
  if (!receipt) {
    io.say("recovery    key " + entry.key + " · fingerprint " + fingerprint);
    io.say("            repeat the same intent to recover this submission");
    return null;
  }
  attachExecution(state, fingerprint, receipt.result.executionId);
  saveState(root, state);
  release();
  return receipt;
}

async function resume(client, executionId, repo, io) {
  const projection = await client.getExecution(executionId);
  const run = projection?.coordination?.run;
  if (!run?.workspace?.path || !samePath(run.workspace.path, repo.root)) {
    io.say("refusing    " + executionId + " belongs to " + (run?.workspace?.path || "an unknown workspace") + ", not " + repo.root);
    return EXIT.REFUSED;
  }
  io.say("reattached  " + executionId);
  return { executionId, config: run.config };
}
