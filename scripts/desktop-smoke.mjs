// One disposable home, a short-lived test signer and a real installed WebKit window.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gateway, headers } from "../desktop/runtime.mjs";
import { desktopApi, team } from "./desktop-journey.mjs";

const home = mkdtempSync(join(tmpdir(), "tenvyr-install-"));
const data = join(home, ".local/share/tenvyr-desktop");
const app = join(data, "current/app");
const install = (...args) => command("scripts/desktop-release.mjs", ...args);
const installed = (...args) => command(join(app, "scripts/desktop-release.mjs"), ...args);
const manage = action => command(join(app, "desktop/runtime.mjs"), action);
// A synchronous stop and restart can leave pooled sockets for the old gateway.
const testHeaders = () => ({ ...headers(record), Connection: "close" });
const driver = "http://127.0.0.1:4444";
const children = [];
let record, session;

function command(...args) {
  return JSON.parse(execFileSync(process.execPath, args, {
    env: { ...process.env, HOME: home }, encoding: "utf8", stdio: "pipe", timeout: 180_000,
  }));
}

async function waitFor(label, check) {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    for (const child of children) assert.equal(child.exitCode, null, "Desktop test service exited");
    try {
      if (await check()) return;
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }
    await sleep(250);
  }
  throw new Error("Timed out waiting for " + label);
}

