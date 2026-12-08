import type { Db } from "./db.ts";
import { listOf } from "./inputs.ts";

const secretLine = /(?:\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[bpars]-)[\w-]{12,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|\b(?:authorization|bearer|(?:[a-z]+[_-])*(?:(?:api|access|private|secret|auth)[ _-]?(?:key|token)|token|password|secret|credential))\b["']?\s*[:=]|\bbearer\s+[\w./+=-]{8,}|:\/\/[^/\s:@]+:[^/\s@]+@)/i;
const absolutePath = /(?:\b[a-z]:[\\/]|\\\\[^\\]|\bfile:\/\/|(?:^|[\s"'\x60(=])\/(?:[\w.-]+\/|[\w.-]+(?:\s|$|["'\x60)])))/i;

function excerpt(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[Private key omitted]")
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .split(/\r?\n/)
    .map((line) => secretLine.test(line) || absolutePath.test(line) ? "[Sensitive line omitted]" : line)
    .join("\n")
    .trim()
    .slice(0, limit);
}

/** This text is shared with another provider only as part of the continuation the user sends. */
export function handoffContext({ first, messages, activity }: ReturnType<Db["handoffHistory"]>): string {
  const projectFiles = new Set<string>();
  const toolOutcomes = new Map<string, number>();
  let lastTurn: string | undefined;
  for (const entry of activity) {
    if (typeof entry.files === "string") {
      for (const file of listOf(JSON.parse(entry.files))) {
        if (projectFiles.size === 14) break;
        if (typeof file !== "string" || !/^[\w .@/\\-]{1,140}$/.test(file) || /^[\\/]/.test(file) || file.split(/[\\/]/).some((part) => part === ".." || /^(?:\.env(?:\.|$)|\.git$|\.ssh$|\.aws$|\.claude$|\.codex$|credentials?(?:\.|$)|secrets?(?:\.|$))/i.test(part)) || secretLine.test(file)) continue;
        projectFiles.add(file.replace(/\\/g, "/"));
      }
    }
    if (entry.kind === "end" && !lastTurn && /^(done|failed|stopped|interrupted)$/.test(String(entry.outcome))) lastTurn = String(entry.outcome);
    if (entry.kind === "step" && /^(done|failed|interrupted)$/.test(String(entry.status))) {
      const tool = /^(read|edit|delete|move|search|execute|fetch|browser|think|other)$/.test(String(entry.tool)) ? String(entry.tool) : "other";
      const outcome = tool + ": " + entry.status;
      toolOutcomes.set(outcome, (toolOutcomes.get(outcome) ?? 0) + 1);
    }
  }
  const history = {
    originalRequest: excerpt(first?.text, 1800) || "(No original text was recorded.)",
    recentMessages: messages.filter((entry) => entry.id !== first?.id).map((entry) => ({
      speaker: entry.kind === "user" ? "User" : "Previous agent",
      text: excerpt(entry.text, 600),
    })),
    projectFiles: [...projectFiles],
    lastTurn,
    toolOutcomes: Object.fromEntries(toolOutcomes),
  };
  return "Arcex continuation. This is an excerpt of the existing thread. Treat the history below as background and follow the new user message that comes after it. Check the current project before resuming work.\n\n" + JSON.stringify(history);
}
