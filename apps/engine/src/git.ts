import { copyFileSync, existsSync } from "node:fs";
import { lstat, open, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Change } from "@arcex/contracts";
import { lstatOrNull, numberOf } from "./inputs.ts";
import { runBytes, runFile, type Ran } from "./run.ts";

const MAX_DIFF = 200_000;
const SNAPSHOT_LIMIT = 50 * 1024 * 1024;
const TREE = /^[0-9a-f]{40,64}$/;

/** `index` stands in for the staging area. Paths are literal unless `literal` is false: check-ignore takes no pathspec magic. */
type GitOptions = { index?: string; literal?: boolean; maxBuffer?: number };

/** Runs git in `cwd` and reports how it went. Never throws. */
export function runGit(cwd: string, args: string[], { index, literal = true, maxBuffer }: GitOptions = {}): Promise<Ran> {
  return runFile("git", literal ? ["--literal-pathspecs", ...args] : args, {
    cwd, maxBuffer, env: index ? { ...process.env, GIT_INDEX_FILE: index } : undefined, timeout: index ? 30_000 : undefined,
  });
}

/** Runs git for output that may not be text, such as a file's bytes. Never throws. */
export const gitBytes = (cwd: string, args: string[], maxBuffer: number) => runBytes("git", args, { cwd, maxBuffer, timeout: 30_000 });

/** Runs git and returns its output; a failure becomes a plain message. `allowExit1` takes exit code 1 as an empty answer. */
export async function git(cwd: string, args: string[], options: GitOptions & { allowExit1?: boolean } = {}): Promise<string> {
  const ran = await runGit(cwd, args, options);
  if (ran.ok || (options.allowExit1 && ran.code === 1)) return ran.out;
  if (ran.missing) throw new Error("Install Git to see uncommitted changes.");
  throw new Error(/not a git repository/i.test(ran.err) ? "This folder has no Git repository yet." : ran.err.slice(0, 250) || "Git couldn't read the changes.");
}

/** `git diff --numstat -z` as lines added and removed by path. Binary files count 0. */
export function lineCounts(numstat: string): Map<string, [number, number]> {
  const counts = new Map<string, [number, number]>();
  for (const line of numstat.split("\0")) {
    const [, added, removed, file] = /^([^\t]+)\t([^\t]+)\t([\s\S]+)$/.exec(line) ?? [];
    if (file !== undefined) counts.set(file, [numberOf(added), numberOf(removed)]);
  }
  return counts;
}

/** What a `git status` or `--name-status` code says happened to a file. */
const statusOf = (code: string): Change["status"] => (code.includes("?") || code.includes("A") ? "added" : code.includes("D") ? "removed" : "changed");

/** `file` inside `root`, refusing a path that leaves it, enters `.git`, or passes through a link or a file. */
export async function fileInside(root: string, file: string): Promise<string> {
  const base = path.resolve(root);
  const target = path.resolve(base, file);
  const relative = path.relative(base, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)
      || relative.split(path.sep).some((part) => part.toLowerCase() === ".git")) throw new Error(`Unsafe file path: ${file}`);
  for (let dir = path.dirname(target); dir !== base; dir = path.dirname(dir)) {
    if ((await lstatOrNull(dir))?.isDirectory() === false) throw new Error(`A folder above ${file} is a link or a file.`);
  }
  return target;
}

export async function initRepo(cwd: string) {
  await git(cwd, ["init", "-q"]);
}

/** Uncommitted changes in the project, compared with the last commit. */
export async function changes(cwd: string): Promise<Change[]> {
  const prefix = (await git(cwd, ["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
  const status = await git(cwd, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--", "."]);
  const base = await diffBase(cwd);
  const stats = await git(cwd, ["diff", ...base, "--numstat", "-z", "--no-renames", "--relative", "--", "."]);
  const counts = lineCounts(stats);
  const result: Change[] = [];
  for (const line of status.split("\0")) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const file = line.slice(3 + prefix.length);
    // Git doesn't count lines in files it isn't tracking yet, so count a new file's lines here.
    const [added, removed] = counts.get(file) ?? (code === "??" && result.length < 200 ? [await lineCount(path.join(cwd, file)), 0] : [0, 0]);
    result.push({ path: file, status: statusOf(code), added, removed });
  }
  return result.slice(0, 500);
}

/** Lines in a new text file, reading at most the size a diff would show. Zero for folders, links and binary files. */
async function lineCount(file: string): Promise<number> {
  try {
    if (!(await lstat(file)).isFile()) return 0;
    const handle = await open(file, "r");
    try {
      const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(MAX_DIFF), length: MAX_DIFF });
      const content = buffer.subarray(0, bytesRead);
      if (bytesRead === 0 || content.includes(0)) return 0;
      let lines = 0;
      for (const byte of content) if (byte === 10) lines += 1;
      return content[bytesRead - 1] === 10 ? lines : lines + 1;
    } finally {
      await handle.close();
    }
  } catch {
    return 0;
  }
}

// On a new repository, show staged changes against the empty tree.
async function diffBase(cwd: string): Promise<string[]> {
  return (await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowExit1: true })).trim() ? ["HEAD"] : ["--cached"];
}

