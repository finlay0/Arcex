// Keeps the user's Arcex data whole. Three guards, all run before the engine touches its data folder:
//
// 1. Another app's sandbox. A process started from a packaged Windows app (MSIX, such as the Claude desktop app) has its
//    writes to AppData moved into that app's own folder, one file at a time. SQLite then pairs a stale copy of
//    arcex.db with the real write-ahead log, and threads vanish or get mixed up (it happened on December 3, 2026).
//    The engine refuses to start there. The desktop shell checks first and starts itself again outside the sandbox.
// 2. A second engine on the same folder. Two writers on one database lose each other's work.
// 3. A daily copy of the database, kept for two weeks, so a bad day can always be undone.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The Windows app package whose sandbox this process runs in, found by writing a marker file into `dir` and looking
 * for it in each package's redirected copy of AppData. Null when the writes really land in `dir`.
 */
export function foreignPackage(dir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== "win32" || !env.LOCALAPPDATA) return null;
  const roots: [string | undefined, string][] = [[env.APPDATA, "Roaming"], [env.LOCALAPPDATA, "Local"]];
  let inside: { rel: string; base: string } | null = null;
  for (const [root, base] of roots) {
    if (!root) continue;
    const rel = path.relative(root, dir);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      inside = { rel, base };
      break;
    }
  }
  // Only AppData is redirected. A folder inside a package's own storage is that package's to begin with.
  if (!inside || (inside.base === "Local" && /^(packages|temp)$/i.test(inside.rel.split(path.sep)[0]!))) return null;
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
        // The check itself made this folder in the sandbox; it goes again when nothing else is in it.
        try { rmdirSync(copy); } catch { /* it holds the other app's earlier copies; left as they are */ }
        return name;
      }
    }
    return null;
  } finally {
    rmSync(path.join(dir, marker), { force: true });
  }
}

/** Whether another engine is running on this data folder, by the handoff file it keeps while it runs. */
export async function otherEngine(handoffFile: string, waitMs = 6000): Promise<{ pid: number; port: number } | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let open: { pid: number; port: number } | null = null;
    try {
      const parsed = JSON.parse(readFileSync(handoffFile, "utf8")) as { pid?: unknown; port?: unknown };
      if (typeof parsed.pid === "number" && typeof parsed.port === "number" && parsed.pid !== process.pid) open = { pid: parsed.pid, port: parsed.port };
    } catch {
      return null;
    }
    if (!open) return null;
    let alive = true;
    try {
      process.kill(open.pid, 0);
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === "EPERM";
    }
    // A live process with that number could be anything; only an engine answering on its port counts.
    const answers = alive && await fetch(`http://127.0.0.1:${open.port}/`, { redirect: "error", signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
    if (!answers) return null;
    // The engine being replaced (an update, a restart) gets a few seconds to finish closing.
    if (Date.now() > deadline) return open;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const KEEP_DAYS = 14;

/**
 * Checks the database and, once a day, copies it to backups/arcex-YYYY-MM-DD.db, keeping two weeks of copies. A database
 * that fails the check is never copied over a good backup. Returns the problem, if any, for the log.
 */
export function backUpDatabase(db: { quickCheck(): string; copyTo(file: string): void }, dataDir: string, now = new Date()): string | null {
  const check = db.quickCheck();
  if (check !== "ok") return `database check failed: ${check.slice(0, 200)}`;
  const dir = path.join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const file = path.join(dir, `arcex-${day}.db`);
  if (!existsSync(file)) {
    const temp = `${file}.partial`;
    rmSync(temp, { force: true });
    db.copyTo(temp);
    renameSync(temp, file);
  }
  const copies = readdirSync(dir).filter((name) => /^arcex-\d{4}-\d{2}-\d{2}\.db$/.test(name)).sort();
  for (const old of copies.slice(0, Math.max(0, copies.length - KEEP_DAYS))) rmSync(path.join(dir, old), { force: true });
  return null;
}

/** The newest backup, for telling the user where to look if the database is damaged. */
export function latestBackup(dataDir: string): string | null {
  const dir = path.join(dataDir, "backups");
  if (!existsSync(dir)) return null;
  const copies = readdirSync(dir).filter((name) => /^arcex-\d{4}-\d{2}-\d{2}\.db$/.test(name) && statSync(path.join(dir, name)).size > 0).sort();
  return copies.length ? path.join(dir, copies.at(-1)!) : null;
}
