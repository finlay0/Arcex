import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export function attachmentIds(db: DatabaseSync) {
  const ids = new Set<string>();
  // Serialized items can have reordered fields. Conservatively keep any UUID in an attachment-bearing record.
  const queued = db.prepare("PRAGMA table_info(threads)").all().some(row => row.name === "queued");
  const records = `SELECT json AS content FROM items WHERE json LIKE '%"attachments"%'`;
  for (const row of db.prepare(queued ? records + " UNION ALL SELECT queued FROM threads WHERE queued IS NOT NULL" : records).iterate()) {
    if (typeof row.content !== "string") throw new Error("Unreadable attachment references.");
    for (const match of row.content.matchAll(/[0-9a-f-]{36}/g)) ids.add(match[0]);
  }
  return ids;
}

const refs = z.object({ stamp: z.string(), threads: z.array(z.string()), attachments: z.array(z.string()), checksum: z.string() });
const hash = (data: object) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || ["-wal", "-journal"].some(suffix => lstatSync(file + suffix, { throwIfNoEntry: false }))) throw new Error("Unsafe backup.");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

// Only the backup worker scans historical databases. A mismatch blocks cleanup until a checked rebuild.
export function writeReferences(file: string, db: DatabaseSync) {
  const data = {
    stamp: stamp(file),
    threads: db.prepare("SELECT id FROM threads").all().map(row => z.string().parse(row.id)),
    attachments: [...attachmentIds(db)],
  };
  const target = file + ".refs";
  writeFileSync(target + ".tmp", JSON.stringify({ ...data, checksum: hash(data) }), { flag: "wx", flush: true });
  renameSync(target + ".tmp", target);
}

export function readReferences(file: string) {
  if (!lstatSync(file + ".refs").isFile()) throw new Error("Missing backup references.");
  const { checksum, ...data } = refs.parse(JSON.parse(readFileSync(file + ".refs", "utf8")));
  if (stamp(file) !== data.stamp || hash(data) !== checksum) throw new Error("Stale backup references.");
  return data;
}

export const writingBackup = new Set<string>();
export function retainedReferences(dir: string) {
  const backups = path.join(dir, "backups");
  const stat = lstatSync(backups, { throwIfNoEntry: false });
  if (writingBackup.has(dir) || (stat && !stat.isDirectory())) throw new Error("Backup unavailable.");
  const files = stat ? readdirSync(backups).filter(name => /^arcex-(?:\d{4}-\d{2}-\d{2}|before-restore)\.db$/i.test(name)).map(name => path.join(backups, name)) : [];
  const pending = path.join(dir, "restore-pending.db");
  if (lstatSync(pending, { throwIfNoEntry: false })) files.push(pending);
  return files.map(readReferences);
}
