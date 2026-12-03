// H13: connector apps (MCP Apps). A connector's tool can name a page (`_meta.ui.resourceUri`, a ui:// resource) that the
// host shows with the tool's result. The agents don't pass that through, so Arcex asks the connector itself, the way
// the Test button reaches it, with the address, command and headers the user gave Arcex. A connector that needs a
// browser sign-in keeps its token with the agent, so Arcex can't fetch its pages; its steps stay plain.
import type { Connector, ConnectorAppPage } from "@arcex/contracts";
import { connectorClient } from "./connectors.ts";

type Open = { client: ReturnType<typeof connectorClient>["client"]; idle?: NodeJS.Timeout; ready: Promise<void> };
type ToolInfo = { name: string; uri: string | null; app: boolean; inputSchema?: unknown; description?: string };

const MAX_PAGE = 3_000_000;
const MIME = "text/html;profile=mcp-app";
/** A connection stays open a minute after its last use, so a busy app doesn't start a server per click. */
const opens = new Map<string, Open>();
const toolLists = new Map<string, { at: number; tools: ToolInfo[] }>();

const keyOf = (connector: Connector) => JSON.stringify([connector.id, connector.kind, connector.url, connector.command, connector.headers, connector.env]);

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} didn't answer within ${ms / 1000} seconds`)), ms)))]).finally(() => clearTimeout(timer));
}

async function clientFor(connector: Connector) {
  const key = keyOf(connector);
  let open = opens.get(key);
  if (!open) {
    const made = connectorClient(connector);
    const entry: Open = { client: made.client, ready: withTimeout(made.client.connect(made.transport), 30_000, connector.name) };
    open = entry;
    opens.set(key, entry);
    entry.ready.catch(() => opens.get(key) === entry && opens.delete(key));
  }
  await open.ready;
  clearTimeout(open.idle);
  const current = open;
  current.idle = setTimeout(() => {
    if (opens.get(key) === current) opens.delete(key);
    void current.client.close().catch(() => {});
  }, 60_000);
  return current.client;
}

/** The page a tool names, current form (`_meta.ui.resourceUri`) or the older one (`_meta["ui/resourceUri"]`). */
function pageOf(meta: unknown): string | null {
  if (!meta || typeof meta !== "object") return null;
  const record = meta as Record<string, unknown>;
  const ui = record.ui && typeof record.ui === "object" ? (record.ui as Record<string, unknown>) : {};
  const uri = typeof ui.resourceUri === "string" ? ui.resourceUri : typeof record["ui/resourceUri"] === "string" ? (record["ui/resourceUri"] as string) : null;
  return uri && uri.startsWith("ui://") && uri.length < 500 ? uri : null;
}
const appCallable = (meta: unknown) => {
  const ui = meta && typeof meta === "object" ? (meta as { ui?: { visibility?: unknown } }).ui : undefined;
  return !Array.isArray(ui?.visibility) || ui.visibility.includes("app");
};

/** The connector's tools and the page each names. Remembered for ten minutes. */
async function toolsOf(connector: Connector): Promise<ToolInfo[]> {
  const key = keyOf(connector);
  const cached = toolLists.get(key);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.tools;
  const client = await clientFor(connector);
  const tools: ToolInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const listed = await withTimeout(client.listTools(cursor ? { cursor } : {}), 30_000, connector.name);
    for (const tool of listed.tools) {
      tools.push({ name: tool.name, uri: pageOf(tool._meta), app: appCallable(tool._meta), inputSchema: tool.inputSchema, description: tool.description });
    }
    cursor = listed.nextCursor;
    if (!cursor) break;
  }
  toolLists.set(key, { at: Date.now(), tools });
  return tools;
}

/** The page for one of the connector's tools, or null when it has none or can't be reached without a sign-in. */
export async function appOf(connector: Connector, tool: string): Promise<{ uri: string } | null> {
  try {
    const found = (await toolsOf(connector)).find((entry) => entry.name === tool);
    return found?.uri ? { uri: found.uri } : null;
  } catch {
    return null;
  }
}

const domains = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && /^(https?|wss?):\/\/[\w.*:-]+$/i.test(entry)).slice(0, 30) : [];

/** Reads the page itself, with what it may reach (its CSP domains) and how it would like to be framed. */
export async function readApp(connector: Connector, uri: string, tool: string): Promise<ConnectorAppPage> {
  const client = await clientFor(connector);
  const read = await withTimeout(client.readResource({ uri }), 30_000, connector.name);
  const content = read.contents.find((entry) => entry.uri === uri) ?? read.contents[0];
  if (!content) throw new Error(`${connector.name} sent no page for this tool`);
  if (content.mimeType && !content.mimeType.replace(/\s/g, "").toLowerCase().startsWith(MIME) && !/^text\/html/i.test(content.mimeType)) {
    throw new Error(`${connector.name}'s page isn't an app page (${content.mimeType})`);
  }
  const html = "text" in content && typeof content.text === "string" ? content.text : "blob" in content && typeof content.blob === "string" ? Buffer.from(content.blob, "base64").toString("utf8") : "";
  if (!html) throw new Error(`${connector.name}'s page is empty`);
  if (html.length > MAX_PAGE) throw new Error(`${connector.name}'s page is too big to show (over 3 MB)`);
  const meta = ((content._meta as { ui?: Record<string, unknown> } | undefined)?.ui ?? {}) as { csp?: Record<string, unknown>; prefersBorder?: unknown };
  const info = (await toolsOf(connector).catch(() => [])).find((entry) => entry.name === tool);
  return {
    html,
    csp: {
      connect: domains(meta.csp?.connectDomains),
      resource: domains(meta.csp?.resourceDomains),
      frame: domains(meta.csp?.frameDomains),
    },
    prefersBorder: typeof meta.prefersBorder === "boolean" ? meta.prefersBorder : null,
    tool: { name: tool, description: info?.description, inputSchema: info?.inputSchema },
  };
}

/** A tool call the app itself makes (a button in it, say). Only tools the server lets apps call. */
export async function callAppTool(connector: Connector, name: string, args: Record<string, unknown>): Promise<unknown> {
  const tool = (await toolsOf(connector)).find((entry) => entry.name === name);
  if (!tool) throw new Error(`${connector.name} has no tool called ${name}`);
  if (!tool.app) throw new Error(`${connector.name} doesn't let its app call ${name}`);
  const client = await clientFor(connector);
  return withTimeout(client.callTool({ name, arguments: args }), 120_000, connector.name);
}

/** Closes every connection Arcex opened for apps. */
export function closeApps() {
  for (const open of opens.values()) {
    clearTimeout(open.idle);
    void open.client.close().catch(() => {});
  }
  opens.clear();
}
