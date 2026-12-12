// Plan usage for every agent account, shared by the Usage page, the sidebar and the details rail. Read from the engine,
// which asks each maker's own CLI (cached there), and kept fresh every few minutes while Arcex is open.
import { useEffect, useState } from "react";
import type { PlanUsage, PlanUsageWindow } from "@arcex/contracts";

// A fresh reading for one account, sent by the engine after a turn on it or a reset.
window.addEventListener("arcex:plan-usage", (event) => {
  const detail = (event as CustomEvent<PlanUsage>).detail;
  if (!detail?.agentId) return;
  const usage = reading(detail);
  const list = state.usage ?? [];
  set({ usage: list.some((entry) => entry.agentId === usage.agentId) ? list.map((entry) => entry.agentId === usage.agentId ? usage : entry) : [...list, usage] });
});
// Back to the window after a while: check again, as the makers' own apps do.
let lastCheck = 0;
window.addEventListener("focus", () => {
  if (listeners.size && Date.now() - lastCheck > 60_000) void checkUsage();
});
import { call, useStore } from "./store.ts";

type State = { usage: PlanUsage[] | null; checking: boolean; failed: boolean; notice: string | null };
let state: State = { usage: null, checking: false, failed: false, notice: null };
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let request = 0;
let owner: string | undefined;

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

// A failed refresh must not re-enable a reset from an older cached response.
const invalidated = new Map<string, number>();
function lastReported(entry: PlanUsage): PlanUsage {
  if (entry.status !== "available") return entry;
  invalidated.set(entry.agentId, Math.max(entry.checkedAt, invalidated.get(entry.agentId) ?? 0));
  return { ...entry, status: "stale", resets: undefined };
}

function reading(entry: PlanUsage): PlanUsage {
  const previous = invalidated.get(entry.agentId);
  if (previous === undefined) return entry;
  if (entry.checkedAt <= previous) return lastReported(entry);
  if (entry.status === "available") invalidated.delete(entry.agentId);
  return entry;
}

// An open menu or a second click must still point to the same fresh account reading.
export function reserveReset(entry: PlanUsage): boolean {
  if (state.checking || entry.status !== "available" || !entry.resets?.available || !state.usage?.includes(entry)) return false;
  set({ usage: state.usage.map((item) => item === entry ? lastReported(item) : item) });
  return true;
}

export async function checkUsage(refresh = false) {
  const id = ++request;
  lastCheck = Date.now();
  set({ checking: true, failed: false });
  try {
    const usage = await call("agents.planUsage", refresh ? { refresh: true } : {});
    if (id === request) set({ usage: usage.map((entry) => {
      const live = state.usage?.find((item) => item.agentId === entry.agentId);
      return live && live.checkedAt > entry.checkedAt ? live : reading(entry);
    }), checking: false });
  } catch {
    if (id === request) set({ checking: false, failed: true, usage: state.usage?.map(lastReported) ?? null });
  }
}

/** Every account's plan windows. The first user starts the checks; they stop when nothing shows usage. */
/** A short message about usage (a reset applied, say), shown wherever usage is, then gone after a few seconds. */
export function notify(text: string) {
  clearTimeout(noticeTimer);
  set({ notice: text });
  noticeTimer = setTimeout(() => set({ notice: null }), 6000);
}

export function usePlanUsage(): State & { refresh(): void; notify(text: string): void } {
  const account = useStore().account?.id;
  const [, render] = useState(0);
  useEffect(() => {
    if (owner !== account) {
      owner = account;
      ++request;
      invalidated.clear();
      clearTimeout(noticeTimer);
      set({ usage: null, checking: false, failed: false, notice: null });
    }
    const listener = () => render((count) => count + 1);
    listeners.add(listener);
    if (!state.usage && !state.checking) void checkUsage();
    if (!timer) timer = setInterval(() => void checkUsage(), 2 * 60_000);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && timer) {
        clearInterval(timer);
        timer = null;
        ++request;
        state = { usage: null, checking: false, failed: false, notice: null };
      }
    };
  }, [account]);
  return { ...state, usage: owner === account ? state.usage : null, refresh: () => void checkUsage(true), notify };
}

/** How much of a window is left, as a whole percent. */
export const leftOf = (window: PlanUsageWindow) => window.remainingPercent === null ? null : Math.max(0, Math.min(100, Math.round(window.remainingPercent)));

/** The window closest to its limit, which is the one that stops work first. */
export function tightest(windows: PlanUsageWindow[]): PlanUsageWindow | null {
  return windows.reduce<PlanUsageWindow | null>((best, window) => (leftOf(window) ?? 101) < (best ? leftOf(best) ?? 101 : 101) ? window : best, null);
}

export const LENGTHS: Record<string, number> = { "5-hour": 5 * 3_600_000, Weekly: 7 * 86_400_000, Daily: 86_400_000, Monthly: 30 * 86_400_000 };

/** How much of the window's time is left before it resets (0 to 1), when its length is known. */
export function pace(window: PlanUsageWindow, now = Date.now()): { timeLeft: number } | null {
  const length = LENGTHS[window.label];
  if (!length || window.resetsAt === null) return null;
  return { timeLeft: Math.max(0, Math.min(1, (window.resetsAt - now) / length)) };
}

/** "in 2h 14m", "in 3 days", from a reset time. */
export function resetsIn(at: number | null, now = Date.now()): string | null {
  if (at === null) return null;
  const minutes = Math.max(0, Math.round((at - now) / 60_000));
  if (minutes < 60) return `in ${minutes}m`;
  if (minutes < 48 * 60) return `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `in ${Math.round(minutes / 1440)} days`;
}

/** Which maker an agent belongs to, for grouping accounts. */
export function makerOf(provider: string): { id: string; name: string } {
  if (provider === "claude") return { id: "anthropic", name: "Anthropic" };
  if (provider === "codex") return { id: "openai", name: "OpenAI" };
  if (provider === "gemini" || provider === "antigravity") return { id: "google", name: "Google" };
  return { id: provider, name: "Other agents" };
}
