import { useSyncExternalStore } from "react";
import type { ProcessInfo, About, Agent, Attachment, DesktopAccount, DesktopAccountRecovery, DraftTarget, EventMessage, Method, Project, Requests, ResponseMessage, Settings, SlashCommand, SpeechState, Thread, TimelinePage, UsageLimit } from "@arcex/contracts";

export type Timeline = TimelinePage & { loaded: boolean; loading: boolean; problem: string | null };
type ItemChange = Extract<EventMessage, { event: "item" | "itemRemoved" }>;

export type State = {
  /** Workspace data stays hidden until the engine verifies the account again. */
  status: "connecting" | "ready" | "reconnecting" | "lost";
  account: DesktopAccount | null | undefined;
  accountProblem: string;
  accountRecovery?: DesktopAccountRecovery;
  workspaceProblem: boolean;
  agents: Agent[];
  projects: Project[];
  threads: Thread[];
  settings: Settings | null;
  about: About | null;
  drafts: Record<string, string>;
  unassignedDraft: string;
  draftFiles: Record<string, Attachment[]>;
  /** Only the timelines shown in the conversation panes. */
  timelines: Record<string, Timeline>;
  /** The last time an agent used a project's browser, so the Browser tab can be shown. */
  browse: { projectId: string; at: number } | null;
  /** Voice dictation's model, once the client has asked about it. */
  speech: SpeechState | null;
  /** Slash commands an agent reported during a thread, newer than the list read when it was first asked. */
  commands: Record<string, SlashCommand[]>;
  /** Runs of project scripts, by run id. */
  processes: Record<string, ProcessInfo>;
  /** Plan limits agents reported, by agent id. */
  limits: Record<string, UsageLimit>;
};

const emptyWorkspace = { workspaceProblem: false, agents: [], projects: [], threads: [], settings: null, about: null, timelines: {}, drafts: {}, unassignedDraft: "", draftFiles: {}, browse: null, speech: null, commands: {}, processes: {}, limits: {} };
let state: State = { ...emptyWorkspace, account: undefined, accountProblem: "", status: "connecting" };
const listeners = new Set<() => void>();
const set = (next: Partial<State>) => {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
};

/** Terminal output goes straight to whoever shows it, not through the app's state. */
const terminalListeners = new Set<(message: { id: string; data?: string; exit?: number }) => void>();
export function onTerminal(listener: (message: { id: string; data?: string; exit?: number }) => void): () => void {
  terminalListeners.add(listener);
  return () => terminalListeners.delete(listener);
}

export const useStore = () =>
  useSyncExternalStore((listener) => (listeners.add(listener), () => listeners.delete(listener)), () => state);

// The engine serves the built client itself. In development the client runs on Vite and the engine on its default port.
const address = import.meta.env.DEV ? "ws://127.0.0.1:4517" : `ws://${location.host}`;
let socket: WebSocket | undefined;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
const unsavedDrafts = new Map<string, DraftTarget & { text: string }>();
// Keep unsynced text and uploaded file references only in this window, outside the locked store.
let pausedComposer: { owner: string; unassignedDraft: string; draftFiles: State["draftFiles"] } | undefined;
function pauseComposer() {
  if (!state.account || !state.settings) return;
  pausedComposer = { owner: state.account.id, unassignedDraft: state.unassignedDraft, draftFiles: state.draftFiles };
}
let nextId = 1;

