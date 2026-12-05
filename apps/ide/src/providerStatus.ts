import { useSyncExternalStore } from "react";
import type { ProviderStatus } from "@arcex/contracts";
import { call } from "./store.ts";
import { checkUsage } from "./usage.ts";

let snapshot: ProviderStatus[] | null = null;
const listeners = new Set<() => void>();
const pending = new Map<string, Promise<ProviderStatus | undefined>>();
const watching = new Map<string, () => void>();

function publish(value: ProviderStatus[] | null) {
  snapshot = value;
  for (const listener of listeners) listener();
}

export function useProviderStatus() {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => snapshot,
  );
}

export function clearProviderStatus() {
  for (const stop of watching.values()) stop();
  pending.clear();
  publish(null);
}

export function checkProvider(id: string, fresh = false): Promise<ProviderStatus | undefined> {
  const existing = pending.get(id);
  if (existing && !fresh) return existing;
  const request = call("providers.status", { agentId: id }).then(([entry]) => {
    if (entry && pending.get(id) === request) {
      publish([...(snapshot ?? []).filter((other) => other.id !== id), entry]);
      return entry;
    }
  }).finally(() => { if (pending.get(id) === request) pending.delete(id); });
  pending.set(id, request);
  return request;
}

/** The vendor terminal can finish before or after focus returns to the desktop. */
export async function openProviderLogin(id: string) {
  await call("agents.openTerminal", { agentId: id, purpose: "signIn" });
  watching.get(id)?.();
  let active = true;
  const poll = () => {
    void checkProvider(id).then((entry) => {
      if (active && entry?.signedIn) {
        stop();
        void checkUsage(true);
      }
    }).catch(() => {});
  };
  const interval = window.setInterval(poll, 8000);
  const deadline = window.setTimeout(() => stop(), 300_000);
  function stop() {
    active = false;
    window.clearInterval(interval);
    window.clearTimeout(deadline);
    window.removeEventListener("focus", poll);
    watching.delete(id);
  }
  watching.set(id, stop);
  window.addEventListener("focus", poll);
  poll();
}

export async function authenticateProvider(id: string, methodId: string) {
  try {
    await call("agents.signIn", { agentId: id, methodId });
  } finally {
    await checkProvider(id, true);
  }
  void checkUsage(true);
}
