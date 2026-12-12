import { open, type FileHandle } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { crc32, inflateRaw } from "node:zlib";
import { promisify } from "node:util";
import path from "node:path";
import type { OfficePreview, TextPage } from "@arcex/contracts";
import { zipDirectory } from "./previews.ts";

const PAGE = 64 * 1024;
const SCAN = 8 * 1024 * 1024;
const MiB = 1024 * 1024;

async function read(handle: FileHandle, start: number, count: number) {
  const bytes = Buffer.alloc(count);
  let offset = 0;
  while (offset < count) {
    const result = await handle.read(bytes, offset, count - offset, start + offset);
    if (!result.bytesRead) throw new Error("This file changed. Open it again.");
    offset += result.bytesRead;
  }
  return bytes;
}

/** Keep the nominal page boundaries in bytes, nudging both ends past partial UTF-8 sequences. */
export async function textPage(file: string, offset: number, query?: string): Promise<TextPage> {
  const handle = await open(file, "r");
  try {
    const stats = await handle.stat();
    const size = stats.size;
    if (!stats.isFile() || !size || offset >= size) throw new Error("This page is unavailable. Reopen the file.");
    let search: TextPage["search"];
    if (query) {
      const needle = Buffer.from(query);
      const end = Math.min(offset + SCAN, size);
      const chunk = await read(handle, offset, Math.min(size, end + needle.length - 1) - offset);
      const match = chunk.indexOf(needle);
      if (match >= 0) offset += match;
      search = { found: match >= 0, next: match >= 0 ? offset + needle.length : end };
    }
    const raw = await read(handle, offset, Math.min(PAGE + 3, size - offset));
    const boundary = (i: number) => {
      while (i < raw.length && (raw[i]! & 0xc0) === 0x80) i++;
      return i;
    };
    const start = boundary(0);
    const end = boundary(Math.min(PAGE, raw.length));
    const bytes = raw.subarray(start, end);
    if (start > 3 || !isUtf8(bytes) || bytes.includes(0)) throw new Error("Only UTF-8 text can be previewed in pages.");
    return { start: offset, end: offset + Math.min(PAGE, raw.length), previous: Math.max(0, offset - PAGE),
      size, text: bytes.toString("utf8"), search };
  } finally { await handle.close(); }
}

const inflate = promisify(inflateRaw);
const allowed = new Map([
  [".docx", /^word\/document\.xml$/],
  [".xlsx", /^xl\/(sharedStrings|worksheets\/sheet[1-9]\d{0,4})\.xml$/],
  [".pptx", /^ppt\/slides\/slide[1-9]\d{0,4}\.xml$/],
]);

/** Only fixed text-bearing parts, never external relationships, embedded objects, macros or files on disk. */
export async function officePreview(file: string, size: number): Promise<OfficePreview> {
  const pattern = allowed.get(path.extname(file).toLowerCase());
  if (!pattern || size > 24 * MiB) throw new Error("Office previews are limited to 24 MB files.");
  const { entries, total } = await zipDirectory(file, size, MiB);
  if (total !== entries.length) throw new Error("This Office archive has too many or incomplete entries.");
  const wanted = entries.filter(entry => pattern.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  if (!wanted.length || new Set(wanted.map(e => e.name)).size !== wanted.length) throw new Error("No readable Office content found.");
  const parts: OfficePreview["parts"] = [];
  const handle = await open(file, "r");
  try {
    let expanded = 0;
    let compressed = 0;
    let tags = 0;
    for (const entry of wanted.slice(0, 40)) {
      const { packed, method, offset, flags, name } = entry;
      compressed += packed;
      expanded += entry.size;
      if (compressed > 4 * MiB || expanded > 4 * MiB || entry.size > 2 * MiB || entry.size > 200 * packed) {
        if (!parts.length) throw new Error("This document exceeds the Office preview expansion limit.");
        break;
      }
      if ((flags & 1) || (method !== 0 && method !== 8) || offset + 30 > size) throw new Error("Unsupported or encrypted Office content.");
      const header = await read(handle, offset, 30);
      const length = header.readUInt16LE(26);
      const start = offset + 30 + length + header.readUInt16LE(28);
      if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== flags || header.readUInt16LE(8) !== method ||
          start + packed > size || length !== name.length || (await read(handle, offset + 30, length)).toString() !== name) {
        throw new Error("Invalid Office archive entry.");
      }
      const input = await read(handle, start, packed);
      const bytes = method === 0 ? input : await inflate(input, { maxOutputLength: Math.max(1, entry.size) });
      if (bytes.length !== entry.size || crc32(bytes) !== entry.crc || !isUtf8(bytes)) throw new Error("Unreadable Office content.");
      const xml = bytes.toString("utf8");
      if (xml.includes("\0") || /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml)) throw new Error("Unsupported Office markup.");
      for (const byte of bytes) if (byte === 60 && ++tags > 150_000) throw new Error("This document is too complex to preview.");
      parts.push({ name, xml });
    }
    if (!parts.some(part => !part.name.endsWith("sharedStrings.xml"))) throw new Error("No worksheet fits within the Office preview limits.");
    return { kind: "office", parts, limited: parts.length !== wanted.length };
  } finally { await handle.close(); }
}
