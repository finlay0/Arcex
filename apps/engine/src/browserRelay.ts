// The browser end of "Your browser". Playwright's MCP tools (one copy per agent session) connect here as if to a
// Chrome DevTools endpoint, and the relay hands each one a browser:
//
// - The Arcex extension, when it is in the user's browser and connected: agents get tabs of their own in an "Arcex"
//   group, signed in as the user. The extension relays Chrome's debugging commands for those tabs only, and this side
//   plays the browser for Playwright (targets, sessions, auto-attach). Each agent session sees only the tabs it opened.
// - Otherwise an Arcex window: the user's browser program started with a profile of Arcex's own, which needs nothing
//   installed. Sign-ins made there are kept for later threads.
//
// The relay listens on a fixed local port so the extension can find it. Only the extension's own origin may connect
// as the extension, and a Playwright connection needs this engine's secret and no web origin, so pages can't reach in.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";

export const RELAY_PORT = 47391;
/** The extension's ID when loaded from its folder (fixed by the key in its manifest). The store's ID joins it once listed. */
export const EXTENSION_IDS = new Set(["ijcdbfagcifbachljeknnidgjgacdpel"]);
const PROTOCOL = 2;

type Pending = { resolve(value: unknown): void; reject(error: Error): void };
type Message = { id?: number; sessionId?: string; method?: string; params?: unknown; result?: unknown; error?: unknown };

/** The connected extension: commands out, results and events back. */
class ExtensionLink {
  private next = 0;
  private pending = new Map<number, Pending>();
  private ping: NodeJS.Timeout;
  readonly clients = new Set<BridgeClient>();
  ready = false;

  constructor(readonly socket: WebSocket, onClose: () => void) {
    socket.on("message", (raw) => this.receive(raw));
    socket.on("close", () => {
      clearInterval(this.ping);
      for (const waiting of this.pending.values()) waiting.reject(new Error("The Arcex extension disconnected"));
      this.pending.clear();
      for (const client of this.clients) client.close("The Arcex extension disconnected");
      onClose();
    });
    socket.on("error", () => {});
    this.ping = setInterval(() => void this.send("ping", []).catch(() => {}), 20_000);
  }

  send(method: string, params: unknown[]): Promise<unknown> {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("The Arcex extension isn't connected"));
    const id = ++this.next;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  private receive(raw: RawData) {
    let message: Message;
    try {
      message = JSON.parse(String(raw)) as Message;
    } catch {
      return this.socket.close(1003, "Unreadable message");
    }
    if (typeof message.id === "number") {
      const waiting = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) waiting?.reject(new Error(String(message.error)));
      else waiting?.resolve(message.result);
      return;
    }
    if (message.method === "extension.initialized") {
      this.ready = (message.params as { version?: number } | undefined)?.version === PROTOCOL;
      if (!this.ready) this.socket.close(1000, "This Arcex extension is out of date. Update it to keep using it with Arcex.");
      return;
    }
    const params = (message.params ?? []) as unknown[];
    for (const client of this.clients) client.onExtensionEvent(message.method ?? "", params);
  }
}

type TabSession = { tabId: number; sessionId: string; targetInfo: { targetId?: string } & Record<string, unknown>; children: Set<string> };

/** One Playwright connection, served through the extension. It sees only the tabs it opened. */
class BridgeClient {
  private tabs = new Map<number, TabSession>();
  private nextSession = 1;
  private closed = false;

  constructor(private readonly socket: WebSocket, private readonly link: ExtensionLink) {
    link.clients.add(this);
    socket.on("message", (raw) => void this.receive(raw));
    socket.on("close", () => this.dispose());
    socket.on("error", () => {});
  }

