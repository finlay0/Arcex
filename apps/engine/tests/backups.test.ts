import assert from "node:assert/strict";
import { clearStorage, pruneOnStart } from "../src/storage.ts";
import { mkdirSync, utimesSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { workspaceBackups } from "../src/backups.ts";
import { claimWorkspace, openDb } from "../src/db.ts";

test("daily snapshots include WAL commits, survive rollover, and restore with an undo copy", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcex-backups-"));
  const errors: unknown[] = [];
  const backups = workspaceBackups(dir, e => errors.push(e));
  let db = openDb(dir);
  const day = "arcex-2026-12-03.db";
  try {
    assert.ok(claimWorkspace(dir, "fixture-owner"));
    db.insertProject({ id: "project", name: "Fixture", goal: "", cwd: dir, previewUrl: null, createdAt: 1 });
    db.saveDraft("project", "", "before");
    await Promise.all([backups.daily(new Date(2026, 11, 3)), backups.daily(new Date(2026, 11, 3))]);
    db.saveDraft("project", "", "after");
    await backups.daily(new Date(2026, 11, 3));
    // Pre-manifest installations upgrade their retained copies on the daily worker.
    rmSync(path.join(dir, "backups", day + ".refs"));
    await backups.daily(new Date(2026, 11, 4));
    assert.ok(existsSync(path.join(dir, "backups", day + ".refs")));
    assert.equal(backups.list().entries.length, 2);
    await assert.rejects(backups.stage("../arcex.db"));
    await backups.stage(day);
    await backups.stage(null);
    assert.equal(backups.list().pending, false);
    await backups.stage(day);
    assert.equal(db.drafts().project, "after");
    db.close();
    await backups.applyPending();
    db = openDb(dir);
    assert.equal(db.drafts().project, "before");
    assert.equal(claimWorkspace(dir, "other"), false);
    assert.equal(backups.list().pending, false);
    await backups.stage("arcex-before-restore.db");
    db.close();
    await backups.applyPending();
    db = openDb(dir);
    assert.equal(db.drafts().project, "after");

    const bad = "arcex-2026-12-05.db";
    writeFileSync(path.join(dir, "backups", bad), "damaged");
    await assert.rejects(backups.stage(bad));
    assert.equal(backups.list().pending, false);
    await backups.stage(day);
    writeFileSync(path.join(dir, "restore-pending.db"), "corrupt staged file");
    db.close();
    await backups.applyPending();
    db = openDb(dir);
    assert.equal(backups.list().failed, true);
    assert.equal(db.drafts().project, "after");
    assert.equal(errors.length, 1);
    for (let i = 1; i <= 16; i++) writeFileSync(path.join(dir, "backups", "arcex-2026-10-" + String(i).padStart(2, "0") + ".db"), "");
    await backups.daily(new Date(2026, 11, 6));
    assert.equal(readdirSync(path.join(dir, "backups")).filter(name => /^arcex-\d.*\.db$/.test(name)).length, 14);
    assert.ok(existsSync(path.join(dir, "backups", "arcex-before-restore.db")));

    await backups.stage(day);
    db.close();
    writeFileSync(path.join(dir, "arcex.db"), "damaged SQLite header");
    await backups.applyPending();
    db = openDb(dir);
    assert.equal(db.drafts().project, "before");
    const archived = readdirSync(path.join(dir, "backups")).find(name => name.startsWith("damaged-"));
    assert.ok(archived);
    assert.equal(readFileSync(path.join(dir, "backups", archived, "arcex.db"), "utf8"), "damaged SQLite header");
    assert.equal(claimWorkspace(dir, "other"), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retained daily, pending and safety copies protect attachment bytes and thread files", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcex-retain-"));
  const backups = workspaceBackups(dir, error => { throw error; });
  let db = openDb(dir);
  const use = { threads: new Set<string>(), get attachments() { return db.attachmentsInUse(); } };
  const id = "aaaaaaaa-bbbb-cccc-dddd-111111111111";
  const file = path.join(dir, "attachments", id);
  const index = path.join(dir, "snapshots", "thread.index");
  const copy = path.join(dir, "copies", "thread");
  const clear = async () => {
    pruneOnStart(dir, use);
    for (const kind of ["attachments", "copies", "snapshots"] as const) await clearStorage(dir, kind, use);
    assert.equal(readFileSync(file, "utf8"), "original bytes");
    assert.ok(existsSync(index) && existsSync(copy));
  };
  try {
    db.insertProject({ id: "project", name: "Fixture", goal: "", cwd: dir, previewUrl: null, createdAt: 1 });
    await backups.daily(new Date(2026, 11, 1));
    db.insertThread({ id: "thread", projectId: "project", provider: "claude", title: "Fixture", state: "idle", model: null,
      archived: false, pinned: false, folders: [], choices: {}, queued: [], sessionId: null, worktree: null, carry: null, createdAt: 1, updatedAt: 1 });
    db.saveItem("thread", { kind: "user", id: "message", text: "", attachments: [{ name: "old", id, mime: "text/plain", size: 14, image: false }] });
    assert.ok(use.attachments.has(id));
    for (const target of [path.dirname(file), path.dirname(index), copy]) mkdirSync(target, { recursive: true });
    writeFileSync(index, "");
    const spare = file.replace("111111111111", "222222222222");
    for (const target of [file, spare]) {
      writeFileSync(target, "original bytes");
      utimesSync(target, 1, 1);
    }
    await backups.stage("arcex-2026-12-01.db");
    db.close();
    await backups.applyPending();
    db = openDb(dir);
    await clear();
    assert.equal(existsSync(spare), false);
    await backups.stage("arcex-before-restore.db");
    db.close();
    await backups.applyPending();
    db = openDb(dir);
    assert.ok(use.attachments.has(id));
    assert.equal(readFileSync(file, "utf8"), "original bytes");
    await backups.daily(new Date(2026, 11, 2));
    db.removeThread("thread");
    await clear();
    await backups.stage("arcex-2026-12-02.db");
    rmSync(path.join(dir, "backups", "arcex-2026-12-02.db"));
    await clear();
    writeFileSync(path.join(dir, "restore-pending.db.refs"), "{}");
    await clear();
    await backups.stage(null);
    await clearStorage(dir, "attachments", use);
    assert.equal(existsSync(file), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
