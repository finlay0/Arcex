// Searches thread histories on its own thread, with a read-only connection, so long histories never stall the engine.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import type { Item } from "@arcex/contracts";
import { z } from "zod";

/** One search: across all threads when `threadId` is missing, else within that thread (and its unsaved items). */
export type SearchAsk = { id: number; query: string; threadId?: string; transient?: Item[] };
/** The answer, by the same id: one thread's matches, matching threads across the workspace, or what went wrong. */
export type SearchReply = { id: number } & ({ global: ReturnType<typeof findGlobal> } | { thread: ReturnType<typeof findThread> } | { error: string });
type Of<K extends Item["kind"]> = Extract<Item, { kind: K }>;
type MarkdownNode = { type: string; value?: string; alt?: string | null; children?: MarkdownNode[] };

let fromMarkdown: ((source: string) => MarkdownNode) | undefined; // Global search does not need the Markdown parser.

const db = new DatabaseSync(z.string().parse(workerData), { readOnly: true });
db.exec("PRAGMA busy_timeout = 1000");
db.function("search_lower", { deterministic: true }, (value) => (typeof value === "string" ? value.toLowerCase() : null));

// Probe each conversation once in recency order, stopping as soon as enough distinct threads match.
const globalSearch = db.prepare(
  "SELECT t.id AS threadId, json_extract(m.json, '$.text') AS text FROM threads t JOIN items m ON m.rowid = (" +
    " SELECT i.rowid FROM items i WHERE i.thread_id = t.id AND json_extract(i.json, '$.kind') IN ('user', 'say')" +
    " AND instr(search_lower(json_extract(i.json, '$.text')), ?) > 0 ORDER BY i.seq DESC LIMIT 1" +
    ") ORDER BY t.updated_at DESC, t.id ASC LIMIT 30",
);
const threadSearch = db.prepare("SELECT json FROM items WHERE thread_id = ? ORDER BY seq ASC");

const MAX_MATCHES = 1000;
const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;
const duration = (seconds: number) => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`);
const endings = { done: "Worked for", stopped: "Stopped after", failed: "Stopped with a problem after", interrupted: "Interrupted after" };
const inline = new Set(["paragraph", "heading", "emphasis", "strong", "link", "linkReference"]);

function markdownText(source: string): string {
  if (!fromMarkdown || !/[\x60*_&<>[\]\\#~\r\n]|^(?:[-+]|[0-9]+[.)])\s/.test(source)) return source;
  const collect = (node: MarkdownNode): string => {
    if (node.type === "definition" || node.type === "thematicBreak") return "";
    if (node.type === "break") return " ";
    if (node.alt) return node.alt;
    return node.value ?? node.children?.map(collect).join(inline.has(node.type) ? "" : " ") ?? "";
  };
  return collect(fromMarkdown(source));
}

function resultText(item: Of<"result">) {
  if (!item.changes || !item.snapshots) return `Changed ${plural(item.files.length, "file")} ${item.files.map((file) => file.split(/[\\/]/).pop()).join(", ")}`;
  let undone = Array.isArray(item.undone) ? item.undone : [];
  if (item.undone === true) undone = item.files; // older builds marked every file at once
  const allUndone = item.changes.length > 0 && item.changes.every((change) => undone.includes(change.path));
  return `${allUndone ? "Restored" : "Changes in"} ${plural(item.changes.length, "file")}`;
}

const answered = (item: Of<"ask" | "question">) => (item.answer ? `${item.title} · ${item.answer}` : "");
const plan = (item: Of<"plan">) => {
  const completed = item.entries.filter((entry) => entry.status === "completed").length;
  return [`Plan · ${completed} of ${item.entries.length} done`, ...item.entries.map((entry) => entry.content)].join("\n");
};
const stepDetail = (item: Of<"step">) => (item.tool === "agent" || item.detail === item.label || item.parent ? "" : item.detail.slice(0, 160));

/** Search content that can be read on a historical page, including the direct labels inside a work group. */
const describe: { [K in Item["kind"]]: (item: Of<K>) => string } = {
  user: (item) => markdownText(item.text),
  say: (item) => markdownText(item.text),
  note: (item) => item.text,
  error: (item) => item.text,
  wrap: (item) => `${item.recap}\nWrap-up by ${item.by}`,
  suggest: (item) => (item.dismissed ? `Dismissed a suggested side thread: ${item.title}` : item.title),
  ask: answered,
  question: answered,
  plan,
  think: (item) => `${item.seconds === null ? "Thinking" : `Thought for ${duration(item.seconds)}`}\n${markdownText(item.text)}`,
  step: (item) => `${item.label}\n${stepDetail(item)}`,
  end: (item) => (item.seconds >= 1 ? `${endings[item.outcome]} ${duration(item.seconds)}` : ""),
  result: resultText,
};
// Kinds this build doesn't know (from a newer one) have nothing to search.
const searchableText = <K extends Item["kind"]>(kind: K, item: Of<K>) => (Object.hasOwn(describe, kind) ? describe[kind](item) : "");

function* threadItems(threadId: string, transient: Item[]) {
  const liveIds = new Set(transient.map((item) => item.id));
  for (const row of threadSearch.iterate(threadId)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows hold items this engine wrote
    const item = JSON.parse(String(row.json)) as Item;
    if (!liveIds.has(item.id)) yield item;
  }
  yield* transient;
}

function findThread(threadId: string, query: string, transient: Item[]) {
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const matches: { itemId: string; count: number }[] = [];
  let total = 0;
  for (const item of threadItems(threadId, transient)) {
    const text = searchableText(item.kind, item);
    if (!text) continue;
    let count = 0;
    pattern.lastIndex = 0;
    while (pattern.test(text)) {
      if (total === MAX_MATCHES) return { matches: count > 0 ? [...matches, { itemId: item.id, count }] : matches, limited: true };
      count++;
      total++;
    }
    if (count > 0) matches.push({ itemId: item.id, count });
  }
  return { matches, limited: false };
}

function findGlobal(query: string) {
  const lower = query.toLowerCase();
  return globalSearch.all(lower).map((row) => {
    const text = String(row.text);
    const at = text.toLowerCase().indexOf(lower);
    const start = Math.max(0, at - 40);
    const end = at + query.length + 60;
    return { threadId: String(row.threadId), snippet: `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}` };
  });
}

async function answer({ id, threadId, query, transient = [] }: SearchAsk) {
  try {
    if (threadId !== undefined) fromMarkdown ??= (await import("mdast-util-from-markdown")).fromMarkdown as (source: string) => MarkdownNode;
    const reply: SearchReply = threadId === undefined ? { id, global: findGlobal(query) } : { id, thread: findThread(threadId, query, transient) };
    parentPort?.postMessage(reply);
  } catch (error) {
    parentPort?.postMessage({ id, error: error instanceof Error ? error.message : String(error) } satisfies SearchReply);
  }
}

parentPort?.on("message", (ask: SearchAsk) => void answer(ask));
