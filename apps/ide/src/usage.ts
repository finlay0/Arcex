// Plan usage for every agent account, shared by the Usage page, the sidebar and the details rail. Read from the engine,
// which asks each maker's own CLI (cached there), and kept fresh every few minutes while Arcex is open.
import { useEffect, useState } from "react";
import type { PlanUsage, PlanUsageWindow } from "@arcex/contracts";
import { call } from "./store.ts";

type State = { usage: PlanUsage[] | null; checking: boolean; failed: boolean };
let state: State = { usage: null, checking: false, failed: false };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let request = 0;

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export async function checkUsage(refresh = false) {
  const id = ++request;
  set({ checking: true, failed: false });
  try {
    const usage = await call("agents.planUsage", refresh ? { refresh: true } : {});
    if (id === request) set({ usage, checking: false });
  } catch {
    if (id === request) set({ checking: false, failed: true });
  }
}

/** Every account's plan windows. The first user starts the checks; they stop when nothing shows usage. */
export function usePlanUsage(): State & { refresh(): void } {
  const [, render] = useState(0);
  useEffect(() => {
    const listener = () => render((count) => count + 1);
    listeners.add(listener);
    if (!state.usage && !state.checking) void checkUsage();
    if (!timer) timer = setInterval(() => void checkUsage(), 5 * 60_000);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, []);
  return { ...state, refresh: () => void checkUsage(true) };
}

export const usedOf = (window: PlanUsageWindow) => window.remainingPercent === null ? null : Math.round(100 - window.remainingPercent);

/** The window closest to its limit, which is the one that stops work first. */
export function tightest(windows: PlanUsageWindow[]): PlanUsageWindow | null {
  return windows.reduce<PlanUsageWindow | null>((best, window) => (usedOf(window) ?? -1) > (best ? usedOf(best) ?? -1 : -1) ? window : best, null);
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
