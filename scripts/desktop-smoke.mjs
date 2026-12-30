// Run from the repo root on a disposable Linux runner with WebKitWebDriver.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const children = [];
const token = randomBytes(32).toString("hex");
const paired = { TENVYR_DESKTOP_TOKEN: token };
const auth = { Origin: "tauri://localhost", Authorization: "Bearer " + token };
const gateway = "http://127.0.0.1:7315/desktop";
const driver = "http://127.0.0.1:4444";
let session;

function start(command, args, env) {
  const child = spawn(command, args, { stdio: "inherit", env: {
    PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8", ...env,
  } });
  children.push(child);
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
  const saved = await fetch(gateway + "/api/workbench/workspaces", { headers: auth }).then(r => r.json());
  assert.ok(saved.workspaces.some(w => w.path === process.cwd()), "workspace must persist");
  await waitFor("run link", () => execute("return !!document.querySelector('a[href^=\"#/runs/new?workspaceId=\"]')"));
  await execute("document.querySelector('a[href^=\"#/runs/new?workspaceId=\"]').click()");
  await waitFor("preselected workspace", () => execute(`return [...document.querySelectorAll('select')].some(
    select => select.value && select.value === new URLSearchParams(location.hash.split('?')[1]).get('workspaceId'))`));
  console.log("Desktop workspace receipt, persistence and new-run navigation passed.");
}

try {
  assert.equal(process.env.POSTGRES_DB, "tenvyr_desktop_test", "Use a disposable desktop test database");
  start("sh", ["scripts/java-backend.sh", "control-plane"], {
    POSTGRES_HOST: "127.0.0.1", POSTGRES_DB: process.env.POSTGRES_DB, POSTGRES_USER: "postgres",
    POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD, HTTP_AGENT_CALLBACK_SECRET: randomBytes(32).toString("hex"),
  });
  start("sh", ["scripts/java-backend.sh", "gateway"], paired);
  await waitFor("control plane", async () => (await (await fetch("http://127.0.0.1:3001/health")).json()).data.ready);
  await waitFor("desktop gateway", async () => (await fetch(gateway + "/health", { headers: auth })).ok);
  assert.equal((await fetch(gateway + "/health")).status, 403);
  assert.equal((await fetch(gateway + "/api/fs/dirs", { headers: auth })).status, 404);
  start("WebKitWebDriver", ["--port=4444"], {
    ...paired, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, TAURI_WEBVIEW_AUTOMATION: "true",
    WEBKIT_DISABLE_DMABUF_RENDERER: "1",
  });
  await waitFor("driver", async () => (await fetch(driver + "/status")).ok);
  session = (await webdriver("/session", { capabilities: { alwaysMatch: {
    "webkitgtk:browserOptions": { binary: resolve("desktop/target/debug/tenvyr-desktop") },
  } } })).sessionId;
  await exercise((script, ...args) => webdriver("/session/" + session + "/execute/sync", { script, args }));
  const denied = await webdriver("/session/" + session + "/execute/async", {
    script: `const done = arguments[0];
      window.__TAURI_INTERNALS__.invoke("gateway_request", {method: "GET", path: "/api/fs/dirs", body: null})
        .then(() => done(false), () => done(true));`, args: [],
  });
  assert.equal(denied, true, "renderer must not browse the host through IPC");
  await webdriver("/session/" + session);
  session = undefined;
  assert.ok((await fetch(gateway + "/health", { headers: auth })).ok, "window close leaves services running");
} finally {
  if (session) await webdriver("/session/" + session).catch(() => {});
  for (const child of children.reverse()) child.kill();
}
