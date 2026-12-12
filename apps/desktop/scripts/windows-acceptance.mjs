// Exercise the per-user installer only on a fresh hosted runner.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

assert.ok(process.platform === "win32" && process.env.RUNNER_ENVIRONMENT === "github-hosted" && process.env.GITHUB_ACTIONS === "true");
const temp = process.env.RUNNER_TEMP;
const scratch = mkdtempSync(path.join(temp, "arcex-install-"));
const install = path.join(scratch, "program");
const data = path.join(scratch, "data");
const userData = path.join(scratch, "window");
const exe = path.join(install, "Arcex.exe");
const from = "0.1.801", to = "0.1.802";
let feed = from;
const server = createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, "http://localhost").pathname.slice(1));
  if (!/^(latest\.yml|Arcex-Setup-[\d.]+\.exe(?:\.blockmap)?)$/.test(name)) return res.writeHead(404).end();
  const file = path.join(temp, feed, name);
  if (!existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Length": statSync(file).size });
  createReadStream(file).pipe(res);
});
const origin = new URL(process.env.ARCEX_RELEASE_FEED);
server.listen(Number(origin.port), "127.0.0.1");
await once(server, "listening");
const env = { ...process.env, ARCEX_DATA_DIR: data, ARCEX_USER_DATA: userData, ARCEX_HIDDEN: "1" };
async function launch(label, script) {
  const shot = path.join(scratch, label + ".png");
  const child = spawn(exe, ["--start-hidden"], { env: { ...env, ARCEX_SHOT: shot, ARCEX_SHOT_JS: script ?? "" }, windowsHide: true });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  const deadline = setTimeout(() => child.kill(), 180_000);
  try { assert.equal((await once(child, "exit"))[0], 0); } finally { clearTimeout(deadline); }
  const body = readFileSync(shot + ".txt", "utf8");
  assert.match(body, /Sign in to Arcex|Create an account/i);
  return body;
}
function installedVersion() {
  // NSIS can replace Arcex.exe before resources/ide is extracted. It writes the
  // per-user uninstall entry after extraction, so wait for both versions to agree.
  return execFileSync("powershell.exe", ["-NoProfile", "-Command", String.raw`
    $entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
      Where-Object { $_.DisplayIcon -eq ($env:ARCEX_TEST_EXE + ',0') }
    $version = (Get-Item -LiteralPath $env:ARCEX_TEST_EXE).VersionInfo.ProductVersion -replace '^(\d+\.\d+\.\d+)\.0$', '$1'
    if ($entry.DisplayVersion -eq $version) { $version }
  `], {
    env: { ...env, ARCEX_TEST_EXE: exe }, windowsHide: true, encoding: "utf8",
  }).trim();
}
try {
  execFileSync(path.join(temp, from, 'Arcex-Setup-' + from + '.exe'), ["/S", "/D=" + install], { env, windowsHide: true, timeout: 120000 });
  assert.equal(installedVersion(), from);
  await launch("fresh");
  console.log("Fresh installation opened the desktop sign-in gate.");
  mkdirSync(data, { recursive: true });
  // Seed using the production workspace schema in the repository, with a disposable project.
  const { openDb } = await import("../../../apps/engine/src/db.ts");
  const db = openDb(data);
  db.close();
  const file = path.join(data, "arcex.db");
  const seed = new DatabaseSync(file);
  seed.prepare("INSERT INTO projects (id,name,goal,cwd,created_at) VALUES (?,?,?,?,?)").run("fixture","Existing workspace","Verify update",scratch,1);
  seed.close();
  feed = to;
  const body = await launch("updating", `new Promise(resolve => {
    window.arcex.onUpdateReady(() => { document.body.append(" Installer download complete"); resolve(); });
    setTimeout(resolve, 120000);
  })`);
  assert.match(body,/Installer download complete/);
  let updated = false;
  for (let i = 0; i < 120 && !updated; i++) {
    await sleep(1000);
    try { updated = installedVersion() === to; } catch {}
  }
  assert.ok(updated, "the downloaded installer did not update the installed version");
  await launch("updated");
  const restored = new DatabaseSync(file, { readOnly: true });
  assert.equal(restored.prepare("SELECT name FROM projects WHERE id='fixture'").get().name, "Existing workspace");
  assert.equal(restored.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  restored.close();
  console.log("The installed updater downloaded and applied version " + to + ". The updated executable opened and the existing project survived.");
} finally { server.closeAllConnections(); server.close(); }
