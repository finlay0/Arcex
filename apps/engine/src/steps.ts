// How Arcex reads what agents report: tool calls in plain words, their changes and output, connector calls and modes.
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { AskOption, Item } from "@arcex/contracts";

export type Step = Extract<Item, { kind: "step" }>;
/** H13: a connector tool call as the agents report it, with its arguments and result once known. */
export type McpCall = { server: string; tool: string; input?: Record<string, unknown>; result?: unknown };

/** Agents report tool calls as loose JSON; this is the one check before reading its fields. */
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function stringOf(value: unknown): string {
  if (typeof value === "string") return value;
  return value === undefined ? "" : JSON.stringify(value);
}

/** Claude names connector tools mcp__<server>__<tool>; Codex mcp.<server>.<tool>, with the parts in its input too. */
export function mcpCallOf(title: string, rawInput: unknown, names: string[]): { server: string; tool: string } | null {
  const input = isRecord(rawInput) ? rawInput : {};
  if (typeof input.server === "string" && typeof input.tool === "string" && names.includes(input.server)) return { server: input.server, tool: input.tool };
  for (const name of names) {
    if (title.startsWith(`mcp__${name}__`)) return { server: name, tool: title.slice(name.length + 7) };
    if (title.startsWith(`mcp.${name}.`)) return { server: name, tool: title.slice(name.length + 5) };
  }
  return null;
}

/** The arguments of a connector call: Codex wraps them with the server and tool names. */
export function mcpInputOf(rawInput: unknown): Record<string, unknown> | undefined {
  if (!isRecord(rawInput)) return undefined;
  const args = typeof rawInput.server === "string" && "arguments" in rawInput ? rawInput.arguments : rawInput;
  return isRecord(args) && JSON.stringify(args).length <= 200_000 ? args : undefined;
}

/** What a failed connector call says went wrong: Codex sends a message object or a plain string. */
function failure(error: unknown) {
  let text = "it failed";
  if (typeof error === "object" && error !== null) text = "message" in error ? stringOf(error.message) : "";
  else if (error !== undefined && error !== null) text = stringOf(error);
  return { isError: true, content: [{ type: "text", text }] };
}

function resultOf(raw: unknown): unknown {
  if (Array.isArray(raw)) return { content: raw };
  if (typeof raw === "string") return { content: [{ type: "text", text: raw }] };
  if (!isRecord(raw)) return undefined;
  if ("result" in raw || "error" in raw) return raw.result ?? failure(raw.error);
  return "content" in raw || "structuredContent" in raw ? raw : undefined;
}

/** The MCP result of a connector call: Claude passes its content blocks, Codex the result or the error. */
export function mcpResultOf(rawOutput: unknown): unknown {
  const result = resultOf(rawOutput);
  return result !== undefined && JSON.stringify(result).length <= 500_000 ? result : undefined;
}

/** "OpenCode/Big Pickle" reads as "Big Pickle". */
export const shortModel = (name: string) => name.replace(/^[^/]{1,40}\/\s*(?=\S)/, "");

/**
 * Whether a failure was the agent's plan running out. Returns when it resets as the agent wrote it ("" when it didn't
 * say), or null when this was some other failure.
 */
