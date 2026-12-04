import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { foreignPackage, otherEngine } from "../src/dataGuard.ts";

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
