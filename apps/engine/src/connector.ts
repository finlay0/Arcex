// The Arcex connector: a small MCP server the engine hands to every agent session, whichever provider runs it.
// It is how agents reach what Arcex knows. Node runs it straight from TypeScript; the installed app bundles it.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Tool } from "@arcex/contracts";
import { z } from "zod";
import { BrowserCall, BrowserResult, RouteReply } from "./agentCalls.ts";

const env = (name: string) => process.env[name] ?? "";
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the engine writes this file from its own toolbox
const toolbox = JSON.parse(readFileSync(env("ARCEX_TOOLBOX"), "utf8")) as Tool[];
const project = { id: env("ARCEX_PROJECT_ID"), name: env("ARCEX_PROJECT_NAME"), goal: env("ARCEX_PROJECT_GOAL") };
const engine = { url: env("ARCEX_ENGINE_URL"), key: env("ARCEX_BROWSER_KEY") };
const threadId = env("ARCEX_THREAD_ID");

const text = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failure = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });

function search(query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return toolbox
    .map((tool) => ({ tool, score: words.filter((word) => Object.values(tool).join(" ").toLowerCase().includes(word)).length }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((entry) => entry.tool);
}

/** Asks the engine on one of its agent routes. Resolves with its result, or with an error for the agent. */
async function ask(route: string, body: object): Promise<{ result: unknown } | { error: CallToolResult }> {
  try {
    const response = await fetch(`${engine.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-arcex-key": engine.key },
      body: JSON.stringify(body),
    });
    const reply = RouteReply.parse(await response.json());
    return response.ok ? { result: reply.result } : { error: failure(reply.error ?? "Arcex didn't respond.") };
  } catch {
    return { error: failure("Couldn't reach Arcex. The app may have closed.") };
  }
}

const server = new McpServer({ name: "arcex", version: "0.1.0" });

server.registerTool(
  "project_goal",
  { description: "What the user is building in this project, in their own words. Read this before making product or technology choices.", inputSchema: {} },
  () => text(project.goal ? `Project "${project.name}". The user describes it as: ${project.goal}` : "The user has not described this project yet."),
);

server.registerTool(
  "search_toolbox",
  {
    description:
      "Search Arcex's curated list of development tools (design, frameworks, database, sign-in, payments, hosting, email, analytics, AI). " +
      "Use it before recommending or installing a service, and explain the trade-off to the user in plain words. " +
      "Entries carry no prices: read the tool's own page for current pricing and limits.",
    inputSchema: { query: z.string().min(1).max(200).describe("What is needed, for example: payments for a mobile app") },
  },
  ({ query }) => {
    const found = search(query);
    return text(found.length > 0 ? found : "Nothing in the toolbox matches. Suggest a well-known option and say that it is your own suggestion.");
  },
);

server.registerTool(
  "list_toolbox",
  { description: "List every tool in Arcex's curated toolbox, grouped by category.", inputSchema: {} },
  () => text(toolbox.map((tool) => `${tool.category}: ${tool.name} (${tool.id}). ${tool.what}`).join("\n")),
);

// ── Side threads. The agent suggests separate work; the user starts it with one click, or doesn't.
if (engine.url && engine.key && threadId) {
  server.registerTool(
    "suggest_side_thread",
    {
      description:
        "Suggests a separate piece of work as a side thread the user can start with one click. It runs beside this conversation " +
        "in its own copy of the project, and you hear back when it finishes. Use it for work outside the current task that you " +
        "noticed, such as a bug elsewhere or a follow-up worth doing, not for steps of the current task. Nothing starts until " +
        "the user does, so carry on with your task. Write the prompt so it stands on its own: the side thread doesn't see this conversation.",
      inputSchema: {
        title: z.string().min(1).max(80).describe("A short name for the work, such as \"Fix the broken sign-up link\""),
        prompt: z.string().min(1).max(8000).describe("Everything the side thread needs to do the work on its own: files, what's wrong, what done looks like"),
      },
    },
    async ({ title, prompt }) => {
      const answer = await ask("/agent/side", { threadId, title, prompt });
      return "error" in answer ? answer.error : text(answer.result);
    },
  );
}

// ── The Browser tab. The user sees it in Arcex, beside the conversation, while the agent works in it.
const where = (page: BrowserResult) => `Now on ${page.url}${page.title ? ` (${page.title})` : ""}. Use browser_snapshot to read it.`;

type BrowserTool = { description: string; call: z.ZodObject; say: (page: BrowserResult, input: Record<string, unknown>) => CallToolResult | string };
const [openCall, clickCall, typeCall, pressCall, other] = BrowserCall.options;
const browserTools: Record<BrowserCall["action"], BrowserTool> = {
  open: {
    description:
      "Arcex has a Browser tab beside the conversation that the user can watch. Use it to check the app you are building: " +
      "start the app's dev server, open its local address, then read the page, click, type and look for errors. " +
      "Opens an address, usually the local dev server such as http://localhost:3000. Opening the current address reloads it.",
    call: openCall,
    say: where,
  },
  snapshot: {
    description:
      "Reads the page in the Browser tab: headings, text, and every link, button and field with a number like [4] to use with browser_click and browser_type. Take a new one after the page changes.",
    call: other,
    say: (page) => `${page.title || "Untitled"} — ${page.url}\n\n${page.page || "(The page is empty.)"}`,
  },
  click: {
    description: "Clicks a link, button or other element in the Browser tab, by its number from browser_snapshot.",
    call: clickCall,
    say: (page, input) => `Clicked [${String(input.ref)}]. ${where(page)}`,
  },
  type: {
    description: "Replaces the text in a field in the Browser tab, by its number from browser_snapshot. Set submit to press Enter afterwards.",
    call: typeCall,
    say: (page, input) => `Typed into [${String(input.ref)}]. ${where(page)}`,
  },
  press: {
    description: "Presses a key in the Browser tab: Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp or PageDown.",
    call: pressCall,
    say: (page, input) => `Pressed ${String(input.key)}. ${where(page)}`,
  },
  screenshot: {
    description: "Takes a picture of the page in the Browser tab, to check how it looks.",
    call: other,
    say: (page) => (page.image ? { content: [{ type: "image", data: page.image, mimeType: page.mimeType ?? "image/jpeg" }] } : failure("The Browser tab didn't take a picture.")),
  },
  console: {
    description: "Lists what the page in the Browser tab logged since the last check, including errors.",
    call: other,
    say: (page) => (page.messages.length > 0 ? page.messages.map((entry) => `${entry.level}: ${entry.message} (${entry.source})`).join("\n") : "Nothing new in the page's console."),
  },
  back: { description: "Goes back one page in the Browser tab.", call: other, say: where },
  reload: { description: "Reloads the page in the Browser tab.", call: other, say: where },
};

/** One browser tool: its action's own fields are its input, and `say` turns the page it ends on into the reply. */
function browserTool(action: string, { description, call, say }: BrowserTool) {
  const { action: _action, ...inputSchema } = call.shape;
  server.registerTool(`browser_${action}`, { description, inputSchema }, async (input: Record<string, unknown>) => {
    const answer = await ask("/agent/browser", { projectId: project.id, call: { ...input, action } });
    if ("error" in answer) return answer.error;
    const said = say(BrowserResult.parse(answer.result), input);
    return typeof said === "string" ? text(said) : said;
  });
}

if (engine.url && engine.key && project.id) {
  for (const [action, tool] of Object.entries(browserTools)) browserTool(action, tool);
}

await server.connect(new StdioServerTransport());
