// K16: files, folders and other threads as context. Drag one from the file tree or the sidebar into the message box
// (or pick a file with "@"), and it shows as a chip above the box. A thread goes in as "@thread/1a2b3c4d", which the
// engine turns into that thread's recap and latest messages for the agent.
import type { DragEvent } from "react";
import type { Thread } from "@arcex/contracts";
import { Icon } from "./shared.tsx";

export const MENTION_TYPE = "application/x-arcex-mention";

/** How a file or folder goes into a message. Paths with spaces are quoted, the way the agents read them. */
export const fileMention = (path: string, folder = false) => `@${/\s/.test(path) ? `"${path}"` : path}${folder ? "/" : ""}`;
export const threadMention = (id: string) => `@thread/${id.slice(0, 8)}`;

/** Makes a row draggable into the message box. */
export function dragMention(event: DragEvent, mention: string) {
  event.dataTransfer.setData(MENTION_TYPE, mention);
  event.dataTransfer.setData("text/plain", mention);
  event.dataTransfer.effectAllowed = "copy";
}

/** Puts a dragged mention into the draft at the caret, with a space either side. */
export function dropMention(event: DragEvent, draft: string, setDraft: (value: string) => void): boolean {
  const mention = event.dataTransfer.getData(MENTION_TYPE);
  if (!mention) return false;
  event.preventDefault();
  const box = event.currentTarget.querySelector("textarea");
  const at = box && document.activeElement === box ? box.selectionStart : draft.length;
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const next = `${before}${before && !/\s$/.test(before) ? " " : ""}${mention}${after.startsWith(" ") ? "" : " "}${after}`;
  if (next.length <= 20_000) setDraft(next);
  box?.focus();
  return true;
}

type Found = { token: string; kind: "file" | "folder" | "thread"; label: string; title: string };

const TOKEN = /(^|\s)(@thread\/[0-9a-f]{8}|@"[^"\n]+"\/?|@[^\s@"]+)/g;

/** The files, folders and threads a draft mentions, once each, in order. */
export function mentionsIn(draft: string, threads: Thread[]): Found[] {
  const found: Found[] = [];
  for (const match of draft.matchAll(TOKEN)) {
    const token = match[2]!;
    if (found.some((entry) => entry.token === token)) continue;
    if (token.startsWith("@thread/")) {
      const thread = threads.find((entry) => entry.id.startsWith(token.slice(8)));
      found.push({ token, kind: "thread", label: thread?.title ?? "A thread that's gone", title: thread ? `The thread "${thread.title}": the agent gets its recap and latest messages` : "This thread no longer exists" });
      continue;
    }
    const path = token.slice(1).replace(/^"([^"]*)"/, "$1");
    // Only what looks like a path, so "@someone" in ordinary writing stays plain text.
    if (!/[/.]/.test(path)) continue;
    const folder = path.endsWith("/");
    const name = path.replace(/\/$/, "").split("/").pop() || path;
    found.push({ token, kind: folder ? "folder" : "file", label: name, title: path });
  }
  return found.slice(0, 20);
}

/** Shows thread mentions in a sent message by their titles. */
export const showThreadMentions = (text: string, threads: Thread[]) =>
  text.replace(/@thread\/([0-9a-f]{8})/g, (token, id: string) => {
    const thread = threads.find((entry) => entry.id.startsWith(id));
    return thread ? `@“${thread.title}”` : token;
  });

export function ContextChips({ draft, setDraft, threads }: { draft: string; setDraft(value: string): void; threads: Thread[] }) {
  const found = mentionsIn(draft, threads);
  if (!found.length) return null;
  const remove = (token: string) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    setDraft(draft.replace(new RegExp(`(^|\\s)${escaped}(?=\\s|$) ?`, "g"), "$1"));
  };
  return (
    <ul className="attached context" aria-label="Context for this message">
      {found.map((entry) => (
        <li key={entry.token} title={entry.title}>
          <span className="ctxchip">
            <Icon name={entry.kind === "thread" ? "chat" : entry.kind} />
            <span className="trunc">{entry.label}</span>
          </span>
          <button className="qbtn" title="Remove" aria-label={`Remove ${entry.label}`} onClick={() => remove(entry.token)}>
            <Icon name="x" />
          </button>
        </li>
      ))}
    </ul>
  );
}