  close(reason: string) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close(1000, reason);
    this.dispose();
  }

  private dispose() {
    if (this.closed) return;
    this.closed = true;
    this.link.clients.delete(this);
    // The tabs stay open for the user to look at; Arcex lets go of them.
    for (const tab of this.tabs.values()) void this.link.send("chrome.debugger.detach", [{ tabId: tab.tabId }]).catch(() => {});
    this.tabs.clear();
  }

  private toClient(message: Message) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private async receive(raw: RawData) {
    let message: Message;
    try {
      message = JSON.parse(String(raw)) as Message;
    } catch {
      return;
    }
    const { id, sessionId, method = "", params } = message;
    try {
      this.toClient({ id, sessionId, result: await this.command(method, params as Record<string, unknown> | undefined, sessionId) });
    } catch (error) {
      this.toClient({ id, sessionId, error: { message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private async command(method: string, params: Record<string, unknown> | undefined, sessionId?: string): Promise<unknown> {
    if (!sessionId) {
      switch (method) {
        case "Browser.getVersion":
          return { protocolVersion: "1.3", product: "Chrome/Arcex", revision: "", userAgent: "Arcex", jsVersion: "" };
        case "Browser.setDownloadBehavior":
        case "Target.setDiscoverTargets":
          return {};
        case "Target.setAutoAttach":
          // A client starts with one blank tab of its own, so browser-wide commands have somewhere to go.
          if (!this.tabs.size) await this.openTab("about:blank");
          return {};
        case "Target.createTarget":
          return { targetId: (await this.openTab(typeof params?.url === "string" ? params.url : "about:blank")).targetInfo.targetId };
        case "Target.closeTarget": {
          const tab = [...this.tabs.values()].find((entry) => entry.targetInfo.targetId === params?.targetId);
          if (!tab) return { success: false };
          await this.link.send("chrome.tabs.remove", [tab.tabId]);
          return { success: true };
        }
      }
    } else if (method === "Target.getTargetInfo") {
      const tab = [...this.tabs.values()].find((entry) => entry.sessionId === sessionId);
      if (tab) return { targetInfo: tab.targetInfo };
    }
    return await this.link.send("chrome.debugger.sendCommand", [this.target(method, sessionId), method, params]);
  }

  /** Where a command goes: a tab of this client, or a frame or worker inside one. Browser-wide ones use the first tab. */
  private target(method: string, sessionId?: string) {
    const tabs = [...this.tabs.values()];
    if (!sessionId) {
      if (!tabs[0]) throw new Error(`No tab to send ${method} to`);
      return { tabId: tabs[0].tabId };
    }
    const own = tabs.find((tab) => tab.sessionId === sessionId);
    if (own) return { tabId: own.tabId };
    const parent = tabs.find((tab) => tab.children.has(sessionId));
    if (parent) return { tabId: parent.tabId, sessionId };
    throw new Error(`No tab for session ${sessionId}`);
  }

  private async openTab(url: string): Promise<TabSession> {
    const tab = await this.link.send("chrome.tabs.create", [{ url, active: true }]) as { id?: number };
    if (typeof tab?.id !== "number") throw new Error("The browser didn't open a tab");
    await this.link.send("chrome.debugger.attach", [{ tabId: tab.id }, "1.3"]);
    const info = await this.link.send("chrome.debugger.sendCommand", [{ tabId: tab.id }, "Target.getTargetInfo"]) as { targetInfo?: TabSession["targetInfo"] };
    const session: TabSession = { tabId: tab.id, sessionId: `arcex-tab-${this.nextSession++}`, targetInfo: info?.targetInfo ?? {}, children: new Set() };
    this.tabs.set(tab.id, session);
    this.toClient({ method: "Target.attachedToTarget", params: { sessionId: session.sessionId, targetInfo: { ...session.targetInfo, attached: true }, waitingForDebugger: false } });
    return session;
  }

  private forget(tabId: number) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    this.toClient({ method: "Target.detachedFromTarget", params: { sessionId: tab.sessionId, targetId: tab.targetInfo.targetId } });
  }

  onExtensionEvent(method: string, params: unknown[]) {
    if (method === "chrome.tabs.onRemoved") return this.forget(params[0] as number);
    const source = params[0] as { tabId?: number; sessionId?: string } | undefined;
    const tab = source?.tabId === undefined ? undefined : this.tabs.get(source.tabId);
    if (!tab) return;
    if (method === "chrome.debugger.onDetach") return this.forget(tab.tabId);
    if (method !== "chrome.debugger.onEvent") return;
    const [, event, eventParams] = params as [unknown, string, { sessionId?: string } | undefined];
    const child = eventParams?.sessionId;
    if (event === "Target.attachedToTarget" && child) tab.children.add(child);
    else if (event === "Target.detachedFromTarget" && child) tab.children.delete(child);
    this.toClient({ sessionId: source!.sessionId || tab.sessionId, method: event, params: eventParams });
  }
}

/**
 * Passes a Playwright connection straight through to the Arcex window's own DevTools endpoint. Messages that arrive
 * while the window is still starting are held, so nothing Playwright sends first is lost.
 */
function pipe(client: WebSocket, address: Promise<string>, fail: (error: unknown) => void) {
  let browser: WebSocket | null = null;
  const early: RawData[] = [];
  const end = () => {
    if (client.readyState === WebSocket.OPEN) client.close();
    if (browser && (browser.readyState === WebSocket.OPEN || browser.readyState === WebSocket.CONNECTING)) browser.terminate();
  };
  client.on("message", (data) => (browser?.readyState === WebSocket.OPEN ? browser.send(data, { binary: false }) : early.push(data)));
  client.on("close", end);
  client.on("error", end);
  address.then((url) => {
    if (client.readyState !== WebSocket.OPEN) return;
    const socket = browser = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    socket.on("open", () => {
      for (const data of early.splice(0)) socket.send(data, { binary: false });
    });
    socket.on("message", (data) => client.readyState === WebSocket.OPEN && client.send(data, { binary: false }));
    socket.on("close", end);
    socket.on("error", end);
  }, (error: unknown) => {
    fail(error);
    if (client.readyState === WebSocket.OPEN) client.close(1011, "The Arcex browser window didn't start");
  });
}

/** A browser program Arcex can start with a profile of its own. */
export type BrowserProgram = { exe: string; key: string };

const launching = new Map<string, Promise<string>>();

/** The DevTools address of the Arcex window for this browser, starting it (with Arcex's own profile) if it isn't open. */
export function arcexWindow(program: BrowserProgram, dataDir: string): Promise<string> {
  const profile = path.join(dataDir, "browser-profile", program.key);
  const running = launching.get(profile);
  if (running) return running;
  const ready = (async () => {
    const live = await endpointOf(profile);
    if (live) return live;
    mkdirSync(profile, { recursive: true });
    rmSync(path.join(profile, "DevToolsActivePort"), { force: true });
    spawn(program.exe, [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "about:blank"], { detached: true, stdio: "ignore" }).unref();
    for (const until = Date.now() + 30_000; Date.now() < until;) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const address = await endpointOf(profile);
      if (address) return address;
    }
    throw new Error("The Arcex browser window didn't start within 30 seconds");
  })().finally(() => launching.delete(profile));
  launching.set(profile, ready);
  return ready;
}

/** The browser-wide DevTools address the running Arcex window wrote into its profile, if it still answers. */
async function endpointOf(profile: string): Promise<string | null> {
  const file = path.join(profile, "DevToolsActivePort");
  if (!existsSync(file)) return null;
  const [port] = readFileSync(file, "utf8").split(/\r?\n/);
  if (!port || !/^\d+$/.test(port)) return null;
  try {
    const version = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) }).then((response) => response.json()) as { webSocketDebuggerUrl?: string };
    return version.webSocketDebuggerUrl?.startsWith(`ws://127.0.0.1:${port}/`) ? version.webSocketDebuggerUrl : null;
  } catch {
    return null;
  }
}

