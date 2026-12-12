import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Item, Requests, Thread } from "@arcex/contracts";
import { openDb } from "../src/db.ts";
import { createEngine } from "../src/engine.ts";
import { reviewVersion, saveVersion, snapshot } from "../src/git.ts";
import { createCopy, type Copy } from "../src/worktrees.ts";

function setup(t: TestContext) {
  const folder = mkdtempSync(path.join(os.tmpdir(), "arcex-git-safety-"));
  const cwd = path.join(folder, "project");
  mkdirSync(cwd);
  const git = (location: string, ...args: string[]) => execFileSync("git", args, { cwd: location, encoding: "utf8", windowsHide: true });
  git(cwd, "init", "-q");
  git(cwd, "config", "core.autocrlf", "false");
  const write = (name: string, value: string | Buffer, location = cwd) => writeFileSync(path.join(location, name), value);
  const commit = () => {
    git(cwd, "add", "-A");
    git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Base");
  };
  let db = openDb(folder);
  const projectId = "project";
  const threadId = "thread";
  db.insertProject({ id: projectId, cwd, name: "Project", goal: "", previewUrl: null, createdAt: 1 });
  let close: (() => void) | undefined;
  t.after(async () => {
    close?.();
    db.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  function start(copy: Copy | null = null, items: Item[] = []) {
    const thread = {
      id: threadId, projectId, provider: "claude", title: "Fixture", state: "idle" as const, model: null,
      archived: false, pinned: false, folders: [], choices: {}, queued: [], sessionId: null,
      worktree: copy, carry: null, createdAt: 1, updatedAt: 1,
    };
    db.insertThread(thread);
    db.saveThread(thread);
    for (const item of items) db.saveItem(threadId, item);
    return launch();
  }
  function restart() {
    close?.();
    db.close();
    db = openDb(folder);
    return launch();
  }
  function launch() {
    const engine = createEngine(db, { version: "test", dataDir: folder, projectsDir: folder }, { script: "unused", toolboxFile: "unused" }, () => {});
    close = () => engine.close();
    return engine.handle;
  }
  return { cwd, folder, git, write, commit, start, restart, threadId, row: () => db.threads()[0]! };
}

test("bring-in checks conflicts before writing and transfers every file beyond the preview limit", async (t) => {
  const { cwd, folder, git, write, commit, start, threadId } = setup(t);
  write("binary.bin", Buffer.from([0, 1]));
  write("remove.txt", "base\n");
  write("overlap.txt", "base\n");
  commit();
  const copy = await createCopy(cwd, path.join(folder, "copy"), "transfer");
  write("binary.bin", Buffer.from([0, 2]), copy.path);
  write("binary.bin", Buffer.from([0, 3]));
  rmSync(path.join(copy.path, "remove.txt"));
  write("remove.txt", "local\n");
  write("overlap.txt", "project\n");
  write("overlap.txt", "copy\n", copy.path);
  for (let index = 0; index < 501; index++) write("new-" + index + ".txt", "new\n", copy.path);
  write("staged.txt", "staged\n", copy.path);
  git(copy.path, "add", "--", "staged.txt");
  write("staged.txt", "working\n", copy.path);
  const call = start(copy);
  const bring = () => call("thread.bringIn", { threadId }) as Promise<Requests["thread.bringIn"]["result"]>;
  const staged = await bring();
  assert.deepEqual(staged.blocked.map(({ path }) => path), ["staged.txt"]);
  assert.equal(git(copy.path, "show", ":staged.txt"), "staged\n");
  write("staged.txt", "staged\n", copy.path);
  assert.equal((await call("thread.copyChanges", { threadId }) as unknown[]).length, 500);
  const conflicts = await bring();
  assert.deepEqual(conflicts.files, []);
  assert.deepEqual(conflicts.blocked.map(({ path }) => path), ["binary.bin", "remove.txt"]);
  assert.deepEqual(readFileSync(path.join(cwd, "binary.bin")), Buffer.from([0, 3]));
  assert.equal(readFileSync(path.join(cwd, "remove.txt"), "utf8"), "local\n");
  assert.equal(existsSync(path.join(cwd, "new-0.txt")), false);
  assert.ok(existsSync(copy.path));
  write("binary.bin", Buffer.from([0, 1]));
  write("remove.txt", "base\n");
  const result = await bring();
  assert.deepEqual(result.blocked, []);
  assert.equal(result.files.length, 505);
  assert.deepEqual(result.overlaps, ["overlap.txt"]);
  assert.match(readFileSync(path.join(cwd, "overlap.txt"), "utf8"), /project\r?\n=======\r?\ncopy/);
  assert.deepEqual(readFileSync(path.join(cwd, "binary.bin")), Buffer.from([0, 2]));
  assert.equal(existsSync(path.join(cwd, "remove.txt")), false);
  assert.equal(existsSync(path.join(cwd, "new-500.txt")), true);
  assert.equal(existsSync(copy.path), false);
  assert.equal(git(cwd, "diff", "--cached", "--name-only"), "");
});

test("turn restore and rewind keep unrelated edits and require the reviewed conversation revision", async (t) => {
  const { cwd, folder, git, write, commit, start, threadId } = setup(t);
  const first = "agent [1].txt";
  write(first, "original\n");
  write("manual.txt", "original\n");
  commit();
  const index = path.join(folder, "test.index");
  const before = await snapshot(cwd, index);
  write(first, "turn change\n");
  write("manual.txt", "during the turn\n");
  const after = await snapshot(cwd, index);
  assert.ok(before && after);
  const call = start(null, [
    { id: "message", kind: "user", text: "Request" },
    { id: "result", kind: "result", files: [first, "manual.txt"], snapshots: { before, after, copyPath: null } },
  ]);
  const undoParams = { threadId, itemId: "result", path: first, confirmSnapshot: true } as const;
  await assert.rejects(call("thread.undoTurn", { threadId, itemId: "result", force: true }), /review and choose/i);
  write(first, "later edit\n");
  assert.deepEqual(await call("thread.undoTurn", undoParams), { undone: [], changedSince: [first] });
  assert.equal(readFileSync(path.join(cwd, first), "utf8"), "later edit\n");
  write(first, "turn change\n");
  const readPreview = () => call("thread.rewind", { threadId, itemId: "message", preview: true }) as Promise<Requests["thread.rewind"]["result"]>;
  const preview = await readPreview();
  assert.deepEqual(preview.candidates, [first, "manual.txt"]);
  const detail = await call("thread.rewind", { threadId, itemId: "message", preview: true, path: first }) as Requests["thread.rewind"]["result"];
  assert.match(detail.diff ?? "", /-turn change\n\+original/);
  assert.deepEqual(await call("thread.undoTurn", undoParams), { undone: [first], changedSince: [] });
  await assert.rejects(call("thread.rewind", { threadId, itemId: "message", revision: preview.revision, paths: [] }), /thread changed/i);
  assert.deepEqual(await call("thread.undoTurn", { ...undoParams, redo: true }), { undone: [first], changedSince: [] });
  const current = await readPreview();
  const rewind = (paths: string[]) => call("thread.rewind", { threadId, itemId: "message", revision: current.revision, paths }) as Promise<Requests["thread.rewind"]["result"]>;
  write("manual.txt", "later manual edit\n");
  assert.deepEqual(await rewind([first, "manual.txt"]), { restored: [], changedSince: ["manual.txt"] });
  assert.equal(readFileSync(path.join(cwd, first), "utf8"), "turn change\n");
  assert.equal((await call("state.get", {}) as { threads: Thread[] }).threads.length, 1);
  assert.deepEqual(await rewind([first]), { restored: [first], changedSince: [], text: "Request" });
  assert.equal(readFileSync(path.join(cwd, first), "utf8"), "original\n");
  assert.equal(readFileSync(path.join(cwd, "manual.txt"), "utf8"), "later manual edit\n");
  assert.deepEqual(await call("thread.items", { threadId }), []);
  assert.equal(git(cwd, "diff", "--cached", "--name-only"), "");
});

test("save a reviewed hunk in a subfolder without consuming staged siblings, mixed files or later edits", async t => {
  const { cwd, git, write, commit } = setup(t);
  const sub = path.join(cwd, "sub");
  mkdirSync(sub);
  const lines = Array.from({ length: 30 }, (_, n) => String(n) + "\n").join("");
  const edited = lines.replace("0\n", "first\n").replace("29\n", "last\n");
  write("sub/a", lines);
  write("sub/b", lines);
  write("sibling", "outside");
  commit();
  write("sibling", "outside staged");
  write("sub/b", edited);
  git(cwd, "add", "-A");
  write("sub/b", edited + "extra\n");
  write("sub/a", edited);
  const review = await reviewVersion(sub);
  assert.equal(review.files.find(file => file.path === "a")?.hunks.length, 2);
  assert.ok(review.files.find(file => file.path === "b" && file.staged)?.mixed);
  const selection = { token: review.token, picks: [{ path: "a", staged: false, hunks: [1] }, { path: "b", staged: true, hunks: [0] }] };
  write("sub/later", "unreviewed");
  await assert.rejects(saveVersion(sub, "stale", undefined, selection), /Review them again/);
  await saveVersion(sub, "selected", undefined, { ...selection, token: (await reviewVersion(sub)).token });
  assert.equal(git(cwd, "show", "HEAD:sub/a"), lines.replace("29\n", "last\n"));
  assert.equal(git(cwd, "show", "HEAD:sub/b"), lines.replace("0\n", "first\n"));
  assert.equal(git(cwd, "show", ":sub/b"), edited);
  assert.equal(git(cwd, "show", "HEAD:sibling"), "outside");
  assert.equal(git(cwd, "show", ":sibling"), "outside staged");
  assert.equal(git(cwd, "status", "--porcelain").replaceAll("\r", ""), "M  sibling\n M sub/a\nMM sub/b\n?? sub/later\n");
  await saveVersion(sub, "folder only");
  assert.equal(git(cwd, "show", "HEAD:sub/later"), "unreviewed");
  assert.equal(git(cwd, "show", "HEAD:sibling"), "outside");
  assert.equal(git(cwd, "show", ":sibling"), "outside staged");
});

test("moving and deleting the same thread protects local edits, copy recovery and fresh session context", async t => {
  const { cwd, write, commit, start, restart, threadId, row } = setup(t);
  write("base", "saved");
  commit();
  let call = start(null, [{ kind: "user", text: "Keep this context", id: "prompt" }]);
  const review = () => call("thread.copyReview", { threadId }) as Promise<Requests["thread.copyReview"]["result"]>;
  const { token } = await review();
  write("base", "unsaved");
  await assert.rejects(call("thread.moveToCopy", { threadId, token }), /local changes/);
  assert.equal(readFileSync(path.join(cwd, "base"), "utf8"), "unsaved");
  write("base", "saved");
  await call("thread.moveToCopy", { threadId, token });
  const copy = row().worktree!;
  assert.equal(row().sessionId, null);
  assert.match(row().carry!, /Keep this context/);
  const before = await review();
  write("base", "new content", copy.path);
  await assert.rejects(call("thread.discardCopy", { threadId, token: before.token }), /changed/);
  await assert.rejects(call("project.remove", { projectId: "project" }), /separate copies/);
  await call("thread.remove", { threadId });
  call = restart();
  assert.ok(row().deletedAt);
  await assert.rejects(call("thread.purge", { threadId, deletedAt: row().deletedAt }), /separate copy/);
  await call("thread.restoreDeleted", { threadId });
  assert.equal(readFileSync(path.join(copy.path, "base"), "utf8"), "new content");
  await call("thread.bringIn", { threadId });
  assert.equal(row().id, threadId);
  assert.equal(row().worktree, null);
  assert.match(row().carry!, /Keep this context/);
  assert.equal(readFileSync(path.join(cwd, "base"), "utf8"), "new content");
  await call("thread.remove", { threadId });
  const deletedAt = row().deletedAt;
  await call("thread.restoreDeleted", { threadId });
  await assert.rejects(call("thread.purge", { threadId, deletedAt }), /again/);
});

test("a reviewed deletion cannot sweep in unselected files replacing it", async t => {
  const { cwd, git, write, commit } = setup(t);
  write("entry", "original");
  commit();
  rmSync(path.join(cwd, "entry"));
  mkdirSync(path.join(cwd, "entry"));
  write("entry/unselected", "unreviewed");
  const review = await reviewVersion(cwd);
  const head = git(cwd, "rev-parse", "HEAD");
  await assert.rejects(saveVersion(cwd, "only delete", undefined, { token: review.token, picks: [{ path: "entry", staged: false }] }), /other files/);
  assert.equal(git(cwd, "rev-parse", "HEAD"), head);
  assert.equal(git(cwd, "show", ":entry"), "original");
});
