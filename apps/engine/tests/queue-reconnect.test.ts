import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { transform } from "esbuild";
import { openDb } from "../src/db.ts";
import { createEngine } from "../src/engine.ts";

test("legacy queues retain identity across restarts and edits leave attachments and drafts untouched", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "arcex-queue-"));
  let db = openDb(dir);
  let engine: ReturnType<typeof createEngine> | undefined;
  try {
    const attachments = Array.from({ length: 6 }, (_, i) => ({ id: String(i), name: "file", size: 1, mime: "text/plain", image: false }));
    db.insertProject({ id: "p", cwd: dir, name: "Fixture", goal: "", previewUrl: null, createdAt: 1 });
    db.insertThread({
      id: "t", projectId: "p", provider: "claude", title: "Fixture", state: "idle", model: null,
      choices: {}, sessionId: null, createdAt: 1, updatedAt: 1, archived: false,
      pinned: false, folders: [], worktree: null, carry: null, parentId: null, goal: null,
      // @ts-expect-error Simulate a database written before IDs existed.
      queued: ["first", { text: "second", attachments }],
    });
    db.close();
    db = openDb(dir);
    const [first, second] = db.threads()[0]!.queued;
    assert.ok(first?.id && second?.id && first.id !== second.id);
    db.close();
    db = openDb(dir);
    engine = createEngine(db, { version: "test", dataDir: dir, projectsDir: dir }, { script: "unused", toolboxFile: "unused" }, () => {});
    const swap = { threadId: "t", firstId: first.id, secondId: second.id };
    await engine.handle("thread.swapQueued", swap);
    assert.deepEqual(db.threads()[0]!.queued, [second, first]);
    await assert.rejects(engine.handle("thread.swapQueued", swap));
    await engine.handle("thread.swapQueued", { threadId: "t", firstId: second.id, secondId: first.id });
    const remove = { threadId: "t", messageId: first.id };
    await engine.handle("thread.unqueue", remove);
    await assert.rejects(engine.handle("thread.unqueue", remove));
    await engine.handle("draft.set", { projectId: "p", threadId: "t", text: "still typing" });
    const edit = { threadId: "t", messageId: second.id, expectedText: "second", text: "updated" };
    await engine.handle("thread.editQueued", edit);
    await assert.rejects(engine.handle("thread.editQueued", { ...edit, text: "stale" }));
    assert.deepEqual(db.threads()[0]!.queued, [{ ...second, text: "updated", attachments }]);
    assert.equal(db.drafts().t, "still typing");
  } finally {
    engine?.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("late workspace supplements preserve live events and cannot cross accounts", async () => {
  const source = await readFile(new URL("../../ide/src/store.ts", import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "ts", format: "cjs", define: { "import.meta.env.DEV": "true" } });
  const requests = new Map<string, number>();
  let socket: Socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data: string) { const { method, id } = JSON.parse(data); requests.set(method, id); }
    onopen!: () => void;
    onmessage!: (message: { data: string }) => void;
  }
  const module = { exports: {} };
  const react = { useSyncExternalStore: (_: unknown, get: () => unknown) => get() };
  new Function("module", "require", "WebSocket", "window", code)(module, () => react, Socket, { addEventListener() {} });
  const { useStore } = module.exports as typeof import("../../ide/src/store.ts");
  const receive = (value: unknown) => socket.onmessage({ data: JSON.stringify(value) });
  const reply = (method: string, result: unknown) => receive({ id: requests.get(method), result });
  socket!.onopen();
  reply("account.status", { account: { id: "owner" } });
  await setImmediate();
  reply("state.get", { settings: {}, threads: [{ id: "t", state: "working" }, { id: "gone" }] });
  await setImmediate();
  receive({ event: "thread", thread: { id: "t", state: "idle" } });
  receive({ event: "gone", kind: "thread", id: "gone" });
  receive({ event: "process", process: { id: "p", state: "exited" } });
  reply("process.list", [{ id: "p", state: "running" }]);
  reply("agents.limits", {});
  await setImmediate();
  assert.deepEqual(useStore().threads, [{ id: "t", state: "idle" }]);
  assert.equal(useStore().processes.p?.state, "exited");
  receive({ event: "accountChanged", account: { id: "second" } });
  reply("state.get", { settings: {}, threads: [] });
  await setImmediate();
  receive({ event: "accountChanged", account: { id: "third" } });
  reply("process.list", [{ id: "private" }]);
  reply("agents.limits", { private: {} });
  await setImmediate();
  assert.deepEqual(useStore().processes, {});
  assert.deepEqual(useStore().limits, {});
});

test("a failed usage refresh invalidates each account until it has a new reading", async () => {
  const source = await readFile(new URL("../../ide/src/usage.ts", import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} };
  const results = ["first", "second"].map((agentId) => ({ agentId, status: "available", checkedAt: 1, resets: { available: 1 } }));
  let offline = false;
  const mocks = {
    call: async () => { if (offline) throw new Error("offline"); return structuredClone(results); },
    useStore: () => ({}), useEffect() {}, useState: () => [0],
  };
  new Function("module", "require", "window", code)(module, () => mocks, { addEventListener() {} });
  const api = module.exports as typeof import("../../ide/src/usage.ts");
  await api.checkUsage();
  const first = api.usePlanUsage().usage![0]!;
  offline = true;
  await api.checkUsage(true);
  assert.equal(api.reserveReset(first), false);
  offline = false;
  results[0]!.checkedAt = 2;
  await api.checkUsage();
  const [fresh, cached] = api.usePlanUsage().usage!;
  assert.equal(cached!.status, "stale");
  assert.equal(api.reserveReset(cached!), false);
  assert.equal(api.reserveReset(fresh!), true);
  assert.equal(api.reserveReset(fresh!), false);
});