export function call<M extends Method>(method: M, params: Requests[M]["params"]): Promise<Requests[M]["result"]> {
  return new Promise((resolve, reject) => {
    if (socket?.readyState !== WebSocket.OPEN) return reject(new Error("Arcex is disconnected. Reconnect and try again."));
    const id = nextId++;
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

const upsert = <T extends { id: string }>(list: T[], value: T) =>
  list.some((entry) => entry.id === value.id) ? list.map((entry) => (entry.id === value.id ? value : entry)) : [...list, value];

// A dropped connection is retried on its own, quickly at first and then every few seconds, for as long as the app is open.
let attempts = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let lostTimer: ReturnType<typeof setTimeout> | undefined;
let restarting = false;
const SHOW_PROBLEM_AFTER = 8000;

function connected() {
  attempts = 0;
  clearTimeout(lostTimer);
  lostTimer = undefined;
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  const delay = Math.min(250 * 2 ** attempts, 4000);
  attempts++;
  retryTimer = setTimeout(() => void retry(), delay);
}

async function retry() {
  if (restarting || (socket && socket.readyState !== WebSocket.CLOSED)) return;
  clearTimeout(retryTimer);
  restarting = true;
  try {
    // In the desktop app this restarts the engine if it has stopped.
    await window.arcex?.ensureEngine();
  } catch {
    // Keep trying; the socket attempt below decides what happens next.
  } finally {
    restarting = false;
  }
  connect();
}

let workspaceLoad = 0;
async function readWorkspace() {
  const attempt = ++workspaceLoad;
  const accountId = state.account?.id;
  try {
    const snapshot = await call("state.get", {});
    if (workspaceLoad !== attempt || state.account?.id !== accountId || !state.account) return;
    const drafts = { ...snapshot.drafts };
    for (const [key, draft] of unsavedDrafts) drafts[key] = draft.text;
    connected();
    const { draftFiles, unassignedDraft } = pausedComposer ?? state;
    pausedComposer = undefined;
    set({ ...snapshot, workspaceProblem: false, status: "ready", drafts, draftFiles, unassignedDraft, timelines: {} });
    for (const key of unsavedDrafts.keys()) void persistDraft(key);
    // The workspace is already live. Never replay its snapshot over newer changes.
    const [runs, limits] = await Promise.all([
      call("process.list", {}).catch(() => []),
      call("agents.limits", {}).catch(() => ({})),
    ]);
    if (workspaceLoad !== attempt || state.account?.id !== accountId || !state.account) return;
    set({
      processes: { ...Object.fromEntries(runs.map((run) => [run.id, run])), ...state.processes },
      limits: { ...limits, ...state.limits },
    });
  } catch (error) {
    if (workspaceLoad !== attempt || !state.account) return;
    if (error instanceof Error && error.message === "Arcex could not open this workspace.") {
      connected();
      set({ workspaceProblem: true, status: "ready" });
    } else socket?.close();
  }
}

function updateAccount(account: DesktopAccount | null, problem = "", recovery?: DesktopAccountRecovery) {
  const changed = state.account?.id !== account?.id;
  if (changed) pauseComposer();
  const signedOut = !account && !recovery;
  if (signedOut || (account && changed && pausedComposer?.owner !== account.id)) {
    pausedComposer = undefined;
    unsavedDrafts.clear();
  }
  if (!account) {
    connected();
    ++workspaceLoad;
    openTimelines.clear();
    timelineLoads.clear();
    window.arcex?.setWorking?.(0, false);
    window.arcex?.lockWorkspace?.();
    set({ ...emptyWorkspace, account, accountProblem: problem, accountRecovery: recovery, status: "ready" });
    return;
  }
  set({ ...(changed ? emptyWorkspace : {}), account, accountProblem: problem, accountRecovery: recovery });
  if (changed || state.status !== "ready" || !state.settings) void readWorkspace();
}

function connect() {
  clearTimeout(retryTimer);
  const connection = new WebSocket(address);
  socket = connection;
  const timeout = setTimeout(() => connection.close(), 8000);
  connection.onopen = async () => {
    clearTimeout(timeout);
    const version = accountVersion;
    try {
      const result = await call("account.status", { refresh: false });
      if (version === accountVersion && connection === socket && connection.readyState === WebSocket.OPEN) {
        updateAccount(result.account, result.recovery?.problem ?? "", result.recovery);
      }
    } catch (error) {
      if (version === accountVersion && connection === socket && connection.readyState === WebSocket.OPEN) updateAccount(null, error instanceof Error ? error.message : String(error));
    }
  };
  connection.onclose = () => {
    clearTimeout(timeout);
    if (connection !== socket) return;
    ++workspaceLoad;
    for (const request of pending.values()) request.reject(new Error("Arcex is reconnecting. Try again in a moment."));
    pending.clear();
    openTimelines.clear();
    timelineLoads.clear();
    pauseComposer();
    window.arcex?.lockWorkspace?.();
    set({ ...emptyWorkspace, account: undefined, accountProblem: "", accountRecovery: undefined, status: state.status === "lost" ? "lost" : "reconnecting" });
    lostTimer ??= setTimeout(() => set({ status: "lost" }), SHOW_PROBLEM_AFTER);
    scheduleRetry();
  };
  connection.onmessage = (message) => { if (connection === socket) receive(message); };
}

/** Try again now instead of waiting for the next automatic attempt. */
export async function reconnect() {
  if (state.status === "ready" || socket?.readyState === WebSocket.CONNECTING) return;
  attempts = 0;
  await retry();
}

window.addEventListener("focus", () => void reconnect());
window.addEventListener("online", () => {
  if (state.status !== "ready") void reconnect();
  else if (state.accountRecovery?.offline) void call("account.status", { refresh: "online" }).catch(() => {});
});

let accountVersion = 0;
function receive({ data }: MessageEvent) {
  const message = JSON.parse(data as string) as ResponseMessage | EventMessage;
  if (!("event" in message)) {
    const waiting = pending.get(message.id);
    pending.delete(message.id);
    if ("error" in message) waiting?.reject(new Error(message.error));
    else waiting?.resolve(message.result);
    return;
  }
  if (message.event === "accountChanged") {
    ++accountVersion;
    updateAccount(message.account, message.problem, message.recovery);
    return;
  }
  if (!state.account) return;
  if (message.event === "project") set({ projects: upsert(state.projects, message.project) });
  else if (message.event === "thread") set({ threads: upsert(state.threads, message.thread) });
  else if (message.event === "speech") set({ speech: message.speech });
  else if (message.event === "terminal") for (const listener of terminalListeners) listener({ id: message.id, data: message.data });
  else if (message.event === "terminalExit") for (const listener of terminalListeners) listener({ id: message.id, exit: message.code });
  else if (message.event === "process") set({ processes: { ...state.processes, [message.process.id]: message.process } });
  // Side questions live in their own box, not the store. Aside.tsx listens for this.
  else if (message.event === "aside") window.dispatchEvent(new CustomEvent("arcex:aside", { detail: message }));
  // The Schedules page listens for this; schedules aren't kept in the store.
  else if (message.event === "schedules") window.dispatchEvent(new CustomEvent("arcex:schedules", { detail: message.schedules }));
  else if (message.event === "limit") set({ limits: { ...state.limits, [message.agentId]: message.limit } });
  // Plan usage lives in usage.ts, which every usage view shares.
  else if (message.event === "planUsage") window.dispatchEvent(new CustomEvent("arcex:plan-usage", { detail: message.usage }));
  else if (message.event === "commands") set({ commands: { ...state.commands, [message.agentId]: message.commands } });
  else if (message.event === "browse") set({ browse: { projectId: message.projectId, at: Date.now() } });
  else if (message.event === "settings") set({ settings: message.settings, agents: message.agents });
  else if (message.event === "gone") {
    if (message.kind === "thread") set({ threads: state.threads.filter((t) => t.id !== message.id) });
    else set({ projects: state.projects.filter((p) => p.id !== message.id), threads: state.threads.filter((t) => t.projectId !== message.id) });
  } else if (message.event === "timelineReset" || message.event === "items") {
    if (!openTimelines.has(message.threadId)) return;
    timelineLoads.delete(message.threadId);
    setTimeline(message.threadId, EMPTY_TIMELINE);
    void loadTimeline(message.threadId);
  } else if (message.event === "item" || message.event === "itemRemoved") {
    const { threadId } = message;
    if (!openTimelines.has(threadId)) return;
    const itemId = message.event === "item" ? message.item.id : message.itemId;
    timelineLoads.get(threadId)?.changes.set(itemId, message);
    const timeline = state.timelines[threadId];
    if (timeline?.loaded) setTimeline(threadId, applyChange(timeline, message));
  }
}

const EMPTY_TIMELINE: Timeline = { items: [], before: null, leadingUser: null, loaded: false, loading: false, problem: null };
let openTimelines = new Set<string>();
const timelineLoads = new Map<string, { changes: Map<string, ItemChange> }>();

function setTimeline(threadId: string, timeline: Timeline) {
  set({ timelines: { ...state.timelines, [threadId]: timeline } });
}

function applyChange<T extends TimelinePage>(page: T, change: ItemChange): T {
  if (change.event === "itemRemoved") return { ...page, items: page.items.filter((item) => item.id !== change.itemId) };
  const { item, seq } = change;
  // An old result or tool call can change in place. Wait for its page instead of treating it as new output.
  const known = page.items.some((entry) => entry.id === item.id);
  const items = !known && seq !== undefined && page.before !== null && seq < page.before
    ? page.items : upsert(page.items, item);
  const active = item.kind === "user" && !known ? [] : page.active?.map((entry) => entry.id === item.id ? item : entry);
  return { ...page, items, active };
}

export function showTimelines(...ids: (string | undefined)[]) {
  openTimelines = new Set(ids.filter((id): id is string => id !== undefined));
  const closed = Object.keys(state.timelines).filter((id) => !openTimelines.has(id));
  if (closed.length) {
    const timelines = { ...state.timelines };
    for (const id of closed) {
      delete timelines[id];
      timelineLoads.delete(id);
    }
    set({ timelines });
  }
  for (const id of openTimelines) {
    if (!state.timelines[id]?.loaded) void loadTimeline(id);
  }
}

export async function loadTimeline(threadId: string, older = false) {
  if (state.status !== "ready" || !openTimelines.has(threadId) || timelineLoads.has(threadId)) return;
  const previous = state.timelines[threadId] ?? EMPTY_TIMELINE;
  if (older && previous.before === null) return;
  const request = { changes: new Map<string, ItemChange>() };
  timelineLoads.set(threadId, request);
  setTimeline(threadId, { ...previous, loading: true, problem: null });
  try {
    const page = await call("thread.timeline", { threadId, ...(older && previous.before !== null ? { before: previous.before } : {}) });
    if (timelineLoads.get(threadId) !== request) return;
    const current = state.timelines[threadId]!;
    const combined = older
      ? { ...page, items: [...page.items, ...current.items], active: current.active }
      : page;
    const merged = [...request.changes.values()].reduce(applyChange, combined);
    timelineLoads.delete(threadId);
    setTimeline(threadId, { ...merged, loaded: true, loading: false, problem: null });
    return merged;
  } catch (error) {
    if (timelineLoads.get(threadId) !== request) return;
    const current = state.timelines[threadId]!;
    timelineLoads.delete(threadId);
    setTimeline(threadId, { ...current, loading: false, problem: error instanceof Error ? error.message : String(error) });
  }
}

async function persistDraft(key: string) {
  const draft = unsavedDrafts.get(key);
  if (!draft || !state.account || !state.settings || state.status !== "ready") return;
  try {
    await call("draft.set", draft);
    if (unsavedDrafts.get(key) === draft) unsavedDrafts.delete(key);
  } catch {
    // Keep the latest draft in memory and sync it when the connection is restored.
  }
}

export function saveDraft(target: DraftTarget, value: string) {
  if (!state.account || !state.settings) return;
  const key = target.threadId ?? target.projectId;
  if ((state.drafts[key] ?? "") === value) return;
  unsavedDrafts.set(key, { ...target, text: value });
  set({ drafts: { ...state.drafts, [key]: value } });
  void persistDraft(key);
}

export function setUnassignedDraft(unassignedDraft: string) {
  if (state.account && state.settings) set({ unassignedDraft });
}

export function activeWorkspace(owner: string | undefined) {
  return !!owner && owner === state.account?.id && !!state.settings && state.status === "ready";
}

export function setDraftFiles(owner: string | undefined, key: string, next: Attachment[] | ((current: Attachment[]) => Attachment[])) {
  if (!activeWorkspace(owner)) return;
  const files = typeof next === "function" ? next(state.draftFiles[key] ?? []) : next;
  set({ draftFiles: { ...state.draftFiles, [key]: files } });
}

export function clearSentDraft(target: DraftTarget, sent: string) {
  const key = target.threadId ?? target.projectId;
  if (state.drafts[key] !== sent) return;
  unsavedDrafts.delete(key);
  set({ drafts: { ...state.drafts, [key]: "" } });
}

connect();
