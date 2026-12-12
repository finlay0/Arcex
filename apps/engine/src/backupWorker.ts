import { readReferences, writeReferences } from "./backupRefs.ts";
// Daily workspace copies and restores, on their own thread so the engine keeps answering while they run.
import { copyFileSync, existsSync, mkdtempSync, writeFileSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";

/** What one run of this worker does. `name` is a backup's file name in the backups folder. */
const BackupTask = z.discriminatedUnion("task", [
  z.object({ dir: z.string(), task: z.enum(["daily", "stage"]), name: z.string() }),
  z.object({ dir: z.string(), task: z.literal("restore") }),
]);
export type BackupTask = z.output<typeof BackupTask>;

const job = BackupTask.parse(workerData);
const copies = path.join(job.dir, "backups");
const live = path.join(job.dir, "arcex.db");
const pending = path.join(job.dir, "restore-pending.db");
const safety = path.join(copies, "arcex-before-restore.db");
const dailyName = /^arcex-\d{4}-\d{2}-\d{2}\.db$/;
mkdirSync(copies, { recursive: true });
if (!lstatSync(copies).isDirectory()) throw new Error("Invalid backups directory.");

function regular(file: string) {
  if (!lstatSync(file).isFile()) throw new Error("Invalid backup file.");
}

function open(file: string, readOnly: boolean) {
  regular(file);
  const db = new DatabaseSync(file, { readOnly });
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000");
  return db;
}

function check(db: DatabaseSync) {
  if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Database integrity check failed.");
  for (const table of ["projects", "threads", "items", "settings"]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) throw new Error("This is not an Arcex workspace backup.");
  }
}

// VACUUM INTO takes a consistent SQLite snapshot including committed WAL pages.
function snapshot(source: string, destination: string, forRestore = false) {
  const temp = `${destination}.partial`;
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(temp + suffix, { force: true });
  try {
    const db = open(source, true);
    try { db.prepare("VACUUM INTO ?").run(temp); } finally { db.close(); }
    const copy = open(temp, false);
    try {
      copy.exec("PRAGMA journal_mode=DELETE");
      check(copy);
      if (forRestore && copy.prepare("PRAGMA table_info(threads)").all().some((row) => row.name === "state")) {
        // Historical work must not automatically resume a model turn on the user's account.
        copy.exec("UPDATE threads SET state='interrupted' WHERE state IN ('starting','working','needs_you','stopping')");
      }
    } finally { copy.close(); }
    renameSync(temp, destination);
    indexBackup(destination);
  } finally {
    rmSync(temp, { force: true });
  }
}

function indexBackup(file: string) {
  const db = open(file, true);
  try {
    check(db);
    rmSync(file + ".refs.tmp", { force: true });
    writeReferences(file, db);
  } finally { db.close(); }
}

function daily(name: string) {
  if (!dailyName.test(name)) throw new Error("Invalid backup date.");
  const target = path.join(copies, name);
  if (!existsSync(target)) snapshot(live, target);
  const dates = readdirSync(copies).filter((file) => dailyName.test(file)).toSorted();
  for (const file of dates.slice(0, -14)) {
    rmSync(path.join(copies, file));
    rmSync(path.join(copies, file + ".refs"), { force: true });
  }
  // Backfill older installations off the engine thread. Damaged copies continue to block cleanup.
  for (const name of [...dates.slice(-14), path.basename(safety)]) {
    const file = path.join(copies, name);
    if (!existsSync(file)) continue;
    try { readReferences(file); } catch {
      try { indexBackup(file); } catch { /* retain everything until repaired */ }
    }
  }
}

/** An unreadable SQLite file cannot produce a logical backup; these are the failures that mean exactly that. */
function unreadable(error: unknown) {
  const sqliteCode = typeof error === "object" && error !== null && "errcode" in error && typeof error.errcode === "number" ? error.errcode & 255 : 0;
  const message = error instanceof Error ? error.message : "";
  return [11, 26].includes(sqliteCode) || ["Database integrity check failed.", "This is not an Arcex workspace backup."].includes(message);
}

/** Copies the current workspace aside before it is replaced: a checked snapshot, or every original byte if it is damaged. */
function keepCurrent(recovering: string) {
  try {
    snapshot(live, safety);
    const previous = open(live, false);
    try {
      if (previous.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") throw new Error("Could not checkpoint the current workspace.");
    } finally { previous.close(); }
  } catch (error) {
    // Preserve every original byte, including committed WAL pages, before switching. Other errors (locks, permissions,
    // space) stop the operation.
    if (!unreadable(error)) throw error;
    const archive = mkdtempSync(path.join(copies, "damaged-"));
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      if (!existsSync(live + suffix)) continue;
      regular(live + suffix);
      copyFileSync(live + suffix, path.join(archive, `arcex.db${suffix}`));
    }
    writeFileSync(recovering, path.basename(archive), { flag: "wx", flush: true });
  }
}

// Only the authenticated owner gets here, before any workspace connection opens.
function restore() {
  const staged = open(pending, true);
  try { check(staged); } finally { staged.close(); }
  const recovering = path.join(job.dir, "restore-in-progress");
  if (existsSync(live) && !existsSync(recovering)) keepCurrent(recovering);
  if (existsSync(recovering)) {
    for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(live + suffix, { force: true });
  }
  // One same-volume replace commits the restore and consumes the pending request.
  renameSync(pending, live);
  // Once the pending database has been consumed, stale metadata cannot affect cleanup.
  try { rmSync(pending + ".refs", { force: true }); } catch { /* locked sidecar */ }
  rmSync(recovering, { force: true });
}

switch (job.task) {
  case "daily": daily(job.name); break;
  case "stage":
    if (!dailyName.test(job.name) && job.name !== path.basename(safety)) throw new Error("Choose a listed Arcex backup.");
    snapshot(path.join(copies, job.name), pending, true);
    break;
  case "restore": restore(); break;
  default: throw new Error("Unknown backup operation.");
}
parentPort?.postMessage("done");
