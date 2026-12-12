// Desktop shell: starts the engine, then shows the client the engine serves.
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, powerSaveBlocker, safeStorage, screen, shell } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { realpathSync } = require("node:fs");
const { listenForAccountCallback } = require("./account-callback.cjs");
const { createAgentBrowser } = require("./browser.cjs");
const { snip } = require("./snip.cjs");
const remote = require("./remote.cjs");
const { relaunchOutside, sandboxOf } = require("./sandbox.cjs");

// Installed, the engine and the client sit in the app's resources folder and Arcex.exe runs the engine in Node mode.
// From source, the engine runs through the system's Node with tsx, and Update pulls and rebuilds this checkout.
const packaged = app.isPackaged;
const desktopDir = path.resolve(__dirname, "..");
// Installed copies use the icon embedded in Arcex.exe. A source launch needs its own icon and
// taskbar identity because it runs from the shared Electron executable.
const sourceWindows = process.platform === "win32" && !packaged;
const windowsAppId = sourceWindows ? "dev.arcex.app.dev" : "dev.arcex.app";
const sourceWindowsIcon = sourceWindows ? { icon: path.join(desktopDir, "resources", "icon.ico") } : {};
if (process.platform === "win32") app.setAppUserModelId(windowsAppId);

function setSourceTaskbarDetails(win) {
  if (!sourceWindows) return;
  win.setAppDetails({
    appId: windowsAppId,
    appIconPath: sourceWindowsIcon.icon,
    relaunchCommand: `"${process.execPath}" "${desktopDir}"`,
    relaunchDisplayName: "Arcex",
  });
}

// Installed, the engine keeps its data in %APPDATA%\Arcex; the window's own browser data goes in a folder of its own
// there, so the two never mix. ARCEX_USER_DATA moves it, which tests use to stay apart from a real copy.
if (process.env.ARCEX_USER_DATA) app.setPath("userData", process.env.ARCEX_USER_DATA);
else if (packaged) app.setPath("userData", path.join(app.getPath("appData"), "Arcex", "Window"));
const engineDir = packaged ? path.join(process.resourcesPath, "engine") : path.resolve(__dirname, "../../engine");
const repoDir = path.resolve(__dirname, "../../..");
const { createInstalledUpdates } = require("./updates.cjs");
// macOS only installs updates into a signed app (D3), so an unsigned Mac build doesn't look for them.
const installed = !packaged ? null : process.platform === "darwin"
  ? { check: () => ({ behind: 0, changed: false }), install: () => ({ error: "Download the new version from the Arcex releases page." }) }
  : createInstalledUpdates(() => mainWindow);

// macOS and Linux start an app from the Dock or Finder with a bare PATH (/usr/bin:/bin), so the agents people installed
// with Homebrew, npm or their own installers (claude, codex, node) wouldn't be found. The login shell knows the real one.
function loginShellPath() {
  if (process.platform === "win32") return;
  const shellPath = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const marker = "__ARCEX_PATH__";
  const result = spawnSync(shellPath, ["-ilc", `printf '${marker}%s' "$PATH"`], { encoding: "utf8", timeout: 5000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "" } });
  const found = String(result.stdout ?? "").split(marker).pop()?.trim() ?? "";
  const home = app.getPath("home");
  const extra = [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const parts = [...found.split(":"), ...(process.env.PATH ?? "").split(":"), ...extra].filter((part) => part && part.startsWith("/"));
  process.env.PATH = [...new Set(parts)].join(":");
}
loginShellPath();
// Build checks (ARCEX_SHOT) on a Mac build machine: Chromium's keychain would wait on a prompt nobody can answer.
if (process.env.ARCEX_SHOT && process.platform === "darwin") app.commandLine.appendSwitch("use-mock-keychain");