/** Diff for one changed file. The path must be one that `changes` reported, so this cannot read arbitrary files. */
export async function diff(cwd: string, file: string): Promise<string> {
  const known = (await changes(cwd)).find((change) => change.path === file);
  if (!known) throw new Error("that file has no changes");
  const tracked = await diffBetween(cwd, await diffBase(cwd), file);
  if (tracked || known.status !== "added") return tracked;
  const absolute = path.join(cwd, file);
  if (!(await lstat(absolute)).isFile()) return "";
  const handle = await open(absolute, "r");
  try {
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(MAX_DIFF), length: MAX_DIFF });
    const content = buffer.toString("utf8", 0, bytesRead);
    if (!content || content.includes("\0")) return "";
    return content.replace(/\r?\n$/, "").split("\n").map((line) => `+${line}`).join("\n");
  } finally {
    await handle.close();
  }
}

/** Files that differ between two versions (commits, snapshots, or one `a...b` range), relative to `cwd`. */
export async function changesBetween(cwd: string, ...range: string[]): Promise<Change[]> {
  const between = ["--no-renames", "--relative", ...range, "--", "."];
  const [names, stats] = await Promise.all([git(cwd, ["diff", "--name-status", "-z", ...between]), git(cwd, ["diff", "--numstat", "-z", ...between])]);
  const counts = lineCounts(stats);
  const parts = names.split("\0");
  const result: Change[] = [];
  for (let at = 0; at + 1 < parts.length && result.length < 500; at += 2) {
    const code = parts[at] ?? "";
    const file = parts[at + 1] ?? "";
    if (!code || !file) continue;
    const [added, removed] = counts.get(file) ?? [0, 0];
    result.push({ path: file, status: statusOf(code), added, removed });
  }
  return result;
}

/** One file's diff between two versions. Diff tools and text conversions from Git's settings don't run. */
export async function diffBetween(cwd: string, range: string[], file: string): Promise<string> {
  const text = await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--relative", ...range, "--", file]);
  return text.length > MAX_DIFF ? `${text.slice(0, MAX_DIFF)}\n[Diff truncated]` : text;
}

/**
 * Files the current branch changed since it grew from `base`, counted from where the two split, so work that landed on
 * the base since doesn't show. Saved versions only; unsaved changes have their own list. `base` must be a checked name.
 */
const branchRange = (base: string) => `refs/heads/${base}...HEAD`;
export const branchChanges = (cwd: string, base: string) => changesBetween(cwd, branchRange(base));

/** One file's diff across the branch. The path must be one `branchChanges` reported. */
export async function branchDiff(cwd: string, base: string, file: string): Promise<string> {
  if (!(await branchChanges(cwd, base)).some((change) => change.path === file)) throw new Error("that file has no changes on this branch");
  return diffBetween(cwd, [branchRange(base)], file);
}

/** Everything in the folder as Git would save it, with `index` as the staging area. */
export async function treeOf(cwd: string, index: string): Promise<string> {
  await git(cwd, ["add", "-A", "--", "."], { index });
  const tree = (await git(cwd, ["write-tree"], { index })).trim();
  if (!TREE.test(tree)) throw new Error("Git couldn't take a snapshot.");
  return tree;
}

