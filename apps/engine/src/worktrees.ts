import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Change } from "@arcex/contracts";

/**
 * Separate copies of a project for one thread each (Git worktrees), so threads working at once don't collide. A copy
 * starts from the project's last saved version on its own branch, kept in Arcex's data folder. Its work comes back to
 * the project folder as unsaved changes; the user never sees the branch.
 */
/** `ready` is set once the copy has been set up (G12). */
export type Copy = { path: string; branch: string; base: string; ready?: boolean };

const MAX_PATCH = 20_000_000;

function git(cwd: string, args: string[], input?: string, literal = true, index?: string): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    // check-ignore takes no pathspec magic, so it runs without --literal-pathspecs.
    const child = spawn("git", literal ? ["--literal-pathspecs", ...args] : args, { cwd, env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_PATCH) chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => (err = (err + chunk.toString()).slice(-4000)));
    child.on("error", (error) => resolve({ ok: false, out: "", err: (error as NodeJS.ErrnoException).code === "ENOENT" ? "Install Git to use separate copies." : error.message }));
    child.on("close", (code) => resolve({ ok: code === 0 && size <= MAX_PATCH, out: Buffer.concat(chunks).toString(), err: size > MAX_PATCH ? "the changes are too large to bring in at once" : err.trim() }));
    child.stdin.end(input ?? "");
  });
}

/** Makes a separate copy of the project at `dir`, from its last saved version, on a branch of its own. */
export async function createCopy(cwd: string, dir: string, id: string): Promise<Copy> {
  const head = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head.ok || !head.out.trim()) throw new Error("save a version of this project first. A separate copy starts from the last saved version");
  const base = head.out.trim();
  const branch = `arcex/${id.replace(/[^a-z0-9]/gi, "").slice(0, 12) || "copy"}`;
  const added = await git(cwd, ["worktree", "add", "--quiet", "-b", branch, dir, base]);
  if (!added.ok) throw new Error(added.err.split(/\r?\n/).pop()?.slice(0, 300) || "Git couldn't make a separate copy");
  return { path: dir, branch, base };
}

/** Local files a project needs but Git doesn't keep, copied into a new copy: `.env`, `.env.local` and the like. */
const LOCAL_FILE = /^(\.env(\..+)?|\.dev\.vars)$/;

/** How to put a project's packages in place, from its lock file. Fixed commands only. */
const INSTALLERS: [string, string][] = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile --prefer-offline"],
  ["bun.lockb", "bun install --frozen-lockfile"],
  ["bun.lock", "bun install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["package-lock.json", "npm ci --prefer-offline --no-audit --no-fund"],
];

export type SetupResult = { copied: string[]; command: string | null; ok: boolean; output: string };

/**
 * Sets up a new copy (G12) the way the project folder is set up: its local settings files come along, and when the
 * project has its packages installed (and Git ignores them), the copy installs them too, from the lock file.
 */
