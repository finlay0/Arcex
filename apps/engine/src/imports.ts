// H12: bring over what people already set up in Claude Code and Codex. Arcex reads their own files on this computer,
// read-only: MCP servers from their settings, and recent conversations to carry on as Arcex threads (the agent reopens
// the same conversation, so it remembers it). Their sign-in files are never opened. Values of variables and headers
// whose names look secret are left out, for the user to fill in themselves.
import { existsSync, statSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { splitCommand, type ConnectorSetup } from "./connectors.ts";
import { isRecord } from "./steps.ts";

export type FoundServer = { source: "Claude Code" | "Codex"; name: string; connector: ConnectorSetup; secretsLeft: string[] };
export type FoundSession = { agent: "claude" | "codex"; id: string; cwd: string; title: string; updatedAt: number; file: string };
export type Message = { role: "user" | "agent"; text: string };

const SECRET = /key|token|secret|password|passwd|auth|bearer|cookie|credential|private/i;
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const home = () => os.homedir();

/** A command line from a command and its arguments, quoting the parts with spaces. */
function commandLine(command: string, args: unknown[]): string {
  return [command, ...args.map(String)].map((part) => (/[\s"]/.test(part) ? `"${part.replace(/"/g, "")}"` : part)).join(" ");
}

function pairsOf(record: unknown, secrets: string[]): { name: string; value: string }[] {
  if (!isRecord(record)) return [];
  return Object.entries(record).slice(0, 30).map(([name, value]) => {
    const secret = SECRET.test(name);
    if (secret) secrets.push(name);
    return { name, value: secret ? "" : String(value ?? "").slice(0, 2000) };
  });
}

function serverOf(source: FoundServer["source"], rawName: string, entry: Record<string, unknown>): FoundServer | null {
  const name = rawName.replace(/[^a-z0-9_-]/gi, "-").replace(/^[-_]+/, "").slice(0, 40);
  if (!NAME.test(name)) return null;
  const secretsLeft: string[] = [];
  const url = typeof entry.url === "string" ? entry.url : null;
  if (url && /^https?:\/\//i.test(url)) {
    return { source, name, secretsLeft, connector: { name, kind: "web", url, headers: pairsOf(entry.headers ?? entry.http_headers, secretsLeft) } };
  }
  if (typeof entry.command !== "string" || !entry.command.trim()) return null;
  const args = Array.isArray(entry.args) ? entry.args : [];
  const command = commandLine(entry.command.trim(), args);
  if (command.length > 2000 || splitCommand(command).length === 0) return null;
  return { source, name, secretsLeft, connector: { name, kind: "command", command, env: pairsOf(entry.env, secretsLeft) } };
}

/**
 * The few parts of Codex's config.toml that hold MCP servers: `[mcp_servers.<name>]` tables with strings, arrays of
 * strings, and `[mcp_servers.<name>.env]` (or inline `env = { ... }`) tables. Anything else is skipped.
 */
export function codexServersToml(text: string): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {};
  let target: Record<string, unknown> | null = null;
  const key = (raw: string) => raw.replace(/"/g, "");
  const value = (raw: string): unknown => {
    const trimmed = raw.trim();
    if (/^".*"$/.test(trimmed) || /^'.*'$/.test(trimmed)) return trimmed.slice(1, -1).replace(/\\\\/g, "\\").replace(/\\"/g, '"');
    if (trimmed.startsWith("[")) return [...trimmed.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2] ?? "").replace(/\\\\/g, "\\").replace(/\\"/g, '"'));
    if (trimmed.startsWith("{")) {
      const table: Record<string, unknown> = {};
      for (const [, name = "", raw = ""] of trimmed.slice(1, -1).matchAll(/([A-Za-z0-9_-]+|"[^"]+")\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)) table[key(name)] = value(raw);
      return table;
    }
    return trimmed;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line)?.[1];
    if (header !== undefined) {
      const parts = header.split(".").map((part) => part.trim().replace(/^"|"$/g, ""));
      target = null;
      if (parts[0] !== "mcp_servers" || !parts[1]) continue;
      const server = (servers[parts[1]] ??= {});
      if (parts.length === 2) target = server;
      else if (parts.length === 3 && (parts[2] === "env" || parts[2] === "http_headers")) {
        const existing = server[parts[2]];
        const table = isRecord(existing) ? existing : {};
        server[parts[2]] = table;
        target = table;
      }
      continue;
    }
    const [, name, raw] = /^([A-Za-z0-9_-]+|"[^"]+")\s*=\s*(.+)$/.exec(line) ?? [];
    if (target && name !== undefined && raw !== undefined) target[key(name)] = value(raw);
  }
  return servers;
}

/** MCP servers set up for all projects in Claude Code (~/.claude.json) and Codex (~/.codex/config.toml). */
export async function findServers(): Promise<FoundServer[]> {
  const found: FoundServer[] = [];
  try {
    const claude: unknown = JSON.parse(await readFile(path.join(home(), ".claude.json"), "utf8"));
    const servers = isRecord(claude) && isRecord(claude.mcpServers) ? claude.mcpServers : {};
    for (const [name, entry] of Object.entries(servers).slice(0, 50)) {
      const server = isRecord(entry) ? serverOf("Claude Code", name, entry) : null;
      if (server) found.push(server);
    }
  } catch {
    // No Claude Code settings, or not readable.
  }
  try {
    const text = await readFile(path.join(process.env.CODEX_HOME ?? path.join(home(), ".codex"), "config.toml"), "utf8");
    for (const [name, entry] of Object.entries(codexServersToml(text)).slice(0, 50)) {
      if (entry.enabled === "false") continue;
      const server = serverOf("Codex", name, entry);
      if (server) found.push(server);
    }
  } catch {
    // No Codex settings.
  }
  // The first of a name wins (a server set up in both), and servers that live inside an app's own install folder
  // (Codex's built-in helpers) are left out: they only run from inside that app.
  const seen = new Set<string>();
  return found.filter((server) => {
    const key = server.name.toLowerCase();
    if (seen.has(key) || /[\\/](WindowsApps|Packages[\\/]OpenAI\.)/i.test(server.connector.kind === "command" ? server.connector.command : "")) return false;
    seen.add(key);
    return true;
  });
}

/** The newest `limit` files under `dir` (recursively, at most `depth` levels) whose names end in .jsonl. */
async function newestFiles(dir: string, depth: number, limit: number): Promise<{ file: string; at: number }[]> {
  const files: { file: string; at: number }[] = [];
  const walk = async (folder: string, level: number) => {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && level < depth) await walk(full, level + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const info = await stat(full).catch(() => null);
        if (info) files.push({ file: full, at: info.mtimeMs });
      }
    }
  };
  await walk(dir, 0);
  return files.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** The first `bytes` of a file, as lines (the last, possibly cut, line dropped). */
async function headLines(file: string, bytes: number): Promise<string[]> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (bytesRead === bytes) lines.pop();
    return lines;
  } finally {
    await handle.close();
  }
}

const parse = (line: string): Record<string, unknown> | null => {
  try {
    const entry: unknown = JSON.parse(line);
    return isRecord(entry) ? entry : null;
  } catch {
    return null;
  }
};

/** What a person typed, without the context blocks the tools add around it. */
const plain = (text: string) => text.replace(/<(system-reminder|environment_context|app-context|user_instructions|permissions instructions)>[\s\S]*?<\/\1>/g, "").trim();

/** The text of a message's content blocks of the given types. */
function blocksText(content: unknown, types: string[]): string {
  if (!Array.isArray(content)) return "";
  const texts = content.filter(isRecord).flatMap((block) => (typeof block.type === "string" && types.includes(block.type) && typeof block.text === "string" ? [block.text] : []));
  return plain(texts.join("\n"));
}

const claudeText = (content: unknown) => (typeof content === "string" ? plain(content) : blocksText(content, ["text"]));
const codexText = (content: unknown) => blocksText(content, ["input_text", "output_text"]);

/** One conversation's messages, from its file. `head` reads only the start (enough for the folder and title). */
export async function readSession(agent: FoundSession["agent"], file: string, head = false): Promise<{ id: string | null; cwd: string | null; byApp: boolean; messages: Message[] }> {
  const size = (await stat(file)).size;
  if (!head && size > 40_000_000) throw new Error("that conversation is too long to bring over");
  const lines = head ? await headLines(file, 256 * 1024) : (await readFile(file, "utf8")).split("\n");
  let id: string | null = null;
  let cwd: string | null = null;
  // Conversations another app ran through the agent (Arcex's own threads, Agent SDK apps, Codex's helper agents and
  // one-off runs) aren't the person's to carry on.
  let byApp = false;
  const messages: Message[] = [];
  for (const line of lines) {
    if (messages.length >= 400) break;
    const entry = parse(line);
    if (!entry) continue;
    if (agent === "claude") {
      if (entry.isSidechain === true || (entry.type !== "user" && entry.type !== "assistant")) continue;
      id ??= typeof entry.sessionId === "string" ? entry.sessionId : null;
      cwd ??= typeof entry.cwd === "string" ? entry.cwd : null;
      if (typeof entry.entrypoint === "string" && entry.entrypoint.startsWith("sdk")) byApp = true;
      const text = claudeText(isRecord(entry.message) ? entry.message.content : undefined);
      if (text) messages.push({ role: entry.type === "user" ? "user" : "agent", text: text.slice(0, 20_000) });
    } else {
      const payload = isRecord(entry.payload) ? entry.payload : undefined;
      if (entry.type === "session_meta" && payload) {
        id ??= typeof payload.id === "string" ? payload.id : null;
        cwd ??= typeof payload.cwd === "string" ? payload.cwd : null;
        if (payload.originator === "arcex" || (payload.source !== undefined && payload.source !== "vscode" && payload.source !== "cli")) byApp = true;
      } else if (entry.type === "response_item" && payload?.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
        const text = codexText(payload.content);
        if (text && !text.startsWith("<")) messages.push({ role: payload.role === "user" ? "user" : "agent", text: text.slice(0, 20_000) });
      }
    }
  }
  return { id, cwd, byApp, messages };
}

/** Folders that only held a one-off chat: the system temp, and the Claude app's scratch workspaces. */
function throwaway(folder: string): boolean {
  const full = path.resolve(folder).toLowerCase();
  return full.startsWith(path.resolve(os.tmpdir()).toLowerCase()) || /[\\/]claude[\\/]scratch-workspaces[\\/]/.test(full);
}

/**
 * Recent conversations from Claude Code and Codex, newest first: ones in a folder that still exists, with something
 * the person said, and not already a thread here (`known` session ids). Throwaway folders in the system temp are left
 * out.
 */
export async function findSessions(known: Set<string>, limit = 30): Promise<FoundSession[]> {
  const candidates = [
    ...(await newestFiles(path.join(home(), ".claude", "projects"), 1, 80)).map((item) => ({ ...item, agent: "claude" as const })),
    ...(await newestFiles(path.join(process.env.CODEX_HOME ?? path.join(home(), ".codex"), "sessions"), 3, 80)).map((item) => ({ ...item, agent: "codex" as const })),
  ].sort((a, b) => b.at - a.at);
  const found: FoundSession[] = [];
  for (const candidate of candidates) {
    if (found.length >= limit) break;
    const read = await readSession(candidate.agent, candidate.file, true).catch(() => null);
    if (!read?.id || !read.cwd || read.byApp || known.has(read.id)) continue;
    if (throwaway(read.cwd)) continue;
    if (!existsSync(read.cwd) || !statSync(read.cwd).isDirectory()) continue;
    const first = read.messages.find((message) => message.role === "user");
    if (!first) continue;
    found.push({ agent: candidate.agent, id: read.id, cwd: read.cwd, title: first.text.replace(/\s+/g, " ").slice(0, 80), updatedAt: candidate.at, file: candidate.file });
  }
  return found;
}
