import type * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Connector, Params } from "@arcex/contracts";

/**
 * MCP servers the user added in Settings › Connectors. Arcex hands them to each agent when a session starts; the agent
 * runs or reaches them itself, as it would from its own settings.
 */

const RESERVED = new Set(["arcex", "arcex-research"]);
export const MAX_CONNECTORS = 30;

/** A connector as the client sends it, or as an import found it: the id and switches may still be missing. */
export type ConnectorDraft = Params<"connectors.save">["connector"];
/** What a connector runs or reaches, without where it is used. */
export type ConnectorSetup = Connector extends infer C ? (C extends unknown ? Omit<C, "id" | "scope" | "on"> : never) : never;

/** Checks what the schema can't: a free name for its scope, a real project, and a command that splits into words. */
export function cleanConnector(input: ConnectorDraft, others: Connector[], projectIds: Set<string>): Connector {
  const id = input.id ?? crypto.randomUUID();
  const { name, scope } = input;
  if (RESERVED.has(name.toLowerCase())) throw new Error(`"${name}" is Arcex's own connector. Choose another name`);
  if (scope !== "all" && !projectIds.has(scope)) throw new Error("choose where to use it");
  const overlapping = others.find((other) => other.id !== id && other.name.toLowerCase() === name.toLowerCase() && (other.scope === "all" || scope === "all" || other.scope === scope));
  if (overlapping) throw new Error(`a connector named ${name} is already used there`);
  if (input.kind === "web") return { ...input, id, url: new URL(input.url).href };
  if (splitCommand(input.command).length === 0) throw new Error("enter the command that starts the server");
  return { ...input, id };
}

/** Splits a command line into words, keeping "quoted parts" together. Backslashes stay as typed, for Windows paths. */
export function splitCommand(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || word) words.push(word);
      word = "";
      started = false;
    } else word += char;
  }
  if (started || word) words.push(word);
  return words;
}

/** Package runners on Windows are .cmd scripts, which can't be started directly without a shell. */
function launch(line: string): { command: string; args: string[] } {
  const [command = "", ...args] = splitCommand(line);
  if (process.platform === "win32" && /^(npx|npm|pnpm|pnpx|yarn|bunx|uvx)$/i.test(command)) return { command: "cmd", args: ["/c", command, ...args] };
  return { command, args };
}

/** The servers for a session in this project, as ACP describes them. */
export function connectorServers(list: Connector[], projectId: string): acp.McpServer[] {
  return list
    .filter((connector) => connector.on && (connector.scope === "all" || connector.scope === projectId))
    .map((connector): acp.McpServer =>
      connector.kind === "web"
        ? { type: "http", name: connector.name, url: connector.url, headers: connector.headers }
        : { name: connector.name, ...launch(connector.command), env: connector.env },
    );
}

/** An MCP client for the connector, as Arcex itself reaches it (H13 apps, and the Test button). */
export function connectorClient(connector: Connector): { client: Client; transport: StdioClientTransport | StreamableHTTPClientTransport; stderr(): string } {
  let stderr = "";
  const transport =
    connector.kind === "web"
      ? new StreamableHTTPClientTransport(new URL(connector.url), { requestInit: { headers: Object.fromEntries(connector.headers.map((h) => [h.name, h.value])) } })
      : (() => {
          const { command, args } = launch(connector.command);
          const inherited = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
          const env = Object.fromEntries([...inherited, ...connector.env.map((v) => [v.name, v.value] as const)]);
          const stdio = new StdioClientTransport({ command, args, env, stderr: "pipe" });
          stdio.stderr?.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
          return stdio;
        })();
  return { client: new Client({ name: "arcex", version: "0.1.0" }), transport, stderr: () => stderr };
}

/** Starts or reaches the server and asks for its tools, so the user knows it works before an agent needs it. */
export async function testConnector(connector: Connector): Promise<{ tools: string[] }> {
  const { client, transport, stderr: errors } = connectorClient(connector);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("it didn't answer within 30 seconds")), 30_000);
  });
  try {
    await Promise.race([client.connect(transport), timeout]);
    const listed = await Promise.race([client.listTools(), timeout]);
    return { tools: listed.tools.map((tool) => tool.name).slice(0, 200) };
  } catch (error) {
    const reason = errors().trim().split(/\r?\n/).filter(Boolean).pop() || (error instanceof Error ? error.message : String(error));
    throw new Error(`${connector.name} didn't start: ${reason.slice(0, 300)}`, { cause: error });
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}
