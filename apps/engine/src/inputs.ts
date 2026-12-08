// Small checks and names for what users and agents send: messages, folders, titles and project icons.
import { readFileSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { Attachment } from "@arcex/contracts";
import { isRecord } from "./steps.ts";

export const ok = (_done?: unknown) => ({ ok: true as const });

/** Makes room for one more in a cache kept in insertion order: drops the oldest entries until it holds fewer than `limit`. */
export function makeRoom<K, V>(cache: Map<K, V>, limit: number) {
  for (const key of cache.keys()) {
    if (cache.size < limit) return;
    cache.delete(key);
  }
}

/** A list another program wrote, or none. */
export const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A Node or SQLite error's code, such as "ENOENT". */
export const errorCode = (error: unknown): unknown => (isRecord(error) ? error.code : undefined);

/** A file's own details, without following a link, or null when nothing is there. */
export const lstatOrNull = (file: string) =>
  lstat(file).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });

/** A finite number from what a tool or file reported, else 0. */
export const numberOf = (value: unknown) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};
export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One spelling per folder, so the same folder is recognised however it was written. Windows ignores case. */
export const folderKey = (folder: string) => (process.platform === "win32" ? path.resolve(folder).toLowerCase() : path.resolve(folder));

/** The extra folders a thread may use: absolute, existing, other than the project itself, each once. */
export function foldersFrom(entries: string[], projectCwd: string): string[] {
  const seen = new Set([folderKey(projectCwd)]);
  return entries.flatMap((entry) => {
    if (!path.isAbsolute(entry)) throw new Error("folders need their full path");
    const folder = path.resolve(entry);
    if (statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) throw new Error(`${folder} isn't a folder`);
    if (seen.has(folderKey(folder))) return [];
    seen.add(folderKey(folder));
    return [folder];
  });
}

/** A message's text, already trimmed by the contract. It may be empty only when files are attached. */
export function message(text: string, attachments: Attachment[]): string {
  if (!text && attachments.length === 0) throw new Error("message must be 1 to 20000 characters");
  return text;
}

const FILLER = new Set(["a", "an", "the", "please", "can", "you", "could", "just", "some", "my", "our", "me"]);
const CUT = new Set(["under", "in", "into", "to", "for", "so", "that", "with", "on", "from", "and", "when", "where", "which", "because", "then"]);
const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** A short working name from the first message. A stopgap until the background model names threads. */
export function titleFrom(prompt: string): string {
  // Drop the polite lead-in so "I want to add payments" is named for the job, not for "I want".
  const lead = /^\s*((i (want|need|would like)|i'd like)( you)?( to)?|can you|could you|please|let's|help me( to)?)\s+/i;
  const sentence = prompt.split(/[\n.?!]/, 1)[0] ?? "";
  const words = sentence.replace(lead, "").replace(lead, "").replace(/[.!?,:;]+/g, " ").split(/\s+/).filter((word) => word !== "" && !FILLER.has(word.toLowerCase()));
  const kept: string[] = [];
  for (const word of words) {
    if (kept.length >= 2 && CUT.has(word.toLowerCase())) break;
    kept.push(word);
    if (kept.length === 4) break;
  }
  return capital(kept.join(" ").slice(0, 34) || "New thread");
}

/** "Pulse, a workout tracker" becomes "Pulse". Otherwise the first few words. */
export function nameFrom(goal: string): string {
  const lead = (goal.split(/[,.:;\n]| - | – /, 1)[0] ?? "").trim();
  return capital(lead.length >= 2 && lead.length <= 28 ? lead : titleFrom(goal));
}

/** Where web projects usually keep their icon, most specific first. Only small plain images are used. */
const ICON_PLACES = [
  "public/favicon.svg", "public/favicon.png", "public/favicon.ico", "public/icon.svg", "public/icon.png",
  "app/icon.svg", "app/icon.png", "app/favicon.ico", "src/app/icon.svg", "src/app/icon.png", "src/app/favicon.ico",
  "static/favicon.svg", "static/favicon.png", "static/favicon.ico", "favicon.svg", "favicon.png", "favicon.ico",
];
const ICON_TYPES = new Map([[".svg", "image/svg+xml"], [".png", "image/png"], [".ico", "image/x-icon"]]);

export function projectIcon(cwd: string): { mime: string; bytes: Buffer } | null {
  for (const place of ICON_PLACES) {
    const file = path.join(cwd, place);
    const mime = ICON_TYPES.get(path.extname(file)) ?? "";
    try {
      const info = statSync(file, { throwIfNoEntry: false });
      if (info?.isFile() === true && info.size > 0 && info.size <= 512 * 1024) return { mime, bytes: readFileSync(file) };
    } catch {
      // Unreadable: try the next place.
    }
  }
  return null;
}
