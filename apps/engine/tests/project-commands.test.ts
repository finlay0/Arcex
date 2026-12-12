import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import type { Method, Requests } from "@arcex/contracts";
import { createProcesses } from "../src/processes.ts";
import { openDb } from "../src/db.ts";
import { createEngine } from "../src/engine.ts";

test("saved commands stay scoped to their projects and run, stop, and persist without package.json", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "arcex-commands-"));
  const cwd = path.join(dir, "non-node");
  await mkdir(cwd);
  await writeFile(path.join(cwd, "fixture.cjs"), 'console.log(process.argv[2] + " " + require("node:path").basename(process.cwd())); if (process.argv[2] === "wait") setInterval(() => {}, 1000);');
  const about = { version: "test", dataDir: dir, projectsDir: dir };
  const connector = { script: "unused", toolboxFile: "unused" };
  let db = openDb(dir);
  for (const id of ["p", "other"]) db.insertProject({ id, cwd, name: id, goal: "", previewUrl: null, createdAt: 1 });
  let engine = createEngine(db, about, connector, () => {});
  const call = <M extends Method>(method: M, params: Requests[M]["params"]) =>
    engine.handle(method, params) as Promise<Requests[M]["result"]>;

  const waitFor = async (check: () => Promise<boolean>) => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if (await check()) return;
      await setTimeout(25);
    }
    assert.fail("The command did not reach the expected state.");
  };

  try {
    assert.deepEqual(await call("project.scripts", { projectId: "p" }), { runner: "npm", scripts: [], commands: [] });
    const created = await call("project.saveCommand", { projectId: "p", name: "Build", command: "node fixture.cjs build" });
    const updated = await call("project.saveCommand", { projectId: "p", commandId: created.id, name: "Check", command: "node fixture.cjs check" });
    assert.equal(updated.id, created.id);
    await assert.rejects(call("project.saveCommand", { projectId: "other", commandId: created.id, name: "Copy", command: "node fixture.cjs copy" }), /has gone/);
    await assert.rejects(call("process.runCommand", { projectId: "other", commandId: created.id }), /has gone/);

    engine.close();
    db.close();
    db = openDb(dir);
    engine = createEngine(db, about, connector, () => {});
    assert.deepEqual((await call("project.scripts", { projectId: "p" })).commands, [updated]);
    const finished = await call("process.runCommand", { projectId: "p", commandId: created.id });
    await waitFor(async () => (await call("process.list", {})).some((run) => run.id === finished.id && run.state === "exited"));
    assert.equal((await call("process.output", { processId: finished.id })).text.trim(), "check non-node");

    await call("project.saveCommand", { projectId: "p", commandId: created.id, name: "Server", command: "node fixture.cjs wait" });
    const running = await call("process.runCommand", { projectId: "p", commandId: created.id });
    assert.equal((await call("process.runCommand", { projectId: "p", commandId: created.id })).id, running.id);
    await waitFor(async () => (await call("process.output", { processId: running.id })).text.includes("wait non-node"));
    await assert.rejects(call("project.removeCommand", { projectId: "p", commandId: created.id }), /stop this command/i);
    await call("process.stop", { processId: running.id });
    await waitFor(async () => (await call("process.list", {})).some((run) => run.id === running.id && run.state === "stopped"));
    await call("project.removeCommand", { projectId: "p", commandId: created.id });
    assert.deepEqual((await call("project.scripts", { projectId: "p" })).commands, []);
    await assert.rejects(call("process.runCommand", { projectId: "p", commandId: created.id }), /has gone/);
  } finally {
    engine.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("command preview waits for the full local URL across pipe writes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "arcex-preview-"));
  try {
    await writeFile(path.join(dir, "server.cjs"), 'process.stdout.write("http://local"); setTimeout(() => process.stdout.write("host:51"), 30); setTimeout(() => console.log("73/start"), 80);');
    const urls: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const processes = createProcesses({
        emit: (info) => { if (info.state === "exited") resolve(); else if (info.state === "failed") reject(new Error("fixture failed")); },
        onUrl: (_, url) => urls.push(url),
      });
      processes.runCommand("p", dir, { id: "server", name: "server", command: "node server.cjs" });
    });
    assert.deepEqual(urls, ["http://localhost:5173/start"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
