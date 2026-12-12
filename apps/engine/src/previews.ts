import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";

/**
 * Rich file previews (P8). Images, PDFs, audio, video and fonts are shown from a short-lived link that only the app's
 * own connection can hand out, so a web page can't reach project files through the engine. ZIP files are listed from
 * their central directory without unpacking anything.
 */

export type PreviewKind = "image" | "pdf" | "audio" | "video" | "font" | "zip";

const KINDS: Record<string, { kind: PreviewKind; mime: string }> = {
  ".png": { kind: "image", mime: "image/png" },
  ".jpg": { kind: "image", mime: "image/jpeg" },
  ".jpeg": { kind: "image", mime: "image/jpeg" },
  ".gif": { kind: "image", mime: "image/gif" },
  ".webp": { kind: "image", mime: "image/webp" },
  ".avif": { kind: "image", mime: "image/avif" },
  ".bmp": { kind: "image", mime: "image/bmp" },
  ".ico": { kind: "image", mime: "image/x-icon" },
  ".svg": { kind: "image", mime: "image/svg+xml" },
  ".pdf": { kind: "pdf", mime: "application/pdf" },
  ".mp3": { kind: "audio", mime: "audio/mpeg" },
  ".wav": { kind: "audio", mime: "audio/wav" },
  ".ogg": { kind: "audio", mime: "audio/ogg" },
  ".m4a": { kind: "audio", mime: "audio/mp4" },
  ".flac": { kind: "audio", mime: "audio/flac" },
  ".mp4": { kind: "video", mime: "video/mp4" },
  ".webm": { kind: "video", mime: "video/webm" },
  ".mov": { kind: "video", mime: "video/quicktime" },
  ".ttf": { kind: "font", mime: "font/ttf" },
  ".otf": { kind: "font", mime: "font/otf" },
  ".woff": { kind: "font", mime: "font/woff" },
  ".woff2": { kind: "font", mime: "font/woff2" },
  ".zip": { kind: "zip", mime: "application/zip" },
};

export const previewKind = (file: string) => KINDS[path.extname(file).toLowerCase()];
export const MAX_PREVIEW = 300 * 1024 * 1024;

const links = new Map<string, { file: string; mime: string; expires: number }>();

/** A link the side panel can load the file from, valid for an hour. */
export function previewLink(file: string, mime: string): string {
  const now = Date.now();
  for (const [token, link] of links) if (link.expires < now) links.delete(token);
  const token = randomBytes(18).toString("base64url");
  links.set(token, { file, mime, expires: now + 3_600_000 });
  return `/preview/${token}/${encodeURIComponent(path.basename(file))}`;
}

export function previewFile(token: string): { file: string; mime: string } | null {
  const link = links.get(token);
  return link && link.expires > Date.now() ? link : null;
}

export type ZipEntry = { name: string; size: number; folder: boolean };

/** The entries of a ZIP file, read from its central directory. Up to 2,000. */
export type ZipPart = ZipEntry & { flags: number; method: number; crc: number; packed: number; offset: number };

export async function zipEntries(file: string, size: number): Promise<{ entries: ZipEntry[]; total: number }> {
  const { entries, total } = await zipDirectory(file, size);
  return { entries: entries.map(({ name, size, folder }) => ({ name, size, folder })), total };
}

export async function zipDirectory(file: string, size: number, maxDirectory = 64 * 1024 * 1024) {
  const handle = await open(file, "r");
  try {
    // The end record sits in the last 22 bytes plus up to 64 KB of comment.
    const tailSize = Math.min(size, 22 + 65_535);
    const tail = Buffer.alloc(tailSize);
    await handle.read(tail, 0, tailSize, size - tailSize);
    let end = -1;
    for (let at = tailSize - 22; at >= 0; at--) if (tail.readUInt32LE(at) === 0x06054b50) { end = at; break; }
    if (end < 0) throw new Error("this isn't a ZIP file Arcex can read");
    const total = tail.readUInt16LE(end + 10);
    const directorySize = tail.readUInt32LE(end + 12);
    const directoryAt = tail.readUInt32LE(end + 16);
    if (directoryAt === 0xffffffff || directorySize > maxDirectory || directoryAt + directorySize > size) throw new Error("this ZIP file is too large to list");
    const directory = Buffer.alloc(directorySize);
    await handle.read(directory, 0, directorySize, directoryAt);
    const entries: ZipPart[] = [];
    let at = 0;
    while (at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50 && entries.length < 2000) {
      const flags = directory.readUInt16LE(at + 8);
      const unpacked = directory.readUInt32LE(at + 24);
      const nameLength = directory.readUInt16LE(at + 28);
      const extra = directory.readUInt16LE(at + 30);
      const comment = directory.readUInt16LE(at + 32);
      const name = directory.subarray(at + 46, at + 46 + nameLength).toString((flags & 0x800) === 0 ? "latin1" : "utf8");
      if (at + 46 + nameLength + extra + comment > directory.length) throw new Error("Incomplete ZIP directory.");
      entries.push({ name, size: unpacked, folder: name.endsWith("/"), flags,
        method: directory.readUInt16LE(at + 10), crc: directory.readUInt32LE(at + 16),
        packed: directory.readUInt32LE(at + 20), offset: directory.readUInt32LE(at + 42) });
      at += 46 + nameLength + extra + comment;
    }
    return { entries, total };
  } finally {
    await handle.close();
  }
}
