import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Change } from "@arcex/contracts";
import { git as checkedGit, changesBetween, diffBetween, fileInside, gitBytes, runGit, treeOf } from "./git.ts";
import { lstatOrNull } from "./inputs.ts";
import { TOO_MUCH_OUTPUT } from "./run.ts";

/**
 * Separate copies of a project for one thread each (Git worktrees), so threads working at once don't collide. A copy
 * starts from the project's last saved version on its own branch, kept in Arcex's data folder. Its work comes back to
 * the project folder as unsaved changes; the user never sees the branch.
 */
/** `ready` is set once the copy has been set up (G12). */
export type Copy = { path: string; branch: string; base: string; ready?: boolean };

const MAX_PATCH = 20_000_000;

/** Runs git in a project or copy. Output past the transfer limit fails rather than coming back cut short. */
async function git(cwd: string, args: string[], options: { literal?: boolean; index?: string } = {}) {
  const ran = await runGit(cwd, args, { ...options, maxBuffer: MAX_PATCH });
  if (ran.missing) return { ...ran, err: "Install Git to use separate copies." };
  return ran.code === TOO_MUCH_OUTPUT ? { ...ran, err: "the changes are too large to bring in at once" } : ran;
}

/** Makes a separate copy of the project at `dir`, from its last saved version, on a branch of its own. */
export async function createCopy(cwd: string, dir: string, id: string): Promise<Copy> {
  const head = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head.ok || !head.out.trim()) throw new Error("save a version of this project first. A separate copy starts from the last saved version");
  const base = head.out.trim();
  const branch = `arcex/${id.replace(/[^a-z0-9]/gi, "").slice(0, 12) || "copy"}-${randomUUID().slice(0, 8)}`;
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
  if (!installer || !wanted || !(await git(copy.path, ["check-ignore", "-q", "node_modules"], { literal: false })).ok) return { copied, command: null, ok: true, output: "" };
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
    const seed = await git(copy.path, ["read-tree", staged.out.trim()], { index });
    if (!seed.ok) throw new Error(seed.err || "Git couldn't read the copy's changes");
    return { working: await treeOf(copy.path, index), staged: staged.out.trim() };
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
    const [, baseMode, copyMode] = /^:(\d+) (\d+) /.exec(parts[at] ?? "") ?? [];
    const file = parts[at + 1];
    if (baseMode === undefined || copyMode === undefined || !file || file.includes("\uFFFD")) throw new Error("Git couldn't read a changed path in the copy");
    result.push({ path: file, baseMode, copyMode });
  }
  return result;
}

/** A display-sized list of what changed in the copy since it was made. */
export async function copyChanges(copy: Copy): Promise<Change[]> {
  return changesBetween(copy.path, copy.base, (await copyTree(copy)).working);
}

export async function copyDiff(copy: Copy, file: string): Promise<string> {
  const { working: tree } = await copyTree(copy);
  if (!(await changedPaths(copy, tree)).some((change) => change.path === file)) throw new Error("that file has no changes in this copy");
  return diffBetween(copy.path, [copy.base, tree], file);
}

type FileVersion = { bytes: Buffer; executable: boolean };
type Transfer = { path: string; target: string; previous: FileVersion | null; next: FileVersion | null };
type BringInResult = { files: string[]; overlaps: string[]; blocked: { path: string; reason: string }[] };

function same(a: FileVersion | null, b: FileVersion | null): boolean {
  return a === null ? b === null : b !== null && a.executable === b.executable && a.bytes.equals(b.bytes);
}