// ── Updating a build that runs from source.
// Arcex is being built from inside Arcex, so "Update" means: take the latest code (pulled from GitHub when this
// checkout is clean, plus any local edits the agents made), install new packages if the lockfile changed, rebuild
// the client, then restart. If anything fails the running app is left as it is and the error is shown.
function run(command, args) {
  return new Promise((resolve) => {
    // Fixed commands with fixed arguments. On Windows pnpm is a .cmd script, so it goes through cmd.exe.
    const viaCmd = process.platform === "win32" && command === "pnpm";
    const child = spawn(viaCmd ? "cmd.exe" : command, viaCmd ? ["/d", "/s", "/c", command, ...args] : args, { cwd: repoDir, windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => resolve({ code: -1, output: output + error.message }));
    child.on("close", (code) => resolve({ code, output }));
  });
}
const sourceState = async () => {
  const [head, status] = await Promise.all([run("git", ["rev-parse", "HEAD"]), run("git", ["status", "--porcelain"])]);
  return `${head.output.trim()} ${status.output}`;
};
let launchState;
const lockfile = () => require("node:fs").readFileSync(path.join(repoDir, "pnpm-lock.yaml"), "utf8");
let launchLock;

async function checkForUpdate() {
  await run("git", ["fetch", "--quiet", "origin"]);
  const [behind, state] = await Promise.all([run("git", ["rev-list", "--count", "HEAD..@{upstream}"]), sourceState()]);
  return { behind: Number(behind.output.trim()) || 0, changed: launchState !== undefined && state !== launchState };
}

let working = 0;
function restartProblem() {
  if (working || [...remoteWindows.values()].some((entry) => entry.working > 0)) {
    return { error: "A thread is still working on this or another computer. Wait for it to finish before restarting." };
  }
  if (!workspaceAllowed()) return { error: "Reconnect to the workspace before restarting." };
  return null;
}

async function updateApp() {
  const status = await run("git", ["status", "--porcelain", "--untracked-files=no"]);
  const steps = [];
  const upstream = await run("git", ["rev-parse", "--abbrev-ref", "@{upstream}"]);
  if (!status.output.trim() && upstream.code === 0) {
    const pull = await run("git", ["pull", "--ff-only", "--quiet"]);
    if (pull.code !== 0) return { error: "Couldn't get the latest code from GitHub.", detail: pull.output.slice(-2000) };
    steps.push("pulled");
  }
  if (lockfile() !== launchLock) {
    const install = await run("pnpm", ["install", "--frozen-lockfile"]);
    if (install.code !== 0) return { error: "Couldn't install the new packages.", detail: install.output.slice(-2000) };
  }
  const build = await run("pnpm", ["--filter", "@arcex/ide", "build"]);
  if (build.code !== 0) return { error: "The new version doesn't build yet, so Arcex kept the current one.", detail: build.output.slice(-2000) };
  const engineCheck = await run("pnpm", ["--filter", "@arcex/engine", "typecheck"]);
  if (engineCheck.code !== 0) return { error: "The new engine has errors, so Arcex kept the current one.", detail: engineCheck.output.slice(-2000) };
  const problem = restartProblem();
  if (problem) return problem;
  quitting = true;
  app.relaunch();
  app.exit(0);
  return { ok: true, steps };
}
let engine;
let engineUrl;
let starting;
let quitting = false;
let workspaceLease = 0;
let workspaceLocked = () => {};
const workspaceAllowed = () => !!engine?.connected && Date.now() < workspaceLease;
function setWorkspaceLease(until) {
  const wasAllowed = workspaceLease > 0;
  workspaceLease = until;
  if (!until && wasAllowed) {
    workspaceLocked();
    for (const panel of panelWindows) if (!panel.isDestroyed()) panel.destroy();
    for (const entry of remoteWindows.values()) if (!entry.win.isDestroyed()) entry.win.destroy();
  }
}
// Recent unexpected exits, to stop restarting an engine that keeps crashing straight away.
const crashes = [];
function localAccountFixture() {
  if (packaged || !process.env.ARCEX_ACCOUNTS_API?.startsWith("http://")) return false;
  const dataDir = process.argv.includes("--data-dir")
    ? process.argv[process.argv.indexOf("--data-dir") + 1]
    : process.env.ARCEX_DATA_DIR;
  if (!dataDir) return false;
  try {
    const fromTemp = path.relative(realpathSync(os.tmpdir()), realpathSync(dataDir));
    return !!fromTemp && !fromTemp.startsWith("..") && !path.isAbsolute(fromTemp);
  } catch {
    return false;
  }
}
const accountVaultFile = () => path.join(app.getPath("userData"), localAccountFixture() ? "account-local.enc" : "account.enc");

/**
 * Whether the Arcex account can be stored encrypted here. Windows and macOS always have a store; Linux needs a desktop
 * keyring (GNOME Keyring, KWallet), because without one Electron would only obscure the file, not protect it.
 */
async function vaultReady() {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
  if (process.platform === "win32" || process.platform === "darwin") return true;
  if (process.platform !== "linux") return false;
  const backend = safeStorage.getSelectedStorageBackend?.() ?? "unknown";
  return backend !== "basic_text" && backend !== "unknown";
}

async function handleAccountVault(child, message) {
  if (engine !== child || message?.channel !== "account-vault" || typeof message.id !== "string") return;
  let reply;
  try {
    const file = accountVaultFile();
    if (message.action === "read") {
      const encrypted = await readFile(file).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const result = encrypted && await safeStorage.decryptStringAsync(encrypted);
      reply = { token: result?.result ?? null };
    } else if (message.action === "write" && message.token === null) {
      await rm(file, { force: true });
      reply = {};
    } else if (message.action === "write" && /^[0-9a-f]{64}$/.test(message.token)) {
      if (!(await vaultReady())) {
        throw new Error(process.platform === "linux"
          ? "Arcex keeps you signed in through your desktop's keyring, and none is running. Install or unlock GNOME Keyring or KWallet, then sign in again."
          : "This computer has no encrypted storage Arcex can use.");
      }
      const temp = file + "." + randomUUID();
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(temp, await safeStorage.encryptStringAsync(message.token), { flag: "wx" });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
      reply = {};
    } else throw new Error("Unavailable credential storage");
  } catch (error) {
    reply = { error: /keyring|encrypted storage/.test(error?.message ?? "") ? error.message : "Couldn't access your encrypted Arcex session. Try again from the desktop app." };
  }
  if (child.connected) child.send({ channel: "account-vault", id: message.id, ...reply }, () => {});
}

let mainWindow;
// P12: side panel tabs the user opened in their own windows.
const panelWindows = new Set();
/** The window showing the Browser tab, for agents to drive: a popped-out one if it has it, else the main window. */
function browserWindow() {
  for (const panel of panelWindows) {
    try {
      if (!panel.isDestroyed() && panel.webContents.mainFrame.frames.some((frame) => frame.name === "arcex-preview")) return panel;
    } catch {
      // Closing while looking.
    }
  }
  return mainWindow;
}
const agentBrowser = createAgentBrowser(browserWindow, () => engineUrl);

async function handleBrowser(child, message) {
  if (engine !== child || message?.channel !== "browser" || typeof message.id !== "string") return;
  if (!workspaceAllowed()) {
    if (child.connected) child.send({ channel: "browser", id: message.id, error: "Sign in to Arcex to use the Browser tab." }, () => {});
    return;
  }
  let reply;
  try {
    reply = { result: await agentBrowser.act(String(message.action), message.args ?? {}) };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : String(error) };
  }
  if (child.connected) child.send({ channel: "browser", id: message.id, ...reply }, () => {});
}