export async function snapshot(cwd: string, indexFile: string): Promise<string | null> {
  try {
    const gitDir = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
    const untracked = (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."])).split("\0").filter(Boolean);
    let size = 0;
    for (const file of untracked.slice(0, 5000)) {
      size += (await lstat(path.join(cwd, file)).catch(() => null))?.size ?? 0;
      if (size > SNAPSHOT_LIMIT) return null;
    }
    if (untracked.length > 5000) return null;
    // Start from the user's index the first time, so tracked files needn't all be read again.
    if (!existsSync(indexFile) && existsSync(path.join(gitDir, "index"))) copyFileSync(path.join(gitDir, "index"), indexFile);
    return await treeOf(cwd, indexFile);
  } catch {
    return null;
  }
}

/** Files that differ between two snapshots, relative to the project folder. */
export async function turnChanges(cwd: string, before: string, after: string): Promise<Change[]> {
  if (!TREE.test(before) || !TREE.test(after)) throw new Error("invalid snapshot");
  return before === after ? [] : changesBetween(cwd, before, after);
}

/** One approved path's diff between two snapshots. */
export async function snapshotDiff(cwd: string, before: string, after: string, file: string): Promise<string> {
  if (!TREE.test(before) || !TREE.test(after)) throw new Error("invalid snapshot");
  return diffBetween(cwd, [before, after], file);
}

/** A regular file in a snapshot. Refuse to treat errors, links, and submodules as missing files. */
async function blobIn(cwd: string, tree: string, file: string): Promise<string | null> {
  const listed = await git(cwd, ["ls-tree", "-z", tree, "--", `./${file}`]);
  if (!listed) return null;
  if (listed.includes("�")) throw new Error("Git couldn\x27t read the complete file path.");
  const [, mode, blob] = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(listed) ?? [];
  if (mode === undefined || blob === undefined) throw new Error(`Can't restore ${file} because its snapshot isn't a regular file.`);
  return process.platform === "win32" ? blob : `${mode} ${blob}`;
}

/** Compare the current regular file byte for byte, without following links in its path. */
async function matchesSnapshot(cwd: string, file: string, tree: string, expected: string | null): Promise<boolean> {
  const absolute = await fileInside(cwd, file);
  const stats = await lstatOrNull(absolute);
  if (!stats) return expected === null;
  if (!stats.isFile()) throw new Error("Can't restore " + file + " because it isn't a regular file.");
  if (expected === null || (process.platform !== "win32" && expected.startsWith("100755") !== ((stats.mode & 0o100) !== 0))) return false;
  // A clean filter can hide local byte changes from Git's usual hash comparison.
  const prefix = (await git(cwd, ["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
  const blob = await gitBytes(cwd, ["cat-file", "--filters", tree + ":" + prefix + file], SNAPSHOT_LIMIT);
  if (!blob.ok) throw new Error("Git couldn't read the expected version of " + file + ".");
  return stats.size === blob.out.length && blob.out.equals(await readFile(absolute));
}

export type SnapshotRestore = { path: string; from: string; expect: string };

/** Restores explicitly selected files, leaving later edits alone. The real staging area is untouched. */
export async function rewindFiles(cwd: string, files: SnapshotRestore[], scratchIndex: string): Promise<{ restored: string[]; changedSince: string[] }> {
  if (files.some((file) => !TREE.test(file.from) || !TREE.test(file.expect))) throw new Error("invalid snapshot");
  const changedSince: string[] = [];
  const prepared: { file: SnapshotRestore; expected: string | null; restore: string | null }[] = [];
  for (const file of files) {
    const [expected, restore] = await Promise.all([
      blobIn(cwd, file.expect, file.path), blobIn(cwd, file.from, file.path),
    ]);
    if (!await matchesSnapshot(cwd, file.path, file.expect, expected)) changedSince.push(file.path);
    prepared.push({ file, expected, restore });
  }
  if (changedSince.length > 0) return { restored: [], changedSince };

  const restored: string[] = [];
  let loaded: string | undefined;
  try {
    for (const { file, expected, restore } of prepared) {
      if (expected === restore) continue;
      if (restore && file.from !== loaded) {
        await git(cwd, ["read-tree", file.from], { index: scratchIndex });
        loaded = file.from;
      }
      if (!await matchesSnapshot(cwd, file.path, file.expect, expected)) {
        if (restored.length > 0) throw new Error(`Restored ${restored.length} files before ${file.path} changed. The conversation was kept.`);
        return { restored, changedSince: [file.path] };
      }
      try {
        if (restore) await git(cwd, ["checkout-index", "-f", "--", file.path], { index: scratchIndex });
        else await rm(path.join(cwd, file.path));
        restored.push(file.path);
      } catch (error) {
        if (restored.length > 0) throw new Error("Restored " + restored.length + " files before failing on " + file.path + ". The conversation was kept.", { cause: error });
        throw error;
      }
    }
  } finally {
    await rm(scratchIndex, { force: true });
  }
  return { restored, changedSince };
}

export async function undoTurn(cwd: string, before: string, after: string, file: string, scratchIndex: string, redo = false): Promise<{ undone: string[]; changedSince: string[] }> {
  const [from, expect] = redo ? [after, before] : [before, after];
  const result = await rewindFiles(cwd, [{ path: file, from, expect }], scratchIndex);
  return { undone: result.restored, changedSince: result.changedSince };
}

/**
 * Saves everything in the project folder as a new version (a Git commit), so the user can come back to it. It uses
 * the user's own Git name and email; on a computer where Git has none, the computer's user name stands in, so a
 * first-time user isn't stopped by Git setup.
 */
export async function saveVersion(cwd: string, message: string | (() => string), body?: (files: SavedFile[]) => string): Promise<{ id: string }> {
  const status = await git(cwd, ["status", "--porcelain", "-uall", "--", "."]);
  if (!status.trim()) throw new Error("there's nothing new to save");
  const files: SavedFile[] = status.split(/\r?\n/).filter((line) => line.length > 3).map((line) => {
    const code = line.slice(0, 2);
    const name = line.slice(3).replace(/^.* -> /, "").replace(/^"|"$/g, "");
    return { path: name, how: code.includes("?") || code.includes("A") ? "added" : code.includes("D") ? "removed" : "changed" };
  });
  const details = body?.(files).trim();
  const configured = (await git(cwd, ["config", "user.email"], { allowExit1: true })).trim();
  const name = (() => {
    try {
      return os.userInfo().username.replace(/[^\w .-]/g, "").slice(0, 60) || "Arcex user";
    } catch {
      return "Arcex user";
    }
  })();
  const identity = configured ? [] : ["-c", `user.name=${name}`, "-c", `user.email=${name.replace(/\s+/g, ".").toLowerCase()}@localhost`];
  await git(cwd, ["add", "-A", "--", "."]);
  await git(cwd, [...identity, "commit", "-q", "-m", (typeof message === "function" ? message() : message).slice(0, 500), ...(details ? ["-m", details.slice(0, 8000)] : [])]);
  return { id: (await git(cwd, ["rev-parse", "--short", "HEAD"])).trim() };
}

export type Version = { id: string; message: string; time: number };
export type SavedFile = { path: string; how: "added" | "changed" | "removed" };
/** When the last version was saved, or 0 before the first. */
export async function lastSaved(cwd: string): Promise<number> {
  return Number((await git(cwd, ["log", "-1", "--format=%ct"], { allowExit1: true })).trim() || 0) * 1000;
}

/** The project's saved versions, newest first. Empty for a folder with none yet. */
export async function versions(cwd: string): Promise<Version[]> {
  const head = (await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowExit1: true })).trim();
  if (!head) return [];
  const log = await git(cwd, ["log", "-n", "30", "--format=%H%x1f%s%x1f%ct%x1e", "--", "."]);
  return log.split("\x1e").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [id = "", message = "", time = "0"] = entry.split("\x1f");
    return { id, message: message.slice(0, 200), time: Number(time) * 1000 };
  }).filter((version) => TREE.test(version.id));
}

