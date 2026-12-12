// Checks D12 against a real other computer: `node apps/desktop/scripts/remote-check.mjs ssh <host>` or `... wsl <distro>`.
// Needs the staged build (`pnpm -C apps/desktop package --stage-only`). .github/workflows/remote.yml also runs
// this script as an Electron entry point for the SSH desktop check, with both windows hidden.
//
// 1. The first connection copies Arcex there, starts its engine and serves the client through the tunnel.
// 2. The engine answers as the other computer: its own home folder, its folders, a terminal running there.
// 3. Closing stops the engine there; the second connection reuses the copy; a refused sign-in reads plainly.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const remote = require("../src/remote.cjs");
const { listenForAccountCallback } = require("../src/account-callback.cjs");
const WebSocket = createRequire(path.resolve(desktop, "..", "engine", "package.json"))("ws");
const [kind, name] = process.versions.electron ? ["ssh", process.env.ARCEX_CHECK_SSH_HOST] : process.argv.slice(2);
assert.ok(kind === "ssh" || kind === "wsl", "usage: remote-check.mjs ssh|wsl <name>");
assert.ok(name, "a remote computer is required");
const target = { kind, name };
const resources = path.join(desktop, "build", "stage");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The account authority runs on the same loopback as the checked engine. WSL needs its own loopback server.
function serveFixture() {
  const { createServer } = require("node:http");
  const { createHash, randomBytes } = require("node:crypto");
  const flows = new Map();
  const sessions = new Set();
  const expiresAt = () => new Date(Date.now() + 3_600_000).toISOString();
  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const token = req.headers.authorization?.slice("Bearer ".length);
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    const endpoint = req.url?.replace("/api/v1/accounts/desktop/", "");
    if (endpoint === "flow" || endpoint === "flow/exchange") {
      let raw = "";
      for await (const data of req) raw += data;
      const { provider, email, flow, code, challenge, verifier } = JSON.parse(raw);
      if (endpoint === "flow") {
        if (provider !== "email" || email !== "fixture@example.test") return reply(400, {});
        const key = randomBytes(32).toString("hex");
        flows.set(key, challenge);
        return reply(202, { flow: key, expiresAt: expiresAt() });
      }
      if (code !== createHash("sha256").update(flow).digest("hex") ||
        flows.get(flow) !== createHash("sha256").update(verifier).digest("hex")) return reply(404, {});
      flows.delete(flow);
      const issued = randomBytes(32).toString("hex");
      sessions.add(issued);
      return reply(200, { status: "connected", token: issued, expiresAt: expiresAt() });
    }
    if (!sessions.has(token)) return reply(401, {});
    if (endpoint === "session") {
      sessions.delete(token);
      return reply(200, { ok: true });
    }
    if (endpoint === "me") return reply(200, {
      account: { id: "arcex-ci-fixture", name: "Arcex Test", handle: "arcex-test", pro: false, expiresAt: expiresAt(), devicesUrl: origin + "/account/devices" },
    });
    reply(404, {});
  });
  server.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${server.address().port}`));
}

const fixtureScript = `(${serveFixture.toString()})()`;
const fixtureChild = kind === "wsl"
  ? spawn("wsl.exe", ["-d", name, "--exec", "node", "-"], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] })
  : spawn("node", ["-"], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
fixtureChild.stdin.on("error", () => {});
const fixtureOrigin = new Promise((resolve, reject) => {
  let out = "";
  const timer = setTimeout(() => reject(new Error("Account fixture did not listen")), 15_000);
  fixtureChild.once("error", (error) => { clearTimeout(timer); reject(error); });
  fixtureChild.once("exit", () => { clearTimeout(timer); reject(new Error("Account fixture exited early")); });
  fixtureChild.stdout.on("data", (chunk) => {
    out += chunk;
    const address = /http:\/\/127\.0\.0\.1:\d+/.exec(out)?.[0];
    if (address) {
      clearTimeout(timer);
      resolve(address);
    }
  });
});
fixtureChild.stdin.end(fixtureScript);
process.on("exit", () => fixtureChild.kill());
const fixture = { origin: await fixtureOrigin, folder: `data-check-${randomUUID()}` };

async function signIn(rpc, win) {
  const initial = await rpc.call("account.status", {});
  assert.equal(initial.account, null);
  await assert.rejects(rpc.call("state.get", {}), /Sign in to Arcex/);
  let callback;
  const listener = win ? null : await listenForAccountCallback((data) => { callback = data; });
  const run = (source) => win.webContents.executeJavaScript(source);
  try {
    // The renderer restores pending flows on startup and finishes their callbacks.
    // Let that check finish before the fixture starts a flow it will redeem itself.
    if (win) await eventually(
      () => run("!!document.querySelector('.auth-providers button:enabled')"),
      "The desktop did not finish checking its initial account status",
    );
    const port = listener?.port ?? await run(`(() => {
      window.fixtureAccountCallback = new Promise((resolve) => {
        const unsubscribe = window.arcex.onAccountCallback((data) => {
          unsubscribe();
          resolve(data);
        });
      });
      return window.arcex.prepareAccountCallback();
    })()`);
    const attempt = await rpc.call("account.start", { provider: "email", port, email: "fixture@example.test" });
    assert.equal(attempt.provider, "email");
    assert.equal(attempt.browserUrl, undefined);
    if (listener) listener.setFlow(attempt.flow);
    else await run(`window.arcex.setAccountCallbackFlow(${JSON.stringify(attempt.flow)})`);
    const code = createHash("sha256").update(attempt.flow).digest("hex");
    const result = await fetch(`http://127.0.0.1:${port}/arcex/account/callback?flow=${attempt.flow}&code=${code}`);
    assert.equal(result.status, 200);
    assert.match(await result.text(), /Return to Arcex/);
    const delivered = listener ? callback : await run("window.fixtureAccountCallback");
    assert.deepEqual(delivered, { flow: attempt.flow, code });
    assert.equal((await rpc.call("account.finish", delivered)).account.id, "arcex-ci-fixture");
    if (win) assert.equal(win.isVisible(), false, "the callback keeps the fixture window hidden");
  } finally {
    if (listener) listener.close();
    else await run("window.arcex.closeAccountCallback()").catch(() => {});
  }
}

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

