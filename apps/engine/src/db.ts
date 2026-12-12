import { attachmentIds } from "./backupRefs.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Copy } from "./worktrees.ts";
import path from "node:path";
import type { ManagedPlugin } from "./plugins.ts";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { Item, Project, ProjectCommand, QueuedMessage, Settings, Thread, ThreadState, Schedule, TimelinePage } from "@arcex/contracts";

/** `carry`: a recap for the agent's next fresh session (after a rewind or leaving a separate copy), kept until sent. */
/** `named`: the user renamed the thread, so its agent no longer titles it. */
export type ThreadRow = Thread & { sessionId: string | null; worktree: Copy | null; carry: string | null; named?: boolean; handoffContext?: string | null };

type Row = Record<string, SQLOutputValue>;
const asText = (value: SQLOutputValue | undefined) => (typeof value === "string" ? value : "");
const asTextOrNull = (value: SQLOutputValue | undefined) => (typeof value === "string" ? value : null);
/** JSON this engine wrote from the same types. The one unchecked read in this file; a row without it is damaged. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- T names what the caller stored
function parsed<T>(value: SQLOutputValue | undefined): T {
  if (typeof value !== "string") throw new Error("A saved record is damaged.");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by this engine from the same types
  return JSON.parse(value) as T;
}
/** An optional JSON column: empty or NULL reads as the fallback. */
const stored = <T>(value: SQLOutputValue | undefined, fallback: T): T => (typeof value === "string" && value !== "" ? parsed<T>(value) : fallback);
const THREAD_STATES: ThreadState[] = ["idle", "starting", "working", "needs_you", "stopping", "stopped", "interrupted", "failed"];

