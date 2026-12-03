import type { Item, Thread } from "@arcex/contracts";
import { nameOf } from "./shared.tsx";
import { call } from "./store.ts";

/**
 * A thread as Markdown (C21): your messages, the agent's replies, its steps in one line each, answered questions and
 * the files each turn changed. Thinking and hidden detail stay out, as they are folded away in the thread itself.
 */
export function threadMarkdown(thread: Thread, items: Item[], projectName: string): string {
  const out: string[] = [`# ${thread.title}`, "", `${projectName} · ${nameOf(thread.provider)}${thread.model ? ` ${thread.model.name}` : ""} · ${new Date(thread.createdAt).toLocaleString()}`];
  let steps: string[] = [];
  const flush = () => {
    if (!steps.length) return;
    out.push("", ...steps.map((step) => `- ${step}`));
    steps = [];
  };
  for (const item of items) {
    if (item.kind === "step") {
      if (!item.parent) steps.push(`${item.label}${item.status === "failed" ? " (failed)" : ""}`);
      continue;
    }
    if (item.kind === "think" || item.kind === "suggest" || item.kind === "end" || item.kind === "plan") continue;
    flush();
    if (item.kind === "user") out.push("", "## You", "", item.text, ...(item.attachments?.length ? ["", `Attached: ${item.attachments.map((file) => file.name).join(", ")}`] : []));
    else if (item.kind === "say") out.push("", `## ${nameOf(thread.provider)}`, "", item.text);
    else if (item.kind === "ask" || item.kind === "question") out.push("", `> ${item.title}${item.answer ? `\n> Answer: ${item.answer}` : ""}`);
    else if (item.kind === "result" && item.files.length) out.push("", `Changed: ${item.files.map((file) => `\`${file}\``).join(", ")}`);
    else if (item.kind === "error") out.push("", `> Error: ${item.text}`);
    else if (item.kind === "note") out.push("", `_${item.text}_`);
    else if (item.kind === "wrap" && item.recap) out.push("", `_Recap: ${item.recap}_`);
  }
  flush();
  return `${out.join("\n").trim()}\n`;
}

async function markdownOf(thread: Thread, projectName: string): Promise<string> {
  return threadMarkdown(thread, await call("thread.items", { threadId: thread.id, snapshot: true }), projectName);
}

export async function copyThread(thread: Thread, projectName: string): Promise<void> {
  await navigator.clipboard.writeText(await markdownOf(thread, projectName));
}

/** Saves a .md file. The desktop app asks where; a browser saves to its downloads. */
export async function saveThread(thread: Thread, projectName: string): Promise<void> {
  const blob = new Blob([await markdownOf(thread, projectName)], { type: "text/markdown" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${thread.title.replace(/[\\/:*?"<>|]+/g, "").trim().slice(0, 80) || "thread"}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
