import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Finds text across a project's files (P9). A Git project uses `git grep`, which skips what .gitignore leaves out and
 * includes files not saved yet. Any other folder is walked, skipping the usual generated folders and large or binary
 * files. Both stop at MAX matches.
 */

export type ContentMatch = { path: string; line: number; text: string };
const MAX = 300;
const SKIP = new Set([".git", "node_modules", ".next", "dist", "build", ".turbo", ".cache", "out", "coverage", ".venv", "__pycache__"]);
const clip = (text: string) => (text.length > 240 ? `${text.slice(0, 240)}…` : text).replace(/\t/g, "  ");

function gitGrep(cwd: string, query: string, matchCase: boolean): Promise<{ matches: ContentMatch[]; truncated: boolean } | null> {
  return new Promise((resolve) => {
    const args = ["grep", "-n", "-I", "--untracked", "--exclude-standard", "--no-color", "-F", ...(matchCase ? [] : ["-i"]), "-e", query, "--", "."];
    const child = spawn("git", args, { cwd, windowsHide: true });
    const matches: ContentMatch[] = [];
    let rest = "";
    let truncated = false;
    const timer = setTimeout(() => child.kill(), 15_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const found = /^(.+?):(\d+):(.*)$/.exec(line.replace(/\r$/, ""));
        if (!found) continue;
        if (matches.length >= MAX) {
          truncated = true;
          child.kill();
          return;
        }
        matches.push({ path: found[1]!, line: Number(found[2]), text: clip(found[3]!) });
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // 1 means nothing found; anything else (not a repository, Git missing) falls back to walking the folder.
      resolve(code === 0 || code === 1 || truncated || matches.length ? { matches, truncated } : null);
    });
  });
}

async function walk(root: string, query: string, matchCase: boolean): Promise<{ matches: ContentMatch[]; truncated: boolean }> {
  const needle = matchCase ? query : query.toLowerCase();
  const matches: ContentMatch[] = [];
  const started = Date.now();
  let files = 0;
  const queue = [""];
  while (queue.length) {
    const dir = queue.shift()!;
    const entries = await readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const relative = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) queue.push(relative);
        continue;
      }
      if (!entry.isFile() || ++files > 20_000 || Date.now() - started > 10_000) return { matches, truncated: true };
      const full = path.join(root, relative);
      const size = (await stat(full).catch(() => null))?.size ?? 0;
      if (!size || size > 1024 * 1024) continue;
      const handle = await open(full, "r").catch(() => null);
      if (!handle) continue;
      try {
        const buffer = Buffer.alloc(size);
        await handle.read(buffer, 0, size, 0);
        if (buffer.subarray(0, 8000).includes(0)) continue;
        const lines = buffer.toString("utf8").split(/\r?\n/);
        for (let index = 0; index < lines.length; index++) {
          const line = lines[index]!;
          if (!(matchCase ? line : line.toLowerCase()).includes(needle)) continue;
          if (matches.length >= MAX) return { matches, truncated: true };
          matches.push({ path: relative, line: index + 1, text: clip(line) });
        }
      } finally {
        await handle.close();
      }
    }
  }
  return { matches, truncated: false };
}

export async function searchContents(cwd: string, query: string, matchCase: boolean): Promise<{ matches: ContentMatch[]; truncated: boolean }> {
  if (query.length < 2) return { matches: [], truncated: false };
  if (existsSync(path.join(cwd, ".git"))) {
    const found = await gitGrep(cwd, query, matchCase);
    if (found) return found;
  }
  return walk(cwd, query, matchCase);
}
