import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { numberOf } from "./inputs.ts";

/**
 * Diagnostics (X10): Arcex's own log of errors and agent exits, and how much memory and processor each agent process
 * (with everything it started) is using. Nothing here is sent anywhere; the user can copy a report into feedback.
 */

const MAX_LOG = 1024 * 1024;
let logFile: string | null = null;

export function startLog(dataDir: string, version: string): void {
  const dir = path.join(dataDir, "logs");
  mkdirSync(dir, { recursive: true });
  logFile = path.join(dir, "engine.log");
  log(`Arcex ${version} started on ${os.type()} ${os.release()} (${process.arch}), Node ${process.versions.node}`);
}

/** One line in the log. The log keeps about 1 MB, then the older part moves to engine.1.log. */
export function log(line: string): void {
  if (!logFile) return;
  try {
    if (existsSync(logFile) && statSync(logFile).size > MAX_LOG) renameSync(logFile, path.join(path.dirname(logFile), "engine.1.log"));
    appendFileSync(logFile, `${new Date().toISOString()} ${line.replace(/\s+/g, " ").slice(0, 2000)}\n`);
  } catch {
    // Logging never gets in the way.
  }
}

export function logTail(lines: number): string[] {
  if (!logFile || !existsSync(logFile)) return [];
  const text = readFileSync(logFile, "utf8");
  return text.split("\n").filter(Boolean).slice(-lines);
}

type Row = { pid: number; parent: number; memory: number; cpu: number };

/** Every process with its parent, memory (bytes) and processor time (seconds). */
function snapshot(): Promise<Map<number, Row>> {
  return new Promise((resolve) => {
    const rows = new Map<number, Row>();
    if (process.platform === "win32") {
      const script = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$(($_.KernelModeTime + $_.UserModeTime) / 10000000)\" }";
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 20_000, maxBuffer: 20_000_000 }, (_error, stdout) => {
        for (const line of String(stdout).split(/\r?\n/)) {
          const [pid, parent, memory, cpu] = line.split(",").map(Number);
          if (pid) rows.set(pid, { pid, parent: parent ?? 0, memory: memory ?? 0, cpu: cpu ?? 0 });
        }
        resolve(rows);
      });
    } else {
      execFile("ps", ["-A", "-o", "pid=,ppid=,rss=,time="], { timeout: 10_000, maxBuffer: 20_000_000 }, (_error, stdout) => {
        for (const line of String(stdout).split("\n")) {
          const [pid, parent, rss, time] = line.trim().split(/\s+/);
          const parts = (time ?? "0").split(/[-:]/).map(Number).reverse();
          const cpu = (parts[0] ?? 0) + (parts[1] ?? 0) * 60 + (parts[2] ?? 0) * 3600 + (parts[3] ?? 0) * 86400;
          const id = numberOf(pid);
          if (id > 0) rows.set(id, { pid: id, parent: Number(parent), memory: Number(rss) * 1024, cpu });
        }
        resolve(rows);
      });
    }
  });
}

/** A process and everything under it. */
function tree(rows: Map<number, Row>, root: number): Row[] {
  const found: Row[] = [];
  const queue = [root];
  const seen = new Set<number>();
  for (const pid of queue) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = rows.get(pid);
    if (row) found.push(row);
    for (const child of rows.values()) if (child.parent === pid && !seen.has(child.pid)) queue.push(child.pid);
  }
  return found;
}

/** Memory and processor use of each process tree, sampled twice a second apart for the processor share. */
export async function usageOf(roots: number[]): Promise<Map<number, { memory: number; cpu: number; processes: number }>> {
  const result = new Map<number, { memory: number; cpu: number; processes: number }>();
  if (roots.length === 0) return result;
  const first = await snapshot();
  const started = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const second = await snapshot();
  const seconds = (Date.now() - started) / 1000;
  const cores = Math.max(1, os.cpus().length);
  for (const root of roots) {
    const now = tree(second, root);
    if (now.length === 0) continue;
    const before = new Map(tree(first, root).map((row) => [row.pid, row.cpu]));
    const used = now.reduce((sum, row) => sum + Math.max(0, row.cpu - (before.get(row.pid) ?? row.cpu)), 0);
    result.set(root, { memory: now.reduce((sum, row) => sum + row.memory, 0), cpu: Math.min(100, Math.round((used / seconds / cores) * 1000) / 10), processes: now.length });
  }
  return result;
}
