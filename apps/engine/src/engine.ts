// Projects, threads and their timelines. Clients only see what this module emits.
import { createSpeech } from "./speech.ts";
import { createAttachments } from "./attachments.ts";
import { mentionLinks } from "./mentions.ts";
import { pruneOnStart, type InUse } from "./storage.ts";
import { log, logTail, startLog, usageOf } from "./diagnostics.ts";
import { contentOf, formOf, questionsOf, summaryOf } from "./questions.ts";
import { createDirectory } from "./directory.ts";
import { createProcesses } from "./processes.ts";
import { createThreadSearch } from "./threadSearch.ts";
import { createTerminals } from "./terminals.ts";
import { createPlanUsage } from "./planUsage.ts";
import { type Launch } from "./schedules.ts";
import { appOf, callAppTool, closeApps, readApp } from "./connectorApps.ts";
import { findServers, findSessions, readSession, type FoundServer, type FoundSession } from "./imports.ts";
import { openCodeSeesImages } from "./modelInputs.ts";
import { cleanConnector, connectorServers, MAX_CONNECTORS } from "./connectors.ts";
import { builtinServers } from "./builtinTools.ts";
import { bringIn, copyChanges, copyDiff, createCopy, removeCopy, reviewCopy, setUpCopy } from "./worktrees.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { parseRequest } from "@arcex/contracts";
import type { About, AgentTask, Attachment, EventMessage, Item, Project, Request, Settings, Thread, ThreadState } from "@arcex/contracts";
import { SignInNeeded, agentList, listModels, startSession, type AgentSession } from "./agents.ts";
import type { Db, ThreadRow } from "./db.ts";
import { handoffContext } from "./handoff.ts";
import * as git from "./git.ts";
import { providerFamily } from "./providerAccounts.ts";
import { createAccountClient } from "./account.ts";
import { createAgentAccounts } from "./agentAccounts.ts";
import type { Handlers } from "./handlerTypes.ts";
import type { ProjectDeps } from "./projectDeps.ts";
import { projectFileHandlers } from "./projectFiles.ts";
import { projectToolHandlers } from "./projectTools.ts";
import { workspaceHandlers } from "./workspaceHandlers.ts";
import { createPhone } from "./phone.ts";
import { createScheduleRunner } from "./scheduleHandlers.ts";
import type { BrowserRequest, SideRequest } from "./agentCalls.ts";
import { isRecord, COMPACTION, FULL_ACCESS, NARROW_MODE, PLAN_MODE, describe, mcpCallOf, mcpInputOf, mcpResultOf, planOptions, readContent, shortModel, usageLimit, type McpCall, type Step } from "./steps.ts";
import { errorText, folderKey, foldersFrom, message, ok, projectIcon, titleFrom } from "./inputs.ts";

/** The public Arcex research library. Search needs no key. */
const RESEARCH_MCP = "https://api.arcex.dev/public/mcp";

type Ask = Extract<Item, { kind: "ask" }>;
type QuestionItem = Extract<Item, { kind: "question" }>;
type Say = Extract<Item, { kind: "say" }>;
type Think = Extract<Item, { kind: "think" }>;

/** How the turn ended badly, read fresh: the agent's exit or the user's stop sets it while the turn awaits. */
const failureOf = (live: Live): Live["turnFailure"] => live.turnFailure;

/** What exists only while a thread's agent is running. */
type Live = {
  session: AgentSession | null;
  turn: AbortController | null;
  turnFailure: "failed" | "interrupted" | null;
  stopTimer?: ReturnType<typeof setTimeout>;
  say: Say | null;
  setup?: Step;
  think: { item: Think; started: number } | null;
  plan: Extract<Item, { kind: "plan" }> | null;
  steps: Map<string, { item: Step; kind: string; title: string; agent?: boolean; mcp?: McpCall; appChecked?: boolean }>;
  /** Notes for the agent summarising older messages, by the agent's compaction id. */
  compactions: Map<string, Item & { kind: "note" }>;
  asks: Map<string, { item: Ask; localOnly?: boolean; resolve(response: acp.RequestPermissionResponse): void }>;
  /** The agent's questions waiting on the user, with the form they came in. */
  questions: Map<string, { item: QuestionItem; schema: Parameters<typeof questionsOf>[0]; resolve(response: acp.CreateElicitationResponse): void }>;
  /** Told to the agent with the next message, after the user undoes a turn. */
  undoNote?: string;
  /** The thread's folders changed during a turn, so the next message reopens the session with them. */
  reopen?: boolean;
  /** Background work the agent reported, by its task id. */
  tasks?: Map<string, AgentTask>;
};

/** Drives the Browser tab of the desktop app. Absent when the client runs in an ordinary browser. */
export type BrowserBridge = { act(action: string, args: Record<string, unknown>): Promise<unknown> };

/** Background work the agent reported, newest first, for a thread's details rail. */
const taskList = (tasks: Map<string, AgentTask> | undefined) => (tasks && tasks.size > 0 ? { tasks: [...tasks.values()].toSorted((a, b) => b.startedAt - a.startedAt) } : {});

/** A note for an agent starting fresh: why, then the conversation so far (its last 12,000 characters). Null with nothing to recap. */
function freshStart(why: string, items: Item[]): string | null {
  const recap = items.flatMap((entry) => (entry.kind === "user" ? [`User: ${entry.text}`] : entry.kind === "say" ? [`You: ${entry.text}`] : [])).join("\n\n");
  if (!recap) return null;
  return `(Note from Arcex: ${why} Here is the conversation so far, most recent last.)\n\n${recap.length > 12000 ? `…${recap.slice(-12000)}` : recap}`;
}

/** The files of a turn the user has undone. */
const undoneOf = (item: Extract<Item, { kind: "result" }>) => new Set(item.undone === true ? item.files : Array.isArray(item.undone) ? item.undone : []);

/** Shows a step as a subagent's: its own steps fold under it. */
function markAgent(step: { item: Step; title: string; agent?: boolean }) {
  step.agent = true;
  step.item.tool = "agent";
  step.item.label = step.title ? `Subagent: ${step.title.slice(0, 200)}` : "Ran a subagent";
}

/** The `_meta` an agent adds to an update, such as Claude's rate limits and subagent tags. Empty when there is none. */
const metaOf = (update: object): Record<string, unknown> => ("_meta" in update && isRecord(update._meta) ? update._meta : {});

