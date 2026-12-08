import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * What Arcex keeps in its data folder, and clearing it (X9). Only what nothing needs is removed: attachments no
 * message, queue or draft points at, snapshots and separate copies of threads that are gone, the dictation model
 * (downloaded again when dictation is next used), and old logs.
 */

export type StorageKind = "attachments" | "copies" | "snapshots" | "speech" | "agents" | "logs" | "database";
export type StorageEntry = { kind: StorageKind; bytes: number; files: number; /** What clearing would free. */ freeable: number };

async function sizeOf(target: string, only?: (name: string) => boolean): Promise<{ bytes: number; files: number }> {
  const info = await stat(target).catch(() => null);
  if (!info) return { bytes: 0, files: 0 };
  if (!info.isDirectory()) return { bytes: info.size, files: 1 };
  let bytes = 0;
  let files = 0;
  for (const entry of await readdir(target, { withFileTypes: true }).catch(() => [])) {
    if (only && !only(entry.name)) continue;
    const found = await sizeOf(path.join(target, entry.name));
    bytes += found.bytes;
    files += found.files;
  }
  return { bytes, files };
}

/** What still needs files: thread ids, and attachment ids in messages, queues and drafts. */
export type InUse = { threads: Set<string>; attachments: Set<string> };

const ATTACHMENT = /^([0-9a-f-]{36})(\.json)?$/;

/** Attachments nothing points at that are older than `olderThan` ms (a draft being written may not be saved yet). */
function spareAttachments(dataDir: string, use: InUse, olderThan: number): string[] {
  const dir = path.join(dataDir, "attachments");
  if (!existsSync(dir)) return [];
  const now = Date.now();
  let referenced: Set<string> | undefined;
  return readdirSync(dir).filter((name) => {
    const id = ATTACHMENT.exec(name)?.[1];
    if (!id) return false;
    try {
      if (now - statSync(path.join(dir, name)).mtimeMs <= olderThan) return false;
      referenced ??= use.attachments;
      return !referenced.has(id);
    } catch {
      return false;
    }
  }).map((name) => path.join(dir, name));
}

/** Snapshot indexes, named by thread id, of threads that are gone. */
function spareSnapshots(dataDir: string, use: InUse): string[] {
  const dir = path.join(dataDir, "snapshots");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !use.threads.has(name.split(".")[0] ?? "")).map((name) => path.join(dir, name));
}

/** Separate copies, named by thread id, of threads that are gone. */
function spareCopies(dataDir: string, use: InUse): string[] {
  const dir = path.join(dataDir, "copies");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !use.threads.has(name)).map((name) => path.join(dir, name));
}

function oldLogs(dataDir: string): string[] {
  const dir = path.join(dataDir, "logs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name !== "engine.log").map((name) => path.join(dir, name));
}

async function total(paths: string[]): Promise<number> {
  let bytes = 0;
  for (const item of paths) bytes += (await sizeOf(item)).bytes;
  return bytes;
}

export async function storageReport(dataDir: string, use: InUse): Promise<StorageEntry[]> {
  const at = (name: string) => path.join(dataDir, name);
  const entry = async (kind: StorageKind, target: string | string[], freeable: Promise<number> | number): Promise<StorageEntry> => {
    const targets = Array.isArray(target) ? target : [target];
    let bytes = 0;
    let files = 0;
    for (const item of targets) {
      const found = await sizeOf(item);
      bytes += found.bytes;
      files += found.files;
    }
    return { kind, bytes, files, freeable: await freeable };
  };
  return Promise.all([
    entry("attachments", at("attachments"), total(spareAttachments(dataDir, use, 3_600_000))),
    entry("copies", at("copies"), total(spareCopies(dataDir, use))),
    entry("snapshots", at("snapshots"), total(spareSnapshots(dataDir, use))),
    entry("speech", at("speech"), sizeOf(at("speech")).then((found) => found.bytes)),
    entry("agents", [at("agents"), at("agent-icons"), at("agent-directory.json")], 0),
    entry("logs", at("logs"), total(oldLogs(dataDir))),
    entry("database", [at("arcex.db"), at("arcex.db-wal"), at("arcex.db-shm")], 0),
  ]);
}

/** Clears what one kind holds that nothing needs. Returns the bytes freed. */
export async function clearStorage(dataDir: string, kind: StorageKind, use: InUse): Promise<number> {
  const targets =
    kind === "attachments" ? spareAttachments(dataDir, use, 3_600_000)
    : kind === "copies" ? spareCopies(dataDir, use)
    : kind === "snapshots" ? spareSnapshots(dataDir, use)
    : kind === "speech" ? [path.join(dataDir, "speech")]
    : kind === "logs" ? oldLogs(dataDir)
    : [];
  const bytes = await total(targets);
  for (const target of targets) await rm(target, { recursive: true, force: true }).catch(() => {});
  return bytes;
}

/** At start: attachments nothing has pointed at for a week, and snapshots of deleted threads, go on their own. */
export function pruneOnStart(dataDir: string, use: InUse): void {
  for (const target of [...spareAttachments(dataDir, use, 7 * 86_400_000), ...spareSnapshots(dataDir, use)]) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // In use or locked: left for next time.
    }
  }
}
