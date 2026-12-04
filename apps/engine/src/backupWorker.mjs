import { copyFileSync, existsSync, mkdtempSync, writeFileSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { dir, task, name } = workerData;
const copies = path.join(dir, "backups");
const live = path.join(dir, "arcex.db");
const pending = path.join(dir, "restore-pending.db");
const safety = path.join(copies, "arcex-before-restore.db");
const dailyName = /^arcex-\d{4}-\d{2}-\d{2}\.db$/;
mkdirSync(copies, { recursive: true });
if (!lstatSync(copies).isDirectory()) throw new Error("Invalid backups directory.");

function regular(file) {
  if (!lstatSync(file).isFile()) throw new Error("Invalid backup file.");
}

function open(file, readOnly) {
  regular(file);
  const db = new DatabaseSync(file, { readOnly });
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000");
  return db;
}

function check(db) {
  if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Database integrity check failed.");
  for (const table of ["projects", "threads", "items", "settings"]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) throw new Error("This is not an Arcex workspace backup.");
  }
}

// VACUUM INTO takes a consistent SQLite snapshot including committed WAL pages.
function snapshot(source, destination, forRestore = false) {
  const temp = destination + ".partial";
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(temp + suffix, { force: true });
  try {
    const db = open(source, true);
    try { db.prepare("VACUUM INTO ?").run(temp); } finally { db.close(); }
    const copy = open(temp, false);
    try {
      copy.exec("PRAGMA journal_mode=DELETE");
      check(copy);
      if (forRestore && copy.prepare("PRAGMA table_info(threads)").all().some(row => row.name === "state")) {
        // Historical work must not automatically resume a model turn on the user's account.
        copy.exec("UPDATE threads SET state='interrupted' WHERE state IN ('starting','working','needs_you','stopping')");
      }
    } finally { copy.close(); }
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
}

if (task === "daily") {
  if (!dailyName.test(name)) throw new Error("Invalid backup date.");
  const target = path.join(copies, name);
  if (!existsSync(target)) snapshot(live, target);
  const dates = readdirSync(copies).filter(file => dailyName.test(file)).sort();
  for (const file of dates.slice(0, -14)) rmSync(path.join(copies, file));
} else if (task === "stage") {
  if (!dailyName.test(name) && name !== path.basename(safety)) throw new Error("Choose a listed Arcex backup.");
  snapshot(path.join(copies, name), pending, true);
} else if (task === "restore") {
  // Only the authenticated owner enters this branch, before any workspace connection opens.
  const staged = open(pending, true);
  try { check(staged); } finally { staged.close(); }
  const recovering = path.join(dir, "restore-in-progress");
  if (existsSync(live) && !existsSync(recovering)) {
    try {
      snapshot(live, safety);
      const previous = open(live, false);
      try {
        if (previous.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") throw new Error("Could not checkpoint the current workspace.");
      } finally { previous.close(); }
    } catch (error) {
      // An unreadable SQLite file cannot produce a logical backup. Preserve every original byte, including
      // committed WAL pages, before switching. Other errors (locks, permissions, space) stop the operation.
      const sqliteCode = error.errcode & 255;
      if (![11, 26].includes(sqliteCode) && !["Database integrity check failed.", "This is not an Arcex workspace backup."].includes(error.message)) throw error;
      const archive = mkdtempSync(path.join(copies, "damaged-"));
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        if (!existsSync(live + suffix)) continue;
        regular(live + suffix);
        copyFileSync(live + suffix, path.join(archive, "arcex.db" + suffix));
      }
      writeFileSync(recovering, path.basename(archive), { flag: "wx", flush: true });
    }
  }
  if (existsSync(recovering)) {
    for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(live + suffix, { force: true });
  }
  // One same-volume replace commits the restore and consumes the pending request.
  renameSync(pending, live);
  rmSync(recovering, { force: true });
} else {
  throw new Error("Unknown backup operation.");
}
parentPort.postMessage("done");
