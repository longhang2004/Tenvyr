// Use a trusted checkout or a previously verified install, never the incoming directory.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { check, data, requireStopped, root, save, withLock } from "../desktop/runtime.mjs";

const releases = join(data, "releases");
const current = join(data, "current");
const trust = join(data, "trust.json");
const entry = join(dirname(data), "applications/io.tenvyr.workbench.desktop");
const binary = "desktop/target/release/tenvyr-desktop";
const [command, input, argument, signingKey] = process.argv.slice(2);
const platform = "linux-x64";
const validVersion = v => typeof v === "string" && /^(0|[1-9]\d{0,7})(\.(0|[1-9]\d{0,7})){2}$/.test(v);
const compare = (a, b) => {
  const right = b.split(".");
  for (const [i, n] of a.split(".").entries()) if (+n !== +right[i]) return +n - right[i];
  return 0;
};
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function digest(dir) {
  check(lstatSync(dir).isDirectory(), "Expected a real directory");
  const entries = [];
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory())
    .map(entry => relative(dir, join(entry.parentPath, entry.name))).sort();
  for (const path of paths) {
    const file = join(dir, path);
    const stat = lstatSync(file);
    check(stat.isFile() && stat.nlink === 1, "Package contains a link or special file");
    entries.push([path, stat.mode & 0o111, hash(readFileSync(file))]);
  }
  return hash(JSON.stringify(entries));
}

function pack() {
  check(process.platform + "-" + process.arch === platform && validVersion(argument), "Expected Linux x86-64 and version X.Y.Z");
  check(lstatSync(signingKey).isFile() && !(lstatSync(signingKey).mode & 0o077), "Signing key must be private");
  const key = createPrivateKey(readFileSync(signingKey));
  check(key.asymmetricKeyType === "ed25519", "Expected Ed25519 signing key");
  const destination = resolve(input);
  mkdirSync(destination, { mode: 0o700 });
  const app = join(destination, "app");
  check((lstatSync(join(root, binary)).mode & 0o111) !== 0, "Build a native release first");
  const files = [binary, "scripts/desktop-release.mjs", "desktop/icons/icon.png", "desktop/runtime.mjs", "packages/cli/src/repo.mjs",
    "packages/cli/src/stack.mjs", "backend/executor-host/native/tenvyr-process-launcher"];
  for (const module of ["control-plane", "executor-host", "gateway"]) {
    for (const folder of ["classes", "dependency"]) files.push("backend/" + module + "/target/" + folder);
  }
  for (const path of files) {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    cpSync(join(root, path), join(app, path), { recursive: true, force: false, errorOnExist: true });
  }
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const manifest = { product: "io.tenvyr.workbench", format: 1, version: argument, platform, revision,
    schema: digest(join(root, "backend/platform/src/main/resources/db")), payload: digest(app) };
  const bytes = Buffer.from(JSON.stringify(manifest));
  writeFileSync(join(destination, "release.json"), bytes);
  writeFileSync(join(destination, "release.sig"), sign(null, bytes, key));
  return manifest;
}

function inspect(dir, key, schema) {
  check(lstatSync(dir).isDirectory() && readdirSync(dir).sort().join(",") === "app,release.json,release.sig",
    "Unexpected release layout");
  for (const file of ["release.json", "release.sig"]) {
    const st = lstatSync(join(dir, file));
    check(st.isFile() && st.size <= 4096, "Invalid release metadata");
  }
  const bytes = readFileSync(join(dir, "release.json"));
  const publicKey = createPublicKey(key);
  check(publicKey.asymmetricKeyType === "ed25519" && verify(null, bytes, publicKey, readFileSync(join(dir, "release.sig"))),
    "Invalid desktop release signature");
  const manifest = JSON.parse(bytes);
  check(manifest.product === "io.tenvyr.workbench" && manifest.platform === platform && manifest.format === 1 &&
    validVersion(manifest.version) && /^[a-f0-9]{40}$/.test(manifest.revision) && /^[a-f0-9]{64}$/.test(manifest.schema),
    "Incompatible desktop release");
  check(!schema || schema === manifest.schema, "Migration set differs. A separate database upgrade is required.");
  check(digest(join(dir, "app")) === manifest.payload, "Desktop payload mismatch");
  return manifest;
}

function active() {
  if (!lstatSync(current, { throwIfNoEntry: false })) return null;
  const target = readlinkSync(current);
  const version = basename(target);
  check(validVersion(version) && target === join(releases, version), "Unexpected desktop activation");
  return version;
}