/** Reads regular files only, without following links in any path component. */
async function readVersion(root: string, file: string, trackMode: boolean): Promise<FileVersion | null> {
  const target = await fileInside(root, file);
  const info = await lstatOrNull(target);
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
  if (divergent.length > 0) {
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
          const blob = await gitBytes(source, ["cat-file", "--filters", `${copy.base}:${file}`], MAX_PATCH);
          if (!blob.ok) throw new Error("Git couldn't read the original file.");
          base = { bytes: blob.out, executable: trackMode && change.baseMode === "100755" };
        }
        let next = theirs;
        if (!same(ours, base)) {
          if (!ours || !theirs) throw new Error("One version was deleted and the other was changed.");
          if (binary.has(file) || [ours, theirs, base].some((version) => version && (version.bytes.includes(0) || !isUtf8(version.bytes)))) throw new Error("Both versions of this binary file changed.");
          if (ours.bytes.includes("<<<<<<< project folder") && ours.bytes.includes(">>>>>>> this thread's copy")) {
            throw new Error("Resolve the conflict markers from an earlier transfer before trying again.");
          }
          const [oursFile, baseFile, theirsFile] = [path.join(scratch, "ours"), path.join(scratch, "base"), path.join(scratch, "theirs")];
          await Promise.all([writeFile(oursFile, ours.bytes), writeFile(baseFile, base?.bytes ?? Buffer.alloc(0)), writeFile(theirsFile, theirs.bytes)]);
          const merged = await gitBytes(cwd, ["merge-file", "-p", "-L", "project folder", "-L", "before", "-L", "this thread's copy", oursFile, baseFile, theirsFile], MAX_PATCH);
          // merge-file exits with the number of conflicts it left marked.
          const conflicts = merged.ok ? 0 : typeof merged.code === "number" ? merged.code : -1;
          if (conflicts < 0 || conflicts > 127) throw new Error("Git couldn't merge the two versions.");
          next = { bytes: merged.out, executable: theirs.executable === base?.executable ? ours.executable : theirs.executable };
          if (conflicts > 0) overlaps.push(file);
        }
        totalBytes += (ours?.bytes.length ?? 0) + (next?.bytes.length ?? 0);
        if (totalBytes > 4 * MAX_PATCH) throw new Error("The transfer is too large to prepare at once.");
        transfers.push({ path: file, target: path.join(root, file), previous: ours, next });
      } catch (error) {
        blocked.push({ path: file, reason: error instanceof Error ? error.message : "Couldn't prepare this file." });
      }
    }
    if (blocked.length > 0) return { files: [], overlaps: [], blocked };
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

/** Review the full tree and index including entries beyond the 500-file display limit. */
export async function reviewCopy(cwd: string, copy: Copy | null) {
  const folder = copy?.path ?? cwd;
  const head = (await checkedGit(folder, ["rev-parse", "--verify", "HEAD"])).trim();
  const branch = (await checkedGit(folder, ["symbolic-ref", "--short", "HEAD"])).trim();
  if (copy && branch !== copy.branch) throw new Error("The copy switched branches. Return to its original branch first.");
  if (!copy) {
    if ((await checkedGit(cwd, ["rev-parse", "--show-prefix"])).trim()) throw new Error("Open the repository root before moving this thread.");
    const status = await checkedGit(cwd, ["status", "--porcelain", "-z", "-uall", "--no-renames"]);
    return { token: head, changed: status.split("\0").filter(Boolean).length, commits: false };
  }
  const { working, staged } = await copyTree(copy);
  const changed = new Set<string>();
  for (const tree of new Set([working, staged, head])) {
    for (const item of await changedPaths(copy, tree)) changed.add(item.path);
  }
  const token = createHash("sha256").update(JSON.stringify([folder, branch, head, working, staged])).digest("hex");
  return { changed: changed.size, token, commits: head !== copy.base };
}

/** Remove only the worktree we created. Preserve committed history on bring-in. */
export async function removeCopy(cwd: string, copy: Copy, discard = false): Promise<string | undefined> {
  const branch = (await checkedGit(copy.path, ["symbolic-ref", "--short", "HEAD"])).trim();
  if (branch !== copy.branch) throw new Error("The separate copy changed branches. It was kept.");
  const head = (await checkedGit(copy.path, ["rev-parse", "--verify", "HEAD"])).trim();
  // Ignored files (including local settings) are outside the transfer. Preserve
  // the entire worktree when any remain or when its branch has its own history.
  if (!discard && (head !== copy.base || await checkedGit(copy.path, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]))) {
    const kept = path.join(path.dirname(copy.path), path.basename(copy.path) + "-kept-" + randomUUID());
    await checkedGit(cwd, ["worktree", "move", copy.path, kept]);
    return "The original copy with its local files and history was kept at " + kept + ".";
  }
  const removed = await git(cwd, ["worktree", "remove", "--force", copy.path]);
  if (!removed.ok) throw new Error(removed.err || "Git couldn\'t remove the separate copy");
  if (discard || head === copy.base) {
    const result = await git(cwd, ["update-ref", "-d", "refs/heads/" + copy.branch, head]);
    if (!result.ok) return "The folder was removed, but Git kept the branch " + copy.branch + ". " + result.err;
  }
}
