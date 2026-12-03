import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";

test("paging a long turn keeps its user message, order and older in-place updates", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "arcex-history-"));
  const db = openDb(dir);
  try {
    db.insertProject({ id: "p", cwd: dir, name: "Fixture", goal: "", previewUrl: null, createdAt: 1 });
    db.insertThread({
      id: "t", projectId: "p", provider: "claude", title: "Fixture", state: "idle", model: null,
      choices: {}, queued: [], sessionId: null, createdAt: 1, updatedAt: 1, archived: false,
      pinned: false, folders: [], worktree: null, carry: null, parentId: null, goal: null,
    });
    const first = { kind: "user" as const, id: "prompt", text: "First message" };
    db.saveItem("t", first);
    for (let i = 0; i < 160; i++) db.saveItem("t", { kind: "say", id: String(i), text: "a".repeat(8_000) });
    let page = db.itemPage("t");
    assert.deepEqual(page.leadingUser, first);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 400 * 1024);
    assert.ok(page.before !== null);
    const original = db.saveItem("t", { kind: "say", id: "1", text: "Updated in place" });
    assert.ok(original < page.before);
    const items = [...page.items];
    while (page.before !== null) {
      page = db.itemPage("t", page.before);
      items.unshift(...page.items);
    }
    assert.equal(page.leadingUser, null);
    assert.deepEqual(items.map(item => item.id), ["prompt", ...Array.from({ length: 160 }, (_, i) => String(i))]);
    assert.deepEqual(items[2], { kind: "say", id: "1", text: "Updated in place" });
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
