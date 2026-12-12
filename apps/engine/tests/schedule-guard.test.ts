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
  assert.equal(runner.busy(), true);
  await assert.rejects(runner.run(current), /due/);
  await first;
  assert.equal(runner.busy(), false);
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

test("pausing during agent setup blocks the scheduled prompt and preserves a failed attempt", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { openDb } = await import("../src/db.ts");
  const { createEngine } = await import("../src/engine.ts");
  const { createPlanUsage } = await import("../src/planUsage.ts");
  const dir = await mkdtemp(join(tmpdir(), "arcex-schedule-"));
  const db = openDb(dir);
  db.insertProject({ id: "p", name: "Fixture", cwd: dir, goal: "", previewUrl: null, createdAt: 1 });
  db.insertThread({
    id: "t", projectId: "p", provider: "claude", title: "Fixture", state: "idle", model: null,
    choices: {}, queued: [], sessionId: null, createdAt: 1, updatedAt: 1, archived: false,
    pinned: false, folders: [], worktree: null, carry: null,
  });
  db.saveItem("t", { id: "result", kind: "result", files: ["fixture.ts"] });
  assert.deepEqual(db.recentResultFiles("t"), ["fixture.ts"]);
  db.saveSchedule({
    id: "one", name: "Test", prompt: "Fixture", provider: "claude", projectId: "p", model: null, threadId: "t", copyPath: null,
    on: true, createdAt: 1, nextRun: 2, lastRun: null, background: "task", when: { kind: "hourly", every: 1 },
  });
  let prompts = 0;
  const opening = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const engine = createEngine(db, { version: "fixture", dataDir: dir, projectsDir: dir }, { script: "", toolboxFile: "" }, (event) => {
    if (event.event === "schedules" && event.schedules[0]?.history?.[0]?.state === "failed") finished.resolve();
  }, undefined, {
    async startSession() {
      opening.resolve();
      await paused.promise;
      const noOp = async () => {};
      return {
        sessionId: "fixture", resumed: false, models: null, defaultModel: null, pid: undefined, choices: [], commands: [],
        setModel: noOp, setChoice: noOp, noteChoices() {}, commandsReady: noOp, promptCapabilities: {},
        steering: false, folders: true, steer: async () => "later", cancel: noOp, stopTask: async () => false, close() {},
        async prompt() { prompts++; throw new Error("unexpected prompt"); },
      };
    },
    planUsage: { ...createPlanUsage(dir), read: async (agentId) => ({ agentId, accountId: null, status: "unsupported", windows: [], checkedAt: 0 }) },
  });
  t.after(async () => {
    paused.resolve();
    engine.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal((await engine.runSchedule("one"))?.id, "t");
  await opening.promise;
  await engine.handle("schedules.save", { schedule: { id: "one", on: false } });
  paused.resolve();
  await finished.promise;
  assert.equal(prompts, 0);
  assert.equal(db.schedules()[0]!.on, false);
});

test("restart leaves interrupted scheduled work for explicit retry, even after pause or removal", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { openDb } = await import("../src/db.ts");
  const dir = await mkdtemp(join(tmpdir(), "arcex-schedule-restart-"));
  let db = openDb(dir);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const project: Project = { id: "p", name: "Fixture", cwd: dir, goal: "", previewUrl: null, createdAt: 1 };
  db.insertProject(project);
  for (const id of ["manual", "prior", "latest", "removed"]) {
    db.insertThread({
      id, projectId: "p", provider: "claude", title: id, state: id === "removed" ? "starting" : "working", model: null,
      choices: {}, queued: [], sessionId: null, createdAt: 1, updatedAt: Date.now(), archived: false,
      pinned: false, folders: [], worktree: null, carry: null,
    });
  }
  db.scheduledTurn("removed", true);
  db.saveSchedule({
    id: "one", name: "Test", prompt: "Fixture", provider: "claude", projectId: "p", model: null,
    on: false, createdAt: 1, nextRun: null, lastRun: { at: 10, threadId: "latest" }, background: "failed",
    when: { kind: "hourly", every: 1 },
    history: ["latest", "prior"].map((id) => ({ id, at: 10, state: "running", threadId: id, manual: false })),
  });
  db.close();
  db = openDb(dir);
  const runner = createScheduleRunner({
    db, settings: db.settings, projects: new Map([[project.id, project]]), projectOf: () => project, launch: undefined,
    enabledAgent: () => true, canRun: () => true, stillRunning: () => null, emit() {},
    targetThread() { throw new Error("unexpected"); }, async startRun() { throw new Error("unexpected"); },
  });
  t.after(runner.stop);
  assert.deepEqual(db.resumable, ["manual"]);
  assert.deepEqual(db.schedules()[0]?.history?.map((entry) => entry.state), ["interrupted", "interrupted"]);
  assert.ok(db.threads().every((thread) => thread.state === "interrupted"));
  await assert.rejects(runner.run("one"), /paused/);
});