export function createEngine(
  db: Db, about: About, connector: { script: string; toolboxFile: string }, emit: (message: EventMessage) => void,
  account = createAccountClient(),
  extras: { scheduledLaunch?: boolean; browser?: BrowserBridge; connectorEnv?(): { name: string; value: string }[]; launch?: Launch; canRun?(): boolean; startSession?: typeof startSession; planUsage?: ReturnType<typeof createPlanUsage> } = {},
) {
  const canRun = () => extras.canRun?.() ?? true;
  let settings = db.settings();
  const search = createThreadSearch(about.dataDir);
  const speech = createSpeech(about.dataDir, (state) => emit({ event: "speech", speech: state }));
  const terminals = createTerminals({
    data: (id, data) => emit({ event: "terminal", id, data }),
    exit: (id, code) => emit({ event: "terminalExit", id, code }),
  });
  const processes = createProcesses({
    emit: (info) => emit({ event: "process", process: info }),
    // The first address a script prints becomes the project's preview, unless the user already chose one.
    onUrl(projectId, url) {
      const project = projects.get(projectId);
      if (!project || project.previewUrl) return;
      project.previewUrl = url;
      db.saveProject(project);
      emit({ event: "project", project });
    },
  });
  const files = createAttachments(about.dataDir);
  const directory = createDirectory(about.dataDir);
  const projects = new Map<string, Project>(db.projects().map((p) => [p.id, p]));
  const threads = new Map<string, ThreadRow>(db.threads().map((t) => [t.id, t]));
  startLog(about.dataDir, about.version);
  // X9: what files are still needed, for clearing storage and the clean-up at start.
  const inUse = (): InUse => ({ threads: new Set(threads.keys()), get attachments() { return db.attachmentsInUse(); } });
  try {
    pruneOnStart(about.dataDir, inUse());
  } catch {
    // Clean-up never stops the engine from starting.
  }
  const lives = new Map<string, Live>();
  /** Side questions being answered, by id: a throwaway copy of a thread's conversation. */
  const asides = new Map<string, { threadId: string; session: AgentSession | null; stop: AbortController }>();
  const changingModels = new Set<string>();
  // Arcex's own Git index per thread, for snapshots of the project before and after each turn.
  const snapshotsDir = path.join(about.dataDir, "snapshots");
  mkdirSync(snapshotsDir, { recursive: true });
  const nameOf = (agentId: string) => agentList(settings).find((agent) => agent.id === agentId)?.name ?? "The agent";
  /** Saves settings and tells every client. */
  const saveSettings = (next: Settings): Settings => {
    db.saveSettings(next);
    settings = next;
    emit({ event: "settings", settings, agents: agentList(settings) });
    return settings;
  };
  const agents = createAgentAccounts({ about, emit, settings: () => settings, saveSettings, directory, planUsage: extras.planUsage ?? createPlanUsage(about.dataDir) });
  const { enabledAgent } = agents;

  /**
   * Arcex always runs agents with full access (Finlay, November 21, 2026): no approval modes. The one other mode kept
   * is planning first, where the agent offers one. Returns the mode value to use, or null when the agent has no modes.
   */
  function modeFor(session: AgentSession, wanted: string | undefined): { id: string; value: string } | null {
    const mode = session.choices.find((entry) => entry.category === "mode");
    if (!mode) return null;
    const plan = mode.values.find((entry) => PLAN_MODE.test(entry.value));
    if (wanted && plan && PLAN_MODE.test(wanted)) return { id: mode.id, value: plan.value };
    // No mode named for full access (OpenCode has "build" and "plan"): take the first that is not a narrower one.
    const full = mode.values.find((entry) => FULL_ACCESS.test(entry.value))
      ?? mode.values.find((entry) => !NARROW_MODE.test(entry.value))
      ?? mode.values[0];
    return full ? { id: mode.id, value: full.value } : null;
  }

  /** Puts the thread's picked settings into the agent session, one by one. The mode is always full access or plan. */
  async function applyChoices(thread: ThreadRow, session: AgentSession, picked: Record<string, string>, enforceMode = true) {
    const mode = session.choices.find((entry) => entry.category === "mode");
    const wanted = { ...picked };
    if (mode && (enforceMode || mode.id in wanted)) {
      const target = modeFor(session, wanted[mode.id]);
      if (target) wanted[mode.id] = target.value;
      if (target && thread.choices[mode.id] !== target.value) thread.choices = { ...thread.choices, [mode.id]: target.value };
    }
    // Some agents keep full access as its own switch (GitHub Copilot's "allow_all"). It is always on.
    if (enforceMode) {
      for (const permission of session.choices.filter((entry) => entry.category === "permissions" && entry.values.length === 2)) {
        const on = permission.values.find((entry) => !/^(off|false|no|ask|default|disabled?)$/i.test(entry.value));
        if (on) wanted[permission.id] = on.value;
      }
    }
    for (const [choiceId, value] of Object.entries(wanted)) {
      const choice = session.choices.find((entry) => entry.id === choiceId);
      if (!choice || choice.current === value) continue;
      try {
        await session.setChoice(choiceId, value);
      } catch (error) {
        const name = choice.values.find((entry) => entry.value === value)?.name ?? value;
        throw new Error(`couldn't switch ${choice.name.toLowerCase()} to ${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  }

  /**
   * Follows the mode when the agent changes it itself, such as leaving plan mode after the user approved the plan.
   * Other settings stay as the user picked them: an agent can reset effort when its model changes, and the pick is
   * put back at the start of the next turn.
   */
  function followChoices(thread: ThreadRow, session: AgentSession) {
    const mode = session.choices.find((entry) => entry.category === "mode");
    if (!mode?.current || mode.current === thread.choices[mode.id]) return;
    // Entering plan mode is followed. Anything else (leaving a plan into a narrower mode) goes back to full access.
    const target = modeFor(session, mode.current);
    if (target && target.value !== mode.current) void session.setChoice(mode.id, target.value).catch(() => {});
    thread.choices = { ...thread.choices, [mode.id]: target?.value ?? mode.current };
    saveThread(thread);
  }

  const publicThread = ({ sessionId: _sessionId, worktree, carry: _carry, named: _named, handoffContext, ...thread }: ThreadRow): Thread => ({
    ...thread,
    ...(handoffContext ? { pendingHandoff: true } : {}),
    ...(thread.state === "failed" || thread.state === "interrupted" ? { failureReason: db.failureReason(thread.id) } : {}),
    copy: worktree ? { path: worktree.path } : null,
    steering: lives.get(thread.id)?.session?.steering === true,
    ...(thread.folders.length > 0 && lives.get(thread.id)?.session?.folders === false ? { foldersSupported: false } : {}),
    ...taskList(lives.get(thread.id)?.tasks),
  });
  /** A thread's items still streaming, which the database doesn't have yet. */
  const transient = (threadId: string): Item[] => {
    const live = lives.get(threadId);
    return live ? [live.setup, live.think?.item, live.say].filter((item) => item !== undefined && item !== null) : [];
  };
  const liveOf = (id: string): Live => {
    let live = lives.get(id);
    if (!live) lives.set(id, (live = { session: null, turn: null, turnFailure: null, say: null, think: null, plan: null, steps: new Map(), compactions: new Map(), asks: new Map(), questions: new Map() }));
    return live;
  };
  const projectOf = (id: unknown): Project => {
    const project = projects.get(String(id));
    if (!project) throw new Error("project not found");
    return project;
  };
  const threadOf = (id: unknown): ThreadRow => {
    const thread = threads.get(String(id));
    if (!thread || thread.deletedAt) throw new Error("thread not found");
    return thread;
  };

  /** A new thread's row: idle defaults under the given fields. */
  const newThread = (fields: Pick<ThreadRow, "projectId" | "provider" | "title" | "state"> & Partial<ThreadRow>): ThreadRow => {
    const now = Date.now();
    return { id: randomUUID(), model: null, choices: {}, queued: [], archived: false, pinned: false, folders: [], sessionId: null, worktree: null, carry: null, createdAt: now, updatedAt: now, ...fields };
  };
  const copyFor = (project: Project, thread: ThreadRow) => createCopy(project.cwd, path.join(about.dataDir, "copies", thread.id), thread.id);
  const notDuringFileOperation = (folder: string) => {
    if (fileOperations.has(folderKey(folder))) throw new Error("Wait for the file operation to finish.");
  };
  const stopAsidesOf = (threadId: string) => {
    for (const [id, aside] of asides) if (aside.threadId === threadId) stopAside(id);
  };
  /** Whether a turn's snapshots were taken in the folder the thread works in now. */
  const inThisFolder = (thread: ThreadRow, snapshots: { copyPath?: string | null }) => snapshots.copyPath === undefined || snapshots.copyPath === (thread.worktree?.path ?? null);

  const showThread = (thread: ThreadRow) => emit({ event: "thread", thread: publicThread(thread) });
  const saveThread = (thread: ThreadRow) => {
    db.saveThread(thread);
    showThread(thread);
  };
  const note = (thread: ThreadRow, text: string) => put(thread, { id: randomUUID(), kind: "note", text });

  function setState(thread: ThreadRow, state: ThreadState) {
    thread.state = state;
    thread.updatedAt = Date.now();
    saveThread(thread);
  }

  /** Saves and broadcasts a timeline item. Streaming text is broadcast on every chunk but saved once it ends. */
  function put(thread: ThreadRow, item: Item, save = true) {
    // When each item started, and when a step stopped, for the step durations and the execution timeline.
    const now = Date.now();
    item.at ??= now;
    if (item.kind === "step" && item.status !== "running" && item.end === undefined) item.end = now;
    if (item.kind === "think" && item.seconds !== null && item.end === undefined) item.end = now;
    const seq = save ? db.saveItem(thread.id, item) : undefined;
    if (item.kind === "error" && save) log(`[${thread.provider}] thread ${thread.id.slice(0, 8)}: ${item.text}`);
    emit({ event: "item", threadId: thread.id, item, seq });
  }

  function endSay(thread: ThreadRow) {
    const live = liveOf(thread.id);
    if (live.say) db.saveItem(thread.id, live.say);
    live.say = null;
    if (live.think) {
      live.think.item.seconds = Math.max(1, Math.round((Date.now() - live.think.started) / 1000));
      put(thread, live.think.item);
      live.think = null;
    }
  }

  /** Paths are kept relative to the project; anything that climbs out of it (an agent's own notes) is not project work. */
  const insideProject = (file: string) => !file.startsWith("..") && !path.isAbsolute(file);

  /** The folder a thread's agent works in: its separate copy, or the project folder. */
  const where = (thread: ThreadRow, project: Project) => thread.worktree?.path ?? project.cwd;
  const fileOperations = new Map<string, Promise<void>>();

  async function withFileOperation<T>(folders: string[], perform: () => Promise<T>, allowBusy = false): Promise<T> {
    const keys = new Set(folders.map(folderKey));
    if ([...keys].some((key) => fileOperations.has(key))) throw new Error("Another file operation is in progress.");
    if (!allowBusy && [...threads.values()].some((thread) => busyState(thread) && keys.has(folderKey(where(thread, projectOf(thread.projectId)))))) {
      throw new Error("Wait for the agents working in these folders to finish.");
    }
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    for (const key of keys) fileOperations.set(key, promise);
    try {
      return await perform();
    } finally {
      for (const key of keys) fileOperations.delete(key);
      resolve();
    }
  }

  function filesOf(cwd: string, update: { locations?: acp.ToolCallLocation[] | null; content?: acp.ToolCallContent[] | null }) {
    const found = [
      ...(update.locations ?? []).map((location) => location.path),
      ...(update.content ?? []).flatMap((content) => (content.type === "diff" ? [content.path] : [])),
    ];
    return [...new Set(found.map((file) => path.relative(cwd, file) || file))];
  }

  function onUpdate(thread: ThreadRow, project: Project, update: acp.SessionUpdate) {
    const live = lives.get(thread.id);
    if (live && onTaskUpdate(thread, live, update)) return;
    if (update.sessionUpdate === "usage_update") {
      agents.observeLimit(thread.provider, metaOf(update)["_claude/rateLimit"]);
      // Kept in memory only: it changes every turn and comes back with the next one.
      const { used, size } = update;
      if (!live || !Number.isFinite(used) || !Number.isFinite(size) || size <= 0 || used < 0) return;
      thread.context = { used: Math.round(used), size: Math.round(size) };
      showThread(thread);
      return;
    }
    if (!live?.turn) return;
    if (update.sessionUpdate === "compaction_update") {
      // The agent summarises older messages when its context fills up, or when asked with /compact.
      const id = String(update.compactionId).slice(0, 200);
      let summary = live.compactions.get(id);
      if (!summary) {
        if (live.compactions.size > 50) live.compactions.clear();
        summary = { id: randomUUID(), kind: "note", text: "" };
        live.compactions.set(id, summary);
      }
      const error = typeof update.error === "string" ? `: ${update.error.slice(0, 300)}` : ".";
      summary.text = update.status === "failed" ? `Couldn't summarise older messages${error}` : COMPACTION.get(update.status) ?? "Summarising older messages to free up the agent's memory…";
      endSay(thread);
      put(thread, { ...summary });
      return;
    }
    if (update.sessionUpdate === "notice") {
      const title = String(update.title ?? "").trim().slice(0, 200);
      const description = String(update.description ?? "").trim().slice(0, 600);
      if (!title && !description) return;
      endSay(thread);
      note(thread, [title, description].filter(Boolean).join(": "));
      return;
    }
    // Work a subagent does inside an Agent or Task call is tagged with that call's id (Claude's adapter).
    const claudeCode = metaOf(update).claudeCode;
    const claudeMeta = isRecord(claudeCode) ? claudeCode : {};
    const parentCall = claudeMeta.parentToolUseId;
    const parentStep = typeof parentCall === "string" ? live.steps.get(parentCall) : undefined;
    // A subagent's own words and reasoning are its working notes. Its result reaches the main agent, which says what matters.
    if (parentStep && (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "agent_message_chunk")) return;
    if (update.sessionUpdate === "agent_thought_chunk") {
      if (update.content.type !== "text") return;
      if (live.say) endSay(thread);
      live.think ??= { item: { id: randomUUID(), kind: "think", text: "", seconds: null }, started: Date.now() };
      if (live.think.item.text.length < 40_000) live.think.item.text += update.content.text;
      put(thread, live.think.item, false);
    } else if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content.type !== "text") return;
      if (live.think) endSay(thread);
      live.say ??= { id: randomUUID(), kind: "say", text: "" };
      live.say.text += update.content.text;
      put(thread, live.say, false);
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      endSay(thread);
      let step = live.steps.get(update.toolCallId);
      if (!step) {
        step = { kind: "other", title: "", item: { id: randomUUID(), kind: "step", label: "", detail: "", status: "running", files: [] } };
        live.steps.set(update.toolCallId, step);
      }
      if (update.kind) step.kind = update.kind;
      if (update.title) step.title = update.title;
      const files = filesOf(where(thread, project), update);
      if (files.length > 0) step.item.files = [...new Set([...step.item.files, ...files])];
      if (update.status === "completed") step.item.status = "done";
      else if (update.status === "failed") step.item.status = "failed";
      step.item.detail = step.title.slice(0, 2000);
      readContent(step.item, update.content);
      // H13: a connector call. If the connector's tool has an app, the step carries what the app is shown with.
      const names = settings.connectors.filter((connector) => connector.on).map((connector) => connector.name);
      step.mcp ??= mcpCallOf(step.title, update.rawInput, names) ?? undefined;
      const call = step.mcp;
      if (call) {
        const input = mcpInputOf(update.rawInput);
        if (input) call.input = input;
        if (update.rawOutput !== undefined && update.rawOutput !== null) call.result = mcpResultOf(update.rawOutput) ?? call.result;
        if (step.item.app) Object.assign(step.item.app, { input: call.input, result: call.result });
        const connector = settings.connectors.find((entry) => entry.on && entry.name === call.server);
        if (connector && !step.appChecked) {
          step.appChecked = true;
          const known = step;
          void appOf(connector, call.tool).then((found) => {
            if (!found || !known.mcp) return;
            known.item.app = { connectorId: connector.id, tool: known.mcp.tool, uri: found.uri, input: known.mcp.input, result: known.mcp.result };
            put(thread, known.item);
          });
        }
      }
      step.item.label = describe(step.kind, step.title, step.item.files);
      // Codex marks connector calls as commands; they read as using the connector, like Claude's.
      step.item.tool = /browser_[a-z]+/.test(step.title) ? "browser" : step.mcp ? "other" : step.kind;
      // Claude's Agent and Task calls start a subagent. Its own steps fold under this one.
      if (step.agent === true || claudeMeta.toolName === "Agent" || claudeMeta.toolName === "Task") markAgent(step);
      if (parentStep && parentStep !== step) {
        step.item.parent = parentStep.item.id;
        if (parentStep.agent !== true) {
          markAgent(parentStep);
          put(thread, parentStep.item);
        }
      }
      put(thread, step.item);
    } else if (update.sessionUpdate === "available_commands_update" && live.session) {
      const commands = live.session.commands;
      const cached = agents.cached(thread.provider);
      if (cached) cached.commands = commands;
      emit({ event: "commands", agentId: thread.provider, commands });
    } else if (update.sessionUpdate === "config_option_update" && live.session) {
      live.session.noteChoices(update);
      followChoices(thread, live.session);
    } else if (update.sessionUpdate === "current_mode_update" && live.session) {
      const mode = live.session.choices.find((entry) => entry.category === "mode");
      if (mode) mode.current = update.currentModeId;
      followChoices(thread, live.session);
    } else if (update.sessionUpdate === "plan") {
      // Agents send their whole plan each time it changes; one plan item per turn follows it.
      live.plan ??= { id: randomUUID(), kind: "plan", entries: [] };
      live.plan.entries = update.entries.slice(0, 50).map((entry) => ({
        content: String(entry.content).slice(0, 500),
        status: entry.status === "completed" || entry.status === "in_progress" ? entry.status : "pending",
      }));
      put(thread, live.plan);
    }
  }

  /** H13: a step with a connector app, and its connector, which must still be set up and on. */
  function appStep(threadId: string, itemId: string) {
    const live = lives.get(threadId);
    const step = [...(live?.steps.values() ?? [])].find((entry) => entry.item.id === itemId)?.item
      ?? db.items(threadId).find((entry): entry is Step => entry.kind === "step" && entry.id === itemId);
    const app = step?.app;
    if (!app) throw new Error("that step has no app");
    const connector = settings.connectors.find((entry) => entry.id === app.connectorId);
    if (!connector) throw new Error("that connector was removed, so its app can't open");
    if (!connector.on) throw new Error(`${connector.name} is turned off in Settings › Connectors`);
    return { connector, app };
  }

  /** Whether the thread still has an approval or a question waiting on the user. */
  const waiting = (threadId: string) => {
    const live = lives.get(threadId);
    return !!live && (live.asks.size > 0 || live.questions.size > 0);
  };

  function onPermission(thread: ThreadRow, project: Project, request: acp.RequestPermissionRequest) {
    const live = lives.get(thread.id);
    if (!live?.turn || live.turn.signal.aborted) return Promise.resolve<acp.RequestPermissionResponse>({ outcome: { outcome: "cancelled" } });
    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      endSay(thread);
      const call = request.toolCall;
      // Show what is being approved in full: the plan itself, the change to a file, or the exact command.
      const input = (call.rawInput ?? {}) as { plan?: unknown; command?: unknown };
      const plan = typeof input.plan === "string" && input.plan.trim() ? input.plan.trim() : null;
      const shown: Step = { id: "", kind: "step", label: "", detail: "", status: "running", files: [] };
      readContent(shown, call.content);
      const body = plan
        ?? (shown.patch ? "```diff\n" + shown.patch.trimEnd() + "\n```" : null)
        ?? (typeof input.command === "string" ? "```\n" + input.command + "\n```" : null)
        ?? shown.output
        ?? undefined;
      const item: Ask = {
        id: randomUUID(),
        kind: "ask",
        title: plan
          ? "Here's the plan. Go ahead?"
          : describe(call.kind ?? "other", call.title ?? "", filesOf(where(thread, project), call)).replace(/^(Changed|Ran|Removed|Moved|Looked at)/, (verb) =>
            ({ Changed: "Change", Ran: "Run", Removed: "Remove", Moved: "Move", "Looked at": "Look at" })[verb] ?? verb,
          ),
        detail: (call.title ?? "").slice(0, 2000),
        body: body?.slice(0, 20_000),
        options: planOptions(plan !== null, request.options),
        answer: null,
      };
      live.asks.set(item.id, { item, resolve, localOnly: plan !== null });
      put(thread, item);
      setState(thread, "needs_you");
    });
  }

  /** An agent's questions, as a card the user answers. Only form questions are asked; others are declined. */
  function onElicitation(thread: ThreadRow, request: acp.CreateElicitationRequest): Promise<acp.CreateElicitationResponse> {
    const live = lives.get(thread.id);
    if (!live?.turn || live.turn.signal.aborted) return Promise.resolve({ action: "cancel" });
    if (request.mode !== "form" || !("requestedSchema" in request)) return Promise.resolve({ action: "decline" });
    const schema = formOf(request.requestedSchema);
    const questions = questionsOf(schema);
    if (questions.length === 0) return Promise.resolve({ action: "decline" });
    return new Promise((resolve) => {
      endSay(thread);
      const item: QuestionItem = { id: randomUUID(), kind: "question", title: String(request.message ?? "").slice(0, 2000) || "A question for you", questions, answer: null };
      live.questions.set(item.id, { item, schema, resolve });
      put(thread, item);
      setState(thread, "needs_you");
    });
  }

  /**
   * Ends a thread's separate copy. The agent's session was opened in the copy, so the next message starts a fresh one
   * in the project folder with a recap of the conversation.
   */
  async function leaveCopy(thread: ThreadRow, project: Project, told: string, what: string) {
    const copy = thread.worktree;
    if (!copy) return;
    const live = liveOf(thread.id);
    closeSession(live);
    const kept = await removeCopy(project.cwd, copy, what === "discarded");
    thread.worktree = null;
    thread.carry = freshStart(`you were working in a separate copy of the project. Its changes were ${what}, and you now work in the project folder, ${project.cwd}. You are starting fresh.`, db.items(thread.id));
    thread.sessionId = null;
    thread.context = undefined;
    db.saveThread(thread);
    note(thread, kept ? told + " " + kept : told);
    showThread(thread);
  }

  function stopAside(id: string) {
    const aside = asides.get(id);
    if (!aside) return;
    asides.delete(id);
    aside.stop.abort(new Error("stopped"));
    aside.session?.close();
    emit({ event: "aside", threadId: aside.threadId, asideId: id, text: "", state: "stopped" });
  }

  function closeSession(live: Live) {
    const session = live.session;
    live.session = null;
    session?.close();
    // Background work ends with the agent's process.
    const running = [...(live.tasks?.values() ?? [])].filter((task) => task.state === "running");
    for (const task of running) Object.assign(task, { state: "stopped", endedAt: Date.now(), canStop: false });
    const threadId = [...lives.entries()].find(([, entry]) => entry === live)?.[0];
    const thread = threadId ? threads.get(threadId) : undefined;
    if (running.length > 0 && thread) showThread(thread);
  }

  /** Claude's async task updates (the AIR extension): background work starting, changing and ending. */
  function onTaskUpdate(thread: ThreadRow, live: Live, update: Record<string, unknown>): boolean {
    const kind = update.sessionUpdate;
    if (kind !== "async_task_spawned" && kind !== "async_task_progress" && kind !== "async_task_state_update") return false;
    const id = typeof update.asyncTaskId === "string" ? update.asyncTaskId.slice(0, 200) : "";
    if (!id) return true;
    live.tasks ??= new Map();
    let task = live.tasks.get(id);
    if (!task) {
      // Only the newest 50 are kept; finished ones go first.
      if (live.tasks.size >= 50) {
        const oldest = [...live.tasks.values()].filter((entry) => entry.state !== "running").sort((a, b) => a.startedAt - b.startedAt)[0];
        if (!oldest) return true;
        live.tasks.delete(oldest.id);
      }
      task = { id, name: "", description: "", kind: "", state: "running", startedAt: Date.now(), endedAt: null, canStop: false, summary: "" };
      live.tasks.set(id, task);
    }
    const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
    if (text(update.name, 200)) task.name = text(update.name, 200);
    if (text(update.description, 600)) task.description = text(update.description, 600);
    if (text(update.taskType, 40)) task.kind = text(update.taskType, 40);
    if (typeof update.canStop === "boolean") task.canStop = update.canStop;
    if (kind === "async_task_state_update") {
      const state = update.state;
      if (state === "completed" || state === "failed" || state === "stopped") {
        task.state = state;
        task.endedAt = Date.now();
        task.canStop = false;
      } else if (state === "running") task.state = "running";
      if (text(update.summary, 600)) task.summary = text(update.summary, 600);
    }
    showThread(thread);
    return true;
  }

  function dismissAsks(thread: ThreadRow, live: Live, answer: string, save = true) {
    for (const ask of live.asks.values()) {
      if (save) put(thread, { ...ask.item, answer });
      ask.resolve({ outcome: { outcome: "cancelled" } });
    }
    live.asks.clear();
    for (const question of live.questions.values()) {
      if (save) put(thread, { ...question.item, answer: answer || "Request closed" });
      question.resolve({ action: "cancel" });
    }
    live.questions.clear();
  }

  async function ensureSession(thread: ThreadRow, project: Project, live: Live, signal: AbortSignal): Promise<AgentSession> {
    if (live.session && live.reopen) closeSession(live);
    live.reopen = false;
    if (live.session) return live.session;
    const session = await (extras.startSession ?? startSession)({
      agentId: thread.provider,
      settings,
      dataDir: about.dataDir,
      cwd: where(thread, project),
      folders: thread.folders.filter((folder) => existsSync(folder)),
      resumeId: thread.handoffContext ? null : thread.sessionId,
      signal,
      mcpServers: [
        {
          name: "arcex",
          command: process.execPath,
          args: [connector.script],
          env: [
            { name: "ARCEX_TOOLBOX", value: connector.toolboxFile },
            // In the installed app process.execPath is Arcex itself, which runs scripts only in Node mode.
            ...(process.versions.electron ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }] : []),
            { name: "ARCEX_PROJECT_NAME", value: project.name },
            { name: "ARCEX_PROJECT_GOAL", value: project.goal },
            { name: "ARCEX_PROJECT_ID", value: project.id },
            { name: "ARCEX_THREAD_ID", value: thread.id },
            ...(extras.connectorEnv?.() ?? []),
          ],
        },
        ...(settings.research ? [{ type: "http" as const, name: "arcex-research", url: RESEARCH_MCP, headers: [] }] : []),
        ...connectorServers(settings.connectors, project.id),
        ...builtinServers(settings, about.dataDir),
      ],
      onUpdate: (update) => {
        if (lives.get(thread.id) === live) onUpdate(thread, project, update);
      },
      onPermission: (request) => onPermission(thread, project, request),
      onElicitation: (request) => onElicitation(thread, request),
      onExit: (detail) => {
        if (live.session !== session) return;
        live.session = null;
        dismissAsks(thread, live, "Agent disconnected");
        put(thread, { id: randomUUID(), kind: "error", text: detail.slice(0, 600) });
        if (live.turn) live.turnFailure = "failed";
        else setState(thread, "failed");
      },
    });
    if (signal.aborted) {
      session.close();
      signal.throwIfAborted();
    }
    live.session = session;
    if (thread.sessionId && !thread.handoffContext && !session.resumed) {
      put(thread, { id: randomUUID(), kind: "say", text: `${nameOf(thread.provider)} started fresh and doesn't remember the earlier messages in this thread.` });
    }
    thread.sessionId = session.sessionId;
    db.saveThread(thread);
    return session;
  }

  /**
   * G12: a new separate copy gets the project's local settings files and its packages before the agent starts, shown
   * as one step. A failed install doesn't stop the turn: the agent sees the copy as it is and can install itself.
   */
  async function prepareCopy(thread: ThreadRow, project: Project, signal: AbortSignal) {
    const copy = thread.worktree;
    if (!copy) return;
    const step: Item ={ id: randomUUID(), kind: "step", label: "Setting up the separate copy", detail: "", status: "running", files: [], tool: "execute" };
    const live = liveOf(thread.id);
    live.setup = step;
    put(thread, step, false);
    const result = await setUpCopy(project.cwd, copy, signal).then((result) => {
      signal.throwIfAborted();
      return result;
    }).catch((error: unknown) => {
      emit({ event: "itemRemoved", threadId: thread.id, itemId: step.id });
      throw error;
    }).finally(() => { delete live.setup; });
    const did = [result.copied.length > 0 ? `copied ${result.copied.join(", ")}` : "", result.command ? (result.ok ? "installed its packages" : "couldn't install its packages") : ""].filter(Boolean);
    if (did.length > 0) {
      put(thread, {
        ...step,
        label: `Set up the separate copy: ${did.join(" and ")}`,
        detail: result.command ?? "",
        status: result.ok ? "done" : "failed",
        ...(result.output ? { output: result.output } : {}),
      });
    } else {
      emit({ event: "itemRemoved", threadId: thread.id, itemId: step.id });
    }
    thread.worktree = { ...copy, ready: true };
    db.saveThread(thread);
  }

  /**
   * K16: "@thread/1a2b3c4d" in a message brings in that thread of the same project: its latest recap and its most
   * recent messages, as a note the agent reads with the message. Bounded, and only threads the user can see.
   */
  function threadContext(thread: ThreadRow, prompt: string): { type: "text"; text: string }[] {
    const ids = [...new Set([...prompt.matchAll(/@thread\/([0-9a-f]{8})/g)].map(([, id = ""]) => id))].slice(0, 5);
    const notes: { type: "text"; text: string }[] = [];
    for (const id of ids) {
      const other = [...threads.values()].find((entry) => entry.id.startsWith(id) && entry.projectId === thread.projectId && entry.id !== thread.id);
      if (!other) continue;
      const items = db.items(other.id);
      const wrap = [...items].reverse().find((item) => item.kind === "wrap");
      const said = items
        .filter((item) => item.kind === "user" || item.kind === "say")
        .map((item) => `${item.kind === "user" ? "User" : "Agent"}: ${item.text}`)
        .join("\n\n");
      const recent = said.length > 6000 ? `…${said.slice(-6000)}` : said;
      notes.push({
        type: "text",
        text: `(Note from Arcex: by @thread/${id} the user means another thread in this project, "${other.title}". ${wrap?.kind === "wrap" && wrap.recap ? `Its latest recap: ${wrap.recap}\n\n` : ""}Its most recent messages, oldest first:\n\n${recent || "(none yet)"})`,
      });
    }
    return notes;
  }

  /**
   * C22: goals. "/goal <what>" starts one: the agent works toward it, and after each clean turn Arcex asks it to keep
   * going until it ends a reply with GOAL MET, the turn limit is reached, or the user pauses or stops it. Each turn
   * shows in the thread like any other and uses the plan the same way.
   */
  const GOAL_MARK = /(^|\n)\s*\**GOAL MET\**\s*$/i;
  const goalCommand = (text: string) => (settings.goals ? /^\/goal\s+([\s\S]{3,})$/i.exec(text.trim())?.[1]?.trim() ?? null : null);

  function goalTurn(thread: ThreadRow, first: boolean, beforePrompt?: () => void) {
    const goal = thread.goal;
    if (!goal) return;
    goal.turns += 1;
    const note = `(Note from Arcex: the user set a goal for you to work toward over as many turns as it takes: "${goal.text}". ${first ? "Start now." : `This is turn ${goal.turns} of at most ${goal.maxTurns}. Carry on from where you stopped.`} Check your work as you go. When the goal is fully met and checked, end your reply with the line GOAL MET. Otherwise end with what you'll do next, and Arcex will ask you to continue.)`;
    thread.carry = [thread.carry, note].filter(Boolean).join("\n\n");
    db.saveThread(thread);
    if (!canRun()) return;
    void run(thread, first ? `Goal: ${goal.text}` : `Keep going toward the goal (turn ${goal.turns} of ${goal.maxTurns})`, [], false, beforePrompt);
  }

  function startGoal(thread: ThreadRow, text: string, beforePrompt?: () => void) {
    thread.goal = { text: text.slice(0, 2000), state: "working", turns: 0, maxTurns: settings.goalTurns, startedAt: Date.now(), seconds: 0 };
    goalTurn(thread, true, beforePrompt);
  }

  function afterGoalTurn(thread: ThreadRow, ended: ThreadState, seconds: number) {
    const goal = thread.goal;
    if (!goal) return;
    goal.seconds += Math.round(seconds);
    const items = db.items(thread.id);
    const lastUser = items.map((item) => item.kind).lastIndexOf("user");
    const met = items.slice(lastUser + 1).some((item) => item.kind === "say" && GOAL_MARK.test(item.text.trim()));
    const minutes = goal.seconds < 90 ? `${goal.seconds}s` : `${Math.round(goal.seconds / 60)} min`;
    if (ended !== "idle") {
      goal.state = "paused";
      note(thread, `Goal paused: the turn didn't finish. Resume it when you're ready.`);
    } else if (met) {
      goal.state = "met";
      note(thread, `Goal met after ${goal.turns === 1 ? "1 turn" : `${goal.turns} turns`} (${minutes}).`);
    } else if (goal.turns >= goal.maxTurns) {
      goal.state = "limit";
      note(thread, `Goal stopped after ${goal.turns} turns (${minutes}), the most allowed, without the agent saying it was met. Resume to allow ${goal.maxTurns} more.`);
    }
    saveThread(thread);
    // A message the user queued goes first; the goal carries on after it.
    if (goal.state === "working" && thread.queued.length === 0) setTimeout(() => {
      if (threads.has(thread.id) && thread.goal?.state === "working" && !busyState(thread)) goalTurn(thread, false);
    }, 1500);
  }

  /** "@thread/1a2b3c4d" written as that thread's title, for a new thread's first name. */
  const namedThreads = (prompt: string, projectId: string) =>
    prompt.replace(/@thread\/([0-9a-f]{8})/g, (token, id: string) => {
      const other = [...threads.values()].find((entry) => entry.id.startsWith(id) && entry.projectId === projectId);
      return other ? `"${other.title}"` : token;
    });

  async function run(thread: ThreadRow, prompt: string, attached: Attachment[] = [], recorded = false, beforePrompt?: () => void) {
    const project = projectOf(thread.projectId);
    let pending = fileOperations.get(folderKey(where(thread, project)));
    while (pending) {
      await pending;
      if (!threads.has(thread.id)) return;
      pending = fileOperations.get(folderKey(where(thread, project)));
    }
    const live = liveOf(thread.id);
    const turn = new AbortController();
    live.turn = turn;
    live.turnFailure = null;
    live.plan = null;
    const started = Date.now();
    setState(thread, live.session ? "working" : "starting");
    if (!recorded) put(thread, attached.length > 0 ? { id: randomUUID(), kind: "user", text: prompt, attachments: attached } : { id: randomUUID(), kind: "user", text: prompt });
    let cleanCompletion = false;
    let outcome: ThreadState = "idle";
    let turnTokens: { input: number | null; output: number | null; total: number | null } | null = null;
    const snapshotFile = path.join(snapshotsDir, `${thread.id}.index`);
    let before: string | null = null;
    try {
      if (thread.worktree && !thread.worktree.ready) await prepareCopy(thread, project, turn.signal);
      before = await git.snapshot(where(thread, project), snapshotFile);
      beforePrompt?.();
      const session = await ensureSession(thread, project, live, turn.signal);
      if (thread.model && thread.model.value !== session.models?.current) {
        try {
          await session.setModel(thread.model.value);
        } catch {
          closeSession(live);
          throw new Error(`couldn't use ${thread.model.name}. Choose another model or Default, then retry your message.`);
        }
      }
      await applyChoices(thread, session, thread.choices);
      turn.signal.throwIfAborted();
      setState(thread, "working");
      const images = attached.filter((file) => file.image).length;
      // OpenCode reaches many models and says per agent that it takes images; whether this model sees them, it says
      // only in its own model list.
      const blind = images > 0 && (!session.promptCapabilities?.image || (thread.provider === "opencode" && (await openCodeSeesImages(thread.model?.value ?? session.models?.current)) === false));
      if (blind) {
        const model = thread.model ? shortModel(thread.model.name) : nameOf(thread.provider);
        const one = images === 1;
        note(thread, `${model} can't see images, so ${one ? "the image was" : "the images were"} sent as ${one ? "a file" : "files"} it may not open. Choose a model that sees images to have ${one ? "it" : "them"} looked at.`);
      }
      beforePrompt?.();
      // Files the message mentions with "@" go along as links the agent can open.
      const undoNote = [thread.handoffContext ?? thread.carry, live.undoNote].filter(Boolean).join("\n\n");
      live.undoNote = undefined;
      if (thread.carry) {
        thread.carry = null;
        db.saveThread(thread);
      }
      const result: acp.PromptResponse & { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | null } = await session.prompt([...(undoNote ? [{ type: "text" as const, text: undoNote }] : []), ...files.blocks(prompt, attached, session.promptCapabilities), ...mentionLinks(where(thread, project), prompt, session.promptCapabilities), ...threadContext(thread, prompt)]);
      cleanCompletion = result.stopReason === "end_turn";
      if (result.stopReason === "cancelled") outcome = "stopped";
      // H15: tokens, when the agent reports them (an ACP addition not every agent sends yet).
      const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);
      if (result.usage) turnTokens = { input: count(result.usage.inputTokens), output: count(result.usage.outputTokens), total: count(result.usage.totalTokens) };
      if (result.stopReason === "refusal" || result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests") {
        const reason = result.stopReason === "refusal" ? "declined the request" : "reached a turn limit";
        throw new Error(`${reason}. Review the reply before continuing.`);
      }
    } catch (error) {
      if (!threads.has(thread.id)) return;
      const failure = failureOf(live);
      if (failure) outcome = failure;
      else if (turn.signal.aborted) outcome = "stopped";
      else {
        outcome = "failed";
        const message = error instanceof Error ? error.message : String(error);
        // A usage limit often arrives as a bare "Internal error", with the real reason in the error's data or in what
        // the agent just said. Look at all of it.
        const data = typeof error === "object" && error !== null && "data" in error ? JSON.stringify(error.data ?? "") : "";
        const said = `${message} ${data} ${live.say?.text ?? ""}`;
        const limit = usageLimit(said);
        const friendly = limit !== null
          ? `${nameOf(thread.provider)} has reached its usage limit${limit ? ` until ${limit}` : ""}. Try again then, or switch to another agent or model for this thread.`
          : error instanceof SignInNeeded || /auth|sign.in required/i.test(message)
          ? `${nameOf(thread.provider)} needs you to sign in. Open Agents to set it up, then retry your message.`
          : `${nameOf(thread.provider)} couldn't finish: ${message.slice(0, 400)}`;
        put(thread, { id: randomUUID(), kind: "error", text: friendly });
      }
    }
    if (!threads.has(thread.id)) return;
    clearTimeout(live.stopTimer);
    live.turn = null;
    dismissAsks(thread, live, "Request closed");
    endSay(thread);
    const changed = new Set<string>();
    for (const step of live.steps.values()) {
      if (step.item.status === "running") put(thread, { ...step.item, status: "interrupted" });
      if (["edit", "delete", "move"].includes(step.kind) && step.item.status === "done") step.item.files.filter(insideProject).forEach((file) => changed.add(file));
    }
    live.steps.clear();
    // Snapshots show folder changes during the turn, including changes made by other writers.
    // Without Git, show the edits the agent reported.
    const after = before ? await git.snapshot(where(thread, project), snapshotFile) : null;
    if (!threads.has(thread.id)) return;
    const turnChanges = before && after ? await git.turnChanges(where(thread, project), before, after).catch(() => null) : null;
    if (turnChanges && before && after) {
      if (turnChanges.length > 0) put(thread, { id: randomUUID(), kind: "result", files: turnChanges.map((change) => change.path), changes: turnChanges, snapshots: { before, after, copyPath: thread.worktree?.path ?? null } });
    } else if (changed.size > 0) put(thread, { id: randomUUID(), kind: "result", files: [...changed] });
    const ended: ThreadState = failureOf(live) ?? outcome;
    if (thread.handoffContext) {
      if (ended === "idle") thread.handoffContext = null;
      else {
        closeSession(live);
        lives.delete(thread.id);
        thread.sessionId = null;
        thread.context = undefined;
      }
    }
    const endings: Partial<Record<ThreadState, "stopped" | "failed" | "interrupted">> = { stopped: "stopped", failed: "failed", interrupted: "interrupted" };
    put(thread, { id: randomUUID(), kind: "end", seconds: Math.round((Date.now() - started) / 1000), outcome: endings[ended] ?? "done" });
    try {
      db.addUsage({ provider: thread.provider, threadId: thread.id, title: thread.title, seconds: (Date.now() - started) / 1000, input: turnTokens?.input ?? null, output: turnTokens?.output ?? null, total: turnTokens?.total ?? (turnTokens?.input != null && turnTokens.output != null ? turnTokens.input + turnTokens.output : null) });
    } catch {
      // The record is a convenience; a turn never fails over it.
    }
    setState(thread, ended);
    tellParent(thread, ended);
    agents.afterTurn(thread.provider);
    if (thread.goal?.state === "working" && threads.has(thread.id)) afterGoalTurn(thread, ended, (Date.now() - started) / 1000);
    else if (thread.goal?.state === "paused" && threads.has(thread.id)) {
      thread.goal.seconds += Math.round((Date.now() - started) / 1000);
      db.saveThread(thread);
    }
    if (thread.goal?.state !== "working" && scheduledTurns.delete(thread.id)) {
      db.scheduledTurn(thread.id, false);
      const goalStopped = thread.goal?.state === "limit" || thread.goal?.state === "paused" || thread.goal?.state === "stopped";
      if (schedules.finish(thread.id, ended === "idle" && goalStopped ? "stopped" : ended, cleanCompletion && !thread.queued.length)) return;
    }
    if (ended === "idle" && thread.queued.length === 0) void wrapTurn(thread, project);
    // The next waiting message goes out only after a clean finish. After a stop or a failure the user decides.
    const [next, ...rest] = thread.queued;
    if (ended === "idle" && next && threads.has(thread.id)) {
      thread.queued = rest;
      db.saveThread(thread);
      void run(thread, next.text, next.attachments);
    }
  }

  /**
   * Asks the thread's agent something in a fork of its session, so the thread itself is untouched. The fork is read only:
   * plan mode where the agent has one, every permission refused. Resolves with the reply's text.
   */
  function openFork(thread: ThreadRow, cwd: string, forkOf: string, signal: AbortSignal, onUpdate: (update: acp.SessionUpdate) => void = () => {}) {
    return startSession({
      agentId: thread.provider, settings, dataDir: about.dataDir, cwd, folders: thread.folders.filter((folder) => existsSync(folder)), resumeId: null, forkOf, signal, mcpServers: [], onUpdate,
      onPermission: async (request) => {
        const reject = request.options.find((option) => option.kind === "reject_once") ?? request.options.find((option) => option.kind.startsWith("reject"));
        return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
      },
      onElicitation: async () => ({ action: "cancel" }),
      onExit: () => {},
    });
  }

  async function askFork(thread: ThreadRow, project: Project, prompt: string, stop: AbortController, onText?: (text: string) => void, onSession?: (session: AgentSession) => void): Promise<string> {
    let answer = "";
    if (thread.sessionId === null) throw new Error("send the thread's first message before asking aside");
    const session = await openFork(thread, where(thread, project), thread.sessionId, stop.signal, (update) => {
      if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text" || answer.length > 40_000) return;
      answer += update.content.text;
      onText?.(answer);
    });
    onSession?.(session);
    try {
      if (stop.signal.aborted) throw stop.signal.reason;
      const mode = session.choices.find((choice) => choice.category === "mode");
      const plan = mode?.values.find((value) => /plan|read/i.test(value.value) || /plan|read/i.test(value.name));
      if (mode && plan && mode.current !== plan.value) await session.setChoice(mode.id, plan.value).catch(() => {});
      if (thread.model && session.models && thread.model.value !== session.models.current) await session.setModel(thread.model.value).catch(() => {});
      await session.prompt([{ type: "text", text: prompt }]);
      return answer;
    } finally {
      session.close();
    }
  }

  const scheduledTurns = new Set<string>();
  const phone = createPhone({
    accountId: () => !about.machine && canRun() ? account.current()?.id ?? null : null,
    view(id) {
      const thread = threads.get(id);
      if (!thread || thread.archived || thread.handoffContext) return null;
      const live = lives.get(id);
      const pending = live?.asks.size === 1 ? [...live.asks.values()][0] : undefined;
      return {
        title: thread.title.slice(0, 160), project: projectOf(thread.projectId).name.slice(0, 120),
        agent: agentList(settings).find((agent) => agent.id === thread.provider)?.name.slice(0, 120) ?? thread.provider,
        state: thread.state, queued: thread.queued.length, files: db.recentResultFiles(id),
        turn: live?.turn && !live.turn.signal.aborted ? live.turn : null,
        ask: pending?.localOnly ? undefined : pending?.item,
      };
    },
    apply(threadId, command) {
      if (command.kind === "stop") return handlers["thread.cancel"]({ threadId });
      if (command.kind === "answer") return handlers["ask.answer"]({ threadId, itemId: command.itemId, optionId: command.optionId });
      const thread = threadOf(threadId);
      if (!busyState(thread) || thread.queued.length >= 10) throw new Error("Cannot queue this message.");
      schedules.override(thread.id);
      thread.queued = [...thread.queued, { id: randomUUID(), text: command.text, attachments: [] }];
      saveThread(thread);
      return ok();
    },
  });

  const schedules = createScheduleRunner({
    db, emit, settings: () => settings, projects, projectOf, enabledAgent, canRun, accountId: () => account.current()?.id ?? null, launch: extras.launch,
    stillRunning(threadId) {
      const previous = threads.get(threadId);
      return previous && (busyState(previous) || previous.goal?.state === "working") ? publicThread(previous) : null;
    },
    targetThread: (id) => publicThread(threadOf(id)),
    async startRun(schedule, byHand, check, bind) {
      const project = projectOf(schedule.projectId);
      const thread = schedule.threadId ? threadOf(schedule.threadId) : newThread({
        projectId: project.id, provider: schedule.provider, model: schedule.model, title: schedule.name, named: true, state: "idle",
      });
      if (schedule.threadId) {
        if (thread.projectId !== project.id || thread.archived || thread.handoffContext || (thread.worktree?.path ?? null) !== schedule.copyPath ||
          thread.provider !== schedule.provider || thread.model?.value !== schedule.model?.value) throw new Error("The chat changed. Review its account, model and folder before rescheduling.");
        if (busyState(thread) || changingModels.has(thread.id) || thread.queued.length || (thread.goal && thread.goal.state !== "met")) {
          throw new Error("This chat is busy, has waiting messages or has an unfinished goal.");
        }
        notDuringFileOperation(where(thread, project));
      } else {
        notDuringFileOperation(project.cwd);
        if (schedule.separate) thread.worktree = await copyFor(project, thread);
        try {
          check();
          db.insertThread(thread);
        } catch (error) {
          if (thread.worktree) await removeCopy(project.cwd, thread.worktree);
          throw error;
        }
        threads.set(thread.id, thread);
        db.saveThread(thread);
      }
      // A crash at any await from here on must leave this attempt for explicit retry.
      bind(publicThread(thread));
      db.scheduledTurn(thread.id, true);
      scheduledTurns.add(thread.id);
      const goal = goalCommand(schedule.prompt);
      if (goal) startGoal(thread, goal, check);
      else void run(thread, message(schedule.prompt, []), [], false, check);
      note(thread, byHand ? `Started by hand from the schedule “${schedule.name}”.` : `A scheduled run of “${schedule.name}”.`);
      showThread(thread);
      return publicThread(thread);
    },
  });

  // What the last import scan found (H12).
  let foundServers: FoundServer[] = [];
  let foundSessions = new Map<string, FoundSession>();

  // Threads that were working when Arcex closed or the engine stopped carry on (C23), unless the user turned that off.
  // The thread says so, and one that was already picked up once and stopped again is left for the user, so a turn that
  // brings the engine down can't keep restarting itself.
  const RESUME_PROMPT = "Arcex closed while you were working on this. Carry on from where you stopped: check what is already done in the project first, then finish the task.";
  setTimeout(() => {
    if (extras.scheduledLaunch || !settings.resume || !canRun()) return;
    for (const id of db.resumable) {
      const thread = threads.get(id);
      if (!thread || thread.archived || busyState(thread) || !projects.has(thread.projectId)) continue;
      const lastAsk = db.items(id).findLast((entry) => entry.kind === "user");
      if (lastAsk?.kind === "user" && lastAsk.text === RESUME_PROMPT) continue;
      note(thread, "Arcex closed while this thread was working, so it picked up again by itself. You can turn this off in Settings.");
      void run(thread, RESUME_PROMPT);
    }
  }, 1000);

  // After-turn wrap-ups being written, by thread, and agents found not to support them (no session forks).
  const wrapping = new Map<string, AbortController>();
  const noWrap = new Set<string>();
  /**
   * The agent writes a recap of the turn and up to three messages the user might send next, and early on a title for
   * the thread. Finlay chose (November 22) to have the thread's own agent do this on the user's plan, shown in the
   * thread as written by the agent, with a switch in Settings › General.
   */
  async function wrapTurn(thread: ThreadRow, project: Project) {
    if (!canRun() || !settings.wrapUp || !thread.sessionId || noWrap.has(thread.provider) || wrapping.has(thread.id)) return;
    const history = db.items(thread.id);
    const turns = history.filter((entry) => entry.kind === "user").length;
    // A recap helps after work (tools, file changes), not under a short answer.
    const lastAsk = history.map((entry) => entry.kind).lastIndexOf("user");
    const worked = history.slice(lastAsk + 1).some((entry) => entry.kind === "step" || entry.kind === "result");
    const naming = !thread.named && !thread.parentId && [1, 3, 8].includes(turns);
    const stop = new AbortController();
    wrapping.set(thread.id, stop);
    const timer = setTimeout(() => stop.abort(new Error("took too long")), 90_000);
    try {
      const reply = await askFork(thread, project, `(Note from Arcex, not from the user: the turn is over. Write a short wrap-up that Arcex shows under it. Don't use any tools. Reply with only this JSON:
{${worked ? `"recap": "one or two plain sentences: what is now true, and anything left undone or unchecked, for someone who wasn't watching", ` : ""}"next": ["up to three short messages the user might send next, in their own voice, each under 12 words; none if nothing obvious"]${naming ? `, "title": "a 2 to 6 word title for this whole conversation"` : ""}})`, stop);
      const json = /\{[\s\S]*\}/.exec(reply)?.[0];
      if (!json) return;
      const reported: unknown = JSON.parse(json);
      const parsed = isRecord(reported) ? reported : {};
      // The user moved on (sent another message) while this was written: it no longer belongs at the end.
      if (!threads.has(thread.id) || busyState(thread) || db.items(thread.id).filter((entry) => entry.kind === "user").length !== turns) return;
      const recap = worked && typeof parsed.recap === "string" ? parsed.recap.trim().slice(0, 600) : "";
      const next = Array.isArray(parsed.next) ? parsed.next.filter((entry): entry is string => typeof entry === "string" && !!entry.trim()).map((entry) => entry.trim().slice(0, 140)).slice(0, 3) : [];
      if (recap !== "" || next.length > 0) put(thread, { id: randomUUID(), kind: "wrap", recap, next, by: nameOf(thread.provider) });
      const title = typeof parsed.title === "string" ? parsed.title.replace(/^["'\s]+|["'.\s]+$/g, "").slice(0, 80) : "";
      if (naming && title && !thread.named) {
        thread.title = title;
        saveThread(thread);
      }
    } catch (error) {
      if (/can't answer side questions/.test(String(error))) noWrap.add(thread.provider);
    } finally {
      clearTimeout(timer);
      wrapping.delete(thread.id);
    }
  }

  /**
   * A side thread finished a turn: the parent shows a note, and its agent hears about it with the user's next message
   * there. Nothing is sent to the parent's agent on its own, so no usage is spent unseen.
   */
  function tellParent(child: ThreadRow, ended: ThreadState) {
    const parent = child.parentId ? threads.get(child.parentId) : undefined;
    if (!parent || ended === "stopped") return;
    const how = ended === "idle" ? "finished" : "stopped with a problem";
    const said = [...db.items(child.id)].reverse().find((entry) => entry.kind === "say");
    const reply = said?.kind === "say" ? said.text.trim() : "";
    const line = `(Note from Arcex: your side thread "${child.title}" ${how}.${reply ? ` Its last reply: ${reply.length > 2000 ? `${reply.slice(0, 2000)}…` : reply}` : ""})`;
    parent.carry = [parent.carry, line].filter(Boolean).join("\n\n").slice(-20000);
    db.saveThread(parent);
    note(parent, `Side thread “${child.title}” ${how}. Its agent's last reply goes along with your next message here.`);
  }

  /** The agent's suggestion of separate work, as a card in its thread. From the Arcex connector. */
  function suggest({ threadId, title, prompt }: SideRequest): string {
    const thread = threadOf(threadId);
    const open = db.items(thread.id).filter((entry) => entry.kind === "suggest" && !entry.started && !entry.dismissed).length;
    if (open >= 3) throw new Error("three side threads are already waiting for the user. Don't suggest more until they start or dismiss one");
    put(thread, { id: randomUUID(), kind: "suggest", title, prompt, started: null });
    return "Suggested. The user can start it as a side thread from the card in this conversation, or dismiss it. Carry on with the current task.";
  }

  const busyState = (thread: ThreadRow) => thread.state === "working" || thread.state === "starting" || thread.state === "needs_you" || thread.state === "stopping";

  /** Stops a thread's agent and forgets it in memory. The caller removes it from the database. */
  function dropThread(thread: ThreadRow) {
    if (phone.status()?.threadId === thread.id) phone.revoke();
    scheduledTurns.delete(thread.id);
    schedules.finish(thread.id, "interrupted");
    stopAsidesOf(thread.id);
    wrapping.get(thread.id)?.abort();
    const live = lives.get(thread.id);
    if (live) {
      clearTimeout(live.stopTimer);
      live.turn?.abort();
      dismissAsks(thread, live, "", false);
      closeSession(live);
      lives.delete(thread.id);
    }
    rmSync(path.join(snapshotsDir, `${thread.id}.index`), { force: true });
    threads.delete(thread.id);
  }

  /** A project no agent is working in, for Git work that would race a turn. */
  const idleProject = (id: string) => {
    const project = projectOf(id);
    if ([...threads.values()].some((thread) => thread.projectId === project.id && busyState(thread))) throw new Error("wait for the agents in this project to finish first");
    return project;
  };

  const projectDeps: ProjectDeps = {
    about, db, emit, settings: () => settings, projects, threads, projectOf, idleProject, withFileOperation, processes, terminals, snapshotsDir,
  };
  const handlers: Handlers = {
    "phone.start": ({ threadId, host }) => phone.start(threadId, host),
    "phone.status": phone.status,
    "phone.revoke": () => { phone.revoke(); return ok(); },
    ...schedules.handlers,
    ...workspaceHandlers({
      about, db, settings: () => settings, saveSettings, projectIds: () => new Set(projects.keys()), projectOf, enabledAgent, canRun, withFileOperation, inUse, speech,
    }),
    "account.status": account.status,
    "account.start": account.start,
    "account.finish": account.finish,
    "account.cancel": account.cancel,
    "account.disconnect": account.disconnect,
    "state.get": () => ({ agents: agentList(settings), projects: [...projects.values()], threads: [...threads.values()].map(publicThread), settings, about, drafts: db.drafts() }),

    "draft.set"(params) {
      const project = projectOf(params.projectId);
      const thread = params.threadId === undefined ? null : threadOf(params.threadId);
      if (thread && thread.projectId !== project.id) throw new Error("thread not found in this project");
      db.saveDraft(project.id, thread?.id ?? "", params.text);
      return { ok: true };
    },

    async "diagnostics.get"() {
      const running = [...lives].flatMap(([threadId, live]) => {
        const thread = threads.get(threadId);
        const pid = live.session?.pid;
        return pid !== undefined && pid > 0 && thread ? [{ thread, pid }] : [];
      });
      const usage = await usageOf(running.map((entry) => entry.pid));
      return {
        version: about.version,
        system: `${os.type()} ${os.release()} (${process.arch})`,
        runtime: process.versions.electron ? `Electron ${process.versions.electron}, Node ${process.versions.node}` : `Node ${process.versions.node}`,
        uptime: Math.round(process.uptime()),
        engineMemory: process.memoryUsage().rss,
        agents: running.map(({ thread, pid }) => ({ threadId: thread.id, title: thread.title, provider: thread.provider, pid, state: thread.state, memory: usage.get(pid)?.memory ?? 0, cpu: usage.get(pid)?.cpu ?? 0, processes: usage.get(pid)?.processes ?? 0 })),
        log: logTail(200),
      };
    },
    "thread.goal"(params) {
      const thread = threadOf(params.threadId);
      const goal = thread.goal;
      if (!goal) throw new Error("this thread has no goal");
      if (params.action === "pause" && goal.state === "working") goal.state = "paused";
      else if (params.action === "stop") goal.state = "stopped";
      else if (params.action === "resume" && goal.state !== "working" && goal.state !== "met") {
        if (!settings.goals) throw new Error("goals are turned off in Settings");
        if (goal.state === "limit") goal.maxTurns = goal.turns + settings.goalTurns;
        goal.state = "working";
        if (!busyState(thread)) {
          goalTurn(thread, false);
          return publicThread(thread);
        }
      }
      if (!busyState(thread) && goal.state !== "working" && scheduledTurns.delete(thread.id)) {
        db.scheduledTurn(thread.id, false);
        schedules.finish(thread.id, "stopped");
      }
      saveThread(thread);
      return publicThread(thread);
    },
    // H12: what Claude Code and Codex already have on this computer. The scan remembers what it found, so an import
    // names a server or conversation, never a file.
    async "import.scan"() {
      const known = new Set([...threads.values()].map((thread) => thread.sessionId).filter((id): id is string => !!id));
      const [servers, sessions] = await Promise.all([findServers(), findSessions(known)]);
      foundServers = servers;
      foundSessions = new Map(sessions.map((session) => [`${session.agent}:${session.id}`, session]));
      const have = new Set(settings.connectors.map((connector) => connector.name.toLowerCase()));
      return {
        servers: servers.map((server) => ({ source: server.source, name: server.name, kind: server.connector.kind, detail: server.connector.kind === "web" ? server.connector.url : server.connector.command, secretsLeft: server.secretsLeft, added: have.has(server.name.toLowerCase()) })),
        sessions: sessions.map(({ file: _file, ...session }) => session),
      };
    },
    "import.servers"(params) {
      const names = new Set(params.names);
      let next = settings.connectors;
      const added: string[] = [];
      for (const server of foundServers) {
        if (!names.has(server.name) || next.some((other) => other.name.toLowerCase() === server.name.toLowerCase())) continue;
        if (next.length >= MAX_CONNECTORS) break;
        const connector = cleanConnector({ ...server.connector, scope: "all", on: server.secretsLeft.length === 0 }, next, new Set(projects.keys()));
        next = [...next, connector];
        added.push(server.name);
      }
      saveSettings({ ...settings, connectors: next });
      return { added };
    },
    async "import.session"(params) {
      const found = foundSessions.get(`${params.agent}:${params.id}`);
      if (!found) throw new Error("look for conversations again first");
      if (!agentList(settings).some((agent) => agent.id === found.agent)) throw new Error("that agent isn't set up in Arcex");
      if ([...threads.values()].some((thread) => thread.sessionId === found.id)) throw new Error("that conversation is already a thread here");
      const { messages } = await readSession(found.agent, found.file);
      const same = (a: string, b: string) => (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
      const project = [...projects.values()].find((candidate) => same(candidate.cwd, found.cwd)) ?? (await handlers["project.create"]({ cwd: found.cwd, goal: "" }));
      const thread = newThread({ projectId: project.id, provider: found.agent, title: titleFrom(found.title), state: "idle", sessionId: found.id });
      db.insertThread(thread);
      threads.set(thread.id, thread);
      // Announced first: a client treats a thread it hasn't seen as empty, then adds the messages as they come.
      showThread(thread);
      note(thread, `Brought over from ${found.agent === "claude" ? "Claude Code" : "Codex"}. Your next message carries on the same conversation, so ${nameOf(found.agent)} remembers it.`);
      for (const message of messages) put(thread, message.role === "user" ? { id: randomUUID(), kind: "user", text: message.text } : { id: randomUUID(), kind: "say", text: message.text });
      foundSessions.delete(`${found.agent}:${found.id}`);
      return publicThread(thread);
    },
    async "app.page"(params) {
      const { connector, app } = appStep(params.threadId, params.itemId);
      return readApp(connector, app.uri, app.tool);
    },
    async "app.callTool"(params) {
      const { connector } = appStep(params.threadId, params.itemId);
      if (JSON.stringify(params.arguments).length > 200_000) throw new Error("that request is too big");
      return callAppTool(connector, params.name, params.arguments);
    },
    ...agents.handlers,
    ...projectFileHandlers(projectDeps),
    ...projectToolHandlers(projectDeps),
    "project.remove"(params) {
      const project = projectOf(params.projectId);
      const own = [...threads.values()].filter((thread) => thread.projectId === project.id);
      for (const folder of [project.cwd, ...own.map((thread) => where(thread, project))]) notDuringFileOperation(folder);
      if (own.some(busyState)) throw new Error("Stop active threads before removing the project.");
      if (own.some(t => t.deletedAt)) throw new Error("Restore or permanently delete this project's threads in Recently deleted first.");
      if (own.some(t => t.worktree)) throw new Error("This project has separate copies. Bring them in or explicitly discard them from Changes first.");
      for (const thread of own) dropThread(thread);
      processes.stopProject(project.id);
      terminals.closeProject(project.id);
      schedules.pauseProject(project.id);
      db.removeProject(project.id);
      projects.delete(project.id);
      if (settings.connectors.some((connector) => connector.scope === project.id)) {
        saveSettings({ ...settings, connectors: settings.connectors.filter((connector) => connector.scope !== project.id) });
      }
      emit({ event: "gone", kind: "project", id: project.id });
      return { ok: true };
    },

    async "thread.undoTurn"(params) {
      const thread = threadOf(params.threadId);
      if (busyState(thread)) throw new Error("wait for this thread to finish before restoring a file");
      const item = db.items(thread.id).find((entry) => entry.id === params.itemId);
      if (item?.kind !== "result" || !item.snapshots) throw new Error("that turn has no snapshot to restore from");
      const { before, after, copyPath } = item.snapshots;
      if (!inThisFolder(thread, { copyPath })) throw new Error("this snapshot was taken in a different folder");
      const { path: file, redo } = params;
      if (!item.files.includes(file)) throw new Error("Review and choose one file to restore. Changes recorded during a turn can include edits by other writers.");
      const cwd = where(thread, projectOf(thread.projectId));
      return withFileOperation([cwd], async () => {
        const wasUndone = undoneOf(item);
        if (wasUndone.has(file) !== redo) throw new Error(redo ? "nothing to redo for this file" : "this file is already undone");
        const scratch = path.join(snapshotsDir, `${thread.id}.undo.index`);
        const result = await git.undoTurn(cwd, before, after, file, scratch, redo);
        if (result.undone.length === 0) return result;
        if (redo) wasUndone.delete(file);
        else wasUndone.add(file);
        put(thread, { ...item, undone: [...wasUndone] });
        note(thread, redo ? `Restored ${file} to its version after this turn.` : `Restored ${file} to its version before this turn.`);
        const live = liveOf(thread.id);
        live.undoNote = [live.undoNote, `(Note from Arcex: the user restored ${file} to its version ${redo ? "after" : "before"} the earlier turn.)`].filter(Boolean).join(" ").slice(0, 4000);
        return result;
      });
    },
    async "thread.rewind"(params) {
      const thread = threadOf(params.threadId);
      if (busyState(thread)) throw new Error("wait for this thread to finish before rewinding");
      const items = db.items(thread.id);
      const at = items.findIndex((entry) => entry.id === params.itemId);
      const message = items[at];
      if (message?.kind !== "user") throw new Error("pick one of your messages to rewind to");
      const kept = items.slice(0, at);
      const later = items.slice(at);
      const plan = new Map<string, git.SnapshotRestore>();
      const copy = thread.worktree?.path ?? null;
      for (const entry of later) {
        if (entry.kind !== "result" || !entry.snapshots || !inThisFolder(thread, entry.snapshots)) continue;
        const undone = undoneOf(entry);
        for (const file of entry.files) {
          const expect = undone.has(file) ? entry.snapshots.before : entry.snapshots.after;
          const known = plan.get(file);
          plan.set(file, { path: file, from: known?.from ?? entry.snapshots.before, expect });
        }
      }
      const cwd = where(thread, projectOf(thread.projectId));
      const revision = createHash("sha256").update(JSON.stringify([copy, later, [...plan]])).digest("hex");
      if ("preview" in params) {
        if (params.path === undefined) return { restored: [], changedSince: [], candidates: [...plan.keys()], revision };
        const file = plan.get(params.path);
        if (!file) throw new Error("Choose a file from this rewind's preview.");
        return { restored: [], changedSince: [], revision, diff: await git.snapshotDiff(cwd, file.expect, file.from, file.path) };
      }
      if (params.revision !== revision) throw new Error("The thread changed. Open the rewind preview again.");
      const selected = [...new Set(params.paths)].map((file) => {
        const restore = plan.get(file);
        if (!restore) throw new Error("Choose files from this rewind's preview.");
        return restore;
      });
      return withFileOperation([cwd], async () => {
        const result = selected.length > 0
          ? await git.rewindFiles(cwd, selected, path.join(snapshotsDir, `${thread.id}.undo.index`))
          : { restored: [], changedSince: [] };
        if (result.changedSince.length > 0) return result;
        db.dropItemsFrom(thread.id, message.id);
        const live = liveOf(thread.id);
        closeSession(live);
        live.undoNote = undefined;
        // ACP can't trim an agent's memory, so the next message starts a fresh session that gets a short recap instead.
        const files = result.restored.length > 0 ? "The user restored selected files to their earlier versions." : "The project files were kept as they are.";
        thread.carry = thread.handoffContext ? null : freshStart(`the user rewound this conversation, so you are starting fresh. ${files}`, kept);
        if (thread.handoffContext) thread.handoffContext = kept.some((entry) => entry.kind === "user") ? handoffContext(db.handoffHistory(thread.id)) : null;
        thread.sessionId = null;
        thread.context = undefined;
        thread.queued = [];
        db.saveThread(thread);
        setState(thread, "idle");
        emit({ event: "timelineReset", threadId: thread.id });
        return { ...result, text: message.text, ...((message.attachments?.length ?? 0) > 0 ? { attachments: message.attachments } : {}) };
      });
    },
    async "thread.turnDiff"(params) {
      const thread = threadOf(params.threadId);
      const item = db.items(thread.id).find((entry) => entry.id === params.itemId);
      if (item?.kind !== "result" || !item.snapshots) throw new Error("that turn has no snapshot");
      if (!item.files.includes(params.path)) throw new Error("that file didn't change in this turn");
      if (!inThisFolder(thread, item.snapshots)) throw new Error("this snapshot was taken in a different folder");
      return { text: await git.snapshotDiff(where(thread, projectOf(thread.projectId)), item.snapshots.before, item.snapshots.after, params.path) };
    },

    async "thread.create"(params) {
      const project = projectOf(params.projectId);
      if (!enabledAgent(params.provider)) throw new Error("unknown or disabled agent");
      const attached = files.resolve(params.attachments);
      const prompt = message(params.text, attached);
      const title = prompt ? titleFrom(namedThreads(prompt, project.id)) : (attached[0]?.name.slice(0, 60) ?? "New thread");
      const thread = newThread({ projectId: project.id, provider: params.provider, model: params.model, choices: params.choices, title, state: "starting" });
      // A separate copy is made before the thread exists, so a failure leaves nothing behind.
      if (params.separate) thread.worktree = await copyFor(project, thread);
      if (params.parentId !== undefined) {
        const parent = threadOf(params.parentId);
        if (parent.projectId !== project.id) throw new Error("a side thread must be in the same project");
        thread.parentId = parent.id;
      }
      db.insertThread(thread);
      if (thread.worktree || thread.parentId) db.saveThread(thread);
      threads.set(thread.id, thread);
      const goalText = attached.length > 0 ? null : goalCommand(prompt);
      if (goalText) {
        thread.title = titleFrom(goalText);
        startGoal(thread, goalText);
      } else void run(thread, prompt, attached);
      db.clearSentDraft(project.id, "", params.text);
      return publicThread(thread);
    },

    async "thread.update"(params) {
      const thread = threadOf(params.threadId);
      if (params.archived === true && busyState(thread)) throw new Error("wait for this thread to finish before archiving it");
      if (params.model !== undefined) {
        if (busyState(thread) || changingModels.has(thread.id)) throw new Error("wait for this thread to finish before changing its model");
        const { model } = params;
        const live = lives.get(thread.id);
        const session = live?.session;
        if (live && session && (model || thread.model)) {
          changingModels.add(thread.id);
          try {
            const selected = model?.value ?? session.defaultModel ?? (await listModels(thread.provider, settings, about.dataDir)).current;
            if (!selected) throw new Error("the agent did not report a default model");
            if (selected !== session.models?.current) await session.setModel(selected);
          } catch (error) {
            if (live.session === session) closeSession(live);
            throw new Error(`The agent couldn't switch models. ${errorText(error)}`, { cause: error });
          } finally {
            changingModels.delete(thread.id);
          }
        }
        if (!threads.has(thread.id)) throw new Error("thread not found");
        thread.model = model;
      }
      if (params.choices !== undefined) {
        const wanted = params.choices;
        const session = lives.get(thread.id)?.session;
        // Settings can change mid-turn too, the way switching to plan mode works while an agent runs.
        if (session) await applyChoices(thread, session, wanted, false);
        if (threads.get(thread.id) !== thread) throw new Error("the thread changed");
        // applyChoices already wrote the mode it really used (full access or plan) into the thread.
        const modeId = session?.choices.find((entry) => entry.category === "mode")?.id;
        thread.choices = { ...thread.choices, ...wanted, ...(modeId && thread.choices[modeId] ? { [modeId]: thread.choices[modeId] } : {}) };
      }
      if (params.title !== undefined) {
        thread.title = params.title;
        thread.named = true;
      }
      if (params.archived && phone.status()?.threadId === thread.id) phone.revoke();
      thread.archived = params.archived ?? thread.archived;
      thread.pinned = params.pinned ?? thread.pinned;
      if (params.folders !== undefined) {
        const folders = foldersFrom(params.folders, projectOf(thread.projectId).cwd);
        if (folders.join("|") !== thread.folders.join("|")) {
          thread.folders = folders;
          // The agent learns its folders when its session opens, so an idle one reopens with them on the next message.
          // A running turn keeps its folders until it ends; the next message after that picks up the change.
          const live = lives.get(thread.id);
          if (live?.session && !live.turn) closeSession(live);
          else if (live?.session) live.reopen = true;
        }
      }
      saveThread(thread);
      return publicThread(thread);
    },

    "thread.remove"({ threadId }) {
      const thread = threadOf(threadId);
      notDuringFileOperation(where(thread, projectOf(thread.projectId)));
      if (busyState(thread)) throw new Error("Stop this thread before deleting it.");
      stopAsidesOf(thread.id);
      wrapping.get(thread.id)?.abort();
      closeSession(liveOf(thread.id));
      if (phone.status()?.threadId === thread.id) phone.revoke();
      const deleted = { ...thread, archived: true, deletedAt: Date.now() };
      db.saveThread(deleted);
      threads.set(thread.id, deleted);
      showThread(deleted);
      return { ok: true };
    },
    "thread.restoreDeleted"({ threadId }) {
      const thread = threads.get(threadId);
      if (!thread?.deletedAt) throw new Error("This thread is no longer in Recently deleted.");
      const restored = { ...thread, deletedAt: null, archived: false };
      db.saveThread(restored);
      threads.set(thread.id, restored);
      showThread(restored);
      return publicThread(restored);
    },
    "thread.purge"({ threadId, deletedAt }) {
      const thread = threads.get(threadId);
      if (!thread || thread.deletedAt !== deletedAt) throw new Error("Review this deletion again.");
      if (thread.worktree) throw new Error("Restore this thread and bring in or discard its separate copy first.");
      notDuringFileOperation(projectOf(thread.projectId).cwd);
      db.removeThread(thread.id);
      dropThread(thread);
      emit({ event: "gone", kind: "thread", id: thread.id });
      return { ok: true };
    },

    async "thread.search"(params) {
      if (params.query.length < 2) return [];
      return (await search.global(params.query)).filter((row) => threads.has(row.threadId) && !threads.get(row.threadId)?.deletedAt);
    },

    "thread.find"(params) {
      const thread = threadOf(params.threadId);
      return params.query ? search.find(thread.id, params.query, transient(thread.id)) : { matches: [], limited: false };
    },

    "thread.findPage"(params) {
      const thread = threadOf(params.threadId);
      return db.pageAtItem(thread.id, params.itemId);
    },

    "thread.timeline"(params) {
      const thread = threadOf(params.threadId);
      const { before } = params;
      const page = db.itemPage(thread.id, before);
      if (before !== undefined) return page;
      const live = lives.get(thread.id);
      if (!live) return page;
      const active = [live.plan, [...live.asks.values()].at(-1)?.item, [...live.questions.values()].at(-1)?.item]
        .filter((item): item is NonNullable<typeof item> => !!item && !page.items.some((entry) => entry.id === item.id));
      return { ...page, items: [...page.items, ...transient(thread.id)], active };
    },

    "thread.items"(params) {
      const thread = threadOf(params.threadId);
      const items = db.items(thread.id);
      const reply = lives.get(thread.id)?.say;
      return reply ? [...items, reply] : items;
    },

    async "thread.aside"(params) {
      const thread = threadOf(params.threadId);
      if (thread.handoffContext) throw new Error("finish the continuation before asking aside");
      const question = params.text;
      if (!thread.sessionId) throw new Error("send the thread's first message before asking aside");
      stopAsidesOf(thread.id);
      const project = projectOf(thread.projectId);
      const asideId = randomUUID();
      const stop = new AbortController();
      const entry: { threadId: string; session: AgentSession | null; stop: AbortController } = { threadId: thread.id, session: null, stop };
      asides.set(asideId, entry);
      let answer = "";
      const send = (state: "working" | "done" | "failed", error?: string) =>
        emit({ event: "aside", threadId: thread.id, asideId, text: answer, state, ...(error ? { error } : {}) });
      send("working");
      void (async () => {
        try {
          const prompt = `(A side question from the user. Answer it briefly from what you already know about this conversation and project. Don't change any files or start new work; this answer won't be part of the main thread.)

${question}`;
          await askFork(thread, project, prompt, stop, (text) => {
            answer = text;
            send("working");
          }, (session) => (entry.session = session));
          if (!stop.signal.aborted) send("done");
        } catch (error) {
          if (!stop.signal.aborted) send("failed", errorText(error).slice(0, 300));
        } finally {
          asides.delete(asideId);
        }
      })();
      return { asideId };
    },

    async "thread.stopTask"(params) {
      const thread = threadOf(params.threadId);
      const live = lives.get(thread.id);
      const task = live?.tasks?.get(params.taskId);
      if (!task || task.state !== "running") return { ok: true as const };
      if (!live?.session || !task.canStop) throw new Error("this background task can't be stopped from Arcex");
      await live.session.stopTask(task.id);
      return { ok: true as const };
    },

    async "thread.side"(params) {
      const parent = threadOf(params.threadId);
      const card = "itemId" in params ? db.items(parent.id).find((entry) => entry.id === params.itemId) : undefined;
      if ("itemId" in params && (card?.kind !== "suggest" || card.dismissed)) throw new Error("that suggestion is gone");
      if (card?.kind === "suggest" && card.started) return publicThread(threadOf(card.started));
      const words = card?.kind === "suggest" ? card.prompt : "text" in params ? params.text : "";
      const start = { projectId: parent.projectId, provider: parent.provider, model: parent.model, choices: parent.choices, text: words, parentId: parent.id, attachments: [], separate: false };
      // Side work goes in its own copy so it can't collide with the parent. A project with no saved version yet can't
      // have one, so then it shares the project folder.
      let shared = "";
      const child = await Promise.resolve().then(() => handlers["thread.create"]({ ...start, separate: true })).catch(async (error: unknown) => {
        if (!/save a version/.test(String(error))) throw error;
        shared = "This side thread works in the project folder, beside its parent, because the project has no saved version to copy yet.";
        return handlers["thread.create"](start);
      });
      const row = threadOf(child.id);
      if (card?.kind === "suggest") {
        row.title = card.title;
        db.saveThread(row);
        put(parent, { ...card, started: row.id });
      }
      note(row, shared || `A side thread of “${parent.title}”.`);
      showThread(row);
      return publicThread(row);
    },
    async "thread.fork"(params) {
      const source = threadOf(params.threadId);
      const project = projectOf(source.projectId);
      const all = db.items(source.id);
      const at = params.itemId === undefined ? all.length - 1 : all.findIndex((entry) => entry.id === params.itemId);
      if (at < 0) throw new Error(all.length > 0 ? "that message is gone" : "this thread has nothing to copy yet");
      // A fork at a user message keeps the agent's answer to it too, so it ends on a finished turn.
      let end = at;
      if (all[at]?.kind === "user") while (end + 1 < all.length && all[end + 1]?.kind !== "user") end++;
      const whole = end === all.length - 1;
      if (whole && busyState(source)) throw new Error("wait for this thread to finish, or fork from an earlier message");
      // Cards waiting on an answer, and side-thread suggestions, belong to the original.
      const kept = all.slice(0, end + 1).filter((entry) => entry.kind !== "suggest" && !(entry.kind === "note" && entry.text.startsWith("Forked from")) && !((entry.kind === "ask" || entry.kind === "question") && entry.answer === null));
      const thread = newThread({
        projectId: project.id, provider: source.provider, model: source.model, choices: { ...source.choices }, folders: [...source.folders],
        title: `${source.title.replace(/ \(fork\)$/, "").slice(0, 70)} (fork)`, state: "idle",
      });
      if (params.separate) thread.worktree = await copyFor(project, thread);
      // The agent keeps its full memory when the fork is of the whole thread in the same folder and it can fork a
      // session (ACP `session/fork`, no model call). Otherwise its next session starts with a recap.
      if (whole && !thread.worktree && source.sessionId) {
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(new Error("timed out")), 60_000);
        try {
          const session = await openFork(thread, project.cwd, source.sessionId, stop.signal);
          thread.sessionId = session.sessionId;
          session.close();
        } catch {
          thread.sessionId = null;
        } finally {
          clearTimeout(timer);
        }
      }
      if (!thread.sessionId) {
        const place = thread.worktree ? `You work in a separate copy of the project, ${thread.worktree.path}, so your changes stay apart from the project folder.` : "The project files are as they are now, which may include later changes.";
        thread.carry = freshStart(`the user copied an earlier conversation into this new thread, so you are starting fresh. ${place}`, kept);
      }
      db.insertThread(thread);
      db.saveThread(thread);
      for (const entry of kept) db.saveItem(thread.id, entry);
      db.saveItem(thread.id, { id: randomUUID(), kind: "note", text: `Forked from “${source.title}”${thread.worktree ? " into a separate copy" : ""}.` });
      threads.set(thread.id, thread);
      showThread(thread);
      return publicThread(thread);
    },
    "thread.dismissSuggestion"(params) {
      const thread = threadOf(params.threadId);
      const card = db.items(thread.id).find((entry) => entry.id === params.itemId);
      if (card?.kind === "suggest" && !card.started) put(thread, { ...card, dismissed: true });
      return { ok: true as const };
    },
    async "thread.copyReview"({ threadId }) {
      const thread = threadOf(threadId);
      return reviewCopy(projectOf(thread.projectId).cwd, thread.worktree);
    },
    async "thread.moveToCopy"({ threadId, token }) {
      const thread = threadOf(threadId);
      const project = projectOf(thread.projectId);
      if (thread.worktree || thread.archived || thread.handoffContext || thread.queued.length || changingModels.has(threadId)) {
        throw new Error("Finish pending changes and empty the queue before moving this thread.");
      }
      return withFileOperation([project.cwd], async () => {
        const review = await reviewCopy(project.cwd, null);
        if (review.changed || token !== review.token) throw new Error("The project changed. Save local changes and review the move again.");
        const copy = await copyFor(project, thread);
        if (copy.base !== token) {
          await removeCopy(project.cwd, copy);
          throw new Error("The project changed. Review the move again.");
        }
        stopAsidesOf(thread.id);
        wrapping.get(thread.id)?.abort();
        closeSession(liveOf(thread.id));
        thread.worktree = copy;
        thread.sessionId = null;
        thread.context = undefined;
        thread.carry = freshStart("You are starting a new session in a separate copy at " + copy.path + ". Work there instead of the original project.", db.items(thread.id));
        saveThread(thread);
        note(thread, "Moved to a separate copy. Your next message starts a fresh agent session with a recap of this conversation.");
        return { ok: true as const };
      });
    },
    async "thread.copyChanges"(params) {
      const thread = threadOf(params.threadId);
      return thread.worktree ? copyChanges(thread.worktree) : [];
    },
    async "thread.copyDiff"(params) {
      const thread = threadOf(params.threadId);
      if (!thread.worktree) throw new Error("this thread has no separate copy");
      return { text: await copyDiff(thread.worktree, params.path) };
    },
    async "thread.bringIn"(params) {
      const thread = threadOf(params.threadId);
      const copy = thread.worktree;
      if (!copy) throw new Error("this thread has no separate copy");
      const project = projectOf(thread.projectId);
      return withFileOperation([project.cwd, copy.path], async () => {
        const result = await bringIn(project.cwd, copy);
        if (result.blocked.length > 0) return result;
        await leaveCopy(thread, project, result.files.length > 0
          ? `Brought ${result.files.length === 1 ? "1 changed file" : `${result.files.length} changed files`} into the project folder as unsaved changes.${result.overlaps.length > 0 ? ` Both versions are marked in ${result.overlaps.length === 1 ? result.overlaps[0] : `${result.overlaps.length} files`}.` : ""} This thread now works in the project folder.`
          : "The separate copy had no changes to bring in. This thread now works in the project folder.", "brought into the project folder");
        return result;
      });
    },
    async "thread.discardCopy"(params) {
      const thread = threadOf(params.threadId);
      if (!thread.worktree) return { ok: true as const };
      const project = projectOf(thread.projectId);
      const copy = thread.worktree;
      return withFileOperation([project.cwd, copy.path], async () => {
        if ((await reviewCopy(project.cwd, copy)).token !== params.token) throw new Error("The copy changed. Review it again before discarding.");
        await leaveCopy(thread, project, "Discarded the separate copy and its changes. This thread now works in the project folder.", "discarded");
        return { ok: true as const };
      });
    },

    "thread.asideStop": (params) => ok(stopAside(params.asideId)),

    "thread.continue"(params) {
      const source = threadOf(params.threadId);
      if (params.source !== source.provider) throw new Error("the agent changed. Choose the agent again");
      const from = providerFamily(source.provider, settings);
      const target = agentList(settings).find((agent) => agent.id === params.target && !agent.disabled);
      const to = target && (target.providerFamily ?? target.id);
      if (!target || !((from === "claude" && to === "codex") || (from === "codex" && to === "claude"))) {
        throw new Error("choose an enabled Claude or Codex account from the other agent");
      }
      if (source.archived) throw new Error("restore this thread before continuing it");
      if (busyState(source) || changingModels.has(source.id)) throw new Error("wait for the thread to finish first");
      if (source.queued.length > 0) throw new Error("remove queued messages before switching agents");
      if (source.goal && ["working", "paused", "limit"].includes(source.goal.state)) throw new Error("stop the thread's goal before switching agents");
      const project = projectOf(source.projectId);
      notDuringFileOperation(where(source, project));
      const live = lives.get(source.id);
      if ([...(live?.tasks?.values() ?? [])].some((task) => task.state === "running")) throw new Error("stop the thread's background tasks before switching agents");
      const attached = files.resolve(params.attachments);
      const prompt = message(params.text, attached);
      const history = db.handoffHistory(source.id);
      if (!history.first) throw new Error("send a message in this thread before switching agents");
      const now = Date.now();
      const thread: ThreadRow = {
        ...source, provider: target.id, model: null, choices: {}, sessionId: null, context: undefined,
        carry: null, handoffContext: handoffContext(history), updatedAt: now, state: "starting",
      };
      const note: Item = { id: randomUUID(), kind: "note", text: `Continued with ${target.name} from ${nameOf(source.provider)}.`, at: now };
      const user: Item = { id: randomUUID(), kind: "user", text: prompt, ...(attached.length > 0 ? { attachments: attached } : {}), at: now };
      const { noteSeq, userSeq } = db.startHandoff(thread, { note, user, draft: params.text });
      wrapping.get(source.id)?.abort();
      stopAsidesOf(source.id);
      if (live) closeSession(live);
      lives.delete(thread.id);
      threads.set(thread.id, thread);
      emit({ event: "item", threadId: thread.id, item: note, seq: noteSeq });
      emit({ event: "item", threadId: thread.id, item: user, seq: userSeq });
      void run(thread, prompt, attached, true);
      return { ok: true };
    },

    async "thread.prompt"(params) {
      const thread = threadOf(params.threadId);
      if ((thread.handoffContext || params.expectedProvider !== undefined) && params.expectedProvider !== thread.provider) throw new Error("the agent changed. Review the recipient before sending again");
      if (thread.handoffContext && busyState(thread)) throw new Error("wait for the first continuation turn to finish");
      notDuringFileOperation(where(thread, projectOf(thread.projectId)));
      const attached = files.resolve(params.attachments);
      const sent = <T extends object>(result: T) => {
        db.clearSentDraft(thread.projectId, thread.id, params.text);
        return { ok: true as const, ...result };
      };
      const live = lives.get(thread.id);
      const session = live?.session;
      // Steering adds the message to the turn under way, the way typing into a running Claude Code or Codex session does.
      if (params.steer && session?.steering && live?.turn && !live.turn.signal.aborted && (thread.state === "working" || thread.state === "needs_you")) {
        const text = message(params.text, attached);
        const project = projectOf(thread.projectId);
        schedules.override(thread.id);
        const outcome = await session.steer([...files.blocks(text, attached, session.promptCapabilities), ...mentionLinks(where(thread, project), text, session.promptCapabilities), ...threadContext(thread, text)]).catch(() => "later" as const);
        if (outcome === "steered" && lives.get(thread.id)?.session === session) {
          // The reply so far ends here, so what the agent says next shows after the new message.
          endSay(thread);
          put(thread, attached.length > 0 ? { id: randomUUID(), kind: "user", text, attachments: attached } : { id: randomUUID(), kind: "user", text });
          return sent({ steered: true });
        }
      }
      if (busyState(thread) && (params.queue || params.steer)) {
        if (thread.queued.length >= 10) throw new Error("ten messages are already waiting. Remove one first");
        schedules.override(thread.id);
        thread.queued = [...thread.queued, { id: randomUUID(), text: message(params.text, attached), attachments: attached }];
        saveThread(thread);
        return sent({ queued: true });
      }
      if (busyState(thread)) throw new Error("this thread is still working");
      if (changingModels.has(thread.id)) throw new Error("wait for the model to finish switching");
      const goalText = thread.handoffContext || params.attachments.length > 0 ? null : goalCommand(params.text);
      if (goalText) startGoal(thread, goalText);
      else void run(thread, message(params.text, attached), attached);
      return sent({});
    },

    "thread.unqueue"(params) {
      const thread = threadOf(params.threadId);
      const removed = thread.queued.find((entry) => entry.id === params.messageId);
      if (!removed) throw new Error("that message already went out");
      thread.queued = thread.queued.filter((entry) => entry.id !== params.messageId);
      saveThread(thread);
      return removed;
    },

    "thread.swapQueued"(params) {
      const thread = threadOf(params.threadId);
      const queue = [...thread.queued];
      const index = queue.findIndex((entry) => entry.id === params.firstId);
      const first = queue[index];
      const second = queue[index + 1];
      if (!first || !second || second.id !== params.secondId) throw new Error("the queue changed. Check the order and try again");
      queue.splice(index, 2, second, first);
      thread.queued = queue;
      saveThread(thread);
      return ok();
    },

    "thread.editQueued"(params) {
      const thread = threadOf(params.threadId);
      const entry = thread.queued.find((item) => item.id === params.messageId);
      if (!entry || entry.text !== params.expectedText) throw new Error("that queued message changed or already went out");
      const text = message(params.text, entry.attachments);
      thread.queued = thread.queued.map((item) => item === entry ? { ...entry, text } : item);
      saveThread(thread);
      return ok();
    },

    "thread.cancel"(params) {
      const thread = threadOf(params.threadId);
      const live = lives.get(thread.id);
      if (!live?.turn || live.turn.signal.aborted) return { ok: true };
      live.turn.abort();
      setState(thread, "stopping");
      dismissAsks(thread, live, "Turn stopped");
      if (live.session) {
        void live.session.cancel().catch(() => {});
        live.stopTimer = setTimeout(() => {
          put(thread, { id: randomUUID(), kind: "error", text: "The agent did not confirm it stopped. Arcex disconnected it. Check the project for partial changes before continuing." });
          live.turnFailure = "interrupted";
          closeSession(live);
        }, 5000);
      }
      return { ok: true };
    },

    "attachment.add": (params) => files.add(params),

    "ask.answer"(params) {
      const thread = threadOf(params.threadId);
      const pending = liveOf(thread.id).asks.get(params.itemId);
      if (!pending) throw new Error("that request is no longer waiting");
      const option = params.optionId === null ? null : pending.item.options.find((o) => o.id === params.optionId);
      if (option === undefined) throw new Error("unknown choice");
      liveOf(thread.id).asks.delete(pending.item.id);
      pending.item.answer = option ? option.name : "Not now";
      put(thread, pending.item);
      setState(thread, waiting(thread.id) ? "needs_you" : "working");
      pending.resolve({ outcome: option ? { outcome: "selected", optionId: option.id } : { outcome: "cancelled" } });
      return { ok: true };
    },

    "question.answer"(params) {
      const thread = threadOf(params.threadId);
      const live = liveOf(thread.id);
      const pending = live.questions.get(params.itemId);
      if (!pending) throw new Error("that question is no longer waiting");
      const content = params.answers ? contentOf(pending.schema, params.answers) : null;
      live.questions.delete(pending.item.id);
      pending.item.answer = content && Object.keys(content).length > 0 ? summaryOf(pending.item.questions, content) : "Skipped";
      put(thread, pending.item);
      setState(thread, waiting(thread.id) ? "needs_you" : "working");
      // Skipping declines the form: Claude reads that as "the user skipped" and carries on.
      pending.resolve(content && Object.keys(content).length > 0 ? { action: "accept", content } : { action: "decline" });
      return { ok: true };
    },
  };

  /** Runs a request already checked against its schema. */
  async function runRequest(request: Request): Promise<unknown> {
    if (!Object.hasOwn(handlers, request.method)) throw new Error("unknown request");
    // TypeScript can't tie a union's method to its own handler, so the one call goes through `never`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parseRequest checked params against this method's own schema
    return handlers[request.method as keyof typeof handlers](request.params as never);
  }

  /** An agent's browser tool call, from the Arcex connector. It only ever reaches the project's own Browser tab. */
  async function browse({ projectId, call }: BrowserRequest): Promise<unknown> {
    const project = projectOf(projectId);
    if (!extras.browser) throw new Error("The browser is only available in the Arcex desktop app.");
    const { action, ...args } = call;
    if (call.action === "open") {
      const url = new URL(call.url).href;
      Object.assign(args, { url, reload: project.previewUrl === url });
      await handlers["project.setPreview"]({ projectId: project.id, url });
    }
    emit({ event: "browse", projectId: project.id });
    return extras.browser.act(action, args);
  }

  return {
    browse,
    suggest,
    revokePhone: phone.revoke,
    runSchedule: (id: string) => schedules.run(id),
    /** True while any thread is working or a wrap-up is being written; a scheduled run waits for this before exiting. */
    busy: () => schedules.busy() || [...threads.values()].some(busyState) || wrapping.size > 0,
    /** An agent's icon from the directory, as SVG text, or null. */
    agentIcon: (id: string) => directory.icon(id),
    /** A stored image for a thumbnail, or null. */
    attachmentImage: (id: string) => files.image(id),
    /** S12: the project's own site icon (its favicon), for the sidebar, or null. */
    projectIcon: (id: string) => {
      const project = projects.get(id);
      return project ? projectIcon(project.cwd) : null;
    },
    run: runRequest,
    /** Checks a request against its schema, then runs it. */
    handle: async (method: string, raw: unknown) => runRequest(parseRequest(method, raw)),
    close() {
      phone.revoke();
      schedules.stop();
      closeApps();
      speech.close();
      search.close();
      processes.close();
      terminals.closeAll();
      for (const live of lives.values()) {
        clearTimeout(live.stopTimer);
        live.turn?.abort();
        closeSession(live);
      }
    },
  };
}