/** How the engine starts here, with any extra flags (a scheduled run passes its own). */
function engineCommand(extra = []) {
  if (!packaged) return { command: "node", args: ["--import", "tsx", "src/main.ts", ...extra], env: { ...process.env, ARCEX_VERSION: app.getVersion(), ARCEX_APP_EXE: process.execPath, ARCEX_DEV_APP_DIR: path.join(__dirname, "..") } };
  return {
    command: process.execPath,
    args: [path.join(engineDir, "dist", "main.js"), ...extra],
    // D10: Node keeps the engine's compiled code between starts, so later starts skip compiling it again.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ARCEX_APP_EXE: process.execPath, ARCEX_VERSION: app.getVersion(), NODE_COMPILE_CACHE: path.join(app.getPath("userData"), "compile-cache") },
  };
}

function startEngine(port) {
  return new Promise((resolve, reject) => {
    const launch = engineCommand();
    const child = spawn(launch.command, launch.args, {
      cwd: engineDir,
      env: { ...launch.env, ARCEX_ENGINE_PORT: port },
      stdio: ["ignore", "pipe", "inherit", "ipc"],
      // Without this Windows opens a console window for the engine, and everything it starts inherits it.
      windowsHide: true,
    });
    engine = child;
    child.on("message", (message) => void handleAccountVault(child, message));
    child.on("message", (message) => {
      if (engine === child && message?.channel === "workspace-lease" && typeof message.until === "number") setWorkspaceLease(message.until);
      else void handleBrowser(child, message);
    });
    const timer = setTimeout(() => {
      reject(new Error("The engine took too long to start."));
      child.kill();
    }, 12_000);
    const onFailure = (error) => {
      clearTimeout(timer);
      if (engine === child) {
        engine = undefined;
        setWorkspaceLease(0);
      }
      reject(error);
    };
    child.once("error", onFailure);
    child.once("exit", (code) => {
      onFailure(new Error(`The engine exited with code ${code}.`));
      // A running engine that stops on its own is brought straight back on the same address,
      // so the open window reconnects without the user noticing.
      if (quitting || !engineUrl) return;
      const now = Date.now();
      crashes.push(now);
      while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
      if (crashes.length > 5) return console.error("[desktop] the engine keeps stopping; waiting for the window to ask again");
      setTimeout(() => ensureEngine().catch((error) => console.error("[desktop] engine restart failed:", error.message)), 300);
    });
    let buffered = "";
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      if (buffered === null) return;
      buffered += chunk;
      const match = buffered.match(/ARCEX_ENGINE_READY (\S+)/);
      if (match) {
        buffered = null;
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
}

function ensureEngine() {
  if (starting) return starting;
  if (engine && engineUrl) return Promise.resolve(engineUrl);
  const port = engineUrl ? new URL(engineUrl).port : process.env.ARCEX_ENGINE_PORT ?? "0";
  starting = startEngine(port).then((url) => (engineUrl = url)).finally(() => (starting = undefined));
  return starting;
}

// A scheduled task starts Arcex.exe with --run-schedule (H10). It runs that one schedule through the engine with no
// window, then quits. If Arcex is open, the engine hands the run to it.
// Never inside another app's Windows sandbox, where the user's data would be split between two folders (sandbox.cjs).
// Checked before anything is opened or written: Arcex starts itself again outside it, or explains and quits.
const sandbox = sandboxOf([process.env.ARCEX_DATA_DIR || path.join(process.env.APPDATA || app.getPath("appData"), "Arcex"), app.getPath("userData")]);
if (sandbox) {
  if (!process.env.ARCEX_DATA_DIR && relaunchOutside()) app.exit(0);
  else app.whenReady().then(() => {
    dialog.showErrorBox("Arcex can't open from here", `Arcex was started from inside another app (${sandbox}), where Windows would keep a separate copy of your projects and threads. To keep your data whole it won't open here. Start Arcex from the Start menu or its own shortcut.`);
    app.exit(1);
  });
}
const scheduleIndex = process.argv.indexOf("--run-schedule");
const scheduled = !sandbox && scheduleIndex !== -1;
if (scheduled) {
  app.whenReady().then(() => {
    const launch = engineCommand(process.argv.slice(scheduleIndex));
    const child = spawn(launch.command, launch.args, {
      cwd: engineDir, env: launch.env, stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true,
    });
    engine = child;
    child.on("message", (message) => void handleAccountVault(child, message));
    child.once("exit", (code) => app.exit(code ?? 1));
    child.once("error", () => app.exit(1));
  });
}

// ── D12: windows on other computers (SSH or WSL). Each has its own engine there, reached through remote.cjs.
// Keyed by the window's webContents id. The build sent there is the installed resources, or the staged build from source.
const remoteWindows = new Map();
const remoteResources = packaged ? process.resourcesPath : path.resolve(__dirname, "..", "build", "stage");
const remotePortsFile = () => path.join(app.getPath("userData"), "remote-ports.json");
/** Each computer keeps its port, so its window's address (and what the window remembers) stays the same. */
function remotePorts() {
  try {
    return JSON.parse(require("node:fs").readFileSync(remotePortsFile(), "utf8"));
  } catch {
    return {};
  }
}
const remoteOf = (event) => {
  const entry = remoteWindows.get(event.sender.id);
  return entry && !entry.win.isDestroyed() && event.senderFrame?.parent === null && event.senderFrame.url.startsWith(entry.connection.url) ? entry : null;
};
async function connectRemote(target, status, preferred) {
  const key = `${target.kind}:${target.name}`;
  const fixture = !packaged && process.env.ARCEX_REMOTE_ACCOUNT_FIXTURE && {
    origin: process.env.ARCEX_REMOTE_ACCOUNT_FIXTURE,
    folder: process.env.ARCEX_REMOTE_DATA_FIXTURE,
  };
  const connection = await remote.connect(target, { resources: remoteResources, port: preferred ?? remotePorts()[key], status, fixture });
  const ports = { ...remotePorts(), [key]: connection.port };
  await writeFile(remotePortsFile(), JSON.stringify(ports)).catch(() => {});
  return connection;
}
/** Opens (or brings forward) a window on another computer. */
async function openRemote(raw, status) {
  const target = remote.targetOf(raw);
  const key = `${target.kind}:${target.name}`;
  for (const entry of remoteWindows.values()) {
    if (entry.key !== key || entry.win.isDestroyed()) continue;
    if (!process.env.ARCEX_HIDDEN) entry.win.show();
    entry.win.focus();
    return { label: entry.connection.label, url: entry.connection.url };
  }
  const connection = await connectRemote(target, status);
  if (!workspaceAllowed()) {
    connection.close();
    throw new Error("Sign in to Arcex to open another computer.");
  }
  const win = new BrowserWindow({
    ...sourceWindowsIcon,
    width: 1440,
    height: 900,
    minWidth: 560,
    minHeight: 480,
    backgroundColor: "#0c0c0e",
    title: `Arcex · ${connection.label}`,
    show: !process.env.ARCEX_HIDDEN,
    titleBarStyle: "hidden",
    ...(process.platform === "darwin"
      ? { trafficLightPosition: { x: 20, y: 19 } }
      : { titleBarOverlay: { color: "#0c0c0e", symbolColor: "#ededef", height: 52 } }),
    webPreferences: { contextIsolation: true, sandbox: true, plugins: true, preload: path.join(__dirname, "preload.cjs") },
  });
  setSourceTaskbarDetails(win);
  win.setMenuBarVisibility(false);
  const entry = { key, target, connection, win, working: 0, forwards: new Map(), closeConfirmed: false };
  remoteWindows.set(win.webContents.id, entry);
  const id = win.webContents.id;
  win.on("page-title-updated", (event) => {
    // The window's name says which computer it is on.
    event.preventDefault();
    win.setTitle(`Arcex · ${entry.connection.label}`);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(entry.connection.url)) {
      if (isAccountPage(url)) openOutside(url);
      else void remoteWorkspaceAllowed(entry).then((allowed) => { if (allowed) openOutside(url); });
    }
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(entry.connection.url)) event.preventDefault();
  });
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || !(input.control || input.meta) || input.alt) return;
    const step = input.key === "=" || input.key === "+" ? 1 : input.key === "-" ? -1 : input.key === "0" ? 0 : null;
    if (step === null) return;
    event.preventDefault();
    win.webContents.send("zoom-key", step);
  });
  win.on("close", (event) => {
    if (entry.closeConfirmed || entry.working === 0 || quitting || process.env.ARCEX_SHOT) return;
    event.preventDefault();
    void dialog.showMessageBox(win, {
      type: "question",
      title: "Arcex",
      message: entry.working === 1 ? "A thread is still working on this computer." : `${entry.working} threads are still working on this computer.`,
      detail: "Closing this window stops Arcex there, and them with it. Open the computer again and they pick up where they were (unless you turned that off in Settings).",
      buttons: ["Close anyway", "Keep working"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }).then(({ response }) => {
      if (response !== 0) return;
      entry.closeConfirmed = true;
      win.close();
    });
  });
  win.on("closed", () => {
    remoteWindows.delete(id);
    void closeAccountCallback(id);
    entry.connection.close();
    closeForwards(entry);
  });
  await win.loadURL(connection.url);
  return { label: connection.label, url: connection.url };
}
function closeForwards(entry) {
  for (const pending of entry.forwards.values()) void pending.then((forwarded) => forwarded?.close());
  entry.forwards.clear();
}
function closeRemotes() {
  for (const entry of remoteWindows.values()) {
    entry.connection.close();
    closeForwards(entry);
  }
}
async function remoteWorkspaceAllowed(entry) {
  if (!workspaceAllowed() || !entry.connection.alive()) return false;
  return fetch(new URL("/workspace/access", entry.connection.url), {
    method: "HEAD", redirect: "error", signal: AbortSignal.timeout(2000),
  }).then((result) => result.status === 204 && workspaceAllowed(), () => false);
}
function isAccountPage(address) {
  try {
    const url = new URL(address);
    const local = localAccountFixture() && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
    if (url.username || url.password) return false;
    if (url.pathname === "/account/devices") return url.origin === "https://arcex.dev" || local;
    return (url.origin === "https://api.arcex.dev" || local) &&
      /^\/auth\/(google|github)\/start$/.test(url.pathname) &&
      /^[0-9a-f]{64}$/.test(url.searchParams.get("flow") ?? "");
  } catch {
    return false;
  }
}
const openOutside = (url) => {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
};
// Sign-in happens in the user's browser, even if the window's engine runs across SSH or WSL.
const accountCallbacks = new Map();
async function closeAccountCallback(contentsId) {
  const listener = accountCallbacks.get(contentsId);
  accountCallbacks.delete(contentsId);
  (await listener?.catch(() => null))?.close();
}