export async function setUpCopy(projectDir: string, copy: Copy, signal: AbortSignal): Promise<SetupResult> {
  const copied: string[] = [];
  for (const entry of await readdir(projectDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !LOCAL_FILE.test(entry.name) || existsSync(path.join(copy.path, entry.name))) continue;
    try {
      await copyFile(path.join(projectDir, entry.name), path.join(copy.path, entry.name));
      copied.push(entry.name);
    } catch {
      // Left out; the agent can still make its own.
    }
  }
  const installer = INSTALLERS.find(([lock]) => existsSync(path.join(copy.path, lock)));
  const wanted = installer && existsSync(path.join(projectDir, "node_modules")) && !existsSync(path.join(copy.path, "node_modules"));
  if (!installer || !wanted || !(await git(copy.path, ["check-ignore", "-q", "node_modules"], undefined, false)).ok) return { copied, command: null, ok: true, output: "" };
  const command = installer[1];
  return new Promise((resolve) => {
    // A fixed command, so a shell is safe here; it finds pnpm.cmd and npm.cmd on Windows.
    const child = spawn(command, { cwd: copy.path, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
    let output = "";
    const keep = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const stop = () => child.kill();
    const timer = setTimeout(stop, 10 * 60_000);
    signal.addEventListener("abort", stop, { once: true });
    const done = (ok: boolean, extra = "") => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve({ copied, command, ok, output: (output + extra).trim() });
    };
    child.on("error", (error) => done(false, `\n${error.message}`));
    child.on("close", (code) => done(code === 0));
  });
}

/** Reads the working copy using a temporary index without changing its staging area. */
async function copyTree(copy: Copy): Promise<{ working: string; staged: string }> {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "arcex-copy-"));
  const index = path.join(scratch, "index");
  try {
    const staged = await git(copy.path, ["write-tree"]);
    if (!staged.ok) throw new Error(staged.err || "Git couldn't read the copy's staging area");
    const seed = await git(copy.path, ["read-tree", staged.out.trim()], undefined, true, index);
    if (!seed.ok) throw new Error(seed.err || "Git couldn't read the copy's changes");
    const add = await git(copy.path, ["add", "-A"], undefined, true, index);
    if (!add.ok) throw new Error(add.err || "Git couldn't read the copy's changes");
    const tree = await git(copy.path, ["write-tree"], undefined, true, index);
    if (!tree.ok) throw new Error(tree.err || "Git couldn't read the copy's changes");
    return { working: tree.out.trim(), staged: staged.out.trim() };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

type CopyPath = { path: string; baseMode: string; copyMode: string };

async function changedPaths(copy: Copy, tree: string, base = copy.base): Promise<CopyPath[]> {
  const names = await git(copy.path, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", base, tree, "--"]);
  if (!names.ok) throw new Error(names.err || "Git couldn't list every changed file in the copy");
  const parts = names.out.split("\0");
  const result: CopyPath[] = [];
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const modes = /^:(\d+) (\d+) /.exec(parts[at]!);
    const file = parts[at + 1]!;
    if (!modes || !file || file.includes("\uFFFD")) throw new Error("Git couldn't read a changed path in the copy");
    result.push({ path: file, baseMode: modes[1]!, copyMode: modes[2]! });
  }
  return result;
}

/** A display-sized list of what changed in the copy since it was made. */
export async function copyChanges(copy: Copy): Promise<Change[]> {
  const { working: tree } = await copyTree(copy);
  const paths = await changedPaths(copy, tree);
  const stats = await git(copy.path, ["diff", "--numstat", "-z", "--no-renames", copy.base, tree, "--"]);
  if (!stats.ok) throw new Error(stats.err || "Git couldn't read the copy's change totals");
  const counts = new Map<string, [number, number]>();
  for (const line of stats.out.split("\0")) {
    const match = /^([^\t]+)\t([^\t]+)\t([\s\S]+)$/.exec(line);
    if (match) counts.set(match[3]!, [Number(match[1]) || 0, Number(match[2]) || 0]);
  }
  return paths.slice(0, 500).map((file) => {
    const [added, removed] = counts.get(file.path) ?? [0, 0];
    return { path: file.path, status: file.baseMode === "000000" ? "added" : file.copyMode === "000000" ? "removed" : "changed", added, removed };
  });
}

export async function copyDiff(copy: Copy, file: string): Promise<string> {
  const { working: tree } = await copyTree(copy);
  if (!(await changedPaths(copy, tree)).some((change) => change.path === file)) throw new Error("that file has no changes in this copy");
  const diff = await git(copy.path, ["diff", "--no-renames", copy.base, tree, "--", file]);
  if (!diff.ok) throw new Error(diff.err || "Git couldn't read this diff");
  return diff.out.slice(0, 200_000);
}

type FileVersion = { bytes: Buffer; executable: boolean };
type Transfer = { path: string; target: string; previous: FileVersion | null; next: FileVersion | null };
type BringInResult = { files: string[]; overlaps: string[]; blocked: { path: string; reason: string }[] };

function same(a: FileVersion | null, b: FileVersion | null): boolean {
  return a === null ? b === null : b !== null && a.executable === b.executable && a.bytes.equals(b.bytes);
}

async function stat(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

/** Reads regular files only, without following links in any path component. */
async function readVersion(root: string, file: string, trackMode: boolean): Promise<FileVersion | null> {
  const target = path.resolve(root, file);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)
      || relative.split(path.sep).some((part) => part.toLowerCase() === ".git")) throw new Error("Unsafe file path.");
  for (let dir = path.dirname(target); dir !== root; dir = path.dirname(dir)) {
    const info = await stat(dir);
    if (info && !info.isDirectory()) throw new Error("A parent path is a link or a file.");
  }
  const info = await stat(target);
  if (!info) return null;
  if (!info.isFile()) throw new Error("The path is a folder or a link.");
  if (info.size > MAX_PATCH) throw new Error("The file is too large to transfer.");
  return { bytes: await readFile(target), executable: trackMode && (info.mode & 0o100) !== 0 };
}