async function eventually(get, description) {
  for (let tries = 0; tries < 160; tries++) {
    const result = await get();
    if (result) return result;
    await wait(250);
  }
  throw new Error(description);
}

async function desktopCheck() {
  assert.equal(kind, "ssh");
  assert.equal(process.env.ARCEX_HIDDEN, "1");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "arcex-remote-window-"));
  process.env.ARCEX_USER_DATA = path.join(scratch, "window");
  process.env.ARCEX_DATA_DIR = path.join(scratch, "local");
  process.env.ARCEX_ACCOUNTS_API = fixture.origin;
  process.env.ARCEX_REMOTE_ACCOUNT_FIXTURE = fixture.origin;
  process.env.ARCEX_REMOTE_DATA_FIXTURE = fixture.folder;
  const { app, BrowserWindow } = require("electron");
  require("../src/main.cjs");
  const deadline = setTimeout(() => {
    console.error("The hidden desktop check exceeded five minutes");
    app.exit(1);
  }, 300_000);
  const marker = `Remote HTTP preview ${randomUUID()}`;
  const server = createServer((req, res) => {
    if (req.url !== "/test?from=remote") return res.writeHead(404).end("missing");
    res.writeHead(200, { "content-type": "text/html" }).end(`<h1>${marker}</h1>`);
  });
  let win;
  let rpc;
  let project;
  let exit = 0;
  try {
    await app.whenReady();
    const main = await eventually(() => BrowserWindow.getAllWindows()[0], "The real main window didn't open");
    assert.equal(main.isVisible(), false, "the main window is hidden");
    const mainUrl = await eventually(() => {
      const url = main.webContents.getURL();
      return /^http:\/\/127\.0\.0\.1:\d+\//.test(url) && !main.webContents.isLoadingMainFrame() && url;
    }, "The main window did not finish loading its local engine");
    const mainRpc = client(mainUrl);
    try {
      await assert.rejects(main.webContents.executeJavaScript(`window.arcex.openRemote(${JSON.stringify(target)})`), /Sign in|Only the Arcex workspace/);
      await signIn(mainRpc, main);
    } finally {
      mainRpc.close();
    }
    await eventually(
      () => main.webContents.executeJavaScript("!!document.querySelector('header.top h1') && typeof window.arcex?.openRemote === 'function'").catch(() => false),
      "The main window didn't render the client with the remote bridge",
    );
    const opened = await main.webContents.executeJavaScript(`window.arcex.openRemote(${JSON.stringify(target)})`);
    win = BrowserWindow.getAllWindows().find((window) => window !== main);
    assert.ok(win, "openRemote opened a second desktop window");
    assert.equal(win.isVisible(), false, "the remote window is hidden");
    assert.equal(win.webContents.getURL(), opened.url);
    assert.equal(win.getTitle(), `Arcex · ${name}`);
    rpc = client(opened.url);
    await signIn(rpc, win);
    const label = await eventually(
      () => win.webContents.executeJavaScript("document.querySelector('header.top .machine')?.textContent.trim()"),
      "The remote window didn't render the computer header",
    );
    assert.equal(label, name);
    console.log(`desktop: the second window rendered the client and computer header for ${label}`);

    // The SSH server is on this runner. Its HTTP fixture occupies the same local port the preview requests.
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address();
    project = await rpc.call("project.create", { goal: "", cwd: scratch });
    await rpc.call("project.setPreview", { projectId: project.id, url: `http://127.0.0.1:${port}/test?from=remote` });
    await eventually(() => win.webContents.executeJavaScript(`
      (() => {
        const button = document.querySelector(${JSON.stringify(`[aria-label="New thread in ${project.name}"]`)});
        if (!button) return false;
        button.click();
        return true;
      })()
    `), "The remote client's project didn't appear");
    await eventually(() => win.webContents.executeJavaScript(`
      (() => {
        const button = document.querySelector('header.top [aria-label="Browser"]');
        if (!button) return false;
        button.click();
        return true;
      })()
    `), "The remote client's Browser tab didn't appear");
    const iframe = await eventually(
      () => win.webContents.executeJavaScript("document.querySelector('iframe[name=arcex-preview]')?.src"),
      "The Browser tab didn't load an SSH preview",
    );
    const address = new URL(iframe);
    assert.notEqual(Number(address.port), port, "the tab uses a forwarded port instead of the occupied one");
    assert.equal(await win.webContents.executeJavaScript(`window.arcex.forwardPort(${port})`), Number(address.port), "the bridge reuses the active forward");
    await eventually(async () => {
      const frame = win.webContents.mainFrame.frames.find((candidate) => candidate.url === iframe);
      return frame?.executeJavaScript("document.querySelector('h1')?.textContent === " + JSON.stringify(marker)).catch(() => false);
    }, "The Browser iframe didn't render the HTTP content through SSH");
    console.log(`desktop: Browser rendered remote HTTP content through SSH on ${address.port} while ${port} was occupied`);
    await rpc.call("project.remove", { projectId: project.id });
    project = null;
    rpc.close();
    rpc = null;
    win.close();
    assert.ok(await gone(iframe), "closing the remote window stops the preview tunnel");
    assert.ok(await gone(opened.url), "closing the remote window stops the engine tunnel");
  } catch (error) {
    exit = 1;
    console.error(error);
  } finally {
    if (project && rpc) void rpc.call("project.remove", { projectId: project.id }).catch(() => {});
    rpc?.close();
    if (win && !win.isDestroyed()) win.destroy();
    server.close();
    clearTimeout(deadline);
    app.exit(exit);
  }
}

// Electron emits ready after its entry module finishes. The check waits for ready after returning control to it.
if (process.versions.electron) {
  void desktopCheck().catch((error) => {
    console.error(error);
    require("electron").app.exit(1);
  });
}
else await remoteCheck().finally(() => fixtureChild.kill());

async function remoteCheck() {
const firstLines = [];
let started = Date.now();
const first = await remote.connect(target, { resources, fixture, status: (line) => (firstLines.push(line), console.log(`  ${line}`)) }).catch((error) => {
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
await signIn(rpc);
const state = await rpc.call("state.get", {});
console.log("engine there:", state.about);
assert.ok(state.about.machine?.host, "the engine says which computer it is on");
assert.ok(state.about.dataDir.endsWith(`/.arcex/${fixture.folder}`), "its data stays in the isolated folder on that computer");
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
const second = await remote.connect(target, { resources, fixture, port: first.port, status: (line) => secondLines.push(line) });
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
}