function launcher() {
  const quote = path => {
    check(!/[\n\r%"`$\\]/.test(path), "Unsupported desktop launcher path");
    return '"' + path + '"';
  };
  const app = join(current, "app/desktop");
  return ["[Desktop Entry]", "Type=Application", "Name=Tenvyr Workbench", "Terminal=false",
    "Exec=" + quote(process.execPath) + " " + quote(join(app, "runtime.mjs")) + " start",
    "Icon=" + join(app, "icons/icon.png"), "Categories=Development;", ""].join("\n");
}

function activate(version) {
  const temp = join(data, ".activate-" + randomUUID());
  symlinkSync(join(releases, version), temp);
  renameSync(temp, current);
}

async function deploy() {
  if (command !== "verify") requireStopped();
  mkdirSync(releases, { recursive: true });
  check(realpathSync(releases) === releases, "Unexpected releases directory");
  const previous = active();
  const pinned = existsSync(trust) ? JSON.parse(readFileSync(trust, "utf8")) : null;
  const offered = command === "install" ? readFileSync(argument, "utf8") : null;
  if (offered !== null) check(/^-----BEGIN PUBLIC KEY-----[a-zA-Z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(offered),
    "Expected a public key in SPKI PEM format");
  const key = pinned?.key ?? offered;
  check(key && (!offered || key === offered), "Use the pinned release key");
  const installed = readdirSync(releases).filter(validVersion).sort(compare);
  if (previous) check(installed.includes(previous), "Active release is missing");
  if (existsSync(entry)) check(lstatSync(entry).isFile() && readFileSync(entry, "utf8") === launcher(),
    "Desktop entry belongs to another installation");
  if (command === "uninstall") {
    for (const v of installed) check(inspect(join(releases, v), key, pinned.schema).version === v, "Installed version mismatch");
    if (previous) unlinkSync(current);
    if (existsSync(entry)) unlinkSync(entry);
    for (const v of installed) rmSync(join(releases, v), { recursive: true });
    return { uninstalled: true, dataPreserved: true };
  }
  if (command === "rollback") {
    const version = installed.filter(v => previous && compare(v, previous) < 0).at(-1);
    check(version, "No earlier installed release");
    const old = inspect(join(releases, version), key, pinned.schema);
    check(old.version === version, "Rollback version mismatch");
    activate(version);
    return old;
  }
  check(command === "install" ? !previous : previous, "Expected install for a new desktop or upgrade for an existing one");
  let source = input;
  let latest;
  if (command === "update" || command === "verify") {
    const manifest = inspect(join(releases, previous), key, pinned.schema);
    check(manifest.version === previous, "Installed version mismatch");
    if (command === "verify") return manifest;
    check(input && resolve(input) === input && realpathSync(input) === input, "Use an absolute canonical update directory");
    latest = readdirSync(input).filter(validVersion).sort(compare).at(-1);
    if (!latest || compare(latest, previous) <= 0) return { version: previous, updated: false };
    source = join(input, latest);
  }
  const incoming = inspect(resolve(source), key, pinned?.schema);
  if (latest) check(incoming.version === latest, "Directory differs from signed version");
  const version = incoming.version;
  check(!previous || compare(version, previous) > 0, "Upgrade version must increase");
  const target = join(releases, version);
  if (installed.includes(version)) {
    const known = inspect(target, key, pinned.schema);
    check(known.version === version && known.payload === incoming.payload && known.revision === incoming.revision, "Release version cannot be replaced");
  } else {
    const stage = mkdtempSync(join(releases, ".stage-"));
    try {
      const candidate = join(stage, "candidate");
      cpSync(resolve(source), candidate, { recursive: true, force: false, errorOnExist: true });
      const copied = inspect(candidate, key, incoming.schema);
      check(copied.version === version && copied.payload === incoming.payload && copied.revision === incoming.revision,
        "Release changed while staging");
      if (!pinned) save(trust, { key, schema: incoming.schema });
      renameSync(candidate, target);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  mkdirSync(dirname(entry), { recursive: true });
  if (!existsSync(entry)) writeFileSync(entry, launcher(), { flag: "wx", mode: 0o600 });
  activate(version);
  return latest ? { ...incoming, updated: true } : incoming;
}

try {
  check(["pack", "install", "upgrade", "verify", "update", "rollback", "uninstall"].includes(command),
    "Expected pack, install, upgrade, verify, update, rollback or uninstall");
  const result = command === "pack" ? pack() : await withLock(deploy);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error("Desktop distribution:", error.message);
  process.exitCode = 1;
}