const project = (row: Row): Project => ({
  id: asText(row.id),
  name: asText(row.name),
  goal: asText(row.goal),
  cwd: asText(row.cwd),
  previewUrl: asTextOrNull(row.preview_url),
  createdAt: Number(row.created_at),
});
const thread = (row: Row): ThreadRow => ({
  id: asText(row.id),
  projectId: asText(row.project_id),
  provider: asText(row.provider),
  model: stored<Thread["model"]>(row.model, null),
  queued: stored<QueuedMessage[]>(row.queued, []),
  choices: stored<Thread["choices"]>(row.choices, {}),
  title: asText(row.title),
  state: THREAD_STATES.find((state) => state === row.state) ?? "idle",
  archived: row.archived === 1,
  deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
  pinned: row.pinned === 1,
  folders: stored<string[]>(row.folders, []),
  worktree: stored<Copy | null>(row.copy, null),
  carry: asTextOrNull(row.carry),
  handoffContext: asTextOrNull(row.handoff_context),
  parentId: asTextOrNull(row.parent),
  named: row.named === 1,
  goal: stored<Thread["goal"]>(row.goal, null),
  sessionId: asTextOrNull(row.session_id),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export const DEFAULT_SETTINGS: Settings = { name: "", theme: "dark", defaultProvider: "claude", sendWith: "enter", defaultModel: null, agents: [], showDetails: true, notify: true, research: false, terminal: false, connectors: [], wrapUp: true, keepAwake: true, background: false, goals: true, goalTurns: 10, zoom: 100, textSize: "default", codeFont: "", welcomed: false, resume: true, updateTrack: "stable" };

/** Bind this data folder to its first verified identity before opening the workspace database. */
export function claimWorkspace(dataDir: string, digest: string) {
  const owner = new DatabaseSync(path.join(dataDir, "workspace-owner.db"));
  try {
    owner.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK (id = 1), digest TEXT NOT NULL);
    `);
    owner.prepare("INSERT OR IGNORE INTO owner VALUES (1, ?)").run(digest);
    return owner.prepare("SELECT digest FROM owner WHERE id = 1").get()?.digest === digest;
  } finally {
    owner.close();
  }
}

export function openDb(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "arcex.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, cwd TEXT NOT NULL,
      preview_url TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), provider TEXT NOT NULL,
      title TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS threads_by_recency ON threads(updated_at DESC, id ASC);
    CREATE TABLE IF NOT EXISTS items (
      thread_id TEXT NOT NULL REFERENCES threads(id), id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    );
    CREATE INDEX IF NOT EXISTS items_by_thread ON items (thread_id, seq);
    CREATE INDEX IF NOT EXISTS threads_by_recency ON threads (updated_at DESC, id ASC);
    CREATE TABLE IF NOT EXISTS project_commands (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, id TEXT NOT NULL,
      name TEXT NOT NULL, command TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS managed_plugins (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS usage (
      at INTEGER NOT NULL, provider TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT NOT NULL,
      seconds INTEGER NOT NULL, input INTEGER, output INTEGER, total INTEGER
    );
    CREATE INDEX IF NOT EXISTS usage_by_time ON usage (at);
    CREATE TABLE IF NOT EXISTS drafts (
      project_id TEXT NOT NULL REFERENCES projects(id), thread_id TEXT NOT NULL, text TEXT NOT NULL,
      PRIMARY KEY (project_id, thread_id)
    );
  `);
  // Added after the first build. Older databases get the column here.
  const columns = db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name);
  if (!columns.includes("scheduled_turn")) db.exec("ALTER TABLE threads ADD COLUMN scheduled_turn INTEGER NOT NULL DEFAULT 0");
  if (!columns.includes("deleted_at")) db.exec("ALTER TABLE threads ADD COLUMN deleted_at INTEGER");
  if (!columns.includes("archived")) db.exec("ALTER TABLE threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  if (!columns.includes("model")) db.exec("ALTER TABLE threads ADD COLUMN model TEXT");
  if (!columns.includes("queued")) db.exec("ALTER TABLE threads ADD COLUMN queued TEXT");
  if (!columns.includes("choices")) db.exec("ALTER TABLE threads ADD COLUMN choices TEXT");
  if (!columns.includes("pinned")) db.exec("ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  if (!columns.includes("folders")) db.exec("ALTER TABLE threads ADD COLUMN folders TEXT");
  if (!columns.includes("copy")) db.exec("ALTER TABLE threads ADD COLUMN copy TEXT");
  if (!columns.includes("carry")) db.exec("ALTER TABLE threads ADD COLUMN carry TEXT");
  if (!columns.includes("parent")) db.exec("ALTER TABLE threads ADD COLUMN parent TEXT");
  if (!columns.includes("named")) db.exec("ALTER TABLE threads ADD COLUMN named INTEGER NOT NULL DEFAULT 0");
  if (!columns.includes("goal")) db.exec("ALTER TABLE threads ADD COLUMN goal TEXT");
  if (!columns.includes("state")) db.exec("ALTER TABLE threads ADD COLUMN state TEXT NOT NULL DEFAULT 'idle'");
  if (!columns.includes("handoff_context")) db.exec("ALTER TABLE threads ADD COLUMN handoff_context TEXT");
  // Threads that were mid-turn when the engine stopped (a crash, or Arcex closed), from the last day. The engine can pick
  // them up again (C23). One waiting on the user's answer, or being stopped, is left for the user.
  // Upgrade both old text-only and attachment queues once, before any client can see them.
  for (const row of db.prepare("SELECT id, queued FROM threads WHERE queued IS NOT NULL AND queued != '[]'").all()) {
    const entries = stored<(string | QueuedMessage)[]>(row.queued, []);
    if (entries.every((entry) => typeof entry !== "string" && entry.id)) continue;
    const upgraded = entries.map((entry) => typeof entry === "string"
      ? { id: randomUUID(), text: entry, attachments: [] }
      : { ...entry, id: entry.id || randomUUID() });
    db.prepare("UPDATE threads SET queued = ? WHERE id = ?").run(JSON.stringify(upgraded), asText(row.id));
  }

  // Capture all in-flight ids before the runner marks its history interrupted.
  // Old builds recorded only lastRun, or a running entry before it had a thread id.
  const scheduled = new Set<string>();
  for (const row of db.prepare("SELECT json FROM schedules").all()) {
    const schedule = parsed<Schedule>(row.json);
    if (!schedule.history?.length && schedule.lastRun?.threadId) scheduled.add(schedule.lastRun.threadId);
    for (const entry of schedule.history ?? []) {
      if (entry.state !== "running") continue;
      const id = entry.threadId ?? schedule.threadId ?? schedule.lastRun?.threadId;
      if (id) scheduled.add(id);
    }
  }
  const resumable = db.prepare("SELECT id FROM threads WHERE state IN ('starting', 'working') AND archived = 0 AND handoff_context IS NULL AND scheduled_turn = 0 AND updated_at > ?")
    .all(Date.now() - 24 * 3600_000).map((row) => asText(row.id)).filter((id) => !scheduled.has(id));
  db.exec("UPDATE threads SET state = 'interrupted' WHERE state IN ('starting', 'working', 'needs_you', 'stopping')");
  db.exec("UPDATE threads SET scheduled_turn = 0 WHERE scheduled_turn = 1");

  const nextSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM items WHERE thread_id = ?");
  const upsertItem = db.prepare(
    "INSERT INTO items (thread_id, id, seq, json) VALUES (?, ?, ?, ?) ON CONFLICT (thread_id, id) DO UPDATE SET json = excluded.json RETURNING seq",
  );

  const recentItems = db.prepare("SELECT seq, json FROM items WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
  const previousUser = db.prepare(
    "SELECT json FROM items WHERE thread_id = ? AND seq < ? AND json_extract(json, '$.kind') = 'user' ORDER BY seq DESC LIMIT 1",
  );
  const endOfTimeline = Number.MAX_SAFE_INTEGER;
  const PAGE_ITEMS = 64;
  const PAGE_BYTES = 384 * 1024;

  return {
    resumable,
    // Keep this mark independent of the schedule definition, which may be removed mid-turn.
    scheduledTurn(threadId: string, active: boolean) {
      if (active) {
        const index = resumable.indexOf(threadId);
        if (index >= 0) resumable.splice(index, 1);
      }
      db.prepare("UPDATE threads SET scheduled_turn = ? WHERE id = ?").run(active ? 1 : 0, threadId);
    },
    close: () => db.close(),
    drafts: () => Object.fromEntries(db.prepare("SELECT * FROM drafts").all().map((row) => [asText(row.thread_id) || asText(row.project_id), asText(row.text)])),
    saveDraft(projectId: string, threadId: string, text: string) {
      if (text) db.prepare("INSERT INTO drafts VALUES (?, ?, ?) ON CONFLICT(project_id, thread_id) DO UPDATE SET text = excluded.text").run(projectId, threadId, text);
      else db.prepare("DELETE FROM drafts WHERE project_id = ? AND thread_id = ?").run(projectId, threadId);
    },
    clearSentDraft(projectId: string, threadId: string, sent: string) {
      db.prepare("DELETE FROM drafts WHERE project_id = ? AND thread_id = ? AND text = ?").run(projectId, threadId, sent);
    },
    settings(): Settings {
      const row = db.prepare("SELECT json FROM settings WHERE id = 1").get();
      return { ...DEFAULT_SETTINGS, ...stored<Partial<Settings>>(row?.json, {}) };
    },
    schedules(): Schedule[] {
      return db.prepare("SELECT json FROM schedules").all().map((row) => parsed<Schedule>(row.json));
    },
    managedPlugins(): ManagedPlugin[] {
      return db.prepare("SELECT json FROM managed_plugins ORDER BY rowid").all().map((row) => parsed<ManagedPlugin>(row.json));
    },
    saveManagedPlugin(plugin: ManagedPlugin) {
      db.prepare("INSERT INTO managed_plugins (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json").run(plugin.id, JSON.stringify(plugin));
    },
    removeManagedPlugin(id: string) {
      db.prepare("DELETE FROM managed_plugins WHERE id = ?").run(id);
    },
    saveSchedule(schedule: Schedule) {
      db.prepare("INSERT INTO schedules (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json").run(schedule.id, JSON.stringify(schedule));
    },
    removeSchedule(id: string) {
      db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    },
    saveSettings(settings: Settings) {
      db.prepare("INSERT INTO settings (id, json) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json").run(JSON.stringify(settings));
    },
    projects: () => db.prepare("SELECT * FROM projects ORDER BY created_at DESC").all().map(project),
    projectCommands(projectId: string): ProjectCommand[] {
      return db.prepare("SELECT id, name, command FROM project_commands WHERE project_id = ? ORDER BY created_at, id").all(projectId)
        .map((row) => ({ id: String(row.id), name: String(row.name), command: String(row.command) }));
    },
    insertProjectCommand(projectId: string, command: ProjectCommand) {
      db.prepare("INSERT INTO project_commands VALUES (?, ?, ?, ?, ?)").run(projectId, command.id, command.name, command.command, Date.now());
    },
    updateProjectCommand(projectId: string, command: ProjectCommand) {
      const result = db.prepare("UPDATE project_commands SET name = ?, command = ? WHERE project_id = ? AND id = ?")
        .run(command.name, command.command, projectId, command.id);
      if (Number(result.changes) === 0) throw new Error("That command has gone.");
    },
    removeProjectCommand(projectId: string, commandId: string) {
      db.prepare("DELETE FROM project_commands WHERE project_id = ? AND id = ?").run(projectId, commandId);
    },
    insertProject(p: Project) {
      db.prepare("INSERT INTO projects (id, name, goal, cwd, preview_url, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        p.id, p.name, p.goal, p.cwd, p.previewUrl, p.createdAt,
      );
    },
    saveProject(p: Project) {
      db.prepare("UPDATE projects SET name = ?, goal = ?, preview_url = ? WHERE id = ?").run(p.name, p.goal, p.previewUrl, p.id);
    },
    removeProject(id: string) {
      db.prepare("DELETE FROM drafts WHERE project_id = ?").run(id);
      db.prepare("DELETE FROM items WHERE thread_id IN (SELECT id FROM threads WHERE project_id = ?)").run(id);
      db.prepare("DELETE FROM threads WHERE project_id = ?").run(id);
      db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    },
    threads: () => db.prepare("SELECT * FROM threads ORDER BY created_at").all().map(thread),
    insertThread(t: ThreadRow) {
      db.prepare(
        "INSERT INTO threads (id, project_id, provider, model, choices, queued, title, session_id, created_at, updated_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(t.id, t.projectId, t.provider, t.model ? JSON.stringify(t.model) : null, JSON.stringify(t.choices), JSON.stringify(t.queued), t.title, t.sessionId, t.createdAt, t.updatedAt, t.state);
    },
    saveThread(t: ThreadRow) {
      db.prepare("UPDATE threads SET title = ?, archived = ?, pinned = ?, folders = ?, copy = ?, carry = ?, parent = ?, named = ?, goal = ?, model = ?, choices = ?, queued = ?, session_id = ?, updated_at = ?, state = ?, provider = ?, handoff_context = ?, deleted_at = ? WHERE id = ?").run(
        t.title, t.archived ? 1 : 0, t.pinned ? 1 : 0, t.folders.length > 0 ? JSON.stringify(t.folders) : null, t.worktree ? JSON.stringify(t.worktree) : null, t.carry, t.parentId ?? null, t.named ? 1 : 0, t.goal ? JSON.stringify(t.goal) : null, t.model ? JSON.stringify(t.model) : null, JSON.stringify(t.choices), JSON.stringify(t.queued), t.sessionId, t.updatedAt, t.state, t.provider, t.handoffContext ?? null, t.deletedAt ?? null, t.id,
      );
    },
    startHandoff(t: ThreadRow, { note, user, draft }: { note: Item; user: Item; draft: string }) {
      db.exec("BEGIN IMMEDIATE");
      try {
        this.saveThread(t);
        const noteSeq = this.saveItem(t.id, note);
        const userSeq = this.saveItem(t.id, user);
        this.clearSentDraft(t.projectId, t.id, draft);
        db.exec("COMMIT");
        return { noteSeq, userSeq };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    handoffHistory(threadId: string) {
      const first = db.prepare("SELECT id, substr(json_extract(json, '$.text'), 1, 8000) AS text FROM items WHERE thread_id = ? AND json_extract(json, '$.kind') = 'user' ORDER BY seq LIMIT 1").get(threadId);
      const messages = db.prepare(`SELECT id, json_extract(json, '$.kind') AS kind, substr(json_extract(json, '$.text'), 1, 8000) AS text
        FROM items WHERE thread_id = ? AND json_extract(json, '$.kind') IN ('user', 'say') ORDER BY seq DESC LIMIT 8`).all(threadId).toReversed();
      const activity = db.prepare(`SELECT json_extract(json, '$.kind') AS kind, json_extract(json, '$.tool') AS tool,
          json_extract(json, '$.status') AS status, json_extract(json, '$.outcome') AS outcome, json_extract(json, '$.files') AS files
        FROM items WHERE thread_id = ? AND json_extract(json, '$.kind') IN ('result', 'step', 'end') ORDER BY seq DESC LIMIT 30`).all(threadId);
      return { first, messages, activity };
    },
    removeThread(id: string) {
      db.prepare("DELETE FROM drafts WHERE thread_id = ?").run(id);
      db.prepare("DELETE FROM items WHERE thread_id = ?").run(id);
      db.prepare("DELETE FROM threads WHERE id = ?").run(id);
    },
    items: (threadId: string) =>
      db.prepare("SELECT json FROM items WHERE thread_id = ? ORDER BY seq").all(threadId)
        .map((row) => parsed<Item>(row.json)),
    itemPage(threadId: string, before = endOfTimeline): TimelinePage {
      const items: Item[] = [];
      let oldest = before;
      let bytes = 0;
      let more = false;
      for (const row of recentItems.iterate(threadId, before, PAGE_ITEMS + 1)) {
        const json = asText(row.json);
        bytes += Buffer.byteLength(json);
        // A single large entry remains readable and still advances the cursor.
        if (items.length > 0 && (items.length >= PAGE_ITEMS || bytes > PAGE_BYTES)) {
          more = true;
          break;
        }
        items.push(parsed<Item>(json));
        oldest = Number(row.seq);
      }
      items.reverse();
      const head = more && items[0]?.kind !== "user" ? previousUser.get(threadId, oldest) : undefined;
      const leadingUser = stored<TimelinePage["leadingUser"]>(head?.json, null);
      return { items, before: more ? oldest : null, leadingUser };
    },
    /** A small projection for the sidebar, without parsing a thread's history. */
    failureReason(threadId: string) {
      const row = db.prepare(
        `SELECT substr(json_extract(json, '$.text'), 1, 160) AS text
         FROM (SELECT seq, json FROM items WHERE thread_id = ? ORDER BY seq DESC LIMIT 64)
         WHERE json_extract(json, '$.kind') = 'error' ORDER BY seq DESC LIMIT 1`,
      ).get(threadId);
      return typeof row?.text === "string" ? row.text : undefined;
    },
    recentResultFiles(threadId: string) {
      return db.prepare(`SELECT substr(value, 1, 240) AS path FROM json_each((
        SELECT json_extract(json, '$.files')
        FROM (SELECT seq, json FROM items WHERE thread_id = ? ORDER BY seq DESC LIMIT 64)
        WHERE json_extract(json, '$.kind') = 'result' ORDER BY seq DESC LIMIT 1
      )) WHERE type = 'text' LIMIT 20`).all(threadId).map((row) => String(row.path));
    },
    previewTexts(threadId: string) {
      return db.prepare(
        `SELECT substr(CASE json_extract(json, '$.kind')
           WHEN 'say' THEN json_extract(json, '$.text') WHEN 'step' THEN json_extract(json, '$.detail') END, 1, 16000) AS text
         FROM (SELECT seq, json FROM items WHERE thread_id = ? ORDER BY seq DESC LIMIT 32) ORDER BY seq DESC`,
      ).all(threadId).flatMap(({ text }) => typeof text === "string" ? [text] : []);
    },
    /** End a bounded page at the selected item, including its preceding context. */
    pageAtItem(threadId: string, itemId: string): TimelinePage {
      const row = db.prepare("SELECT seq FROM items WHERE thread_id = ? AND id = ?").get(threadId, itemId);
      if (typeof row?.seq !== "number") throw new Error("That message has gone.");
      return this.itemPage(threadId, row.seq + 1);
    },
    /** Removes one item and everything after it in the thread. */
    dropItemsFrom(threadId: string, itemId: string) {
      db.prepare("DELETE FROM items WHERE thread_id = ? AND seq >= (SELECT seq FROM items WHERE thread_id = ? AND id = ?)").run(threadId, threadId, itemId);
    },
    /** Attachment ids that messages and queued messages still point at, for clean-up (X9). */
    attachmentsInUse(): Set<string> {
      return attachmentIds(db);
    },
    /** H15: one finished turn. Kept after its thread is deleted, so the totals stay true. */
    addUsage(row: { provider: string; threadId: string; title: string; seconds: number; input: number | null; output: number | null; total: number | null }) {
      db.prepare("INSERT INTO usage (at, provider, thread_id, title, seconds, input, output, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(Date.now(), row.provider, row.threadId, row.title.slice(0, 120), Math.max(0, Math.round(row.seconds)), row.input, row.output, row.total);
    },
    usageReport(days: number) {
      const from = Date.now() - days * 86_400_000;
      const byDay = db.prepare(`SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, provider, COUNT(*) AS turns, SUM(seconds) AS seconds, COALESCE(SUM(total), 0) AS tokens
        FROM usage WHERE at >= ? GROUP BY day, provider ORDER BY day`).all(from);
      const byThread = db.prepare(`SELECT thread_id, MAX(title) AS title, MAX(provider) AS provider, COUNT(*) AS turns, SUM(seconds) AS seconds, COALESCE(SUM(total), 0) AS tokens, MAX(at) AS last
        FROM usage WHERE at >= ? GROUP BY thread_id ORDER BY seconds DESC LIMIT 15`).all(from);
      const first = db.prepare("SELECT MIN(at) AS at FROM usage").get()?.at;
      return {
        days: byDay.map((row) => ({ day: String(row.day), agent: String(row.provider), turns: Number(row.turns), seconds: Number(row.seconds), tokens: Number(row.tokens) })),
        threads: byThread.map((row) => ({ threadId: String(row.thread_id), title: String(row.title), agent: String(row.provider), turns: Number(row.turns), seconds: Number(row.seconds), tokens: Number(row.tokens), last: Number(row.last) })),
        since: typeof first === "number" ? first : null,
      };
    },
    saveItem(threadId: string, item: Item) {
      const seq = Number(nextSeq.get(threadId)?.seq ?? 1);
      return Number(upsertItem.get(threadId, item.id, seq, JSON.stringify(item))?.seq ?? seq);
    },
  };
}

export type Db = ReturnType<typeof openDb>;
