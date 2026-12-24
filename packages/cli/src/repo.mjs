/**
 * Target checkout resolution: the trust boundary of the CLI.
 *
 * Every Git call uses fixed argv (never a composed shell string), a bounded
 * timeout, and no interactive prompt. The caller's cwd is only ever read —
 * nothing here sources the target's `.env` or runs its package scripts.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

const GIT_TIMEOUT_MS = 15_000;
const MAX_DIRTY_PATHS = 50;

export class LocalError extends Error {
  constructor(code, message, hint = null) {
    super(message);
    this.name = "LocalError";
    this.code = code;
    this.hint = hint;
  }
}

function runGit(cwd, args) {
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    env: {
      PATH: process.env.PATH?.split(":").filter(isAbsolute).join(":") ?? "",
      HOME: process.env.HOME,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
  if (result.error) {
    throw new LocalError(
      "GIT_UNAVAILABLE",
      "git could not be executed",
      "Install Git and put `git` on PATH, then retry.",
    );
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    throw new LocalError(
      "TARGET_UNREADABLE",
      `target path is not accessible: ${path}`,
      "Run tenvyr from a directory your user can read.",
    );
  }
}

/** Parse `git status --porcelain=v1 -z` into bounded relative paths. */
export function parseDirtyEntries(raw, limit = MAX_DIRTY_PATHS) {
  const records = String(raw).split("\0");
  const entries = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    entries.push({ status, path: record.slice(3) });
    // With -z the original path of a rename/copy is the NEXT record.
    if (/[RC]/.test(status)) index += 1;
    if (entries.length >= limit) break;
  }
  return entries;
}

/**
 * Resolve the Git checkout that owns `cwd`.
 * @returns {{root:string, cwd:string, branch:string|null, detached:boolean,
 *   headSha:string, dirty:boolean, dirtyEntries:Array<{status:string,path:string}>}}
 */
export function resolveRepo(cwd = process.cwd()) {
  const start = canonical(cwd);
  const top = runGit(start, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) {
    throw new LocalError(
      "NOT_A_GIT_REPOSITORY",
      `${start} is not inside a Git repository`,
      "tenvyr only runs inside a Git checkout. cd into one and retry.",
    );
  }
  const root = canonical(top.stdout.replace(/\n$/, ""));
  if (/[\x00-\x1f\x7f]/.test(root) || root !== root.trim()) {
    throw new LocalError("TARGET_UNREADABLE", "checkout path cannot be represented safely by the workspace API");
  }
  const head = runGit(root, ["rev-parse", "--verify", "HEAD"]);
  if (head.status !== 0) {
    throw new LocalError(
      "EMPTY_REPOSITORY",
      `${root} has no commit yet`,
      "Commit once (or check out a branch) before starting a team run.",
    );
  }
  const branch = runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const detached = branch.status === 1;
  const status = runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  if ((!detached && branch.status !== 0) || status.status !== 0) {
    throw new LocalError("TARGET_UNREADABLE", "Git could not verify the branch and checkout status");
  }
  const dirtyEntries = parseDirtyEntries(status.stdout);
  return {
    root,
    cwd: start,
    branch: detached ? null : branch.stdout.trim(),
    detached,
    headSha: head.stdout.trim(),
    dirty: dirtyEntries.length > 0,
    dirtyEntries,
  };
}

/** Identity used to scope saved selections and recovery records. */
export function repoIdentity(repo) {
  return compareKey(repo.root);
}

export function compareKey(path) {
  return String(path).replace(/\/+$/, "") || "/";
}

export function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !isAbsolute(left) || !isAbsolute(right)) return false;
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

/** Mirror Java's worktree containment. Shared mode also needs an exact registered workspace lease. */
export function assertExecutionScope(repo, env, shared) {
  const target = shared ? repo.root : env.TENVYR_WORKSPACE_ROOT ?? "/tmp/tenvyr-workspaces";
  const allowed = env.EXECUTOR_HOST_ALLOWED_ROOT ?? (shared ? repo.root : env.TENVYR_WORKSPACE_ROOT ?? "/tmp");
  const denied = new LocalError(
    "UNAUTHORIZED_TARGET",
    "execution path is outside the configured executor scope or is not canonical",
    "Check TENVYR_WORKSPACE_ROOT and EXECUTOR_HOST_ALLOWED_ROOT in the installation.",
  );
  if (!isAbsolute(target) || !isAbsolute(allowed)) throw denied;
  if (!shared && (resolve(target) === repo.root || resolve(target).startsWith(`${repo.root}/`))) {
    throw new LocalError("UNAUTHORIZED_TARGET", "the worktree root must be outside the source checkout");
  }
  try {
    // Java may create the worktree root. Validate every existing ancestor before it does.
    let existing = resolve(target);
    while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
    const base = realpathSync(allowed);
    const rel = relative(base, target);
    if (realpathSync(existing) !== existing || rel === ".." || rel.startsWith("../")) throw denied;
    return shared ? `shared checkout ${target} (requires an exact registered lease)` : `isolated worktrees under ${target}`;
  } catch {
    throw denied;
  }
}
