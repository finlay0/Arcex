// Checks a packaged build without showing anything: `node scripts/smoke-packaged.mjs` after `package`.
// Used by the desktop workflow on macOS and Linux runners, where nobody can look, and works on Windows too.
//
// 1. The engine starts in the app's own Node and serves the client.
// 2. The client's connection rejects workspace access before sign-in.
// 3. The terminal's native package starts a shell.
// 4. Both agent adapters answer an ACP initialize (no sign-in needed for that).
// 5. The app opens a hidden window and saves a picture of it (ARCEX_SHOT), written to build/out/smoke.png.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(desktop, "build", "out");

function findApp() {
  if (process.platform === "darwin") {
    const dir = readdirSync(out).find((name) => name.startsWith("mac") && existsSync(path.join(out, name, "Arcex.app")));
    if (!dir) throw new Error("no Arcex.app in build/out");
    const bundle = path.join(out, dir, "Arcex.app");
    return { exe: path.join(bundle, "Contents", "MacOS", "Arcex"), resources: path.join(bundle, "Contents", "Resources") };
  }
  const dir = path.join(out, process.platform === "win32" ? "win-unpacked" : "linux-unpacked");
  const exe = readdirSync(dir).map((name) => path.join(dir, name)).find((file) => /^arcex(\.exe)?$/i.test(path.basename(file)) && statSync(file).isFile());
  if (!exe) throw new Error(`no Arcex program in ${dir}`);
  return { exe, resources: path.join(dir, "resources") };
}

const { exe, resources } = findApp();
const scratch = mkdtempSync(path.join(os.tmpdir(), "arcex-smoke-"));
const asNode = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
const results = [];
const check = async (name, work) => {
  const started = Date.now();
  try {
    const detail = await work();
    results.push({ name, ok: true, detail, ms: Date.now() - started });
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error), ms: Date.now() - started });
  }
};

/** Runs the app's Node with a script and resolves with what it printed, or rejects after `ms`. */
function node(args, { ms = 20_000, input, until, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env: { ...asNode, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    const done = (error) => {
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(output);
    };
    const timer = setTimeout(() => done(new Error(`timed out: ${output.slice(-400)}`)), ms);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (until?.test(output)) done();
    });
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("exit", () => (until ? done(new Error(`exited early: ${output.slice(-400)}`)) : done()));
    if (input) child.stdin.write(input);
  });
}

// 1 and 2: the engine and the client's connection.
await check("engine starts and serves the client", async () => {
  const child = spawn(exe, [path.join(resources, "engine", "dist", "main.js")], {
    cwd: path.join(resources, "engine"),
    env: { ...asNode, ARCEX_DATA_DIR: path.join(scratch, "data"), ARCEX_ENGINE_PORT: "0", ARCEX_VERSION: "smoke" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const url = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error(`no ready line: ${output.slice(-400)}`)), 20_000);
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = output.match(/ARCEX_ENGINE_READY (\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("exit", (code) => reject(new Error(`engine exited ${code}: ${output.slice(-400)}`)));
    });
    const page = await (await fetch(url)).text();
    if (!page.includes('id="root"')) throw new Error("the client page didn't load");
    const denied = await new Promise((resolve, reject) => {
      // The engine only takes connections from its own page, which a browser marks with its Origin.
      const socket = new WebSocket(`${url.replace(/^http/, "ws").replace(/\/$/, "")}/ws`, { headers: { origin: new URL(url).origin } });
      const timer = setTimeout(() => reject(new Error("no answer on the connection")), 10_000);
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "state.get", params: {} }));
      socket.onmessage = (message) => {
        const data = JSON.parse(String(message.data));
        if (data.id !== 1) return;
        clearTimeout(timer);
        socket.close();
        if (data.error) resolve(data.error);
        else reject(new Error("the workspace opened without a verified account"));
      };
      socket.onerror = () => reject(new Error("connection failed"));
    });
    if (!denied.includes("Sign in to Arcex")) throw new Error(denied);
    return `${url}, workspace locked`;
  } finally {
    child.kill();
  }
});

