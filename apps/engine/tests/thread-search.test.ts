import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { createThreadSearch } from "../src/threadSearch.ts";

test("large transcript search caps distinct threads and leaves the RPC event loop available", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "arcex-search-"));
  const db = openDb(dir);
  const search = createThreadSearch(dir);
  try {
    db.insertProject({ id: "p", cwd: dir, name: "Fixture", goal: "", previewUrl: null, createdAt: 1 });
    const fixture = new DatabaseSync(path.join(dir, "arcex.db"));
    try {
      fixture.exec("BEGIN");
      const addThread = fixture.prepare("INSERT INTO threads (id, project_id, provider, title, created_at, updated_at) VALUES (?, 'p', 'claude', 'Fixture', 1, ?)");
      const addItem = fixture.prepare("INSERT INTO items (thread_id, id, seq, json) VALUES (?, ?, ?, ?)");
      const transcript = "x".repeat(1920);
      for (let i = 0; i < 100; i++) {
        const threadId = String(i);
        addThread.run(threadId, i);
        for (let seq = 1; seq <= 500; seq++) {
          const id = String(seq);
          const text = (seq === 1 ? "Older hit; " : "") + "shared hit; " + transcript;
          addItem.run(threadId, id, seq, JSON.stringify({ kind: seq === 1 ? "user" : "say", id, text }));
        }
      }
      fixture.exec("COMMIT");
    } finally { fixture.close(); }
    db.saveItem("50", { id: "special", kind: "say", text: "Discount 50%_ now. Ä ä" });
    db.saveItem("51", { id: "folded", kind: "think", text: "Discount 50%_ now.", seconds: 1 });

    const started = performance.now();
    const broad = await search.global("SHARED HIT");
    const commonMs = performance.now() - started;
    assert.deepEqual(broad.map((item) => item.threadId), Array.from({ length: 30 }, (_, i) => String(99 - i)));
    assert.match(broad[0]!.snippet, /shared hit/);

    assert.deepEqual((await search.global("50%_")).map((item) => item.threadId), ["50"]);
    assert.deepEqual((await search.global("ä")).map((item) => item.threadId), ["50"]);
    const rareAt = performance.now();
    const rareSearch = search.global("this query is absent");
    const pageAt = performance.now();
    const firstResponse = await Promise.race([
      rareSearch.then(() => "search"),
      new Promise<"timeline">((resolve) => setImmediate(() => {
        assert.equal(db.itemPage("50").items.at(-1)?.id, "special");
        resolve("timeline");
      })),
    ]);
    const pageMs = performance.now() - pageAt;
    assert.equal(firstResponse, "timeline");
    assert.deepEqual(await rareSearch, []);
    const rareMs = performance.now() - rareAt;

    const findAt = performance.now();
    const hits = await search.find("50", "shared hit");
    const historical = db.pageAtItem("50", hits.matches[31]!.itemId);
    const findMs = performance.now() - findAt;
    assert.equal(hits.matches.length, 500);
    assert.equal(hits.limited, false);
    assert.equal(historical.items.at(-1)?.id, "32");
    assert.ok(historical.items.length <= 64);
    assert.deepEqual(await search.find("50", "ä"), { matches: [{ itemId: "special", count: 2 }], limited: false });
    assert.deepEqual(await search.find("51", "50%_"), { matches: [{ itemId: "folded", count: 1 }], limited: false });
    db.saveItem("50", { id: "markup", kind: "say", text: "Fix **shared** formatting." });
    assert.deepEqual((await search.find("50", "shared formatting")).matches, [{ itemId: "markup", count: 1 }]);
    assert.throws(() => db.pageAtItem("51", "special"), /message has gone/i);
    db.saveItem("50", { id: "repeated", kind: "say", text: "§".repeat(1200) });
    assert.deepEqual(await search.find("50", "§"), { matches: [{ itemId: "repeated", count: 1000 }], limited: true });

    t.diagnostic("50,000 messages: common global " + commonMs.toFixed(1) + " ms; no-match global " + rareMs.toFixed(1) + " ms; concurrent timeline " + pageMs.toFixed(1) + " ms; 500 thread matches and one page " + findMs.toFixed(1) + " ms");
  } finally {
    await search.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
