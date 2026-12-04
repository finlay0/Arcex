// D12: projects on another computer, reached over SSH or inside WSL.
//
// Arcex copies its engine and client there once per version (about 4 MB, into ~/.arcex/engine/<id>), starts the engine
// with that computer's own Node, and opens a window on it. Over SSH the window reaches it through a forwarded port on
// this computer's localhost; WSL shares localhost with Windows already. The agents, their sign-ins, the projects and
// the threads all stay on the other computer: Arcex only carries the window's traffic.
//
// Arcex signs in the way `ssh <host>` does without asking (keys and the SSH agent, BatchMode); it never handles a
// password. Nothing here imports Electron, so build checks can run it with plain Node.
const { execFile, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, readFileSync, readdirSync, statSync } = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

// A host as `ssh` takes it (an alias from ~/.ssh/config, host, user@host, [v6]:port is not used). Never an option.
const HOST = /^(?!-)[\w.@%:-]{1,200}$/;
const DISTRO = /^(?!-)[\w.-]{1,100}$/;
// Paths on the other computer that go into commands. Anything else is refused rather than quoted.
const SAFE_PATH = /^\/[\w/.+-]{0,400}$/;
const NODE_MIN = [22, 13];

function targetOf(value) {
  if (!value || typeof value !== "object") throw new Error("Choose a computer first.");
  const name = String(value.name ?? "").trim();
  if (value.kind === "ssh" && HOST.test(name)) return { kind: "ssh", name };
  if (value.kind === "wsl" && DISTRO.test(name)) return { kind: "wsl", name };
  throw new Error(value.kind === "wsl" ? "That isn't a WSL distribution name." : "That isn't a host name ssh can use (like devbox or me@192.168.1.20).");
}
const labelOf = (target) => (target.kind === "wsl" ? `WSL · ${target.name}` : target.name);

const sshProgram = () => {
  // Windows' own OpenSSH reads the user's keys and agent; Git's copy may not.
  const builtIn = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe");
  return process.platform === "win32" && existsSync(builtIn) ? builtIn : "ssh";
};
const SSH_OPTIONS = [
  "-T",
  "-o", "BatchMode=yes",
  // The first visit trusts the computer's key (what typing "yes" does); a key that changes later still stops it.
  "-o", "StrictHostKeyChecking=accept-new",
  "-o", "ConnectTimeout=15",
  "-o", "ServerAliveInterval=20",
  "-o", "ServerAliveCountMax=3",
];

/** How to run a command (simple words only) on the target, with extra ssh flags before the host. */
function commandOn(target, words, sshExtra = []) {
  if (target.kind === "wsl") return { file: "wsl.exe", args: ["-d", target.name, "--cd", "~", "--exec", ...words] };
  // ssh joins the words into one line for the remote shell, so every word must be free of shell characters.
  for (const word of words) if (!/^[\w/.=:@%+,-]+$/.test(word)) throw new Error(`unsafe word in a remote command: ${word}`);
  return { file: sshProgram(), args: [...SSH_OPTIONS, ...sshExtra, "--", target.name, ...words] };
}

/** Runs one command there, with optional input, and resolves with its output. */
function runOn(target, words, { input, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    const { file, args } = commandOn(target, words);
    const child = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (chunk) => (out = (out + chunk).slice(-200_000)));
    child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-20_000)));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: err + error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    child.stdin.on("error", () => {});
    if (typeof input === "string") child.stdin.end(input);
    else if (input) input.pipe(child.stdin);
    else child.stdin.end();
  });
}

