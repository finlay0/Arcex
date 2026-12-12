import { writingBackup } from "./backupRefs.ts";
import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { sibling } from "./sibling.ts";
import type { BackupTask } from "./backupWorker.ts";

const dailyName = /^arcex-\d{4}-\d{2}-\d{2}\.db$/;
const safetyName = "arcex-before-restore.db";

function localDay(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

async function run(job: BackupTask) {
  writingBackup.add(job.dir);
  try { await runWorker(job); } finally { writingBackup.delete(job.dir); }
}

function runWorker(job: BackupTask) {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(sibling("backupWorker"), { workerData: job, execArgv: [] });
    let done = false;
    worker.on("message", value => { done = value === "done"; });
    worker.once("error", reject);
    worker.once("exit", code => code === 0 && done ? resolve() : reject(new Error("Backup operation was interrupted.")));
  });
}

/** The saved copies, newest first, and whether a restore waits for the next start or failed at the last one. */
function listBackups(dir: string) {
  const copies = path.join(dir, "backups");
  const directory = lstatSync(copies, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) throw new Error("Invalid backups directory.");
  const files = directory ? readdirSync(copies, { withFileTypes: true }) : [];
  const entries = files
    .filter((file) => file.isFile() && (dailyName.test(file.name) || file.name === safetyName))
    .map((file) => {
      const stat = lstatSync(path.join(copies, file.name));
      return { id: file.name, bytes: stat.size, savedAt: stat.mtimeMs };
    })
    .toSorted((a, b) => b.savedAt - a.savedAt);
  return { entries, pending: existsSync(path.join(dir, "restore-pending.db")), failed: existsSync(path.join(dir, "restore-failed.db")) };
}

export function workspaceBackups(dir: string, report: (error: unknown) => void) {
  const pending = path.join(dir, "restore-pending.db");
  const recovering = path.join(dir, "restore-in-progress");
  const failed = path.join(dir, "restore-failed.db");
  let tail = Promise.resolve();
  let clock: ReturnType<typeof setInterval> | undefined;
  let completedDay = "";
  let runningDay: Promise<void> | undefined;
  function queue(operation: () => Promise<void>) {
    const next = tail.then(operation);
    tail = next.catch(() => {});
    return next;
  }


  function daily(now = new Date()) {
    const day = localDay(now);
    if (day === completedDay) return Promise.resolve();
    if (runningDay) return runningDay;
    runningDay = queue(async () => {
      await run({ dir, task: "daily", name: `arcex-${day}.db` });
      completedDay = day;
    }).finally(() => { runningDay = undefined; });
    return runningDay;
  }
  const tick = () => void daily().catch(report);
  return {
    list: () => listBackups(dir),
    daily,
    start() {
      if (clock) return;
      clock = setInterval(tick, 15 * 60_000);
      clock.unref();
      tick();
    },
    stop() { clearInterval(clock); },
    stage(id: string | null) {
      return queue(async () => {
        if (existsSync(recovering)) throw new Error("A restore is in progress. Restart Arcex to finish it.");
        if (id === null) {
          rmSync(pending, { force: true });
          rmSync(pending + ".refs", { force: true });
        }
        else {
          if (typeof id !== "string" || (!dailyName.test(id) && id !== safetyName)) throw new Error("Choose a listed Arcex backup.");
          await run({ dir, task: "stage", name: id });
        }
        rmSync(failed, { force: true });
      });
    },
    async applyPending() {
      if (!existsSync(pending)) {
        // A crash just after the atomic database replacement can leave only the marker.
        rmSync(recovering, { force: true });
        return;
      }
      try {
        await run({ dir, task: "restore" });
      } catch (error) {
        // Keep the current database available and surface the failure in Storage.
        if (existsSync(recovering)) throw error; // retry at next startup with the preserved originals
        renameSync(pending, failed);
        report(error);
      }
    },
  };
}
