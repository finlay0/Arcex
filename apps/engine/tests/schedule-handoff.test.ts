import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../src/main.ts", import.meta.url));

test("scheduled launch reports the open engine's decision without running twice", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arcex-handoff-"));
  let status = 400;
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { result: "scheduled-thread" } : { error: "that schedule is gone" }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await writeFile(path.join(dataDir, "engine.json"), JSON.stringify({ pid: process.pid, port: (server.address() as AddressInfo).port, key: "fixture" }));
    for (const expected of [1, 0]) {
      const child = spawn(process.execPath, ["--import", "tsx", engine, "--run-schedule", "fixture", "--data-dir", dataDir], { windowsHide: true, stdio: "ignore", timeout: 15_000 });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      assert.equal(code, expected);
      status = 200;
    }
    assert.equal(calls, 2);
    assert.equal(existsSync(path.join(dataDir, "arcex.db")), false);
  } finally {
    server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