/** Turns ssh's and WSL's own errors into a sentence about the computer. */
function plainError(target, text) {
  const label = labelOf(target);
  const said = String(text ?? "").replace(/\0/g, "");
  if (/Permission denied \(/i.test(said)) return `${label} asked for a password or a key Arcex can't use. Arcex signs in the way "ssh ${target.name}" does without asking, so set up an SSH key for it first.`;
  if (/Could not resolve hostname/i.test(said)) return `Couldn't find a computer called ${target.name}. Check the name, or add it to your SSH config.`;
  if (/timed out|Connection refused|No route to host|Network is unreachable/i.test(said)) return `Couldn't reach ${label}. Check it's on and accepts SSH connections.`;
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(said)) return `${label}'s identity changed since you last connected, so Arcex stopped. If you expected that, remove its old key from your known_hosts file.`;
  if (/WSL_E_DISTRO_NOT_FOUND|no distribution with the supplied name/i.test(said)) return `There's no WSL distribution called ${target.name}.`;
  if (/is not recognized|ENOENT/i.test(said)) return target.kind === "wsl" ? "WSL isn't installed on this computer." : "This computer has no ssh program. Windows includes one as the optional feature OpenSSH Client.";
  const last = said.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
  return `Couldn't connect to ${label}${last ? `: ${last.slice(0, 300)}` : "."}`;
}

// ── What Arcex copies there.

/** The engine and client this copy of Arcex runs: the installed resources, or the staged build from source. */
function bundleRoot(resources) {
  const root = resources;
  for (const need of [["engine", "dist", "main.js"], ["engine", "dist", "connector.mjs"], ["engine", "dist", "threadSearchWorker.mjs"], ["engine", "dist", "backupWorker.mjs"], ["ide", "dist", "index.html"]]) {
    if (!existsSync(path.join(root, ...need))) {
      throw new Error("This copy of Arcex has no build to send to other computers yet. From source, run: pnpm -C apps/desktop package --stage-only");
    }
  }
  return root;
}
const PARTS = ["engine/dist", "engine/adapters", "ide/dist"];
function filesUnder(root, relative) {
  const dir = path.join(root, relative);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = `${relative}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(root, child) : entry.isFile() ? [child] : [];
  });
}
const bundleIds = new Map();
/** Names this build by its contents, so a changed build is copied again and an unchanged one never is. */
function bundleId(root) {
  const files = PARTS.flatMap((part) => filesUnder(root, part)).sort();
  const key = files.map((file) => `${file}:${statSync(path.join(root, file)).size}:${statSync(path.join(root, file)).mtimeMs}`).join("|");
  const cached = bundleIds.get(root);
  if (cached?.key === key) return cached.id;
  const hash = createHash("sha256");
  for (const file of files) hash.update(file).update("\0").update(readFileSync(path.join(root, file)));
  const id = hash.digest("hex").slice(0, 16);
  bundleIds.set(root, { key, id });
  return id;
}
/** The terminal package's version, which the other computer installs for its own system if it can. */
function ptyVersion(root) {
  try {
    return JSON.parse(readFileSync(path.join(root, "engine", "package.json"), "utf8")).dependencies["@lydell/node-pty"] ?? null;
  } catch {
    return null;
  }
}

// ── Looking at the other computer.

/** Finds Node there through the login shell (where nvm, fnm and Homebrew put it), then reads the facts Arcex needs. */
const PROBE = (id) => `
node_bin=$("\${SHELL:-/bin/sh}" -ilc 'printf "@@%s@@" "$(command -v node)"' 2>/dev/null </dev/null | sed -n 's/.*@@\\(.*\\)@@.*/\\1/p' | tail -n 1)
if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
  for candidate in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node /usr/local/bin/node /usr/bin/node /opt/homebrew/bin/node; do
    [ -x "$candidate" ] && node_bin="$candidate"
  done
fi
echo "HOME=$HOME"
echo "NODE=$node_bin"
[ -n "$node_bin" ] && echo "VERSION=$("$node_bin" -v 2>/dev/null)"
[ -n "$node_bin" ] && [ -x "$(dirname "$node_bin")/npm" ] && echo "NPM=$(dirname "$node_bin")/npm"
[ -f "$HOME/.arcex/engine/${id}/ready" ] && echo "HAVE=yes"
echo "SYSTEM=$(uname -s) $(uname -m)"
`;

async function probe(target, id) {
  const result = await runOn(target, ["sh", "-s"], { input: PROBE(id), timeout: 45_000 });
  const facts = Object.fromEntries(result.out.split(/\r?\n/).map((line) => /^([A-Z]+)=(.*)$/.exec(line.trim())).filter(Boolean).map((match) => [match[1], match[2]]));
  if (!facts.HOME) throw new Error(plainError(target, result.err || result.out));
  if (!SAFE_PATH.test(facts.HOME)) throw new Error(`Arcex can't use the home folder on ${labelOf(target)} (${facts.HOME}): its name has spaces or symbols.`);
  if (!/^Linux|^Darwin/.test(facts.SYSTEM ?? "")) throw new Error(`${labelOf(target)} runs ${facts.SYSTEM || "a system"} Arcex can't start its engine on yet. Linux and macOS work.`);
  const version = /^v(\d+)\.(\d+)/.exec(facts.VERSION ?? "");
  const recent = version && (Number(version[1]) > NODE_MIN[0] || (Number(version[1]) === NODE_MIN[0] && Number(version[2]) >= NODE_MIN[1]));
  if (!facts.NODE || !recent || !SAFE_PATH.test(facts.NODE)) {
    throw new Error(`${labelOf(target)} needs Node ${NODE_MIN.join(".")} or newer for Arcex to run there${facts.VERSION ? ` (it has ${facts.VERSION})` : ""}. Install it from nodejs.org, then connect again.`);
  }
  return { home: facts.HOME, node: facts.NODE, npm: facts.NPM && SAFE_PATH.test(facts.NPM) ? facts.NPM : null, have: facts.HAVE === "yes" };
}