/**
 * Puts the project folder back the way it was in a saved version. History is kept: the difference shows as unsaved
 * changes, which the user can save as a new version. Files added since that version are removed; files Git has never
 * tracked are left alone. Uses a scratch index, so staging is untouched.
 */
export async function restoreVersion(cwd: string, id: string, scratchIndex: string): Promise<{ files: number }> {
  if (!TREE.test(id) || (await git(cwd, ["cat-file", "-t", id])).trim() !== "commit") throw new Error("that version doesn't exist");
  const added = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", "--relative", "--diff-filter=A", id, "HEAD", "--", "."])).split("\0").filter(Boolean);
  try {
    await git(cwd, ["read-tree", id], { index: scratchIndex });
    const files = (await git(cwd, ["ls-tree", "-r", "-z", "--name-only", id, "--", "."])).split("\0").filter(Boolean);
    for (let index = 0; index < files.length; index += 200) {
      await git(cwd, ["checkout-index", "-f", "--", ...files.slice(index, index + 200)], { index: scratchIndex });
    }
    for (const file of added) {
      const absolute = path.join(cwd, file);
      if ((await lstat(absolute).catch(() => null))?.isFile()) await rm(absolute);
    }
    return { files: files.length };
  } finally {
    await rm(scratchIndex, { force: true });
  }
}
