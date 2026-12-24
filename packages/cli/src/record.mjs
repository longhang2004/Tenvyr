/**
 * Operator-private CLI state: saved selections and the submission recovery
 * record.
 *
 * Only identifiers, bounds, hashes and timestamps are stored. Raw goals,
 * device codes, tokens and provider transcripts are never written here.
 */
import { linkSync, unlinkSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { compareKey } from "./repo.mjs";

const STATE_FILE = "cli-state.json";
const MAX_SUBMISSIONS = 20;
const MAX_PREFERENCES = 50;

export function recordPath(root) {
  return join(root, ".tenvyr", STATE_FILE);
}

export function emptyState() {
  return { version: 1, preferences: {}, submissions: [] };
}

export function loadState(root) {
  try {
    const parsed = JSON.parse(readFileSync(recordPath(root), "utf8"));
    if (parsed?.version !== 1 || !Array.isArray(parsed.submissions)) throw new Error("Invalid CLI record");
    return {
      version: 1,
      preferences: parsed.preferences && typeof parsed.preferences === "object" ? parsed.preferences : {},
      submissions: Array.isArray(parsed.submissions) ? parsed.submissions.slice(0, MAX_SUBMISSIONS) : [],
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("Cannot read the CLI recovery record. Check its permissions and contents.");
    return emptyState();
  }
}

function ensurePrivateDirectory(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const folder = lstatSync(dirname(path));
  if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o077)) {
    throw new Error("CLI recovery directory must be private and owned by the current user");
  }
}

/** Atomic, owner-only replace so a crash cannot leave a half-written record. */
export function saveState(root, state) {
  const path = recordPath(root);
  ensurePrivateDirectory(path);
  const body = `${JSON.stringify(
    {
      version: 1,
      preferences: state.preferences ?? {},
      submissions: (state.submissions ?? []).slice(0, MAX_SUBMISSIONS),
    },
    null,
    2,
  )}\n`;
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, body, { mode: 0o600, flag: "wx", flush: true });
  renameSync(temp, path);
  return path;
}

export function preferencesFor(state, repoKey) {
  return state.preferences[compareKey(repoKey)] ?? null;
}

/** Persist identifiers and bounds for this repository only. */
export function savePreferences(state, repoKey, preferences) {
  const key = compareKey(repoKey);
  state.preferences[key] = {
    planner: preferences.planner ?? null,
    verifier: preferences.verifier ?? null,
    workers: Array.isArray(preferences.workers) ? preferences.workers.slice(0, 16) : [],
    templateId: preferences.templateId ?? null,
    isolation: preferences.isolation ?? null,
    updatedAt: new Date().toISOString(),
  };
  const keys = Object.keys(state.preferences);
  if (keys.length > MAX_PREFERENCES) {
    const oldest = keys
      .sort((left, right) =>
        String(state.preferences[left]?.updatedAt ?? "").localeCompare(
          String(state.preferences[right]?.updatedAt ?? ""),
        ),
      )
      .slice(0, keys.length - MAX_PREFERENCES);
    for (const stale of oldest) delete state.preferences[stale];
  }
  return state;
}

/**
 * Record the intent BEFORE the first POST: the key, the repo identity and the
 * request fingerprint. A retry can then reuse the same key safely.
 */
export function beginSubmission(state, { repoRoot, repoHead, fingerprint, key, goalDigest }) {
  const existing = state.submissions.find(
    (entry) => !entry.executionId && entry.fingerprint === fingerprint && compareKey(entry.repoRoot) === compareKey(repoRoot),
  );
  if (existing) return existing;
  const entry = {
    key,
    fingerprint,
    repoRoot,
    repoHead,
    goalDigest: goalDigest ?? null,
    executionId: null,
    createdAt: new Date().toISOString(),
  };
  state.submissions.unshift(entry);
  state.submissions = state.submissions.slice(0, MAX_SUBMISSIONS);
  return entry;
}

export function pendingSubmission(state, repoRoot, fingerprint) {
  return (
    state.submissions.find(
      (entry) =>
        !entry.executionId && entry.fingerprint === fingerprint &&
        compareKey(entry.repoRoot) === compareKey(repoRoot),
    ) ?? null
  );
}

export function attachExecution(state, fingerprint, executionId) {
  const entry = state.submissions.find((candidate) => candidate.fingerprint === fingerprint);
  if (entry) entry.executionId = executionId;
  return entry ?? null;
}

export function lastExecution(state) {
  return state.submissions.find((entry) => typeof entry.executionId === "string")?.executionId ?? null;
}

// Publish the key atomically before POST. A second terminal or a restarted
// client must see the same key, even if both read the history before either saved.
export function reserveIntent(root, entry) {
  if (!/^[0-9a-f]{32}$/.test(entry.goalDigest)) throw new Error("Invalid recovery record");
  const path = join(dirname(recordPath(root)), entry.goalDigest + ".pending");
  ensurePrivateDirectory(path);
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(entry), { flag: "wx", mode: 0o600, flush: true });
  try {
    linkSync(temp, path);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const other = JSON.parse(readFileSync(path, "utf8"));
    if (other.fingerprint !== entry.fingerprint || other.repoRoot !== entry.repoRoot
        || !/^[a-f0-9-]{36}$/.test(other.key)) {
      throw new Error("A previous submission is unresolved. Restore its exact team and bounds or resume the recorded execution.");
    }
    entry.key = other.key;
  } finally {
    unlinkSync(temp);
  }
  return () => {
    try {
      if (JSON.parse(readFileSync(path, "utf8")).key === entry.key) unlinkSync(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };
}