// One Arcex at a time (D6): a second launch brings the open window forward instead of starting another engine.
const primary = !sandbox && (scheduled || app.requestSingleInstanceLock());
if (!primary && !sandbox) app.quit();
// arcex:// links (D6) open a project or a new thread with a message filled in, never sent. The installer registers
// the scheme; Windows hands the link to a new launch, which passes it here.
const linkOf = (argv) => argv.find((arg) => typeof arg === "string" && /^arcex:\/\//i.test(arg) && arg.length < 8000) ?? null;
let pendingLink = linkOf(process.argv);
let windowReady = false;
const sendLink = () => {
  if (!pendingLink || !windowReady || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("open-link", pendingLink);
  pendingLink = null;
};
if (packaged && !scheduled) app.setAsDefaultProtocolClient("arcex");
let reopenMain;
function bringForward(link) {
  if (quitting || scheduled || !primary) return;
  if (link) pendingLink = link;
  if (!mainWindow || mainWindow.isDestroyed()) {
    reopenMain?.();
    return;
  }
  if (!process.env.ARCEX_HIDDEN) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  sendLink();
}
app.on("open-url", (event, link) => {
  event.preventDefault();
  if (/^arcex:\/\//i.test(link) && link.length < 8000) bringForward(link);
});
app.on("second-instance", (_event, argv) => bringForward(linkOf(argv)));
app.on("activate", () => bringForward(null));

if (!scheduled && primary) app.whenReady().then(async () => {
  if (!packaged) {
    launchState = await sourceState();
    launchLock = lockfile();
  }
  let url;
  while (!url) {
    try {
      url = await ensureEngine();
    } catch (error) {
      const result = await dialog.showMessageBox({
        type: "error",
        title: "Arcex couldn't start",
        message: "Arcex couldn't start its local engine.",
        detail: error.message,
        buttons: ["Retry", "Close"],
        cancelId: 1,
      });
      if (result.response !== 0) return app.quit();
    }
  }
  let win;
  // D8: with "Keep running when closed" on, closing hides the window to the tray, so threads keep working.
  let background = false;
  let tray = null;
  const showWindow = () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  const ensureTray = async () => {
    if (tray) return;
    // On a Mac the file icon of the app's program is a blank one, so the bundled mark is used there.
    const icon = packaged && process.platform !== "darwin" ? await app.getFileIcon(process.execPath, { size: "small" }) : nativeImage.createFromPath(path.join(__dirname, "..", "resources", "icon.png")).resize({ width: 16, height: 16 });
    if (tray || !background) return;
    tray = new Tray(icon);
    tray.setToolTip("Arcex");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Open Arcex", click: showWindow },
      { type: "separator" },
      { label: "Quit Arcex", click: () => { quitFromTray = true; app.quit(); } },
    ]));
    tray.on("click", showWindow);
  };
  let quitFromTray = false;
  ipcMain.on("background", (event, on) => {
    if (!fromWorkspace(event)) return;
    background = on === true;
    if (background) void ensureTray();
    else if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  ipcMain.handle("ensure-engine", async (event) => {
    const away = remoteOf(event);
    if (away) {
      // The other computer's engine stopped or the connection dropped: start it again on the same port when it's free.
      if (away.connection.alive()) return;
      if (!workspaceAllowed()) throw new Error("Sign in to Arcex to reconnect to another computer.");
      const connection = await connectRemote(away.target, () => {}, away.connection.port);
      away.connection = connection;
      if (!away.win.webContents.getURL().startsWith(connection.url)) await away.win.loadURL(connection.url);
      return;
    }
    const frame = event.senderFrame;
    if (win.isDestroyed() || event.sender !== win.webContents || !frame || frame.parent !== null || !frame.url.startsWith(engineUrl)) throw new Error("Only the Arcex workspace can reconnect.");
    // The window asking is a fresh start for the crash guard.
    crashes.length = 0;
    await ensureEngine();
  });
  const fromLocalWindow = (event) =>
    (!win.isDestroyed() && event.sender === win.webContents || [...panelWindows].some((panel) => !panel.isDestroyed() && panel.webContents === event.sender)) &&
    event.senderFrame?.parent === null && event.senderFrame.url.startsWith(engineUrl);
  const fromWorkspace = (event) => workspaceAllowed() && fromLocalWindow(event);
  const accountWindow = (event) => {
    const entry = remoteOf(event);
    if (entry) return workspaceAllowed() && entry.connection.alive() ? entry.win : null;
    return !win.isDestroyed() && event.sender === win.webContents && fromLocalWindow(event) ? win : null;
  };
  ipcMain.handle("account-callback-prepare", async (event) => {
    const target = accountWindow(event);
    if (!target) throw new Error("Open an Arcex workspace window to sign in.");
    const contents = event.sender;
    const id = contents.id;
    void closeAccountCallback(id);
    const listener = listenForAccountCallback((callback) => {
      if (accountCallbacks.get(id) !== listener || contents.isDestroyed() || target.isDestroyed()) return;
      contents.send("account-callback", callback);
      if (process.env.ARCEX_HIDDEN) return;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    });
    accountCallbacks.set(id, listener);
    try {
      const ready = await listener;
      if (accountCallbacks.get(id) === listener) return ready.port;
    } catch {
      if (accountCallbacks.get(id) === listener) accountCallbacks.delete(id);
    }
    throw new Error("Arcex couldn’t start the sign-in callback. Try again.");
  });
  ipcMain.handle("account-callback-flow", async (event, flow) => {
    const listener = accountWindow(event) && accountCallbacks.get(event.sender.id);
    if (!listener || typeof flow !== "string") throw new Error("The Arcex sign-in has expired.");
    (await listener).setFlow(flow);
  });
  ipcMain.handle("account-callback-read", async (event) => {
    if (!accountWindow(event)) return null;
    const listener = await accountCallbacks.get(event.sender.id);
    return listener?.read() ?? null;
  });
  ipcMain.handle("account-callback-close", async (event) => {
    if (accountWindow(event)) await closeAccountCallback(event.sender.id);
  });
  // Whether this copy updates itself from the release feed, and which versions it takes (D2).
  ipcMain.on("updates-installed", (event) => (event.returnValue = !!installed?.setTrack));
  ipcMain.on("update-track", (event, track) => {
    if (fromWorkspace(event)) installed?.setTrack?.(track === "beta" ? "beta" : "stable");
  });
  ipcMain.handle("update-check", (event) => (!fromWorkspace(event) ? null : installed ? installed.check() : checkForUpdate()));
  ipcMain.handle("update-app", (event) => {
    if (!fromWorkspace(event)) return { error: "Only the Arcex workspace can update." };
    const problem = restartProblem();
    if (problem) return problem;
    if (!installed) return updateApp();
    return installed.install(() => {
      const problem = restartProblem();
      if (!problem) quitting = true;
      return problem;
    });
  });
  // The user points at part of the page in the Browser tab (P10). Only the Arcex interface itself may ask.
  // K17: part of the screen, as a PNG for the message box. ARCEX_SNIP_RECT ("x,y,width,height") skips the overlay,
  // for build checks that can't drag.
  ipcMain.handle("snip", (event) => {
    if (!fromWorkspace(event)) throw new Error("Only the Arcex workspace can take a screenshot.");
    const preset = process.env.ARCEX_SNIP_RECT?.split(",").map(Number);
    const rect = preset?.length === 4 && preset.every(Number.isFinite) ? { x: preset[0], y: preset[1], width: preset[2], height: preset[3] } : undefined;
    return snip(win, rect).then((result) => workspaceAllowed() ? result : null);
  });
  ipcMain.handle("preview-find", async (event, query, step) => {
    if (!fromWorkspace(event)) return null;
    const result = await agentBrowser.find(query, step);
    return workspaceAllowed() ? result : null;
  });
  ipcMain.handle("pick-element", async (event, cancel) => {
    if (!fromWorkspace(event)) return null;
    if (cancel === true) return void (await agentBrowser.cancelPick());
    const result = await agentBrowser.pick();
    return workspaceAllowed() ? result : null;
  });
  // D12: other computers. Only the main window starts them; each remote window may forward its own previews.
  ipcMain.on("window-remote", (event) => {
    const entry = remoteWindows.get(event.sender.id);
    event.returnValue = entry ? { label: entry.connection.label, kind: entry.target.kind } : null;
  });
  ipcMain.handle("remote-targets", (event) => (fromWorkspace(event) ? remote.listTargets() : []));
  ipcMain.handle("remote-open", (event, target) => {
    if (!fromWorkspace(event)) throw new Error("Only the Arcex workspace can open another computer.");
    const sender = event.sender;
    return openRemote(target, (line) => {
      if (!sender.isDestroyed()) sender.send("remote-status", String(line).slice(0, 300));
    });
  });
  ipcMain.handle("remote-forward", async (event, port) => {
    const entry = remoteOf(event);
    if (!entry || entry.target.kind !== "ssh" || !Number.isInteger(port) || port < 1 || port > 65535 || !await remoteWorkspaceAllowed(entry)) return null;
    let pending = entry.forwards.get(port);
    if (!pending) {
      const forget = () => entry.forwards.get(port) === pending && entry.forwards.delete(port);
      pending = remote.forward(entry.target, port).then((forwarded) => {
        forwarded.child.once("close", forget);
        return forwarded;
      }, () => {
        forget();
        return null;
      });
      entry.forwards.set(port, pending);
    }
    const forwarded = await pending;
    return entry.forwards.get(port) === pending ? forwarded?.port ?? null : null;
  });
  ipcMain.on("workspace-locked", (event) => {
    const entry = remoteOf(event);
    if (entry) closeForwards(entry);
  });
  ipcMain.handle("pick-folder", async (event, title) => {
    if (!fromWorkspace(event)) return null;
    const result = await dialog.showOpenDialog(win, { title: typeof title === "string" && title ? title.slice(0, 100) : "Choose your project folder", properties: ["openDirectory"] });
    return result.canceled || !fromWorkspace(event) ? null : (result.filePaths[0] ?? null);
  });
  // X7: the client owns the interface size. The window's own zoom keys are passed to it instead (0 means reset),
  // and the drawn title bar's height follows the size so the window buttons stay in line with it.
  ipcMain.on("set-zoom", (event, factor) => {
    const target = !win.isDestroyed() && event.sender === win.webContents ? win : remoteOf(event)?.win;
    if (!target) return;
    const zoom = Math.min(1.75, Math.max(0.7, Number(factor) || 1));
    target.webContents.setZoomFactor(zoom);
    // macOS has no drawn overlay (setTitleBarOverlay throws there); its own buttons move to stay centred instead.
    if (process.platform === "darwin") target.setWindowButtonPosition({ x: 20, y: Math.round((52 * zoom - 14) / 2) });
    else target.setTitleBarOverlay({ height: Math.round(52 * zoom) });
  });
  ipcMain.on("set-theme", (event, theme) => {
    const target = remoteOf(event)?.win ?? win;
    const dark = theme === "dark";
    if (process.platform !== "darwin" && !target.isDestroyed()) target.setTitleBarOverlay({ color: dark ? "#0c0c0e" : "#ecedf0", symbolColor: dark ? "#ededef" : "#1b1c20" });
    if (!target.isDestroyed()) target.setBackgroundColor(dark ? "#0b0b0c" : "#f1f1f2");
  });
  // Web links open in the user's own browser, never inside the app window. Only http and https are passed on.
  ipcMain.on("open-external", (event, url) => {
    const entry = remoteOf(event);
    if (!entry && !fromLocalWindow(event)) return;
    if (isAccountPage(url) || fromWorkspace(event)) openOutside(url);
    else if (entry) void remoteWorkspaceAllowed(entry).then((allowed) => { if (allowed) openOutside(url); });
  });
  // D7: while threads work, the computer stays awake (the screen may still turn off), and closing asks first.
  let blocker = null;
  workspaceLocked = () => {
    working = 0;
    background = false;
    windowReady = false;
    if (tray) {
      tray.destroy();
      tray = null;
    }
    if (blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  };
  ipcMain.on("working", (event, count, keepAwake) => {
    const away = remoteOf(event);
    if (away) return void (away.working = Math.max(0, Math.min(1000, Math.floor(Number(count) || 0))));
    if (!fromWorkspace(event)) return;
    working = Math.max(0, Math.min(1000, Math.floor(Number(count) || 0)));
    const want = working > 0 && keepAwake !== false;
    if (want && blocker === null) blocker = powerSaveBlocker.start("prevent-app-suspension");
    else if (!want && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  });
  // The client asks for a link it may have been opened with once it is listening.
  ipcMain.on("links-ready", (event) => {
    if (!fromWorkspace(event)) return;
    windowReady = true;
    sendLink();
  });
  // Install the window listeners on every reopen, keeping application IPC handlers registered once.
  function createMain(initial) {
    const statePath = path.join(app.getPath("userData"), "window-state.json");
    let saved;
    try {
      saved = JSON.parse(require("node:fs").readFileSync(statePath, "utf8"));
    } catch {
      saved = null;
    }
    const onScreen = (bounds) => screen.getAllDisplays().some(({ workArea: area }) =>
      bounds.x < area.x + area.width - 100 && bounds.x + bounds.width > area.x + 100 && bounds.y >= area.y - 10 && bounds.y < area.y + area.height - 100);
    const place = saved && [saved.x, saved.y, saved.width, saved.height].every(Number.isFinite) && saved.width >= 560 && saved.height >= 480 && onScreen(saved)
      ? { x: Math.round(saved.x), y: Math.round(saved.y), width: Math.round(saved.width), height: Math.round(saved.height) }
      : { width: 1440, height: 900 };
    const win = new BrowserWindow({
      ...sourceWindowsIcon,
      ...place,
      minWidth: 560,
      minHeight: 480,
      backgroundColor: "#0c0c0e",
      title: "Arcex",
      // An unattended restart leaves only this first window hidden.
      show: !process.env.ARCEX_HIDDEN && (!initial || !process.argv.includes("--start-hidden")),
      titleBarStyle: "hidden",
      ...(process.platform === "darwin"
        ? { trafficLightPosition: { x: 20, y: 19 } }
        : { titleBarOverlay: { color: "#0c0c0e", symbolColor: "#ededef", height: 52 } }),
      webPreferences: { contextIsolation: true, sandbox: true, plugins: true, preload: path.join(__dirname, "preload.cjs") },
    });
    setSourceTaskbarDetails(win);
    win.setMenuBarVisibility(false);
    if (saved?.maximized && place.x !== undefined && !process.env.ARCEX_HIDDEN) win.maximize();
    mainWindow = win;
    windowReady = false;
    const contentsId = win.webContents.id;
    let saveTimer = null;
    win.on("closed", () => { clearTimeout(saveTimer); void closeAccountCallback(contentsId); });
    const writeState = () => {
      clearTimeout(saveTimer);
      if (win.isDestroyed() || win.isMinimized()) return;
      try {
        require("node:fs").writeFileSync(statePath, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
      } catch {
        // Not saved: the window opens at the usual size next time.
      }
    };
    const saveState = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(writeState, 400);
    };
    for (const change of ["resize", "move", "maximize", "unmaximize"]) win.on(change, saveState);
    agentBrowser.watch(win);
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || !(input.control || input.meta) || input.alt) return;
      const step = input.key === "=" || input.key === "+" ? 1 : input.key === "-" ? -1 : input.key === "0" ? 0 : null;
      if (step === null) return;
      event.preventDefault();
      win.webContents.send("zoom-key", step);
    });
    let closeConfirmed = false;
    win.on("close", (event) => {
      writeState();
      if (background && tray && !quitting && !process.env.ARCEX_SHOT) {
        event.preventDefault();
        win.hide();
        return;
      }
      if (closeConfirmed || quitFromTray || working === 0 || process.env.ARCEX_SHOT) return;
      event.preventDefault();
      void dialog.showMessageBox(win, {
        type: "question",
        title: "Arcex",
        message: working === 1 ? "A thread is still working." : `${working} threads are still working.`,
        detail: "Quitting stops them. When you open Arcex again, they pick up where they were (unless you turned that off in Settings).",
        buttons: ["Quit anyway", "Keep working"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      }).then(({ response }) => {
        if (response !== 0) return;
        closeConfirmed = true;
        win.close();
      });
    });
    win.webContents.on("will-navigate", (event, target) => {
      if (new URL(target).origin === new URL(engineUrl).origin) return;
      event.preventDefault();
      if (workspaceAllowed() || isAccountPage(target)) openOutside(target);
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      // P12: a side panel tab in its own window shows the same client, so it gets the same protections.
      if (workspaceAllowed() && engineUrl && url.startsWith(`${engineUrl}#panel=`)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            ...sourceWindowsIcon,
            width: 560,
            height: 780,
            minWidth: 360,
            minHeight: 420,
            backgroundColor: "#0c0c0e",
            title: "Arcex",
            autoHideMenuBar: true,
            show: !process.env.ARCEX_HIDDEN,
            webPreferences: { contextIsolation: true, sandbox: true, plugins: true, preload: path.join(__dirname, "preload.cjs") },
          },
        };
      }
      if (workspaceAllowed() || isAccountPage(url)) openOutside(url);
      return { action: "deny" };
    });
    win.webContents.on("did-create-window", (child) => {
      setSourceTaskbarDetails(child);
      panelWindows.add(child);
      child.setMenuBarVisibility(false);
      child.webContents.setWindowOpenHandler(({ url }) => {
        openOutside(url);
        return { action: "deny" };
      });
      child.webContents.on("will-navigate", (event, url) => {
        if (!url.startsWith(engineUrl)) event.preventDefault();
      });
      agentBrowser.watch(child);
      child.on("closed", () => panelWindows.delete(child));
    });
    win.webContents.on("did-start-navigation", (_event, _url, _inPlace, mainFrame) => {
      if (mainFrame) windowReady = false;
    });
    return win;
  }
  win = createMain(true);
  reopenMain = () => {
    win = createMain(false);
    const reopened = win;
    void ensureEngine().then((address) => {
      if (!reopened.isDestroyed()) return reopened.loadURL(address);
    }).catch((error) => {
      if (reopened.isDestroyed()) return;
      if (!process.env.ARCEX_HIDDEN) dialog.showErrorBox("Arcex couldn't reopen", error.message);
      reopened.destroy();
    });
  };
  await win.loadURL(url);
  // ARCEX_SHOT=<file.png> saves a picture of the window and quits. Used to check the desktop build. It also writes
  // <file.png>.txt with the start of the page's text, which proves the client drew even where a picture can't be taken
  // (a build machine's screen can stall captures).
  if (process.env.ARCEX_SHOT) {
    const fs = require("node:fs");
    const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
    console.log("[shot] client loaded");
    // A beat every 2 s shows in the build log whether this process kept running.
    let beats = 0;
    setInterval(() => console.log(`[shot] still running (${(beats += 2)} s)`), 2000).unref();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    // ARCEX_SHOT_JS runs first, to move the app to the screen being checked.
    if (process.env.ARCEX_SHOT_JS) await win.webContents.executeJavaScript(process.env.ARCEX_SHOT_JS).catch((error) => console.log(`[shot] script failed: ${error.message}`));
    const text = await within(win.webContents.executeJavaScript("document.body.innerText.slice(0, 2000)").catch(() => null), 10_000);
    fs.writeFileSync(`${process.env.ARCEX_SHOT}.txt`, typeof text === "string" ? text : "");
    console.log(`[shot] page text: ${typeof text === "string" ? text.length : "none"}`);
    // stayHidden: macOS draws nothing for a window that was never shown unless the capture asks it to.
    const picture = await within(win.webContents.capturePage(undefined, { stayHidden: true }).catch((error) => (console.log(`[shot] capture failed: ${error.message}`), null)), 15_000);
    if (picture) fs.writeFileSync(process.env.ARCEX_SHOT, picture.toPNG());
    console.log(picture ? "[shot] saved" : "[shot] no picture after 15 s");
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (!scheduled) app.quit();
});
app.on("before-quit", () => {
  quitting = true;
  for (const id of accountCallbacks.keys()) void closeAccountCallback(id);
  closeRemotes();
});
app.on("quit", () => {
  if (engine?.connected) engine.disconnect();
});
