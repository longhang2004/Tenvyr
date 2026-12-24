import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { assertExecutionScope, LocalError, parseDirtyEntries, resolveRepo, samePath } from "../src/repo.mjs";
import { cleanup, git, makeRepo, tempDir } from "./helpers.mjs";

describe("target checkout resolution", () => {
  test("ignores inherited Git redirection and does not run the checkout's fsmonitor", (t) => {
    const root = makeRepo();
    const other = makeRepo();
    t.after(() => { cleanup(root); cleanup(other); });
    git(root, ["config", "core.fsmonitor", "touch marker"]);
    const old = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = join(other, ".git");
      assert.equal(resolveRepo(root).root, root);
    } finally {
      if (old === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = old;
    }
    assert.equal(resolveRepo(root).dirty, false);
    assert.equal(existsSync(join(root, "marker")), false);
  });

  test("missing Git and a failed status both fail closed", (t) => {
    const root = makeRepo();
    t.after(() => cleanup(root));
    const path = process.env.PATH;
    try {
      process.env.PATH = "";
      assert.throws(() => resolveRepo(root), { code: "GIT_UNAVAILABLE" });
    } finally {
      process.env.PATH = path;
    }
    writeFileSync(join(root, ".git", "index"), "invalid index");
    assert.throws(() => resolveRepo(root), { code: "TARGET_UNREADABLE" });
  });

  test("follows canonical workspace paths and refuses sibling and symlink escapes", (t) => {
    const root = makeRepo();
    t.after(() => cleanup(root));
    const allowed = tempDir();
    t.after(() => cleanup(allowed));
    const link = join(allowed, "redirect");
    symlinkSync(root, link);
    assert.ok(samePath(link, root));
    assert.equal(samePath("/tmp/a\\b", "/tmp/a/b"), false);
    const env = { EXECUTOR_HOST_ALLOWED_ROOT: allowed, TENVYR_WORKSPACE_ROOT: join(allowed, "runs") };
    assert.match(assertExecutionScope({ root }, env, false), /runs/);
    assert.throws(() => assertExecutionScope({ root }, env, true), { code: "UNAUTHORIZED_TARGET" });
    for (const path of [`${allowed}-other`, join(link, "missing"), join(root, "runs")]) {
      assert.throws(() => assertExecutionScope({ root }, { ...env, TENVYR_WORKSPACE_ROOT: path }, false),
        { code: "UNAUTHORIZED_TARGET" });
    }
  });

  test("finds the Git root from a nested directory whose path contains spaces", () => {
    const root = makeRepo({ name: "orders api with spaces" });
    try {
      const nested = join(root, "packages", "deep nested", "src");
      mkdirSync(nested, { recursive: true });
      const repo = resolveRepo(nested);
      assert.equal(samePath(repo.root, root), true);
      assert.equal(repo.branch, "main");
      assert.equal(repo.detached, false);
      assert.equal(repo.dirty, false);
      assert.match(repo.headSha, /^[0-9a-f]{40}$/);
    } finally {
      cleanup(root);
    }
  });

  test("rejects a directory that is not a Git repository", () => {
    const dir = tempDir();
    try {
      assert.throws(
        () => resolveRepo(dir),
        (error) => error instanceof LocalError && error.code === "NOT_A_GIT_REPOSITORY",
      );
    } finally {
      cleanup(dir);
    }
  });

  test("reports dirty paths without ever stashing them", () => {
    const root = makeRepo();
    try {
      writeFileSync(join(root, "untracked.txt"), "kept\n");
      writeFileSync(join(root, "README.md"), "changed\n");
      const repo = resolveRepo(root);
      assert.equal(repo.dirty, true);
      const paths = repo.dirtyEntries.map((entry) => entry.path).sort();
      assert.deepEqual(paths, ["README.md", "untracked.txt"]);
      // The checkout is untouched: the edit is still there.
      assert.equal(repo.headSha, git(root, ["rev-parse", "HEAD"]));
    } finally {
      cleanup(root);
    }
  });

  test("reports a detached HEAD instead of inventing a branch", () => {
    const root = makeRepo();
    try {
      const head = git(root, ["rev-parse", "HEAD"]);
      git(root, ["checkout", "--detach", head]);
      const repo = resolveRepo(root);
      assert.equal(repo.detached, true);
      assert.equal(repo.branch, null);
    } finally {
      cleanup(root);
    }
  });

  test("rejects a repository with no commit", () => {
    const root = makeRepo({ commit: false });
    try {
      assert.throws(
        () => resolveRepo(root),
        (error) => error instanceof LocalError && error.code === "EMPTY_REPOSITORY",
      );
    } finally {
      cleanup(root);
    }
  });

  test("parses porcelain -z records and renames without splitting paths", () => {
    const entries = parseDirtyEntries(" M src/a.ts\0?? new file.txt\0R  renamed.ts\0old.ts\0");
    assert.deepEqual(
      entries.map((entry) => entry.path),
      ["src/a.ts", "new file.txt", "renamed.ts"],
    );
  });
});
