// H13: connectors that need a browser sign-in. The sign-in stays with each agent, never with Arcex.
// - Arcex can tell a web connector needs one: it answers 401 when asked without credentials.
// - Codex signs in itself (`codex mcp login`), keeps the token in its own store, and reports whether it is signed in.
//   Arcex names the connector exactly as Codex's adapter will in a thread, so that sign-in is the one threads use.
// - Claude Code signs in only from its own /mcp screen; Arcex says so.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Connector, ConnectorAuth } from "@arcex/contracts";

type WebConnector = Extract<Connector, { kind: "web" }>;
import { z } from "zod";
import { vendorCli } from "./vendorCli.ts";
import { runFile } from "./run.ts";

/** How to start Codex without a shell: an .exe as is, an npm .cmd shim through its own script with this Node. */
async function codexCommand(): Promise<{ file: string; pre: string[]; env: NodeJS.ProcessEnv } | null> {
  const found = await vendorCli("codex");
  if (!found) return null;
  if (!/\.cmd$/i.test(found)) return { file: found, pre: [], env: process.env };
  const script = path.join(path.dirname(found), "node_modules", "@openai", "codex", "bin", "codex.js");
  if (!existsSync(script)) return null;
  return { file: process.execPath, pre: [script], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
}

/** `-c` settings that tell Codex about connectors it doesn't have in its own config, for this one command. */
const overrides = (list: WebConnector[]) => list.flatMap((connector) => ["-c", `mcp_servers.${connector.name}.url=${JSON.stringify(connector.url)}`]);

const runCodex = (command: NonNullable<Awaited<ReturnType<typeof codexCommand>>>, args: string[], timeout = 30_000) =>
  runFile(command.file, [...command.pre, ...args], { timeout, maxBuffer: 4_000_000, env: command.env });

const Listed = z.object({ name: z.string(), auth_status: z.string().optional().catch(undefined), transport: z.object({ url: z.string().optional().catch(undefined) }).optional().catch(undefined) });
type Listed = z.output<typeof Listed>;
async function codexList(command: NonNullable<Awaited<ReturnType<typeof codexCommand>>>, extra: WebConnector[]): Promise<Listed[]> {
  const result = await runCodex(command, [...overrides(extra), "mcp", "list", "--json"]);
  if (!result.ok) return [];
  try {
    return z.array(z.unknown()).parse(JSON.parse(result.out)).flatMap((entry) => Listed.safeParse(entry).data ?? []);
  } catch {
    return [];
  }
}

/** Asks a web connector to start without credentials. 401 (or 403 with a Bearer challenge) means it wants a sign-in. */
async function wantsSignIn(connector: WebConnector): Promise<boolean> {
  if (connector.headers.some((header) => /^authorization$/i.test(header.name) && header.value.trim())) return false;
  try {
    const response = await fetch(connector.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "arcex", version: "0.1.0" } } }),
      signal: AbortSignal.timeout(8_000),
      redirect: "manual",
    });
    await response.body?.cancel().catch(() => {});
    return response.status === 401 || (response.status === 403 && /bearer/i.test(response.headers.get("www-authenticate") ?? ""));
  } catch {
    return false;
  }
}

const codexState = (status?: string): ConnectorAuth["codex"] =>
  status === "o_auth" || status === "bearer_token" ? "signed-in" : status === "not_logged_in" ? "signed-out" : "not-needed";

/** Sign-in state of each web connector: whether it wants one, and whether Codex has it. */
export async function connectorAuth(connectors: Connector[]): Promise<ConnectorAuth[]> {
  const web = connectors.filter((connector): connector is WebConnector => connector.kind === "web");
  if (web.length === 0) return [];
  const [needs, command] = await Promise.all([Promise.all(web.map(wantsSignIn)), codexCommand()]);
  let listed: Listed[] = [];
  if (command) {
    // Codex's own entry wins over Arcex's when the names match (its adapter skips ours), so only new names are added.
    const own = await codexList(command, []);
    const known = new Set(own.map((entry) => entry.name));
    const missing = web.filter((connector) => !known.has(connector.name));
    listed = missing.length > 0 ? await codexList(command, missing) : own;
  }
  return web.map((connector, index) => {
    const entry = listed.find((item) => item.name === connector.name);
    return {
      id: connector.id,
      needsSignIn: needs[index] ?? false,
      codex: !command ? "missing" : entry ? codexState(entry.auth_status) : "unknown",
      codexUrlDiffers: !!entry?.transport?.url && entry.transport.url !== connector.url,
    };
  });
}

let signingIn: ChildProcess | null = null;
let cancelled = false;
/**
 * Runs Codex's own sign-in for a connector: Codex opens the browser and waits for the service to send the person back.
 * Resolves once Codex says it worked; the token stays in Codex's store.
 */
export async function codexSignIn(connector: Connector): Promise<void> {
  if (connector.kind !== "web") throw new Error("only connectors reached by a web address sign in");
  const command = await codexCommand();
  if (!command) throw new Error("Codex isn't installed on this computer, so it can't sign in");
  if (signingIn) throw new Error("another sign-in is still waiting for the browser. Finish or close it first");
  const own = await codexList(command, []);
  const args = [...(own.some((entry) => entry.name === connector.name) ? [] : overrides([connector])), "mcp", "login", connector.name];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command.file, [...command.pre, ...args], { windowsHide: true, env: command.env, stdio: ["ignore", "pipe", "pipe"] });
    signingIn = child;
    cancelled = false;
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000)));
    child.stderr?.on("data", (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000)));
    const timer = setTimeout(() => child.kill(), 5 * 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      signingIn = null;
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      signingIn = null;
      if (code === 0 || cancelled) return resolve();
      const last = output.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
      reject(new Error(code === null ? "the sign-in took longer than 5 minutes, so it was stopped" : `Codex couldn't sign in: ${last.replace(/^error:\s*/i, "").slice(0, 300) || "it stopped early"}`));
    });
  });
}

/** Stops a sign-in that is waiting for the browser. */
export function cancelSignIn(): void {
  if (!signingIn) return;
  cancelled = true;
  signingIn.kill();
}
