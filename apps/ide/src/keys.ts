// X6: keyboard shortcuts the user can change. Each action has a default; changes are kept on this computer.
import { useEffect, useState } from "react";

export type KeyAction =
  | "newThread" | "prevThread" | "nextThread" | "reopen" | "searchFiles" | "palette" | "find"
  | "focusBox" | "sidebar" | "panel" | "terminal" | "settings" | "shortcuts" | "snip";

export const KEY_ACTIONS: { id: KeyAction; label: string; key: string }[] = [
  { id: "newThread", label: "New thread", key: "Ctrl+N" },
  { id: "prevThread", label: "Previous thread", key: "Alt+↑" },
  { id: "nextThread", label: "Next thread", key: "Alt+↓" },
  { id: "reopen", label: "Reopen the thread you last left", key: "Ctrl+Shift+T" },
  { id: "searchFiles", label: "Search in the project's files", key: "Ctrl+Shift+F" },
  { id: "palette", label: "Search threads, messages, settings and actions", key: "Ctrl+K" },
  { id: "find", label: "Find in this thread", key: "Ctrl+F" },
  { id: "focusBox", label: "Type a message", key: "Ctrl+L" },
  { id: "sidebar", label: "Show or hide the sidebar", key: "Ctrl+B" },
  { id: "panel", label: "Show or hide the details panel", key: "Ctrl+J" },
  { id: "terminal", label: "Show the terminal", key: "Ctrl+`" },
  { id: "settings", label: "Settings", key: "Ctrl+," },
  { id: "shortcuts", label: "This list", key: "Ctrl+/" },
  { id: "snip", label: "Screenshot part of the screen into the message box", key: "Ctrl+Shift+S" },
];

/** Keys that stay as they are everywhere: editing, zoom, and the window's own. */
const RESERVED = new Set(["Ctrl+C", "Ctrl+V", "Ctrl+X", "Ctrl+Z", "Ctrl+Y", "Ctrl+A", "Ctrl+S", "Ctrl+Shift+Z", "Ctrl+Enter", "Ctrl+=", "Ctrl+-", "Ctrl+0", "Ctrl++", "Alt+F4", "Ctrl+W", "Ctrl+R", "Ctrl+Shift+I"]);

const STORE = "arcex:keys";
const CHANGED = "arcex:keys-changed";

function overrides(): Partial<Record<KeyAction, string>> {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Record<KeyAction, string>>;
  } catch {
    return {};
  }
}

export function keymap(): Record<KeyAction, string> {
  const own = overrides();
  return Object.fromEntries(KEY_ACTIONS.map((action) => [action.id, own[action.id] ?? action.key])) as Record<KeyAction, string>;
}

/** The combination a key press makes, like "Ctrl+Shift+T", or null for a modifier on its own. */
export function comboOf(event: KeyboardEvent | React.KeyboardEvent): string | null {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(event.key)) return null;
  const named: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", " ": "Space" };
  // With Shift held, symbols change ("/" becomes "?"), so letters and digits come from the physical key.
  const code = event.code;
  const key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5) : named[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  return [event.ctrlKey || event.metaKey ? "Ctrl" : "", event.altKey ? "Alt" : "", event.shiftKey ? "Shift" : "", key].filter(Boolean).join("+");
}

export const matches = (event: KeyboardEvent, action: KeyAction) => comboOf(event) === keymap()[action];

/** Which action a key press is, if any. */
export function actionOf(event: KeyboardEvent): KeyAction | null {
  const combo = comboOf(event);
  if (!combo) return null;
  const map = keymap();
  return (Object.keys(map) as KeyAction[]).find((id) => map[id] === combo) ?? null;
}

/** Why a combination can't be used for an action, or null when it can. */
export function refusal(action: KeyAction, combo: string): string | null {
  const parts = combo.split("+");
  const key = parts.at(-1)!;
  const modified = parts.includes("Ctrl") || parts.includes("Alt");
  if (!modified && !/^F\d{1,2}$/.test(key)) return "Hold Ctrl or Alt with it, so typing isn't affected.";
  if (RESERVED.has(combo)) return `${combo.replace(/\+/g, " ")} stays as it is.`;
  const taken = KEY_ACTIONS.find((other) => other.id !== action && keymap()[other.id] === combo);
  return taken ? `Already used by "${taken.label}".` : null;
}

export function setKey(action: KeyAction, combo: string | null) {
  const own = overrides();
  const fallback = KEY_ACTIONS.find((entry) => entry.id === action)!.key;
  if (combo === null || combo === fallback) delete own[action];
  else own[action] = combo;
  localStorage.setItem(STORE, JSON.stringify(own));
  window.dispatchEvent(new Event(CHANGED));
}

export function resetKeys() {
  localStorage.removeItem(STORE);
  window.dispatchEvent(new Event(CHANGED));
}

export const changed = (action: KeyAction) => overrides()[action] !== undefined;

/** "Ctrl+Shift+T" as shown on screen. */
export const shown = (combo: string) => combo.split("+").join(" ");

/** The current keys, kept up to date when they change. */
export function useKeys(): Record<KeyAction, string> {
  const [map, setMap] = useState(keymap);
  useEffect(() => {
    const update = () => setMap(keymap());
    window.addEventListener(CHANGED, update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener(CHANGED, update);
      window.removeEventListener("storage", update);
    };
  }, []);
  return map;
}
