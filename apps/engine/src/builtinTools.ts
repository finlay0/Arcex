// Two built-in connectors, both open source and off until the user turns them on:
// - Your browser: Microsoft's Playwright MCP in extension mode works in the user's own Brave, Chrome or Edge, with their
//   sign-ins, through the "Playwright Extension" the user adds to that browser. Controlled tabs sit in an "Arcex" group.
// - Computer use: open-computer-use, an MIT re-creation of Codex's Computer Use. It drives apps through Windows UI
//   Automation, so by default it never moves the real mouse or steals focus; `pointer` allows that fallback.
import type * as acp from "@agentclientprotocol/sdk";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { BrowserFound, BrowserKind, BuiltinStatus, Settings } from "@arcex/contracts";

const require = createRequire(import.meta.url);
const EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm";
const EXTENSION_URL = `https://chromewebstore.google.com/detail/playwright-extension/${EXTENSION_ID}`;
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

/** Whether the Playwright extension is in any profile. Only the extension's folder is looked for; nothing is read. */
function hasExtension(userData: string): boolean {
  try {
    return readdirSync(userData).some((profile) => (profile === "Default" || /^Profile \d+$/.test(profile)) && existsSync(path.join(userData, profile, "Extensions", EXTENSION_ID)));
  } catch {
    return false;
  }
}

function defaultBrowser(): Promise<BrowserKind | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      const id = error ? null : /ProgId\s+REG_SZ\s+(\S+)/.exec(stdout)?.[1];
      resolve(id ? PROG_IDS[id] ?? null : null);
    });
  });
}

export async function builtinStatus(): Promise<BuiltinStatus> {
  const preferred = await defaultBrowser();
  const browsers: BrowserFound[] = (["brave", "chrome", "edge"] as BrowserKind[])
    .filter((kind) => exeOf(kind))
    .map((kind) => ({ id: kind, name: NAMES[kind], extension: hasExtension(locations(kind).userData), isDefault: kind === preferred }));
  return { browsers, extensionUrl: EXTENSION_URL, computer: { supported: !!computerExe() } };
}

/** Opens the extension's store page in that browser, on the user's click. */
export function openExtensionPage(kind: BrowserKind) {
  const exe = exeOf(kind);
  if (!exe) throw new Error(`${NAMES[kind]} isn't installed on this computer`);
  spawn(exe, [EXTENSION_URL], { detached: true, stdio: "ignore", windowsHide: false }).unref();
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
  const browser = settings.yourBrowser;
  const kind = browser?.on ? browser.browser : null;
  const exe = kind ? exeOf(kind) : null;
  // Without the extension the connect page never answers and the first browser step would wait for good.
  if (kind && exe && hasExtension(locations(kind).userData)) {
    const cli = path.join(path.dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");
    servers.push({
      name: "arcex-browser",
      command: process.execPath,
      args: [cli, "--extension", "--executable-path", exe, "--user-data-dir", locations(kind).userData, "--session-name", "Arcex", "--output-dir", path.join(dataDir, "browser-output")],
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
