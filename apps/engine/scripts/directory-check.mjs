// Run only on the disposable Windows GitHub runner. Install and initialize two real ACP registry entries.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { SignInNeeded } from "../src/agents.ts";
import { openDb } from "../src/db.ts";
import { createEngine } from "../src/engine.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "run registry agent checks on the disposable GitHub runner");
assert.equal(process.platform, "win32");

// Deliberately include spaces to exercise the same quoted command path Arcex saves for a Windows user.
const home = mkdtempSync(path.join(os.tmpdir(), "Arcex Directory Check "));
const roaming = path.join(home, "roaming");
const local = path.join(home, "local");
mkdirSync(roaming);
mkdirSync(local);
const env = {
  Path: process.env.Path,
  PATHEXT: process.env.PATHEXT,
  SystemRoot: process.env.SystemRoot,
  ComSpec: process.env.ComSpec,
  HOME: home,
  USERPROFILE: home,
  APPDATA: roaming,
  LOCALAPPDATA: local,
  TEMP: home,
  TMP: home,
  UV_PYTHON: "3.13",
  UV_CACHE_DIR: path.join(home, "uv-cache"),
};
// The engine's real launcher inherits its environment. Isolate it before either saved agent is started.
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);

async function initialize(installed) {
  // Same shell launch as a directory agent in Arcex. The environment contains only runner paths and agent options.
  const child = spawn(installed.command, [], { cwd: home, env: { ...env, ...installed.env }, shell: true, windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-1500)));
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout });
  let deadline;
  try {
    await new Promise((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error(`${installed.name} timed out initializing ACP. ${stderr}`)), 180_000);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`${installed.name} exited before initializing ACP (${code}). ${stderr}`)));
      lines.on("line", (line) => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.id !== 1) return;
        if (message.error) return reject(new Error(`${installed.name} refused initialization: ${message.error.message}`));
        if (message.result?.protocolVersion !== 1) return reject(new Error(`${installed.name} didn't negotiate ACP 1`));
        resolve();
      });
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "arcex", version: "0.1.0" } },
      }) + "\n");
    });
    console.log(`${installed.name} ${installed.directory.version} initialized ACP 1 from its saved command`);
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null) {
      await new Promise((resolve) => execFile("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, resolve));
    }
  }
}

function openEngine() {
  const db = openDb(home);
  const engine = createEngine(db, { version: "directory-check", dataDir: home, projectsDir: home }, { script: "unused", toolboxFile: "unused" }, () => {});
  return { call: engine.handle, close: () => { engine.close(); db.close(); } };
}

const instance = openEngine();
let settings;
try {
  const agents = await instance.call("agents.directory", { refresh: true });
  assert.equal(agents.find((entry) => entry.id === "goose")?.runs, "binary");
  assert.equal(agents.find((entry) => entry.id === "fast-agent")?.runs, "uvx");
  const registry = JSON.parse(readFileSync(path.join(home, "agent-directory.json"), "utf8"));
  const { version, distribution } = registry.agents.find((entry) => entry.id === "goose");
  const target = distribution.binary["windows-x86_64"];
  assert.match(target.archive, /\.zip$/i);
  assert.match(target.sha256, /^[a-f0-9]{64}$/i, "the real Windows ZIP carries a checksum");
  const added = await instance.call("agents.addFromDirectory", { id: "goose" });
  assert.equal(added.agents.find((entry) => entry.id === "dir-goose")?.directory.version, version);
  assert.ok(statSync(path.join(home, "agents", "goose", version, target.cmd)).isFile(), "the checksummed ZIP is unpacked at the registry's executable path");
  console.log(`Goose ${version} downloaded, checksum checked and unpacked`);
  settings = await instance.call("agents.addFromDirectory", { id: "fast-agent" });
  assert.match(settings.agents.find((entry) => entry.id === "dir-fast-agent").command, /^uvx /);
} finally {
  instance.close();
}

const reopened = openEngine();
try {
  const saved = (await reopened.call("state.get", {})).settings.agents;
  assert.equal(saved.length, 2);
  assert.deepEqual(saved, settings.agents, "the directory agents retain their command, environment and version across engine restart");
  const goose = saved.find((agent) => agent.id === "dir-goose");
  await initialize(goose);

  // Start Fast Agent on an empty uv cache through the same engine request that reads its model list in Arcex.
  const fast = saved.find((agent) => agent.id === "dir-fast-agent");
  const started = Date.now();
  try {
    await reopened.call("agents.models", { agentId: fast.id });
    console.log(`${fast.name} ${fast.directory.version} initialized ACP and opened a session from its saved command in ${Date.now() - started} ms`);
  } catch (error) {
    if (!(error instanceof SignInNeeded)) throw error;
    console.log(`${fast.name} ${fast.directory.version} initialized ACP from its saved command in ${Date.now() - started} ms and requires sign-in to open a session`);
  }
} finally {
  reopened.close();
}