/**
 * Plans every changed path before applying any. Binary, delete/modify, and unsupported
 * paths stop the transfer with an explanation. Regular text overlaps retain both versions.
 */
export async function bringIn(cwd: string, copy: Copy): Promise<BringInResult> {
  const { working: tree, staged } = await copyTree(copy);
  const changes = await changedPaths(copy, tree);
  const prefix = await git(cwd, ["rev-parse", "--show-prefix"]);
  if (!prefix.ok || prefix.out.trim()) throw new Error("Bring changes into the root folder of the Git repository.");
  const stagedChanges = await changedPaths(copy, staged, "HEAD");
  const changedAfterStaging = new Set(staged === tree ? [] : (await changedPaths(copy, tree, staged)).map((change) => change.path));
  const divergent = stagedChanges.filter((change) => changedAfterStaging.has(change.path));
  if (divergent.length) {
    return { files: [], overlaps: [], blocked: divergent.map(({ path }) => ({ path, reason: "The staging area and working file have different changes. Save or reconcile both versions first." })) };
  }
  const stats = await git(copy.path, ["diff", "--numstat", "-z", "--no-renames", copy.base, tree, "--"]);
  if (!stats.ok) throw new Error(stats.err || "Git couldn't check the copy for binary changes.");
  const binary = new Set(stats.out.split("\0").filter((line) => line.startsWith("-\t-\t")).map((line) => line.slice(4)));
  const root = path.resolve(cwd);
  const source = path.resolve(copy.path);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "arcex-bring-"));
  const overlaps: string[] = [];
  const blocked: BringInResult["blocked"] = [];
  const transfers: Transfer[] = [];
  const trackMode = process.platform !== "win32";
  let totalBytes = 0;
  try {
    for (const change of changes) {
      const file = change.path;
      try {
        if (![change.baseMode, change.copyMode].every((mode) => ["000000", "100644", "100755"].includes(mode))) {
          throw new Error("This change involves a link or a Git submodule.");
        }
        if (!trackMode && change.baseMode !== "000000" && change.copyMode !== "000000" && change.baseMode !== change.copyMode) {
          throw new Error("This change includes a file permission that Windows can't apply.");
        }
        const theirs = await readVersion(source, file, trackMode);
        if ((theirs === null) !== (change.copyMode === "000000")) throw new Error("This file changed while preparing the transfer.");
        const ours = await readVersion(root, file, trackMode);
        if (same(ours, theirs)) continue;
        let base: FileVersion | null = null;
        if (change.baseMode !== "000000") {
          const blob = await gitBytes(source, ["cat-file", "--filters", `${copy.base}:${file}`]);
          if (blob.code !== 0) throw new Error("Git couldn't read the original file.");
          base = { bytes: blob.out, executable: trackMode && change.baseMode === "100755" };
        }
        let next = theirs;
        if (!same(ours, base)) {
          if (!ours || !theirs) throw new Error("One version was deleted and the other was changed.");
          if (binary.has(file) || [ours, theirs, base].some((version) => version && (version.bytes.includes(0) || !isUtf8(version.bytes)))) throw new Error("Both versions of this binary file changed.");
          if (ours.bytes.includes("<<<<<<< project folder") && ours.bytes.includes(">>>>>>> this thread's copy")) {
            throw new Error("Resolve the conflict markers from an earlier transfer before trying again.");
          }
          const [oursFile, baseFile, theirsFile] = ["ours", "base", "theirs"].map((name) => path.join(scratch, name)) as [string, string, string];
          await Promise.all([writeFile(oursFile, ours.bytes), writeFile(baseFile, base?.bytes ?? Buffer.alloc(0)), writeFile(theirsFile, theirs.bytes)]);
          const merged = await gitBytes(cwd, ["merge-file", "-p", "-L", "project folder", "-L", "before", "-L", "this thread's copy", oursFile, baseFile, theirsFile]);
          if (merged.code < 0 || merged.code > 127) throw new Error("Git couldn't merge the two versions.");
          next = { bytes: merged.out, executable: theirs.executable === base?.executable ? ours.executable : theirs.executable };
          if (merged.code > 0) overlaps.push(file);
        }
        totalBytes += (ours?.bytes.length ?? 0) + (next?.bytes.length ?? 0);
        if (totalBytes > 4 * MAX_PATCH) throw new Error("The transfer is too large to prepare at once.");
        transfers.push({ path: file, target: path.join(root, file), previous: ours, next });
      } catch (error) {
        blocked.push({ path: file, reason: error instanceof Error ? error.message : "Couldn't prepare this file." });
      }
    }
    if (blocked.length) return { files: [], overlaps: [], blocked };
    const files: string[] = [];
    for (const transfer of transfers) {
      const { target, previous, next } = transfer;
      try {
        if (!same(previous, await readVersion(root, transfer.path, trackMode))) throw new Error("The project file changed during the transfer.");
        if (next) {
          await mkdir(path.dirname(target), { recursive: true });
          const temp = path.join(path.dirname(target), `.arcex-bring-${randomUUID()}`);
          try {
            await writeFile(temp, next.bytes, { flag: "wx", mode: next.executable ? 0o755 : 0o644 });
            if (!same(previous, await readVersion(root, transfer.path, trackMode))) throw new Error("The project file changed during the transfer.");
            await rename(temp, target);
          } finally {
            await rm(temp, { force: true }).catch(() => {});
          }
        } else await rm(target);
        files.push(transfer.path);
      } catch (error) {
        blocked.push({ path: transfer.path, reason: error instanceof Error ? error.message : "Couldn't write this file." });
        return { files, overlaps: overlaps.filter((file) => files.includes(file)), blocked };
      }
    }
    const current = await copyTree(copy);
    if (tree !== current.working || staged !== current.staged) {
      return { files, overlaps, blocked: [{ path: "", reason: "The separate copy changed during the transfer." }] };
    }
    return { files: changes.map((change) => change.path), overlaps, blocked };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

function gitBytes(cwd: string, args: string[]): Promise<{ code: number; out: Buffer }> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_PATCH) chunks.push(chunk);
    });
    child.on("error", () => resolve({ code: -1, out: Buffer.alloc(0) }));
    child.on("close", (code) => resolve({ code: size > MAX_PATCH ? -1 : (code ?? -1), out: Buffer.concat(chunks) }));
  });
}

/** Removes the copy and its branch. */
export async function removeCopy(cwd: string, copy: Copy): Promise<void> {
  const removed = await git(cwd, ["worktree", "remove", "--force", copy.path]);
  if (!removed.ok) throw new Error(removed.err || "Git couldn\'t remove the separate copy");
  await git(cwd, ["branch", "-D", copy.branch]);
}
