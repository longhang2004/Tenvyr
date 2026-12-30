// A real offline CLI process. It only writes the tracked marker in the test lease.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv[2] === "probe") {
  console.log("desktop-fixture-1");
} else {
  const { input } = JSON.parse(readFileSync(0, "utf8"));
  const { iterationNumber } = input;
  if (input.role === "planner") {
    console.log(JSON.stringify({
      schemaVersion: 1, iterationNumber, baseRevision: input.planRevision, reason: "desktop test",
      tasks: [{ taskId: "edit-" + iterationNumber, agent: "conn__worker", connectionId: "conn:worker", input: {},
        required: true, reason: "exercise worktree" }],
    }));
  } else if (input.role === "verifier") {
    console.log(JSON.stringify({
      schemaVersion: 1, iterationId: input.context.iterationId, iterationNumber, evidenceRefs: [],
      action: iterationNumber === 1 ? "WAIT_FOR_HUMAN" : "ACCEPT", reason: "Review test change",
    }));
  } else {
    const cwd = process.cwd();
    assert.ok(cwd.startsWith(join(process.argv[2], "worktrees") + "/"));
    assert.equal(process.env.TENVYR_DESKTOP_TOKEN, undefined);
    assert.equal(process.env.POSTGRES_PASSWORD, undefined);
    assert.match(readFileSync("desktop-check.txt", "utf8"), /^desktop fixture/);
    writeFileSync("desktop-check.txt", "desktop fixture changed\n");
    console.log(JSON.stringify({ cwd }));
  }
}
