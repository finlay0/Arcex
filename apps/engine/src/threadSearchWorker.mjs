import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
let fromMarkdown; // Global search does not need the Markdown parser.

const db = new DatabaseSync(workerData, { readOnly: true });
db.exec("PRAGMA busy_timeout = 1000");
db.function("search_lower", { deterministic: true }, (value) => typeof value === "string" ? value.toLowerCase() : null);

// Probe each conversation once in recency order, stopping as soon as enough distinct threads match.
const globalSearch = db.prepare(
  "SELECT t.id AS threadId, json_extract(m.json, '$.text') AS text FROM threads t JOIN items m ON m.rowid = (" +
  " SELECT i.rowid FROM items i WHERE i.thread_id = t.id AND json_extract(i.json, '$.kind') IN ('user', 'say')" +
  " AND instr(search_lower(json_extract(i.json, '$.text')), ?) > 0 ORDER BY i.seq DESC LIMIT 1" +
  ") ORDER BY t.updated_at DESC, t.id ASC LIMIT 30"
);
const threadSearch = db.prepare("SELECT json FROM items WHERE thread_id = ? ORDER BY seq ASC");

const MAX_MATCHES = 1000;
const plural = (count, unit) => count + " " + unit + (count === 1 ? "" : "s");
const duration = (seconds) => seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
const endings = { done: "Worked for", stopped: "Stopped after", failed: "Stopped with a problem after", interrupted: "Interrupted after" };
const inline = new Set(["paragraph", "heading", "emphasis", "strong", "link", "linkReference"]);

function markdownText(source) {
  if (!/[\x60*_&<>\[\]\\#~\r\n]|^(?:[-+]|[0-9]+[.)])\s/.test(source)) return source;
  const collect = (node) => {
    if (node.type === "definition" || node.type === "thematicBreak") return "";
    if (node.type === "break") return " ";
    if (node.alt) return node.alt;
    return node.value ?? node.children?.map(collect).join(inline.has(node.type) ? "" : " ") ?? "";
  };
  return collect(fromMarkdown(source));
}

/** Search content that can be read on a historical page, including the direct labels inside a work group. */
function searchableText(item) {
  switch (item.kind) {
    case "user":
    case "say": return markdownText(item.text);
    case "note":
    case "error": return item.text;
    case "wrap": return [item.recap, "Wrap-up by " + item.by].join("\n");
    case "suggest": return item.dismissed ? "Dismissed a suggested side thread: " + item.title : item.title;
    case "ask":
    case "question": return item.answer ? item.title + " · " + item.answer : "";
    case "plan": {
      const completed = item.entries.filter((entry) => entry.status === "completed").length;
      return ["Plan · " + completed + " of " + item.entries.length + " done", ...item.entries.map((entry) => entry.content)].join("\n");
    }
    case "think": return [(item.seconds === null ? "Thinking" : "Thought for " + duration(item.seconds)), markdownText(item.text ?? "")].join("\n");
    case "step": return [
      item.label,
      item.tool === "agent" || item.detail === item.label || item.parent ? "" : item.detail?.slice(0, 160),
    ].join("\n");
    case "end": return item.seconds >= 1 ? endings[item.outcome] + " " + duration(item.seconds) : "";
    case "result": {
      if (!item.changes || !item.snapshots) return "Changed " + plural(item.files.length, "file") + " " + item.files.map((file) => file.split(/[\\/]/).pop()).join(", ");
      const undone = item.undone === true ? item.files : item.undone ?? [];
      const allUndone = item.changes.length > 0 && item.changes.every((change) => undone.includes(change.path));
      return (allUndone ? "Restored " : "Changes in ") + plural(item.changes.length, "file");
    }
    default: return "";
  }
}

function* threadItems(threadId, transient) {
  const liveIds = new Set(transient.map((item) => item.id));
  for (const row of threadSearch.iterate(threadId)) {
    const item = JSON.parse(row.json);
    if (!liveIds.has(item.id)) yield item;
  }
  yield* transient;
}

function findThread(threadId, query, transient) {
  const literal = query.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(literal, "giu");
  const matches = [];
  let total = 0;
  for (const item of threadItems(threadId, transient)) {
    const text = searchableText(item);
    if (!text) continue;
    let count = 0;
    pattern.lastIndex = 0;
    while (pattern.test(text)) {
      if (total === MAX_MATCHES) {
        if (count) matches.push({ itemId: item.id, count });
        return { matches, limited: true };
      }
      count++;
      total++;
    }
    if (count) matches.push({ itemId: item.id, count });
  }
  return { matches, limited: false };
}

parentPort.on("message", async ({ id, threadId, query, transient = [] }) => {
  try {
    if (threadId !== undefined) fromMarkdown ??= (await import("mdast-util-from-markdown")).fromMarkdown;
    const result = threadId === undefined
      ? globalSearch.all(query.toLowerCase()).map(({ threadId, text }) => {
        const at = text.toLowerCase().indexOf(query.toLowerCase());
        const start = Math.max(0, at - 40);
        const end = at + query.length + 60;
        return { threadId, snippet: (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ").trim() + (end < text.length ? "…" : "") };
      })
      : findThread(threadId, query, transient);
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
