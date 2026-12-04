import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

const dailyName = /^arcex-\d{4}-\d{2}-\d{2}\.db$/;
const safetyName = "arcex-before-restore.db";

function localDay(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

function run(dir: string, task: "daily" | "stage" | "restore", name?: string) {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL("./backupWorker.mjs", import.meta.url), { workerData: { dir, task, name }, execArgv: [] });
    let done = false;
    worker.on("message", value => { done = value === "done"; });
    worker.once("error", reject);
    worker.once("exit", code => code === 0 && done ? resolve() : reject(new Error("Backup operation was interrupted.")));
  });
}

export function workspaceBackups(dir: string, report: (error: unknown) => void) {
  const copies = path.join(dir, "backups");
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

  function list() {
    const directory = lstatSync(copies, { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) throw new Error("Invalid backups directory.");
    const entries = directory ? readdirSync(copies, { withFileTypes: true })
      .filter(file => file.isFile() && (dailyName.test(file.name) || file.name === safetyName))
      .map(file => {
        const stat = lstatSync(path.join(copies, file.name));
        return { id: file.name, bytes: stat.size, savedAt: stat.mtimeMs };
      }).sort((a, b) => b.savedAt - a.savedAt) : [];
    return { entries, pending: existsSync(pending), failed: existsSync(failed) };
  }

  function daily(now = new Date()) {
    const day = localDay(now);
    if (day === completedDay) return Promise.resolve();
    if (runningDay) return runningDay;
    runningDay = queue(async () => {
      await run(dir, "daily", "arcex-" + day + ".db");
      completedDay = day;
    }).finally(() => { runningDay = undefined; });
    return runningDay;
  }
  return {
    list, daily,
    start() {
      if (clock) return;
      const tick = () => void daily().catch(report);
      clock = setInterval(tick, 15 * 60_000);
      clock.unref();
      tick();
    },
    stop() { clearInterval(clock); },
    stage(id: string | null) {
      return queue(async () => {
        if (existsSync(recovering)) throw new Error("A restore is in progress. Restart Arcex to finish it.");
        if (id === null) rmSync(pending, { force: true });
        else {
          if (typeof id !== "string" || (!dailyName.test(id) && id !== safetyName)) throw new Error("Choose a listed Arcex backup.");
          await run(dir, "stage", id);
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
        await run(dir, "restore");
      } catch (error) {
        // Keep the current database available and surface the failure in Storage.
        if (existsSync(recovering)) throw error; // retry at next startup with the preserved originals
        renameSync(pending, failed);
        report(error);
      }
    },
  };
}