test("a scheduled sequence reuses its copy, retries only the failed step and respects pauses and overrides", async (t) => {
  const project = { id: "p" } as Project;
  const thread = { id: "original", projectId: "p", provider: "agent", model: null, copy: { path: "copy" }, queued: [] } as unknown as Thread;
  const sent: string[] = [];
  let stored: Schedule | undefined;
  let account = "owner";
  const open = () => createScheduleRunner({
    db: { schedules: () => stored ? [structuredClone(stored)] : [], saveSchedule(s: Schedule) { stored = structuredClone(s); } } as Db,
    settings: () => ({ defaultProvider: "agent", defaultModel: null }) as Settings,
    projects: new Map([["p", project]]), projectOf: () => project, accountId: () => account,
    enabledAgent: () => true, canRun: () => true, stillRunning: () => null, emit() {}, launch: undefined,
    targetThread: () => thread,
    async startRun(schedule, _manual, check, bind) {
      if (schedule.prompt !== "first") {
        assert.equal(schedule.threadId, thread.id);
        assert.equal(schedule.copyPath, "copy");
        assert.equal(schedule.separate, false);
      }
      check();
      bind(thread);
      sent.push(schedule.prompt);
      return thread;
    },
  });
  let runner = open();
  t.after(() => runner.stop());
  const [schedule] = await runner.handlers["schedules.save"]({ schedule: {
    projectId: "p", name: "Fixture", prompt: "first", followUps: ["second", "third"], when: { kind: "hourly", every: 1 },
  } });
  const id = schedule!.id;
  const run = () => runner.handlers["schedules.runNow"]({ id });
  const latest = () => stored!.history![0]!;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  await run();
  assert.equal(runner.finish("original", "idle"), true);
  await settle();
  runner.finish("original", "failed");
  assert.deepEqual(latest().steps, ["completed", "failed", "pending"]);
  const failed = latest().id;
  thread.queued.push({ id: "q", text: "user message", attachments: [] });
  assert.throws(() => runner.handlers["schedules.retry"]({ id, entryId: failed, confirmRepeat: true }), /waiting work/);
  thread.queued = [];
  await runner.handlers["schedules.retry"]({ id, entryId: failed, confirmRepeat: true });
  runner.finish("original", "idle");
  await settle();
  assert.deepEqual(sent, ["first", "second", "second", "third"]);
  runner.stop();
  runner = open();
  assert.deepEqual(latest().steps, ["completed", "completed", "interrupted"]);
  assert.equal(sent.length, 4);
  await runner.handlers["schedules.retry"]({ id, entryId: latest().id, confirmRepeat: true });
  runner.finish("original", "idle");
  assert.deepEqual(latest().steps, ["completed", "completed", "completed"]);
  assert.equal(sent.at(-1), "third");

  await run();
  runner.override("original");
  assert.equal(runner.finish("original", "idle"), false);
  assert.equal(latest().state, "stopped");
  await run();
  account = "changed";
  assert.equal(runner.finish("original", "idle"), false);
  account = "owner";
  await run();
  await runner.handlers["schedules.save"]({ schedule: { id, on: false } });
  assert.equal(runner.finish("original", "idle"), false);
  assert.throws(run, /Confirm/);
  await runner.handlers["schedules.runNow"]({ id, confirmedRevision: stored!.revision });
  assert.equal(runner.finish("original", "idle", false), false);
  assert.deepEqual(sent.slice(5), ["first", "first", "first", "first"]);
});