/** Copies the build there through one stream, then adds the terminal package for that system when npm can. */
async function install(target, root, id, facts, status) {
  const base = `${facts.home}/.arcex/engine`;
  const part = `${base}/${id}.part`;
  status("Copying Arcex to the other computer…");
  const prepared = await runOn(target, ["sh", "-s"], { input: `set -e\nrm -rf "${part}"\nmkdir -p "${part}"\n`, timeout: 30_000 });
  if (prepared.code !== 0) throw new Error(plainError(target, prepared.err));
  // The system's own tar (Windows 10 and later include one) makes the stream; the other end unpacks it.
  const tarProgram = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const pack = spawn(tarProgram, ["-czf", "-", "-C", root, ...PARTS.filter((part) => existsSync(path.join(root, part)))], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let packError = "";
  pack.stderr.on("data", (chunk) => (packError += chunk));
  const packed = new Promise((resolve) => pack.on("close", resolve));
  const unpacked = await runOn(target, ["tar", "-xzf", "-", "-C", part], { input: pack.stdout, timeout: 10 * 60_000 });
  if ((await packed) !== 0) throw new Error(`Arcex couldn't pack its build: ${packError.trim().slice(0, 300)}`);
  if (unpacked.code !== 0) throw new Error(plainError(target, unpacked.err));
  const pty = ptyVersion(root);
  if (facts.npm && pty && /^[\w.+-]+$/.test(pty)) {
    status("Adding the terminal for that computer…");
    // Optional: without it the other computer's projects simply have no terminal. npm runs with that computer's Node.
    await runOn(target, ["sh", "-s"], {
      input: `cd "${part}/engine" && printf '{"type":"module","private":true}' > package.json && PATH="$(dirname "${facts.node}"):$PATH" "${facts.npm}" install --no-save --no-package-lock --no-audit --no-fund --loglevel=error "@lydell/node-pty@${pty}" >/dev/null 2>&1\n`,
      timeout: 4 * 60_000,
    });
  }
  const finished = await runOn(target, ["sh", "-s"], {
    input: `set -e\ncd "${part}"\n[ -f engine/package.json ] || printf '{"type":"module","private":true}' > engine/package.json\ntouch ready\nrm -rf "${base}/${id}"\nmv "${part}" "${base}/${id}"\n` +
      // Earlier builds are removed; only this one is kept.
      `for old in "${base}"/*; do [ "$old" = "${base}/${id}" ] || rm -rf "$old"; done\n`,
    timeout: 60_000,
  });
  if (finished.code !== 0) throw new Error(plainError(target, finished.err));
}

/** Whether the engine's address answers from this computer within the time given. */
async function answers(url, within) {
  const until = Date.now() + within;
  while (Date.now() < until) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  return false;
}

/** Whether nothing on this computer listens on the port. */
function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}
async function freePort(preferred) {
  if (preferred && (await portFree(preferred))) return preferred;
  for (let tries = 0; tries < 40; tries++) {
    const port = 42000 + Math.floor(Math.random() * 18000);
    if (await portFree(port)) return port;
  }
  throw new Error("Arcex couldn't find a free port on this computer.");
}

