import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  attachExecution,
  beginSubmission,
  lastExecution,
  loadState,
  pendingSubmission,
  preferencesFor,
  recordPath,
  savePreferences,
  saveState,
} from "../src/record.mjs";
import { cleanup, tempDir } from "./helpers.mjs";

describe("operator-private record", () => {
  test("round-trips selections scoped to one repository", () => {
    const root = tempDir();
    try {
      const state = loadState(root);
      savePreferences(state, "/work/api", { planner: "conn:a", verifier: "conn:b", workers: ["conn:a"] });
      saveState(root, state);

      const reloaded = loadState(root);
      const scoped = preferencesFor(reloaded, "/work/api");
      assert.equal(scoped.planner, "conn:a");
      assert.deepEqual(scoped.workers, ["conn:a"]);
      assert.equal(preferencesFor(reloaded, "/work/other"), null);
    } finally {
      cleanup(root);
    }
  });

  test("records the submission intent, then the execution id, and never the goal text", () => {
    const root = tempDir();
    try {
      const state = loadState(root);
      const entry = beginSubmission(state, {
        repoRoot: "/work/api",
        repoHead: "b".repeat(40),
        fingerprint: "fp-1",
        key: "key-1",
        goalDigest: "digest-1",
      });
      assert.equal(entry.key, "key-1");
      assert.equal(entry.executionId, null);

      // An identical intent keeps the original key: no second submission.
      const again = beginSubmission(state, {
        repoRoot: "/work/api",
        repoHead: "b".repeat(40),
        fingerprint: "fp-1",
        key: "key-2",
        goalDigest: "digest-1",
      });
      assert.equal(again.key, "key-1");
      assert.equal(state.submissions.length, 1);

      // A different intent gets its own key.
      beginSubmission(state, {
        repoRoot: "/work/api",
        repoHead: "b".repeat(40),
        fingerprint: "fp-2",
        key: "key-3",
        goalDigest: "digest-2",
      });
      assert.equal(state.submissions.length, 2);

      assert.equal(pendingSubmission(state, "/work/api", "fp-1").key, "key-1");
      attachExecution(state, "fp-1", "exec-1");
      saveState(root, state);

      const raw = readFileSync(recordPath(root), "utf8");
      assert.equal(/add a regression test/.test(raw), false, "goals are never written to disk");
      assert.equal(pendingSubmission(loadState(root), "/work/api", "fp-1"), null);
      assert.equal(lastExecution(loadState(root)), "exec-1");
    } finally {
      cleanup(root);
    }
  });

  test("writes an owner-only file atomically", () => {
    const root = tempDir();
    try {
      saveState(root, loadState(root));
      const mode = statSync(recordPath(root)).mode & 0o777;
      if (process.platform !== "win32") assert.equal(mode, 0o600);
      assert.equal(JSON.parse(readFileSync(recordPath(root), "utf8")).version, 1);
    } finally {
      cleanup(root);
    }
  });

  test("a corrupt recovery record stops a potentially duplicate submission", () => {
    const root = tempDir();
    try {
      saveState(root, loadState(root));
      writeFileSync(recordPath(root), "{not json");
      assert.throws(() => loadState(root), /recovery record/);
    } finally {
      cleanup(root);
    }
  });
});