// 3: the terminal's native package, loaded the way the engine loads it.
await check("terminal starts a shell", async () => {
  const pty = path.join(resources, "engine", "node_modules", "@lydell", "node-pty");
  const shellCommand = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/d", "/c", "echo ARCEX_PTY_OK"] : ["-c", "echo ARCEX_PTY_OK"];
  const script = `const pty = require(${JSON.stringify(pty)}); const term = pty.spawn(${JSON.stringify(shellCommand)}, ${JSON.stringify(shellArgs)}, {}); term.onData((d) => process.stdout.write(d)); term.onExit(() => setTimeout(() => process.exit(0), 100));`;
  const output = await node(["-e", script], { until: /ARCEX_PTY_OK/ });
  return output.includes("ARCEX_PTY_OK") ? "echo came back" : output;
});

// 4: the bundled adapters answer before any sign-in.
for (const adapter of ["claude-agent-acp", "codex-acp"]) {
  await check(`${adapter} answers initialize`, async () => {
    const request = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`;
    // The engine always names the user's own Claude Code and Codex (vendorCli.ts). Codex's adapter starts Codex
    // straight away, so it must be installed where this runs (the workflow installs it); Claude's waits for a session.
    const output = await node([path.join(resources, "engine", "adapters", `${adapter}.mjs`)], { input: request, until: /"protocolVersion"/, env: { CLAUDE_CODE_EXECUTABLE: "claude", CODEX_PATH: process.env.CODEX_PATH ?? "codex" } });
    return output.match(/"protocolVersion":\d+/)?.[0] ?? "answered";
  });
}

// 5: the whole app, with a hidden window.
await check("app opens a window and draws the client", async () => {
  const shot = path.join(out, "smoke.png");
  rmSync(shot, { force: true });
  rmSync(`${shot}.txt`, { force: true });
  await new Promise((resolve, reject) => {
    // A Mac stalls a window that was never shown, so there (a build machine's screen, which nobody sees) it shows.
    const env = {
      ...process.env,
      ...(process.platform === "darwin" ? {} : { ARCEX_HIDDEN: "1" }),
      ARCEX_SHOT: shot,
      ARCEX_DATA_DIR: path.join(scratch, "app-data"),
      ARCEX_USER_DATA: path.join(scratch, "window"),
      ARCEX_ENGINE_PORT: "0",
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(exe, process.platform === "linux" ? ["--no-sandbox"] : [], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output = (output + chunk).slice(-3000)));
    child.stderr.on("data", (chunk) => (output = (output + chunk).slice(-3000)));
    const timer = setTimeout(() => {
      // On a Mac, where the main thread waits says why it stalled.
      let stack = "";
      if (process.platform === "darwin" && child.pid) {
        const sampled = spawnSync("sample", [String(child.pid), "2", "-mayDie"], { encoding: "utf8", timeout: 30_000 });
        const text = `${sampled.stdout ?? ""}`;
        const main = text.indexOf("Thread_");
        stack = main === -1 ? text.slice(0, 4000) : text.slice(main, main + 6000);
      }
      child.kill();
      reject(new Error(`the app didn't save its picture within 60 s. Its output:
${output}
${stack}`));
    }, 60_000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  // The page's text proves the client drew; the picture is for a person to look at, when the machine can take one.
  const text = existsSync(`${shot}.txt`) ? readFileSync(`${shot}.txt`, "utf8") : "";
  if (!/Arcex|New thread/.test(text)) throw new Error(`the window drew no Arcex page (text: ${JSON.stringify(text.slice(0, 200))})`);
  const picture = existsSync(shot) && statSync(shot).size > 10_000 ? `${Math.round(statSync(shot).size / 1024)} KB picture at build/out/smoke.png` : "no picture (the machine stalled the capture)";
  return `page drew (${text.length} characters of text); ${picture}`;
});

rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
for (const result of results) console.log(`${result.ok ? "ok  " : "FAIL"} ${result.name} (${result.ms} ms): ${result.detail}`);
process.exit(results.every((result) => result.ok) ? 0 : 1);