/**
 * Starts the engine there and waits until it answers. The engine stops by itself when this connection closes (it
 * watches its input), so closing the window leaves nothing running on the other computer.
 */
function startEngine(target, id, facts, port, fixture) {
  return new Promise((resolve, reject) => {
    const dir = `${facts.home}/.arcex/engine/${id}`;
    // WSL shares this computer's localhost, so the engine there takes the window's port itself. Over SSH it takes a
    // port of its own there, forwarded to the window's port here, and is told the window's port so it accepts it.
    const there = target.kind === "wsl" ? port : 42000 + Math.floor(Math.random() * 18000);
    const words = ["env", `ARCEX_ENGINE_PORT=${there}`, `ARCEX_CLIENT_PORT=${port}`, "ARCEX_REMOTE=1"];
    if (fixture) words.push(`ARCEX_ACCOUNTS_API=${fixture.origin}`);
    words.push(facts.node, `${dir}/engine/dist/main.js`, "--data-dir", `${facts.home}/.arcex/${fixture?.folder ?? "data"}`);
    const { file, args } = commandOn(target, words, ["-o", "ExitOnForwardFailure=yes", "-L", `${port}:127.0.0.1:${there}`]);
    const child = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    let err = "";
    let out = "";
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill();
        reject(error);
      } else resolve(value);
    };
    const timer = setTimeout(() => done(Object.assign(new Error(`The engine on ${labelOf(target)} took too long to start.`), { detail: err })), 90_000);
    child.stdout.on("data", (chunk) => {
      out = (out + chunk).slice(-8000);
      if (/ARCEX_ENGINE_READY http:\/\/127\.0\.0\.1:\d+\//.test(out)) done(null, { child, url: `http://127.0.0.1:${port}/`, output: () => `${out}\n${err}` });
    });
    child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-8000)));
    child.on("error", (error) => done(new Error(plainError(target, error.message))));
    child.on("close", (code) => {
      if (settled) return;
      const portInUse = /EADDRINUSE|forwarding failed|Address already in use/i.test(err);
      done(Object.assign(new Error(portInUse ? "port in use" : plainError(target, err || `the engine stopped (code ${code})`)), { portInUse, detail: err }));
    });
  });
}

/**
 * Connects to a computer: checks it, copies the build if it changed, starts the engine and resolves with the address
 * to open plus a way to close it. `status` gets short progress lines for the person waiting.
 */