async function webdriver(route, body) {
  const response = await fetch(driver + route, {
    method: body ? "POST" : "DELETE", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error("WebDriver " + value.error + " " + value.message);
  return value;
}

async function exercise(execute) {
  await waitFor("Workbench", () => execute("return !!document.querySelector('a[href=\"#/workspaces\"]')"));
  await execute("document.querySelector('a[href=\"#/workspaces\"]').click()");
  await waitFor("workspace form", () => execute("return !!document.querySelector('form input[required]')"));
  await execute(`const path = document.querySelector('form input[required]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(path, arguments[0]);
    path.dispatchEvent(new Event('input', {bubbles: true}));`, process.cwd());
  await waitFor("submit", () => execute("return !!document.querySelector('form button[type=submit]:enabled')"));
  await execute("document.querySelector('form button[type=submit]').click()");
  await waitFor("workspace receipt", () => execute("return document.body.innerText.includes('added successfully')"));
  const saved = await fetch(gateway + "/api/workbench/workspaces", { headers: testHeaders() }).then(r => r.json());
  assert.ok(saved.workspaces.some(w => w.path === process.cwd()), "workspace must persist");
  await waitFor("run link", () => execute("return !!document.querySelector('a[href^=\"#/runs/new?workspaceId=\"]')"));
  await execute("document.querySelector('a[href^=\"#/runs/new?workspaceId=\"]').click()");
  await waitFor("preselected workspace", () => execute(`return [...document.querySelectorAll('select')].some(
    select => select.value && select.value === new URLSearchParams(location.hash.split('?')[1]).get('workspaceId'))`));
  console.log("Desktop workspace receipt, persistence and new-run navigation passed.");
}

const execute = (script, ...args) => webdriver("/session/" + session + "/execute/sync", { script, args });

function sampleMemory() {
  const binary = realpathSync(join(app, "desktop/target/release/tenvyr-desktop"));
  const windowPid = readdirSync("/proc").find(pid => {
    if (!/^\d+$/.test(pid)) return false;
    try { return readlinkSync("/proc/" + pid + "/exe") === binary; }
    catch { return false; }
  });
  assert.ok(windowPid, "Expected the installed executable");
  const sample = { ...record.processes, window: { pid: windowPid } };
  for (const [name, { pid }] of Object.entries(sample)) {
    const memory = readFileSync("/proc/" + pid + "/smaps_rollup", "utf8");
    console.log(name, "RSS / PSS (KiB)", /^Rss:\s+(\d+)/m.exec(memory)[1], /^Pss:\s+(\d+)/m.exec(memory)[1]);
  }
}

async function openWindow() {
  const binary = realpathSync(join(app, "desktop/target/release/tenvyr-desktop"));
  session = (await webdriver("/session", { capabilities: { alwaysMatch: {
    "webkitgtk:browserOptions": { binary },
  } } })).sessionId;
  await waitFor("Workbench", () => execute("return !!document.querySelector('a[href=\"#/workspaces\"]')"));
}

async function closeWindow() {
  await webdriver("/session/" + session);
  session = undefined;
  assert.ok((await fetch(gateway + "/health", { headers: testHeaders() })).ok, "closing leaves services running");
}

async function inspectAndDecide(id, approve) {
  await execute("location.hash = '/runs/' + arguments[0]", id);
  const label = approve ? "Approve & Continue" : "Deny & Halt";
  const button = "Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === arguments[0] && !b.disabled)";
  await waitFor(label, () => execute("return !!" + button, label));
  await execute(button + ".click()", "View changes");
  await waitFor("worktree diff", () => execute("return document.body.innerText.includes('desktop-check.txt')"));
  // Only confirm the expected action for the exact test execution.
  await execute(`const [label, expected] = arguments;
    window.confirm = message => message.startsWith(expected);
    ${button}.click();`, label, (approve ? "Approve" : "Deny") + " coordinator wait on " + id + ", iteration 1?");
  await waitFor("recorded decision", () => execute("return document.body.innerText.includes('Coordinator decision recorded.')"));
}

try {
  const key = join(home, "test.key"), pub = join(home, "test.pub");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(key, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  writeFileSync(pub, publicKey.export({ format: "pem", type: "spki" }));
  const first = join(home, "0.1.0"), second = join(home, "0.1.10");
  install("pack", first, "0.1.0", key);
  install("pack", second, "0.1.10", key);
  const foreign = join(home, "foreign.pub");
  writeFileSync(foreign, generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }));
  assert.throws(() => install("install", first, key), /public key/);
  assert.throws(() => install("install", first, foreign), /signature/);
  assert.equal(install("install", first, pub).version, "0.1.0");
  const active = realpathSync(app);
  assert.equal(install("verify").version, "0.1.0");
  const mislabelled = join(home, "0.2.0");
  symlinkSync(second, mislabelled);
  assert.throws(() => installed("update", home), /Unexpected release layout/);
  rmSync(mislabelled);
  const originalPayload = readFileSync(join(active, "desktop/runtime.mjs"));
  writeFileSync(join(active, "desktop/runtime.mjs"), "modified");
  assert.throws(() => install("verify"), /payload mismatch/);
  writeFileSync(join(active, "desktop/runtime.mjs"), originalPayload);
  for (const file of ["release.json", "app/desktop/runtime.mjs"]) {
    const path = join(second, file), original = readFileSync(path);
    writeFileSync(path, "modified");
    assert.throws(() => installed("update", home), /signature|payload mismatch/);
    assert.equal(realpathSync(app), active);
    writeFileSync(path, original);
  }

  const link = join(second, "app/redirect");
  symlinkSync(home, link);
  assert.throws(() => install("upgrade", second), /link or special file/);
  rmSync(link);
  const metadata = join(second, "release.json"), signature = join(second, "release.sig");
  const bytes = readFileSync(metadata);
  const incompatible = Buffer.from(JSON.stringify({ ...JSON.parse(bytes), schema: "0".repeat(64) }));
  writeFileSync(metadata, incompatible);
  writeFileSync(signature, sign(null, incompatible, privateKey));
  assert.throws(() => install("upgrade", second), /Migration set differs/);
  assert.equal(realpathSync(app), active);
  writeFileSync(metadata, bytes);
  writeFileSync(signature, sign(null, bytes, privateKey));
  const started = performance.now();
  assert.equal(manage("up").started.length, 4);
  console.log("Installed backend readiness (ms)", Math.round(performance.now() - started));
  record = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  assert.throws(() => install("upgrade", second), /Stop the owned/);
  assert.equal((await fetch(gateway + "/health", { headers: { Connection: "close" } })).status, 403);
  assert.equal((await fetch(gateway + "/api/fs/dirs", { headers: testHeaders() })).status, 404);
  children.push(spawn("WebKitWebDriver", ["--port=4444"], { stdio: "inherit", env: {
    HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8", DISPLAY: process.env.DISPLAY,
    XAUTHORITY: process.env.XAUTHORITY, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    TENVYR_DESKTOP_TOKEN: record.pairing, TAURI_WEBVIEW_AUTOMATION: "true", WEBKIT_DISABLE_DMABUF_RENDERER: "1",
  } }));
  await waitFor("driver", async () => (await fetch(driver + "/status")).ok);
  const opening = performance.now();
  await openWindow();
  console.log("WebDriver session to Workbench navigation (ms)", Math.round(performance.now() - opening));
  sampleMemory();
  await execute("document.querySelector('a[href=\"#/monitoring\"]').click()");
  await waitFor("paired monitoring", () => execute(`return document.querySelector("main").innerText.includes("Current workload")
    && document.querySelector("main").innerText.includes("No active alerts")
    && [...document.querySelectorAll(".monitor-services dd")].filter(item => item.textContent === "Ready").length === 2`));
  await exercise(execute);
  const denied = await webdriver("/session/" + session + "/execute/async", {
    script: `const done = arguments[0];
      window.__TAURI_INTERNALS__.invoke("gateway_request", {method: "GET", path: "/api/fs/dirs", body: null})
        .then(() => done(false), () => done(true));`, args: [],
  });
  assert.equal(denied, true, "renderer must not browse the host through IPC");
  const launch = await team(home, desktopApi(data));
  await launch("deny", (_, id) => inspectAndDecide(id, false));
  const tree = await launch("resume", async (_, id) => {
    await closeWindow();
    assert.equal(manage("up").reused.length, 4);
    await openWindow();
    await inspectAndDecide(id, true);
  });
  await closeWindow();
  manage("stop");
  assert.equal(installed("update", home).version, "0.1.10");
  assert.equal(installed("update", home).updated, false);
  assert.equal(installed("verify").version, "0.1.10");
  assert.notEqual(realpathSync(app), active);
  assert.throws(() => command(join(active, "desktop/runtime.mjs"), "up"), /no longer active/);
  assert.throws(() => install("upgrade", first), /must increase/);
  manage("up");
  const saved = await desktopApi(data)("/workbench/executions?page=1");
  assert.deepEqual(saved.items.map(item => item.coordinationPhase).sort(), ["ACCEPTED", "FAILED"]);
  manage("stop");
  assert.equal(install("rollback").version, "0.1.0");
  assert.equal(realpathSync(app), active);
  assert.equal(install("uninstall").dataPreserved, true);
  assert.ok(!existsSync(app) && !existsSync(join(home, ".local/share/applications/io.tenvyr.workbench.desktop")));
  assert.equal(readFileSync(join(tree, "desktop-check.txt"), "utf8"), "desktop fixture changed\n");
  assert.ok(existsSync(join(data, "postgres/PG_VERSION")));
  console.log("Signed install, denied update, decisions, diff, reopen, upgrade, rollback and data-preserving uninstall passed.");
} catch (error) {
  console.error("Desktop smoke failed:", error.message);
  throw error;
} finally {
  if (session) await webdriver("/session/" + session).catch(() => {});
  for (const child of children) child.kill();
  try {
    if (existsSync(app)) manage("stop");
    rmSync(home, { recursive: true, force: true });
  } catch (error) {
    console.error("Desktop test cleanup failed. Check", home, error.message);
    process.exitCode = 1;
  }
}
