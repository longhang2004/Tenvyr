import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseArgs, tightenBounds } from "../src/main.mjs";
import { TEMPLATE_BOUNDS } from "../src/team.mjs";

describe("argument parsing", () => {
  test("Codex writes need one explicit isolated worker and session consent", () => {
    const write = ["--codex-worker-write", "--codex-session-hours", "1"];
    assert.throws(() => parseArgs(["--codex-worker-write", "--workers", "conn:codex"]));
    assert.throws(() => parseArgs(write));
    assert.throws(() => parseArgs([...write, "--workers", "a,b"]));
    assert.throws(() => parseArgs([...write, "--workers", "a", "--shared"]));
    assert.throws(() => parseArgs([...write, "--workers", "a", "--workers-per-iteration", "2"]));
  });
  test("defaults to one run with the software-engineering template", () => {
    const parsed = parseArgs([]);
    assert.equal(parsed.command, "run");
    assert.equal(parsed.options.template, "software-engineering");
    assert.deepEqual(parsed.options.workers, []);
    assert.equal(parsed.options.dryRun, false);
  });

  test("accepts inline and separated option values", () => {
    const parsed = parseArgs([
      "--goal=fix the retry",
      "--planner",
      "conn:a",
      "--workers",
      "conn:b,conn:c",
      "--deadline-minutes",
      "20",
    ]);
    assert.equal(parsed.options.goal, "fix the retry");
    assert.equal(parsed.options.planner, "conn:a");
    assert.deepEqual(parsed.options.workers, ["conn:b", "conn:c"]);
    assert.equal(parsed.options.bounds.loopDeadlineMs, 1_200_000);
  });

  test("resume requires an execution id", () => {
    const parsed = parseArgs(["resume", "exec-1"]);
    assert.equal(parsed.command, "resume");
    assert.equal(parsed.executionId, "exec-1");
    assert.throws(() => parseArgs(["resume"]), /resume requires an execution ID/);
  });

  test("rejects unknown options and junk positionals", () => {
    assert.throws(() => parseArgs(["--nope"]), /unknown option --nope/);
    assert.throws(() => parseArgs(["please-run"]), /unexpected argument/);
    assert.throws(() => parseArgs(["--workers-per-iteration", "0"]), /positive integer/);
  });
});

describe("template bounds", () => {
  test("tightening keeps the frozen bounds", () => {
    const bounds = tightenBounds(TEMPLATE_BOUNDS, { maxIterations: 2, loopDeadlineMs: 600_000 });
    assert.equal(bounds.maxIterations, 2);
    assert.equal(bounds.loopDeadlineMs, 600_000);
    assert.equal(bounds.maxTotalWorkers, TEMPLATE_BOUNDS.maxTotalWorkers);
  });

  test("widening a bound is refused, never silently clamped", () => {
    assert.throws(
      () => tightenBounds(TEMPLATE_BOUNDS, { maxIterations: TEMPLATE_BOUNDS.maxIterations + 1 }),
      /exceeds the template bound/,
    );
    assert.throws(() => tightenBounds(TEMPLATE_BOUNDS, { nope: 1 }), /unknown bound/);
  });
});
