// Two built-in connectors, both open source and off until the user turns them on:
// - Your browser: Microsoft's Playwright MCP tools, connected through Arcex's browser relay (browserRelay.ts). With the
//   Arcex extension in the user's Brave, Chrome or Edge, agents get tabs of their own there with the user's sign-ins;
//   without it they get an Arcex window of that browser with a profile of its own, which needs nothing installed.
// - Computer use: open-computer-use, an MIT re-creation of Codex's Computer Use. It drives apps through Windows UI
//   Automation, so by default it never moves the real mouse or steals focus; `pointer` allows that fallback.
import type * as acp from "@agentclientprotocol/sdk";
import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserFound, BrowserKind, BuiltinStatus, Settings } from "@arcex/contracts";
import { startBrowserRelay, type BrowserRelay } from "./browserRelay.ts";

const require = createRequire(import.meta.url);
const NAMES: Record<BrowserKind, string> = { brave: "Brave", chrome: "Chrome", edge: "Edge" };
const PROG_IDS: Record<string, BrowserKind> = { BraveHTML: "brave", ChromeHTML: "chrome", MSEdgeHTM: "edge" };

/** Where each browser's program and profiles are on this computer. */
function locations(kind: BrowserKind): { exe: string[]; userData: string } {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const programs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], local].filter((dir): dir is string => dir !== undefined && dir !== "");
  if (process.platform === "darwin") {
    const support = path.join(os.homedir(), "Library", "Application Support");
    return {
      brave: { exe: ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"], userData: path.join(support, "BraveSoftware", "Brave-Browser") },
      chrome: { exe: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"], userData: path.join(support, "Google", "Chrome") },
      edge: { exe: ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"], userData: path.join(support, "Microsoft Edge") },
    }[kind];
  }
  const rel = { brave: ["BraveSoftware", "Brave-Browser"], chrome: ["Google", "Chrome"], edge: ["Microsoft", "Edge"] }[kind];
  const exe = { brave: "brave.exe", chrome: "chrome.exe", edge: "msedge.exe" }[kind];
  return { exe: programs.map((root) => path.join(root, ...rel, "Application", exe)), userData: path.join(local, ...rel, "User Data") };
}

const exeOf = (kind: BrowserKind) => locations(kind).exe.find((file) => existsSync(file)) ?? null;

function defaultBrowser(): Promise<BrowserKind | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      const id = error ? null : /ProgId\s+REG_SZ\s+(\S+)/.exec(stdout)?.[1];
      resolve(id ? PROG_IDS[id] ?? null : null);
    });
  });
}

let relay: BrowserRelay | null = null;
let current: { settings: Settings; dataDir: string } | null = null;

/** The browser a "Your browser" session uses: the one picked, or the default, or any installed. */
function chosenBrowser(settings: Settings): BrowserKind | null {
  const kinds = (["brave", "chrome", "edge"] as BrowserKind[]).filter((kind) => exeOf(kind));
  const picked = settings.yourBrowser?.browser;
  return picked && kinds.includes(picked) ? picked : kinds[0] ?? null;
}

/** The relay starts with the first use of "Your browser" (a session or the settings page) and runs while Arcex does. */
function relayFor(settings: Settings, dataDir: string): BrowserRelay {
  current = { settings, dataDir };
  relay ??= startBrowserRelay({
    dataDir,
    enabled: () => current?.settings.yourBrowser?.on === true,
    program: () => {
      const kind = current ? chosenBrowser(current.settings) : null;
      const exe = kind ? exeOf(kind) : null;
      return kind && exe ? { exe, key: kind } : null;
    },
    log: (text) => console.error(text),
  });
  return relay;
}

/** The extension as shipped with Arcex: the repository's folder, or the installed app's copy next to the engine. */
function extensionSource(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const dir of [path.join(here, "..", "..", "browser-extension"), path.join(here, "..", "browser-extension")]) {
    if (existsSync(path.join(dir, "manifest.json"))) return dir;
  }
  return null;
}

/**
 * A copy of the extension the browser loads it from, kept current with Arcex. It sits in the user's home folder, not
 * the data folder or the app's, so its path never changes between Arcex versions (a moved folder unloads it).
 */
export function extensionFolder(): string | null {
  const source = extensionSource();
  if (!source) return null;
  const folder = path.join(os.homedir(), ".arcex", "browser-extension");
  // A handful of small files: copied every time, so the browser always loads the version this Arcex ships.
  cpSync(source, folder, { recursive: true, force: true });
  return folder;
}

export async function builtinStatus(settings: Settings, dataDir: string): Promise<BuiltinStatus> {
  const preferred = await defaultBrowser();
  const browsers: BrowserFound[] = (["brave", "chrome", "edge"] as BrowserKind[])
    .filter((kind) => exeOf(kind))
    .map((kind) => ({ id: kind, name: NAMES[kind], isDefault: kind === preferred }));
  const live = settings.yourBrowser?.on ? relayFor(settings, dataDir) : relay;
  return { browsers, extension: { connected: live?.extensionConnected() ?? false }, computer: { supported: !!computerExe() } };
}

/** On the user's click: puts the extension's folder in view and opens the browser's extensions page to load it. */
export function showExtension(kind: BrowserKind) {
  const exe = exeOf(kind);
  if (!exe) throw new Error(`${NAMES[kind]} isn't installed on this computer`);
  const folder = extensionFolder();
  if (!folder) throw new Error("This copy of Arcex doesn't include its browser extension");
  spawn(exe, [`${kind === "edge" ? "edge" : kind === "brave" ? "brave" : "chrome"}://extensions/`], { detached: true, stdio: "ignore" }).unref();
  if (process.platform === "win32") spawn("explorer.exe", [folder], { detached: true, stdio: "ignore" }).unref();
  else spawn(process.platform === "darwin" ? "open" : "xdg-open", [folder], { detached: true, stdio: "ignore" }).unref();
  return { folder };
}

function computerExe(): string | null {
  try {
    const root = path.dirname(require.resolve("open-computer-use/package.json"));
    const arch = process.arch === "arm64" ? "arm64" : "amd64";
    const file = process.platform === "win32" ? path.join(root, "dist", "windows", arch, "open-computer-use.exe")
      : process.platform === "darwin" ? path.join(root, "dist", "Open Computer Use.app", "Contents", "MacOS", "OpenComputerUse")
      : path.join(root, "dist", "linux", arch, "open-computer-use");
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

/** The servers for the built-in tools the user turned on, handed to every agent session. */
export function builtinServers(settings: Settings, dataDir: string): acp.McpServer[] {
  const servers: acp.McpServer[] = [];
  if (settings.yourBrowser?.on && chosenBrowser(settings)) {
    const cli = path.join(path.dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");
    servers.push({
      name: "arcex-browser",
      command: process.execPath,
      // Playwright connects only when the agent first uses the browser, so nothing opens until then.
      args: [cli, "--cdp-endpoint", relayFor(settings, dataDir).endpoint, "--output-dir", path.join(dataDir, "browser-output")],
      env: process.versions.electron ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }] : [],
    });
  }
  const computer = settings.computerUse?.on ? computerExe() : null;
  if (computer) {
    servers.push({
      name: "arcex-computer",
      command: computer,
      args: ["mcp"],
      env: settings.computerUse?.pointer ? [{ name: "OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS", value: "1" }] : [],
    });
  }
  return servers;
}