export function usageLimit(text: string): string | null {
  if (!/usage limit|rate limit|quota|out of (credits|usage)|limit reached|hit your (usage )?limit/i.test(text)) return null;
  return /(?:try again|resets?|available again)\s+(?:at|in|on)\s+([^.\n"\\]{1,40})/i.exec(text)?.[1]?.trim() ?? "";
}

/** What the thread says while an agent summarises older messages (by the compaction's status). */
export const COMPACTION = new Map([
  ["completed", "Summarised older messages to free up the agent's memory. Details from early in the thread may need repeating."],
  ["cancelled", "Stopped summarising older messages."],
]);

/** Mode values that mean the agent acts without asking: Claude "bypassPermissions", Codex "agent-full-access", Gemini "yolo". */
export const FULL_ACCESS = /bypass|full|yolo|autopilot/i;
/** A plan-only mode, named "plan" or ending in "#plan" (GitHub Copilot names modes by URL). */
export const PLAN_MODE = /(^|[#/:])plan$/i;
/** Modes that hold the agent back: planning only, reading only, or asking first. */
export const NARROW_MODE = /plan|read|ask|manual|default|accept|review/i;

/**
 * The choices on an approval card. For a plan, only going ahead in full access or keeping on planning are offered,
 * since Arcex has no approval modes to go ahead into.
 */
export function planOptions(isPlan: boolean, options: acp.PermissionOption[]): AskOption[] {
  const all = options.map((option) => ({ id: option.optionId, name: option.name, kind: option.kind }));
  if (!isPlan || !all.some((option) => FULL_ACCESS.test(option.id))) return all;
  return all
    .filter((option) => FULL_ACCESS.test(option.id) || option.kind.startsWith("reject"))
    .map((option) => (FULL_ACCESS.test(option.id) ? { ...option, name: /clear/i.test(option.id) ? "Yes, start fresh with just the plan" : "Yes, go ahead" } : option));
}

/** Says what a tool call did in words a non-developer would use. The raw title stays in `detail`. */
const BROWSER_STEPS = new Map([
  ["browser_open", "Opened the app in the browser"],
  ["browser_snapshot", "Looked at the page"],
  ["browser_click", "Clicked on the page"],
  ["browser_type", "Typed on the page"],
  ["browser_press", "Pressed a key on the page"],
  ["browser_screenshot", "Took a screenshot"],
  ["browser_console", "Checked the page for errors"],
  ["browser_back", "Went back a page"],
  ["browser_reload", "Reloaded the page"],
]);
/** Tool kinds about files: what was done to the first file named, and what to say when none is. */
const FILE_STEPS = new Map([
  ["read", { did: "Looked at", none: "Looked through the project", more: true }],
  ["edit", { did: "Changed", none: "Changed a file", more: true }],
  ["delete", { did: "Removed", none: "Removed a file", more: true }],
  ["move", { did: "Moved", none: "Moved a file", more: false }],
]);
const OTHER_STEPS = new Map([
  ["search", "Searched the project"],
  ["execute", "Ran a command"],
  ["fetch", "Looked something up online"],
  ["think", "Thought it through"],
]);

/** The built-in "Your browser" connector (Playwright, in the user's own browser) and computer use (open-computer-use). */
const YOUR_BROWSER_STEPS = new Map([
  ["browser_navigate", "Opened a page in your browser"],
  ["browser_navigate_back", "Went back a page in your browser"],
  ["browser_snapshot", "Looked at a page in your browser"],
  ["browser_take_screenshot", "Took a screenshot in your browser"],
  ["browser_click", "Clicked in your browser"],
  ["browser_type", "Typed in your browser"],
  ["browser_fill_form", "Filled in a form in your browser"],
  ["browser_press_key", "Pressed a key in your browser"],
  ["browser_tabs", "Looked at your browser's tabs"],
]);
const COMPUTER_STEPS = new Map([
  ["list_apps", "Looked at the apps on your computer"],
  ["get_app_state", "Looked at an app on your computer"],
  ["click", "Clicked in an app on your computer"],
  ["type_text", "Typed in an app on your computer"],
  ["set_value", "Filled in a field on your computer"],
  ["press_key", "Pressed a key on your computer"],
  ["scroll", "Scrolled in an app on your computer"],
  ["drag", "Dragged in an app on your computer"],
  ["perform_secondary_action", "Used an app on your computer"],
]);

/** Tools reached through a connector arrive with machine names: mcp__arcex__search_toolbox, or Codex's mcp.<server>.<tool>. */
function connectorStep(title: string) {
  if (title.includes("suggest_side_thread")) return "Suggested a side thread";
  const builtin = /^mcp(?:__|\.)arcex-(browser|computer)(?:__|\.)(\w+)/.exec(title);
  if (builtin) return builtin[1] === "browser" ? YOUR_BROWSER_STEPS.get(builtin[2]!) ?? "Worked in your browser" : COMPUTER_STEPS.get(builtin[2]!) ?? "Used an app on your computer";
  const browserStep = BROWSER_STEPS.get(/browser_[a-z]+/.exec(title)?.[0] ?? "");
  if (browserStep !== undefined) return browserStep;
  const server = (/^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(title) ?? /^mcp\.([\w-]+)\.(.+)$/.exec(title))?.[1];
  if (server === undefined) return null;
  return server === "arcex" ? "Checked the Arcex toolbox" : `Used ${server.replace(/[-_]/g, " ")}`;
}

export function describe(kind: string, title: string, files: string[]): string {
  const viaConnector = connectorStep(title);
  if (viaConnector !== null) return viaConnector;
  if (title === "ToolSearch") return "Looked for the right tool";
  const fileStep = FILE_STEPS.get(kind);
  const first = files[0];
  if (fileStep) return first ? `${fileStep.did} ${path.basename(first)}${fileStep.more && files.length > 1 ? ` and ${files.length - 1} more` : ""}` : fileStep.none;
  return OTHER_STEPS.get(kind) ?? (title.length > 60 || !title ? "Worked on it" : title);
}

/** A text's lines. A file's final newline doesn't start another line. */
const linesOf = (value: string) => (value ? value.replace(/\r?\n$/, "").split(/\r?\n/) : []);

/** The lines an edit changed: the old and new text with their shared start and end trimmed off. */
export function changedLines(oldText: string, newText: string) {
  const before = linesOf(oldText);
  const after = linesOf(newText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { removed: before.slice(start, before.length - end), added: after.slice(start, after.length - end) };
}

/** Keeps what a tool call showed: line counts and changed lines for edits, the end of the output for commands. */
export function readContent(step: Step, content: acp.ToolCallContent[] | null | undefined) {
  const diffs = (content ?? []).flatMap((part) => (part.type === "diff" ? [changedLines(part.oldText ?? "", part.newText)] : []));
  const output = (content ?? []).map((part) => (part.type === "content" && part.content.type === "text" ? part.content.text : "")).join("");
  let patch = "";
  for (const lines of diffs) {
    if (patch.length < 6000) patch += `${[...lines.removed.map((line) => `-${line}`), ...lines.added.map((line) => `+${line}`)].join("\n")}\n`;
  }
  const added = diffs.reduce((sum, lines) => sum + lines.added.length, 0);
  const removed = diffs.reduce((sum, lines) => sum + lines.removed.length, 0);
  if (added > 0 || removed > 0) Object.assign(step, { added, removed, patch: patch.slice(0, 6000) });
  if (output) {
    // Agents often wrap output in a fenced block; the viewer adds its own.
    const plain = output.replace(/^```[a-z]*\n?/, "").replace(/\n?```\s*$/, "");
    step.output = plain.length > 4000 ? `…${plain.slice(-4000)}` : plain;
  }
}