async function connect(rawTarget, { resources, port: preferred, status = () => {}, fixture }) {
  if (fixture && (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(fixture.origin) || !/^data-check-[0-9a-f-]{36}$/.test(fixture.folder))) {
    throw new Error("Invalid remote account fixture");
  }
  const target = targetOf(rawTarget);
  const root = bundleRoot(resources);
  const id = bundleId(root);
  status(`Checking ${labelOf(target)}…`);
  const facts = await probe(target, id);
  if (!facts.have) await install(target, root, id, facts, status);
  status("Starting Arcex there…");
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort(attempt === 0 ? preferred : undefined);
    try {
      const started = await startEngine(target, id, facts, port, fixture);
      // WSL 2 passes a new Linux port on to Windows' localhost a moment after it opens, so the window waits for an answer.
      if (!(await answers(started.url, 20_000))) {
        started.child.stdin.end();
        started.child.kill();
        throw new Error(target.kind === "wsl"
          ? `Arcex started inside ${target.name} but Windows can't reach it. Check that WSL shares localhost with Windows (localhostForwarding in .wslconfig isn't turned off).`
          : `Arcex started on ${labelOf(target)} but the connection to it doesn't answer.`);
      }
      let closed = false;
      const exits = new Set();
      started.child.on("close", () => {
        closed = true;
        for (const listener of exits) listener();
      });
      return {
        target,
        label: labelOf(target),
        url: started.url,
        port,
        alive: () => !closed,
        /** What the engine there printed lately, for diagnosing a connection. */
        output: started.output,
        onExit: (listener) => exits.add(listener),
        close: () => {
          if (closed) return;
          // Ending its input is what tells the engine to stop; the kill is for a connection that hangs.
          started.child.stdin.end();
          setTimeout(() => started.child.kill(), 3000).unref();
        },
      };
    } catch (error) {
      lastError = error;
      if (!error.portInUse) throw error;
    }
  }
  throw lastError;
}

/** Forwards a running app's port to a loopback port here, using the same number when available. */
async function forward(rawTarget, port) {
  const target = targetOf(rawTarget);
  if (target.kind !== "ssh") return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("That preview has an invalid port.");
  let preferred = port >= 1024 ? port : undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const local = await freePort(preferred);
    const { file, args } = commandOn(target, ["sh", "-s"], ["-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${local}:127.0.0.1:${port}`]);
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error("The SSH preview took too long to connect."));
        }, 20_000);
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => {
          out = (out + chunk).slice(-4000);
          if (!out.includes("ARCEX_FORWARD_READY")) return;
          clearTimeout(timer);
          resolve({ port: local, child, close: () => child.kill() });
        });
        child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-4000)));
        child.on("error", (error) => reject(new Error(plainError(target, error.message))));
        child.on("close", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error(plainError(target, err)), { portInUse: /Address already in use/i.test(err) }));
        });
        // SSH runs this only once its forwarding listener is ready. Keep the connection open until closed here.
        child.stdin.on("error", () => {});
        child.stdin.write("echo ARCEX_FORWARD_READY\ncat >/dev/null\n");
      });
    } catch (error) {
      if (!error.portInUse || attempt === 2) throw error;
      preferred = undefined;
    }
  }
}

// ── What can be connected to.

/** WSL distributions (Docker's own are left out) and the hosts named in the user's SSH config. */
async function listTargets() {
  const wsl = process.platform !== "win32" ? [] : await new Promise((resolve) => {
    execFile("wsl.exe", ["-l", "-q"], { windowsHide: true, timeout: 8000, encoding: "buffer" }, (error, stdout) => {
      if (error) return resolve([]);
      // wsl.exe writes UTF-16.
      const text = stdout.includes(0) ? stdout.toString("utf16le") : stdout.toString("utf8");
      resolve(text.split(/\r?\n/).map((line) => line.replace(/\0/g, "").trim()).filter((name) => DISTRO.test(name) && !/^docker-desktop/i.test(name)));
    });
  });
  let ssh = [];
  try {
    const config = readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf8");
    ssh = [...new Set(config.split(/\r?\n/).flatMap((line) => {
      const match = /^\s*Host\s+(.+)$/i.exec(line);
      return match ? match[1].split(/\s+/) : [];
    }).filter((name) => HOST.test(name) && !/[*?!]/.test(name)))];
  } catch {
    // No SSH config.
  }
  return [...wsl.map((name) => ({ kind: "wsl", name, label: labelOf({ kind: "wsl", name }) })), ...ssh.map((name) => ({ kind: "ssh", name, label: name }))];
}

module.exports = { connect, forward, listTargets, labelOf, targetOf };
