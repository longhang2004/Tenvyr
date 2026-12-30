// Run with node --test on an idle Linux machine after pnpm backend:build.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { team, desktopApi, until } from "./desktop-journey.mjs";

const run = promisify(execFile);

test("desktop ownership, concurrent start, recovery, pending work and persistence", async () => {
  const home = mkdtempSync(join(tmpdir(), "tenvyr lifecycle "));
  const data = join(home, ".local/share/tenvyr-desktop");
  const state = join(data, "runtime.json");
  const command = async action => JSON.parse((await run(process.execPath, ["desktop/runtime.mjs", action],
    { env: { ...process.env, HOME: home } })).stdout);
  const blocker = createServer();
  try {
    await once(blocker.listen(7315, "127.0.0.1"), "listening");
    await assert.rejects(command("up"), /Port already in use/);
    assert.equal(blocker.listening, true);
    blocker.close();
    const starts = await Promise.all([command("up"), command("up")]);
    assert.deepEqual(starts.map(r => r.started.length).sort(), [0, 4]);
    const pids = await command("status");
    const record = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(statSync(state).mode & 0o777, 0o600);
    for (const field of ["version", "processes"]) {
      const altered = structuredClone(record);
      if (field === "version") altered.version = "wrong";
      else altered.processes.gateway.start = "stale";
      writeFileSync(state, JSON.stringify(altered));
      try { await assert.rejects(command("up"), /differs|Port already in use/); }
      finally { writeFileSync(state, JSON.stringify(record)); }
    }
    const api = desktopApi(data);
    const launch = await team(home, api);
    const decide = (current, approve) => api("/workbench/commands/waits/" + current.runId, {
      approve, expectedWaitReason: current.waitReason, expectedIterationNumber: current.currentIterationNumber,
      idempotencyKey: "wait-" + current.runId,
    });
    await launch("deny", async current => {
      await assert.rejects(command("stop"), /active work/);
      assert.deepEqual(await command("status"), pids);
      await decide(current, false);
    });
    const tree = await launch("resume", async current => {
      process.kill(pids.gateway, "SIGKILL");
      await until(async () => !(await command("status")).gateway);
      assert.deepEqual((await command("up")).started, ["gateway"]);
      await decide(current, true);
    });
    await command("stop");
    assert.ok(Object.values(await command("status")).every(p => p === null));
    await command("up");
    const reopened = await desktopApi(data)("/workbench/executions?page=1");
    assert.deepEqual(reopened.items.map(r => r.coordinationPhase).sort(), ["ACCEPTED", "FAILED"]);
    assert.equal(readFileSync(join(tree, "desktop-check.txt"), "utf8"), "desktop fixture changed\n");
    for (const name of Object.keys(pids)) {
      const log = readFileSync(join(data, ".tenvyr/logs", name + ".log"), "utf8");
      for (const key of ["database", "callback", "bearer", "pairing"]) assert.ok(!log.includes(record[key]));
    }
  } finally {
    if (blocker.listening) blocker.close();
    await command("stop");
    rmSync(home, { recursive: true, force: true });
  }
});