export type BrowserRelay = { endpoint: string; extensionConnected(): boolean; close(): void };

/**
 * Starts the relay. `enabled` says whether "Your browser" is on (the extension is turned away otherwise) and `program`
 * which browser an Arcex window uses.
 */
export function startBrowserRelay(options: { dataDir: string; enabled(): boolean; program(): BrowserProgram | null; log(text: string): void }): BrowserRelay {
  const secret = randomBytes(24).toString("hex");
  let link: ExtensionLink | null = null;
  const server = createServer((_request, response) => response.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024, perMessageDeflate: false });
  const refuse = (socket: import("node:stream").Duplex, status = 403) => {
    socket.end(`HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\n\r\n`);
  };
  server.on("upgrade", (request: IncomingMessage, socket, head) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const origin = request.headers.origin;
    if (url.pathname === "/extension") {
      const id = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin ?? "")?.[1];
      if (!id || !EXTENSION_IDS.has(id) || !options.enabled()) return refuse(socket);
      return wss.handleUpgrade(request, socket, head, (ws) => {
        link?.socket.close(1000, "Another Arcex extension connected");
        const current: ExtensionLink = new ExtensionLink(ws, () => {
          if (link === current) link = null;
        });
        link = current;
      });
    }
    if (url.pathname === `/cdp/${secret}` && !origin && options.enabled()) {
      return wss.handleUpgrade(request, socket, head, (ws) => {
        if (link?.ready) return void new BridgeClient(ws, link);
        const program = options.program();
        if (!program) return ws.close(1011, "No browser for an Arcex window was found on this computer");
        pipe(ws, arcexWindow(program, options.dataDir), (error) => options.log(`browser relay: ${error instanceof Error ? error.message : String(error)}`));
      });
    }
    refuse(socket, 404);
  });
  server.on("error", (error) => options.log(`browser relay: ${error.message}`));
  server.listen(RELAY_PORT, "127.0.0.1");
  return {
    endpoint: `ws://127.0.0.1:${RELAY_PORT}/cdp/${secret}`,
    extensionConnected: () => !!link?.ready,
    close: () => {
      link?.socket.close(1001, "Arcex is closing");
      wss.close();
      server.close();
    },
  };
}
