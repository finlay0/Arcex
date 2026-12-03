// Checks D12 against a real other computer: `node apps/desktop/scripts/remote-check.mjs ssh <host>` or `... wsl <distro>`.
// Needs the staged build (`pnpm -C apps/desktop package --stage-only`). Run by .github/workflows/remote.yml; it opens no
// window and sends no agent messages.
//
// 1. The first connection copies Arcex there, starts its engine and serves the client through the tunnel.
// 2. The engine answers as the other computer: its own home folder, its folders, a terminal running there.
// 3. Closing stops the engine there; the second connection reuses the copy; a refused sign-in reads plainly.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const remote = require("../src/remote.cjs");
const WebSocket = createRequire(path.resolve(desktop, "..", "engine", "package.json"))("ws");
const [kind, name] = process.argv.slice(2);
assert.ok(kind === "ssh" || kind === "wsl", "usage: remote-check.mjs ssh|wsl <name>");
const target = { kind, name };
const resources = path.join(desktop, "build", "stage");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function client(url) {
  const origin = new URL(url).origin;
  const socket = new WebSocket(url, { origin });
  const pending = new Map();
  const heard = [];
  let next = 1;
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (typeof message.id === "number" && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if ("error" in message) reject(new Error(message.error));
      else resolve(message.result);
    } else heard.push(String(raw));
  });
  const open = new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return {
    heard,
    close: () => socket.close(),
    call: async (method, params) => {
      await open;
      const id = next++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

async function gone(url) {
  for (let tries = 0; tries < 40; tries++) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(1000) });
    } catch {
      return true;
    }
    await wait(250);
  }
  return false;
}

function enginesLeft() {
  const [file, args] = kind === "wsl" ? ["wsl.exe", ["-d", name, "--exec", "pgrep", "-f", ".arcex/engine/"]] : ["pgrep", ["-f", ".arcex/engine/"]];
  return spawnSync(file, args, { encoding: "utf8" }).stdout.trim();
}

const firstLines = [];
let started = Date.now();
const first = await remote.connect(target, { resources, status: (line) => (firstLines.push(line), console.log(`  ${line}`)) }).catch((error) => {
  console.log(`engine output there:\n${error.detail ?? "(none)"}`);
  throw error;
});
// Anything going wrong below prints what the engine there said.
process.on("exit", (code) => {
  if (!code) return;
  console.log(`engine output there:\n${first.output()}\nconnection open: ${first.alive()}`);
  if (kind === "wsl") {
    for (const args of [["-l", "-v"], ["-d", name, "--exec", "sh", "-c", "ss -ltn; pgrep -af dist/main.js"]]) {
      const result = spawnSync("wsl.exe", args);
      const raw = result.stdout ?? Buffer.alloc(0);
      console.log(`wsl ${args.join(" ")}:\n${(raw.includes(0) ? raw.toString("utf16le") : raw.toString("utf8")).replace(/\0/g, "")}`);
    }
  }
});
console.log(`connected to ${first.label} at ${first.url} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
assert.ok(firstLines.some((line) => /Copying Arcex/.test(line)), "the first connection copies Arcex there");

const page = await (await fetch(first.url)).text();
assert.match(page, /<script/i, "the client is served through the connection");

const rpc = client(first.url);
const state = await rpc.call("state.get", {});
console.log("engine there:", state.about);
assert.ok(state.about.machine?.host, "the engine says which computer it is on");
assert.match(state.about.dataDir, /\/\.arcex\/data$/, "its data stays on that computer");
const folders = await rpc.call("machine.folders", {});
assert.equal(folders.path, folders.home, "the chooser starts in that computer's home folder");
assert.ok(folders.home.startsWith("/"), "a Linux home folder");
console.log(`home ${folders.home}: ${folders.folders.length} folders`);

const project = await rpc.call("project.create", { goal: "", cwd: folders.home });
await rpc.call("settings.set", { terminal: true });
const terminal = await rpc.call("terminal.open", { projectId: project.id, cols: 80, rows: 24 }).catch((error) => error);
assert.ok(!(terminal instanceof Error), `a terminal opens there: ${terminal.message}`);
{
  await rpc.call("terminal.write", { id: terminal.id, data: "echo arcex-$((40+2)) $(uname -s)\r" });
  for (let tries = 0; tries < 40 && !rpc.heard.some((raw) => raw.includes("arcex-42 Linux")); tries++) await wait(250);
  assert.ok(rpc.heard.some((raw) => raw.includes("arcex-42 Linux")), "the terminal runs on that computer");
  console.log("terminal there: ran a command on Linux");
  await rpc.call("terminal.close", { id: terminal.id });
}
await rpc.call("project.remove", { projectId: project.id }).catch(() => {});
rpc.close();

first.close();
assert.ok(await gone(first.url), "closing the connection stops the engine there");
await wait(1500);
assert.equal(enginesLeft(), "", "nothing of Arcex is left running there");
console.log("closed: the engine there stopped");

const secondLines = [];
started = Date.now();
const second = await remote.connect(target, { resources, port: first.port, status: (line) => secondLines.push(line) });
console.log(`connected again in ${((Date.now() - started) / 1000).toFixed(1)} s: ${secondLines.join(" / ")}`);
assert.ok(!secondLines.some((line) => /Copying/.test(line)), "an unchanged build isn't copied again");
assert.equal(second.port, first.port, "the same port, so the window keeps its address");
second.close();
assert.ok(await gone(second.url));

if (kind === "ssh") {
  const refused = await remote.connect({ kind: "ssh", name: `arcex-nobody@${name.split("@").pop()}` }, { resources }).then(() => null, (error) => error.message);
  console.log(`refused sign-in reads: ${refused}`);
  assert.match(refused ?? "", /asked for a password or a key/);
}
console.log("remote check passed");
