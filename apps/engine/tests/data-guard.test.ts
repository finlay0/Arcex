import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { backUpDatabase, foreignPackage, otherEngine } from "../src/dataGuard.ts";

test("finds the package whose sandbox catches writes to the data folder", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcex-guard-"));
  try {
    const env = { APPDATA: path.join(root, "Roaming"), LOCALAPPDATA: path.join(root, "Local") };
    const dataDir = path.join(env.APPDATA, "Arcex");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(path.join(env.LOCALAPPDATA, "Packages", "Other.App_123", "LocalCache", "Roaming"), { recursive: true });
    assert.equal(foreignPackage(dataDir, env), null);
    // A sandbox shows the same file under the package's LocalCache; a junction stands in for Windows' redirection.
    symlinkSync(dataDir, path.join(env.LOCALAPPDATA, "Packages", "Other.App_123", "LocalCache", "Roaming", "Arcex"), "junction");
    assert.equal(foreignPackage(dataDir, env), "Other.App_123");
    assert.deepEqual(readdirSync(dataDir), [], "the check leaves no marker behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a handoff file left by a stopped engine doesn't block a new one", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcex-guard-"));
  try {
    const file = path.join(dir, "engine.json");
    assert.equal(await otherEngine(file, 0), null);
    writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 7, port: 1, key: "x" }));
    assert.equal(await otherEngine(file, 0), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps a daily checked copy, two weeks of them, and never copies a damaged database", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcex-guard-"));
  try {
    const copies: string[] = [];
    const db = { quickCheck: () => "ok", copyTo: (file: string) => { copies.push(file); writeFileSync(file, "db"); } };
    mkdirSync(path.join(dir, "backups"));
    for (let day = 1; day <= 16; day++) writeFileSync(path.join(dir, "backups", `arcex-2026-11-${String(day).padStart(2, "0")}.db`), "old");
    assert.equal(backUpDatabase(db, dir, new Date(2026, 11, 3)), null);
    assert.equal(backUpDatabase(db, dir, new Date(2026, 11, 3)), null);
    assert.equal(copies.length, 1, "one copy a day");
    const kept = readdirSync(path.join(dir, "backups")).sort();
    assert.equal(kept.length, 14);
    assert.equal(kept.at(-1), "arcex-2026-12-03.db");
    const damaged = { quickCheck: () => "*** in database main ***", copyTo: () => assert.fail("copied a damaged database") };
    assert.match(backUpDatabase(damaged, dir, new Date(2026, 11, 4)) ?? "", /check failed/);
    assert.equal(existsSync(path.join(dir, "backups", "arcex-2026-12-04.db")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
