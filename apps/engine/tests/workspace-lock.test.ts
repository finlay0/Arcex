import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("simultaneous launches have one owner and a killed owner releases its workspace", { timeout: 45_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "arcex-lock-"));
  const script = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const children = new Set<ReturnType<typeof spawn>>();
  function launch() {
    const child = spawn(process.execPath, ["--import", "tsx", script, "--data-dir", dir], {
      env: { ...process.env, ARCEX_ENGINE_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    children.add(child);
    return new Promise<{ child: typeof child; ready: boolean; code?: number | null }>((resolve, reject) => {
      let output = "";
      child.once("error", reject);
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("ARCEX_ENGINE_READY")) resolve({ child, ready: true });
      });
      child.once("exit", code => { children.delete(child); resolve({ child, ready: false, code }); });
    });
  }
  try {
    const results = await Promise.all([launch(), launch()]);
    assert.equal(results.filter(result => result.ready).length, 1);
    assert.equal(results.find(result => !result.ready)?.code, 75);
    const owner = results.find(result => result.ready)!.child;
    assert.equal(JSON.parse(await readFile(path.join(dir, "engine.json"), "utf8")).pid, owner.pid);
    const stopped = once(owner, "exit");
    owner.kill("SIGKILL");
    await stopped;
    assert.equal((await launch()).ready, true);
  } finally {
    await Promise.all([...children].map(async child => {
      const stopped = once(child, "exit");
      child.kill("SIGKILL");
      await stopped;
    }));
    await rm(dir, { recursive: true, force: true });
  }
});
