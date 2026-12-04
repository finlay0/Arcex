// Arcex must never run inside another app's Windows sandbox. A process started from a packaged app (MSIX, such as the
// Claude desktop app or an app's built-in terminal) has its writes to AppData moved into that app's folder one file at a
// time, so Arcex would see a stale, half-copied version of the user's data (it happened on December 3, 2026). Arcex
// checks before it opens anything and, when sandboxed, starts itself again through Windows Management Instrumentation,
// which runs it outside any package. The engine makes the same check and refuses to open the data if it is still inside.
const { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

/** The package whose sandbox this process runs in, found with a marker file in `dir`; null when writes are real. */
function foreignPackage(dir, env = process.env) {
  if (process.platform !== "win32" || !env.LOCALAPPDATA) return null;
  let inside = null;
  for (const [root, base] of [[env.APPDATA, "Roaming"], [env.LOCALAPPDATA, "Local"]]) {
    if (!root) continue;
    const rel = path.relative(root, dir);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      inside = { rel, base };
      break;
    }
  }
  if (!inside || (inside.base === "Local" && /^(packages|temp)$/i.test(inside.rel.split(path.sep)[0]))) return null;
  const packages = path.join(env.LOCALAPPDATA, "Packages");
  if (!existsSync(packages)) return null;
  mkdirSync(dir, { recursive: true });
  const marker = `.arcex-sandbox-check-${process.pid}-${Date.now()}`;
  writeFileSync(path.join(dir, marker), "");
  try {
    for (const name of readdirSync(packages)) {
      const copy = path.join(packages, name, "LocalCache", inside.base, inside.rel);
      if (existsSync(path.join(copy, marker))) {
        rmSync(path.join(copy, marker), { force: true });
        try { rmdirSync(copy); } catch { /* it holds the other app's earlier copies */ }
        return name;
      }
    }
    return null;
  } finally {
    rmSync(path.join(dir, marker), { force: true });
  }
}

const RELAUNCHED = "--arcex-outside-sandbox";
const quoteArg = (value) => (/[\s"]/.test(value) ? `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : value);
const quotePs = (value) => `'${value.replace(/'/g, "''")}'`;

/**
 * Starts this same app again outside any sandbox, with the same arguments and folder. Returns whether Windows took it.
 * Not used when it already was started this way, so a check that still fails can never loop.
 */
function relaunchOutside() {
  if (process.argv.includes(RELAUNCHED)) return false;
  const commandLine = [process.execPath, ...process.argv.slice(1), RELAUNCHED].map(quoteArg).join(" ");
  const script = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${quotePs(commandLine)}; CurrentDirectory = ${quotePs(process.cwd())} }; exit [int]$r.ReturnValue`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, timeout: 20_000 });
  return result.status === 0;
}

/** The folders Arcex writes on this computer: the engine's data and the window's own. */
function sandboxOf(folders) {
  for (const folder of folders) {
    const found = foreignPackage(folder);
    if (found) return found;
  }
  return null;
}

module.exports = { foreignPackage, relaunchOutside, sandboxOf, RELAUNCHED };
