import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project, Schedule, Settings, Thread } from "@arcex/contracts";
import { createScheduleRunner } from "../src/scheduleHandlers.ts";
import { taskTrigger, agentPlist, taskXml } from "../src/schedules.ts";
import { reviewRevision } from "../src/scheduleReview.ts";
import type { Db } from "../src/db.ts";

test("old and overlapping schedule deliveries cannot launch, including after failed cleanup", async (t) => {
  const project = { id: "project" } as Project;
  let stored: Schedule = {
    id: "one", name: "Test", prompt: "fixture", provider: "agent", projectId: project.id, model: null,
    on: false, createdAt: Date.now(), nextRun: null, lastRun: null, background: "failed", when: { kind: "hourly", every: 1 },
  };
  let calls = 0;
  const launch = { node: "fixture", args: [], cwd: ".", dataDir: "." };
  const runner = createScheduleRunner({
    db: { schedules: () => [stored], saveSchedule: (s: Schedule) => { stored = s; } } as Db,
    settings: () => ({} as Settings), projects: new Map([[project.id, project]]), projectOf: () => project,
    enabledAgent: () => true, canRun: () => true, stillRunning: () => null, emit() {}, launch,
    targetThread() { throw new Error("unexpected"); },
    tasks: { async saveTask() {}, async removeTask() { throw new Error("fixture cleanup"); } },
    async startRun() { calls++; return { id: "test" } as Thread; },
  });
  t.after(runner.stop);
  await assert.rejects(runner.run("one"), /paused/);
  await runner.handlers["schedules.runNow"]({ id: "one" });
  assert.equal(calls, 1);
  const save = (on: boolean) => runner.handlers["schedules.save"]({ schedule: { id: "one", on } });
  await save(true);
  const stale = taskTrigger(stored);
  await save(false);
  assert.match(stored.problem!, /fixture cleanup/);
  await save(true);
  stored.nextRun = Date.now();
  await assert.rejects(runner.run(stale), /out of date/);
  const current = taskTrigger(stored);
  assert.ok(taskXml(stored, launch).includes(current) && agentPlist(stored, launch).includes(current));
  const first = runner.run(current);
  await assert.rejects(runner.run(current), /due/);
  await first;
  runner.pauseProject(project.id);
  assert.equal(stored.on, false);
  assert.equal(stored.nextRun, null);
  await assert.rejects(runner.run(current), /paused/);
  assert.equal(calls, 2);
  runner.finish("test", "failed");
  await runner.handlers["schedules.runNow"]({ id: "one" });
  runner.finish("test", "failed");
  const retry = { id: "one", entryId: stored.history![0]!.id, confirmRepeat: true as const };
  await runner.handlers["schedules.retry"](retry);
  runner.finish("test", "idle");
  assert.equal(stored.lastSuccess?.retryOf, retry.entryId);
  assert.throws(() => runner.handlers["schedules.retry"](retry), /already been retried/);
  assert.equal(calls, 4);
});

test("local review pins both commits and stores only rule matches without patch content", async () => {
  const base = "1".repeat(40);
  const head = "2".repeat(40);
  const commands: string[][] = [];
  const result = await reviewRevision(".", 8, undefined, async (file, args) => {
    assert.equal(file, "gh");
    commands.push(args);
    const out = args[0] === "pr" ? JSON.stringify({ baseRefOid: base, headRefOid: head, state: "OPEN" })
      : "diff --git a/test.js b/test.js\n+++ b/test.js\n@@ -8,1 +8,2 @@\n context\n+test.only('private test content')";
    return { ok: true, out, code: 0, missing: false, err: "" };
  });
  assert.deepEqual(result, { base, head, findings: ["test.js:9 · Focused test may skip the rest of the suite"] });
  assert.equal(commands.length, 2);
  assert.equal(commands[1]![1], `repos/{owner}/{repo}/compare/${base}...${head}`);
});
