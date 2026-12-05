import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import type { Item, Method, Requests, ThreadState } from "@arcex/contracts";
import type { AgentSession, startSession } from "../src/agents.ts";
import { openDb } from "../src/db.ts";
import { createEngine } from "../src/engine.ts";
import { createPlanUsage } from "../src/planUsage.ts";

test("an explicit handoff keeps the thread, sends bounded context to the chosen account, and survives failure and restart", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "arcex-thread-handoff-"));
  const namedCodex = "account-00000000-0000-0000-0000-000000000001";
  const disabled = "account-00000000-0000-0000-0000-000000000002";
  const request = "Repair the renderer and verify the keyboard shortcut.";
  const remaining = "The renderer is fixed. Verify the keyboard shortcut.";
  const history: Item[] = [
    { id: "original", kind: "user", text: request },
    ...Array.from({ length: 18 }, (_, n): Item => ({ id: "older-" + n, kind: "say", text: "Old reply " + n })),
    { id: "followup", kind: "user", text: "Keep the current shortcut." },
    { id: "latest", kind: "say", text: "Updated the renderer.\nA local file is at C:\\PRIVATE\\file.\nAPI_KEY = fixture-credential.\n{\"OPENAI_API_KEY\":\"fixture-json-credential\"}" },
    { id: "tool", kind: "step", label: "Ran raw-label", detail: "raw-command", output: "raw-output", status: "failed", tool: "execute", files: [] },
    { id: "app-tool", kind: "step", label: "Connector tool", detail: "", status: "done", files: [], app: { connectorId: "fixture", tool: "example", uri: "ui://fixture", result: "raw-connector-result" } },
    { id: "files", kind: "result", files: ["src\\renderer.ts", "../private", "C:\\PRIVATE\\file", "/home/private", "src/.env.local"] },
    { id: "end", kind: "end", seconds: 1, outcome: "failed" },
  ];
  let db = openDb(dir);
  db.saveSettings({ ...db.settings(), wrapUp: false, providerAccounts: [
    { id: namedCodex, provider: "codex", name: "Fixture" },
    { id: disabled, provider: "codex", name: "Disabled", disabled: true },
  ] });
  db.insertProject({ id: "p", name: "Fixture", cwd: dir, goal: "", previewUrl: null, createdAt: 1 });
  db.insertThread({
    id: "t", projectId: "p", provider: "claude", title: "Fix renderer", model: { value: "old-only", name: "Old model" },
    choices: { effort: "old-only" }, sessionId: "old-claude-session", queued: [], state: "idle", archived: false, pinned: true,
    folders: [], worktree: null, carry: "Old unfiltered recap", createdAt: 1, updatedAt: 1,
  });
  db.saveThread({ ...db.threads()[0]!, pinned: true });
  for (const item of history) db.saveItem("t", item);
  const opens: { id: string; resume: string | null; cwd: string }[] = [];
  const prompts: string[][] = [];
  const openFixture: typeof startSession = async (options) => {
    opens.push({ id: options.agentId, resume: options.resumeId, cwd: options.cwd });
    const noOp = async () => {};
    const session: AgentSession = {
      sessionId: "fixture-session-" + opens.length,
      resumed: false, models: null, defaultModel: null, pid: undefined, choices: [], commands: [],
      setModel: async () => { assert.fail("the previous agent's model must not be applied"); },
      setChoice: noOp, noteChoices() {}, commandsReady: noOp, promptCapabilities: {},
      steering: false, folders: true, steer: async () => "later", cancel: noOp, stopTask: async () => false, close() {},
      async prompt(blocks) {
        prompts.push(blocks.flatMap((block) => block.type === "text" ? [block.text] : []));
        if (prompts.length === 1) throw new Error("fixture service unavailable");
        options.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Keyboard shortcut checked." } });
        return { stopReason: "end_turn" };
      },
    };
    return session;
  };
  const create = () => createEngine(db, { version: "fixture", dataDir: dir, projectsDir: dir }, { script: "", toolboxFile: "" }, () => {}, undefined, {
    startSession: openFixture,
    planUsage: {
      ...createPlanUsage(dir),
      read: async (agentId) => ({ agentId, accountId: null, status: "unsupported", windows: [], checkedAt: 0 }),
    },
  });
  let engine = create();
  const call = <M extends Method>(method: M, params: Requests[M]["params"]) =>
    engine.handle(method, params) as Promise<Requests[M]["result"]>;
  const current = async () => (await call("state.get", {})).threads[0]!;
  const waitFor = async (state: ThreadState) => {
    for (let i = 0; i < 200; i++) {
      const thread = await current();
      if (thread.state === state) return thread;
      await setTimeout(20);
    }
    assert.fail("thread did not reach " + state);
  };
  const start = { threadId: "t", source: "claude", target: namedCodex, text: remaining };
  try {
    await assert.rejects(call("thread.continue", { ...start, target: disabled }), /enabled/);
    await assert.rejects(call("thread.continue", { ...start, source: "codex" }), /agent changed/);
    await assert.rejects(call("thread.continue", { ...start, text: "" }), /message/);
    assert.deepEqual(opens, []);
    assert.deepEqual(db.items("t"), history);
    await call("thread.continue", start);
    const failed = await waitFor("failed");
    assert.equal(failed.provider, namedCodex);
    assert.equal(failed.id, "t");
    assert.equal(failed.title, "Fix renderer");
    assert.equal(failed.pinned, true);
    assert.equal(failed.model, null);
    assert.deepEqual(failed.choices, {});
    assert.equal(failed.pendingHandoff, true);
    assert.equal("handoffContext" in failed, false);
    assert.deepEqual(opens, [{ id: namedCodex, resume: null, cwd: dir }]);
    const archive = prompts[0]![0]!;
    assert.ok(archive.length < 10_000);
    assert.equal(prompts[0]![1], remaining);
    for (const included of [request, "Keep the current shortcut.", "Updated the renderer.", "src/renderer.ts", "execute: failed"]) assert.ok(archive.includes(included), included);
    assert.doesNotMatch(archive, /Old reply 0"|PRIVATE|\/home\/private|\.env\.local|fixture-(?:json-)?credential|raw-|Old unfiltered recap/);
    assert.deepEqual(db.items("t").slice(0, history.length), history);
    assert.match(JSON.stringify(db.items("t")[history.length]), /Continued with Codex · Fixture from Claude/);
    assert.equal(db.threads()[0]?.sessionId, null);

    engine.close();
    // Simulate an interrupted first handoff turn at the point where the target session had opened.
    db.saveThread({ ...db.threads()[0]!, state: "working", sessionId: "interrupted-target-session" });
    db.close();
    db = openDb(dir);
    assert.deepEqual(db.resumable, []);
    engine = create();
    assert.equal((await current()).state, "interrupted");
    await assert.rejects(call("thread.prompt", { threadId: "t", text: remaining, expectedProvider: "claude" }), /agent changed/);
    assert.equal(opens.length, 1);
    await call("thread.prompt", { threadId: "t", text: remaining, expectedProvider: namedCodex });
    assert.equal((await waitFor("idle")).pendingHandoff, undefined);
    assert.deepEqual(opens[1], { id: namedCodex, resume: null, cwd: dir });
    assert.deepEqual(prompts[1], prompts[0]);
    await call("thread.prompt", { threadId: "t", text: "What did you find?", expectedProvider: namedCodex });
    await waitFor("idle");
    assert.deepEqual(prompts[2], ["What did you find?"]);
    assert.equal(opens.length, 2);
    await call("thread.continue", { ...start, source: namedCodex, target: "claude" });
    assert.equal((await waitFor("idle")).provider, "claude");
    assert.deepEqual(opens[2], { id: "claude", resume: null, cwd: dir });
    assert.match(prompts[3]![0]!, /Keyboard shortcut checked/);
  } finally {
    engine.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
