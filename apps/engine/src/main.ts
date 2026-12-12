// Engine entry point: serves the built client and one WebSocket that speaks @arcex/contracts.
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { claimWorkspace, openDb } from "./db.ts";
import { createEngine } from "./engine.ts";
import { errorCode, errorText } from "./inputs.ts";
import { isRecord } from "./steps.ts";
import { z } from "zod";
import { parseRequest, type Params, type Request } from "@arcex/contracts";
import { previewFile } from "./previews.ts";
import { log } from "./diagnostics.ts";
import { TOOLBOX } from "./toolbox.ts";
import { BrowserRequest, ScheduleRun, SideRequest } from "./agentCalls.ts";
import { sibling } from "./sibling.ts";
import { createAccountClient } from "./account.ts";
import { foreignPackage, otherEngine, tryWorkspaceLock } from "./dataGuard.ts";

import { workspaceBackups } from "./backups.ts";

/** What an open engine leaves for another start of Arcex: where it listens and the key it takes. */
const Handoff = z.object({ pid: z.number(), port: z.number(), key: z.string() });

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../ide/dist");
const argv = process.argv.slice(2);
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const dataDir = flag("--data-dir") ?? process.env.ARCEX_DATA_DIR ?? path.join(process.env.APPDATA ?? os.homedir(), "Arcex");
// A scheduled task starts the engine with --run-schedule <id>. If Arcex is open, its engine runs the schedule, so two
// engines never share the database; otherwise this one runs it with no window and exits when the run is done.
const scheduleRun = flag("--run-schedule");
let pendingHandoffs = 0;
const handoffFile = path.join(dataDir, "engine.json");
// Never write the user's data from inside another app's sandbox, where Windows splits the database between two folders.
const sandbox = foreignPackage(dataDir);
if (sandbox) {
  console.error(`[engine] Arcex was started inside another app's sandbox (${sandbox}). Its files would be split from your real ones, so it won't open your data here. Start Arcex from the Start menu or its own shortcut.`);
  process.exit(78);
}
async function handOffSchedule() {
  if (!scheduleRun || !existsSync(handoffFile)) return;
  try {
    const open = Handoff.parse(JSON.parse(readFileSync(handoffFile, "utf8")));
    process.kill(open.pid, 0);
    const reply = await fetch(`http://127.0.0.1:${open.port}/schedule/run`, {
      method: "POST", headers: { "content-type": "application/json", "x-arcex-key": open.key },
      body: JSON.stringify({ id: scheduleRun }), redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!reply.ok) throw new Error(`the open engine did not accept the schedule (HTTP ${reply.status})`);
    const accepted: unknown = await reply.json();
    if (!isRecord(accepted) || typeof accepted.result !== "string" || !accepted.result) throw new Error("the open engine did not return a scheduled thread");
    process.exit(0);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH" || code === "ENOENT") return;
    console.error("[engine] schedule handoff failed:", error instanceof Error ? error.message : "unknown error");
    process.exit(1);
  }
}

const lockDeadline = Date.now() + 6000;
let workspaceLock = tryWorkspaceLock(dataDir);
while (!workspaceLock && Date.now() < lockDeadline) {
  await handOffSchedule();
  await new Promise((resolve) => setTimeout(resolve, 100));
  workspaceLock = tryWorkspaceLock(dataDir);
}
if (!workspaceLock) {
  console.error(`[engine] another Arcex engine is already using ${dataDir}. Close it first.`);
  process.exit(75);
}
// Older releases announced themselves only through the handoff file.
await handOffSchedule();
if (await otherEngine(handoffFile)) {
  console.error(`[engine] another Arcex engine is already using ${dataDir}. Close it first.`);
  process.exit(75);
}
const ownedLock = workspaceLock;
process.once("exit", () => ownedLock.close());
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".ico": "image/x-icon",
};

const sockets = new Set<WebSocket>();
const legacyTimelines = new WeakMap<WebSocket, Set<string>>();
// D12: started on another computer by the desktop app, over SSH or inside WSL. It stops when that connection closes.
const remote = !!process.env.ARCEX_REMOTE;
const about = {
  version: process.env.ARCEX_VERSION ?? "0.1.0", dataDir, projectsDir: path.join(os.homedir(), "Arcex Projects"),
  ...(remote ? { machine: { host: os.hostname(), system: `${os.type()} ${os.release()}` } } : {}),
};
// The connector runs as its own process, so it reads the toolbox from a file.
mkdirSync(dataDir, { recursive: true });
const toolboxFile = path.join(dataDir, "toolbox.json");
writeFileSync(toolboxFile, JSON.stringify(TOOLBOX));
const connector = { script: fileURLToPath(sibling("connector")), toolboxFile };

function vaultRequest(action: "read" | "write", token?: string | null) {
  return new Promise<string | null>((resolve, reject) => {
    const id = randomUUID();
    const finish = (error?: string, value?: string | null) => {
      clearTimeout(timeout);
      process.off("message", receive);
      if (error) reject(new Error(error));
      else resolve(value ?? null);
    };
    const receive = (message: unknown) => {
      if (!message || typeof message !== "object" || !("id" in message) || message.id !== id ||
        !("channel" in message) || message.channel !== "account-vault") return;
      finish("error" in message && typeof message.error === "string" ? message.error : undefined,
        "token" in message && typeof message.token === "string" ? message.token : null);
    };
    const timeout = setTimeout(() => finish("Arcex credential storage took too long to respond."), 4000);
    process.on("message", receive);
    process.send?.({ channel: "account-vault", id, action, token }, (error) => {
      if (error) finish("Couldn't reach Arcex credential storage.");
    });
  });
}
/** Asks the desktop shell to do something only it can, and waits for its answer. */
function desktopCall(channel: string, payload: Record<string, unknown>, waitMs: number) {
  return new Promise<unknown>((resolve, reject) => {
    const id = randomUUID();
    const finish = (error?: string, value?: unknown) => {
      clearTimeout(timeout);
      process.off("message", receive);
      if (error) reject(new Error(error));
      else resolve(value);
    };
    const receive = (message: unknown) => {
      if (!message || typeof message !== "object" || !("id" in message) || message.id !== id ||
        !("channel" in message) || message.channel !== channel) return;
      finish("error" in message && typeof message.error === "string" ? message.error : undefined, "result" in message ? message.result : undefined);
    };
    const timeout = setTimeout(() => finish("The Arcex window took too long to respond."), waitMs);
    process.on("message", receive);
    process.send?.({ channel, id, ...payload }, (error) => {
      if (error) finish("Couldn't reach the Arcex window.");
    });
  });
}

// Agents reach the Browser tab through the Arcex connector, which calls back into this engine.
// The key is made fresh for every run and only handed to the connector, so web pages can't use the route.
const browserKey = randomBytes(32).toString("hex");
// Lets a scheduled task hand its run to this engine. Kept in the data folder, which only this user can read.
const handoffKey = randomBytes(32).toString("hex");
const engineUrl = () => {
  const address = server.address();
  return address && typeof address === "object" ? `http://127.0.0.1:${address.port}` : "";
};
const browserBridge = process.send ? { act: (action: string, args: Record<string, unknown>) => desktopCall("browser", { action, args }, 45_000) } : undefined;

declare const ARCEX_FIXED_ACCOUNT_ORIGIN: string | undefined;
const resolvedData = realpathSync(dataDir);
const fromTemp = path.relative(realpathSync(os.tmpdir()), resolvedData);
const testData = !!fromTemp && !fromTemp.startsWith("..") && !path.isAbsolute(fromTemp);
const remoteFixtureData = remote && /^data-check-[0-9a-f-]{36}$/.test(path.basename(resolvedData)) &&
  resolvedData === path.join(realpathSync(os.homedir()), ".arcex", path.basename(resolvedData));
const accountOrigin = typeof ARCEX_FIXED_ACCOUNT_ORIGIN === "string" ? ARCEX_FIXED_ACCOUNT_ORIGIN
  : (testData || remoteFixtureData) ? process.env.ARCEX_ACCOUNTS_API : undefined;
let accessVersion = 0;
const account = createAccountClient(process.send ? {
  read: () => vaultRequest("read"),
  write: async (token) => { await vaultRequest("write", token); },
} : undefined, accountOrigin, {
  owns: (id) => claimWorkspace(dataDir, createHash("sha256").update(id).digest("hex")),
  lease: (until) => {
    if (process.connected) process.send?.({ channel: "workspace-lease", until }, () => {});
  },
  changed: (account, problem, recovery) => {
    if (!account) { accessVersion++; engine?.revokePhone(); }
    const data = JSON.stringify({ event: "accountChanged", account, problem, recovery });
    for (const socket of sockets) {
      if (!account) legacyTimelines.get(socket)?.clear();
      socket.send(data);
    }
  },
});
// Bootstrap RPCs must remain available while the workspace is locked.
/** Account requests work before sign-in, so they skip the workspace. */
async function accountRequest(request: Request): Promise<unknown> {
  switch (request.method) {
    case "account.status": return account.status(request.params);
    case "account.start": return account.start(request.params);
    case "account.finish": return account.finish(request.params);
    case "account.cancel": return account.cancel();
    case "account.disconnect": return account.disconnect();
    default: throw new Error("unknown request");
  }
}
const sessionClock = setInterval(() => void account.refreshLease(), 5000);
sessionClock.unref();

let engine: ReturnType<typeof createEngine> | undefined;
const backups = workspaceBackups(dataDir, error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error("[engine] workspace backup:", message);
  log("workspace backup: " + message);
});
// Consume a request from the previous launch exactly once. A restore selected in this session waits for a restart.
let restoring: Promise<void> | undefined;
const finishStartupRestore = () => restoring ??= backups.applyPending();
let workspaceFailed = false;
const workspaceError = "Arcex could not open this workspace.";
async function backupRequest(restore?: Params<"storage.restore">) {
  await account.requireAccount();
  if (closing) throw new Error("The workspace is closing.");
  await finishStartupRestore();
  if (restore) await backups.stage(restore.id);
  return backups.list();
}
let opening: Promise<ReturnType<typeof createEngine>> | undefined;
async function workspace() {
  await account.requireAccount();
  if (closing) throw new Error("The workspace is closing.");
  if (workspaceFailed) throw new Error(workspaceError);
  if (engine) return engine;
  return opening ??= openWorkspace().catch(error => {
    if (!account.current() || closing) throw error;
    workspaceFailed = true;
    console.error("[engine] could not open workspace:", error instanceof Error ? error.message : String(error));
    throw new Error(workspaceError);
  }).finally(() => { opening = undefined; });
}
async function openWorkspace() {
  await finishStartupRestore();
  await account.requireAccount();
  if (closing) throw new Error("The workspace is closing.");
  const db = openDb(dataDir);
  backups.start();
  return engine = createEngine(db, about, connector, (message) => {
    if (!account.current()) return;
    const data = JSON.stringify(message);
    let legacyData: string | undefined;
    for (const socket of sockets) {
      socket.send(data);
      if ((message.event === "timelineReset" || message.event === "itemRemoved") && legacyTimelines.get(socket)?.has(message.threadId)) {
        // Older clients that opened this timeline still expect a replacement. Current clients only get the delta.
        legacyData ??= JSON.stringify({ event: "items", threadId: message.threadId, items: db.items(message.threadId) });
        socket.send(legacyData);
      }
    }
  }, account, {
    scheduledLaunch: !!scheduleRun,
    browser: browserBridge,
    canRun: () => !!account.current(),
    // On Windows and macOS, schedules get a task (Task Scheduler or launchd) that starts this engine the same way it runs
    // now. Installed, the app starts the engine itself when given --run-schedule (ARCEX_APP_EXE comes from the shell).
    ...(process.platform === "win32" || process.platform === "darwin"
      ? { launch: process.env.ARCEX_APP_EXE
        ? { node: process.env.ARCEX_APP_EXE, args: process.env.ARCEX_DEV_APP_DIR ? [process.env.ARCEX_DEV_APP_DIR] : [], cwd: path.dirname(process.env.ARCEX_APP_EXE), dataDir }
        : { node: process.execPath, args: ["--import", "tsx", "src/main.ts"], cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), dataDir } }
      : {}),
    connectorEnv: () => [
      { name: "ARCEX_ENGINE_URL", value: engineUrl() },
      { name: "ARCEX_BROWSER_KEY", value: browserKey },
    ],
  });
}

/** A connector call: the Browser tab, or a suggested side thread. */
function agentRoute(request: IncomingMessage, response: import("node:http").ServerResponse, act: (body: unknown) => Promise<unknown>, secret = browserKey) {
  const reply = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const key = Buffer.from(String(request.headers["x-arcex-key"] ?? ""));
  if (key.length !== secret.length || !timingSafeEqual(key, Buffer.from(secret))) return reply(403, { error: "forbidden" });
  const chunks: Buffer[] = [];
  let size = 0;
  request.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 64_000) request.destroy();
    else chunks.push(chunk);
  });
  request.on("end", () => {
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return reply(400, { error: "invalid request" });
    }
    Promise.resolve().then(() => act(body)).then(
      (result) => reply(200, { result }),
      (error: unknown) => reply(400, { error: error instanceof z.ZodError ? z.prettifyError(error) : errorText(error) }),
    );
  });
}

/** A project file the side panel previews (P8), by a link only the app's own connection hands out. Ranges let media seek. */
function servePreview(token: string, request: IncomingMessage, response: import("node:http").ServerResponse) {
  const link = previewFile(token);
  const size = link ? statSync(link.file, { throwIfNoEntry: false })?.size : undefined;
  if (!link || size === undefined) return void response.writeHead(404).end("Not found");
  const headers: Record<string, string | number> = {
    "content-type": link.mime, "x-content-type-options": "nosniff", "cache-control": "private, no-store", "accept-ranges": "bytes",
    // An SVG opened on its own could run script on this origin; this keeps it a picture.
    ...(link.mime === "image/svg+xml" ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range ?? ""));
  if (range && size > 0) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) return void response.writeHead(416, { "content-range": `bytes */${size}` }).end();
    response.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    return void createReadStream(link.file, { start, end }).pipe(response);
  }
  response.writeHead(200, { ...headers, "content-length": size });
  createReadStream(link.file).pipe(response);
}

// D12: over SSH the window reaches this engine through a forwarded port of its own computer, which it names here.
const clientPort = remote && /^\d{2,5}$/.test(process.env.ARCEX_CLIENT_PORT ?? "") ? Number(process.env.ARCEX_CLIENT_PORT) : null;
function localHost(host: string | undefined) {
  const address = server.address();
  if (!address || typeof address !== "object") return false;
  return [address.port, clientPort].some((port) => port !== null && (host === `127.0.0.1:${port}` || host === `localhost:${port}`));
}

const server = createServer((request, response) => {
  if (!localHost(request.headers.host)) {
    response.writeHead(403).end("Arcex is available on localhost.");
    return;
  }
  const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
  if (pathname === "/workspace/access" && request.method === "HEAD") {
    response.writeHead(account.current() ? 204 : 401, { "cache-control": "no-store" }).end();
    return;
  }
  if (pathname === "/agent/browser" && request.method === "POST") return agentRoute(request, response, async (body) => (await workspace()).browse(BrowserRequest.parse(body)));
  if (pathname === "/schedule/run" && request.method === "POST") {
    // Drain handoffs through account verification and launch even if the sender times out.
    pendingHandoffs++;
    request.once("close", () => { pendingHandoffs--; });
    return agentRoute(request, response, async (body) => {
      const { id } = ScheduleRun.parse(body);
      pendingHandoffs++;
      try {
        const authorized = await workspace();
        if (closing) throw new Error("The workspace is closing.");
        return (await authorized.runSchedule(id))?.id ?? "local-review";
      } finally {
        pendingHandoffs--;
      }
    }, handoffKey);
  }
  if (pathname === "/agent/side" && request.method === "POST") return agentRoute(request, response, async (body) => (await workspace()).suggest(SideRequest.parse(body)));
  const protectedAsset = /^\/(agent-icons|preview|project-icons|attachments)\//.test(pathname);
  if (protectedAsset && request.method === "GET") {
    if (!account.current()) return void response.writeHead(401, { "cache-control": "no-store" }).end("Sign in to Arcex to open this workspace.");
    if (!engine) return void response.writeHead(404, { "cache-control": "no-store" }).end("Not found");
  }
  const agentIcon = /^\/agent-icons\/([\w.-]{1,80})\.svg$/.exec(pathname);
  if (agentIcon && request.method === "GET") {
    // Directory icons are one-colour SVGs, used as masks. Served with a policy that blocks anything active in them.
    void engine?.agentIcon(agentIcon[1] ?? "").then((svg) => {
      if (!svg) return void response.writeHead(404).end("Not found");
      response.writeHead(200, { "content-type": "image/svg+xml", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff", "cache-control": "no-store" });
      response.end(svg);
    });
    return;
  }
  const previewed = /^\/preview\/([\w-]{20,40})\//.exec(pathname);
  if (previewed && request.method === "GET") return  servePreview(previewed[1] ?? "", request, response);
  const projectIcon = /^\/project-icons\/([0-9a-f-]{36})$/.exec(pathname);
  if (projectIcon && request.method === "GET") {
    // S12: a project's favicon. SVGs get a policy that keeps them a picture.
    const icon = engine?.projectIcon(projectIcon[1] ?? "");
    if (!icon) return void response.writeHead(404).end("Not found");
    response.writeHead(200, {
      "content-type": icon.mime, "x-content-type-options": "nosniff", "cache-control": "no-store",
      ...(icon.mime === "image/svg+xml" ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
    });
    return void response.end(icon.bytes);
  }
  const attached = /^\/attachments\/([0-9a-f-]{36})$/.exec(pathname);
  if (attached && request.method === "GET") {
    // Thumbnails of images the user attached. Only plain image types are ever served.
    const image = engine?.attachmentImage(attached[1] ?? "");
    if (!image) return void response.writeHead(404).end("Not found");
    response.writeHead(200, { "content-type": image.mime, "x-content-type-options": "nosniff", "cache-control": "no-store" });
    return void response.end(image.bytes);
  }
  const file = path.join(clientDir, pathname === "/" ? "index.html" : pathname);
  // Stay inside the client folder.
  if (!file.startsWith(clientDir + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404).end("Not found. Build the client with: pnpm --filter @arcex/ide build");
    return;
  }
  response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
  response.end(readFileSync(file));
});

// Only the engine's own page may connect, plus the client dev server when one is named.
const wss = new WebSocketServer({
  server,
  // Room for one attached file (10 MB, base64) per message.
  maxPayload: 15_000_000,
  verifyClient: ({ origin, req }: { origin: string; req: IncomingMessage }) =>
    !!localHost(req.headers.host) && (origin === `http://${req.headers.host}` || (!!process.env.ARCEX_DEV_ORIGIN && origin === process.env.ARCEX_DEV_ORIGIN)),
});
wss.on("connection", (socket) => {
  sockets.add(socket);
  const legacy = new Set<string>();
  legacyTimelines.set(socket, legacy);
  socket.on("close", () => sockets.delete(socket));
  socket.on("message", (raw) => {
    let message: { id?: unknown; method?: unknown; params?: unknown };
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    const { id } = message;
    if (typeof id !== "number" || typeof message.method !== "string") return;
    let request: Request;
    try {
      request = parseRequest(message.method, message.params);
    } catch (error) {
      return  socket.send(JSON.stringify({ id, error: errorText(error) }));
    }
    if (request.method === "thread.timeline") legacy.delete(request.params.threadId);
    const bootstrap = request.method.startsWith("account.");
    let authorizedVersion = accessVersion;
    const result = bootstrap ? accountRequest(request)
      : request.method === "storage.backups" ? backupRequest()
      : request.method === "storage.restore" ? backupRequest(request.params)
      : workspace().then((authorized) => {
        authorizedVersion = accessVersion;
        return authorized.run(request);
      });
    result.then(
      (result) => {
        if (!bootstrap && (!account.current() || authorizedVersion !== accessVersion)) {
          socket.send(JSON.stringify({ id, error: "Sign in to Arcex to open this workspace." }));
          return;
        }
        if (request.method === "thread.items" && request.params.snapshot !== true) legacy.add(request.params.threadId);
        socket.send(JSON.stringify({ id, result }));
      },
      (error: unknown) => socket.send(JSON.stringify({ id, error: String(error instanceof Error ? error.message : error) })),
    );
  });
});

// An engine that can't take its address has nothing to do: it says why and stops, so whoever started it can try another.
server.on("error", (error) => {
  console.error(`[engine] can't listen: ${error.message}`);
  process.exit(1);
});
server.listen(scheduleRun ? 0 : Number(process.env.ARCEX_ENGINE_PORT ?? 4517), "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address !== "object") return;
  writeFileSync(handoffFile + ".partial", JSON.stringify({ pid: process.pid, port: address.port, key: handoffKey }), { mode: 0o600 });
  renameSync(handoffFile + ".partial", handoffFile);
  console.log(`ARCEX_ENGINE_READY http://127.0.0.1:${address.port}/`);
  if (scheduleRun) void runAndExit(scheduleRun);
});

/** A scheduled run with Arcex closed: start the thread, wait for it and its wrap-up, then stop. At most three hours. */
async function runAndExit(id: string) {
  const started = Date.now();
  try {
    await (await workspace()).runSchedule(id);
  } catch (error) {
    console.error("[engine] scheduled run failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    // A stale initial trigger must not terminate another accepted scheduled run.
  }
  let quiet = 0;
  const check = setInterval(() => {
    quiet = pendingHandoffs || engine?.busy() ? 0 : quiet + 1;
    const expired = Date.now() - started > 3 * 3_600_000;
    if (quiet >= 2 || expired) {
      if (expired) process.exitCode = 1;
      clearInterval(check);
      shutdown();
    }
  }, 5000);
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(sessionClock);
  backups.stop();
  engine?.close();
  try {
    const saved: unknown = JSON.parse(readFileSync(handoffFile, "utf8"));
    if (isRecord(saved) && saved.pid === process.pid) rmSync(handoffFile, { force: true });
  } catch {
    // Already gone.
  }
  for (const socket of sockets) socket.terminate();
  wss.close();
  server.close();
  if (process.connected) process.disconnect?.();
  setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref();
}
// One agent or request going wrong must never take the whole workspace down. Log it and keep serving.
process.on("uncaughtException", (error) => {
  console.error("[engine] unexpected error:", error);
  log(`[engine] unexpected error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
});
process.on("unhandledRejection", (error) => {
  console.error("[engine] unhandled rejection:", error);
  log(`[engine] unhandled rejection: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("disconnect", shutdown);
if (remote) {
  // The connection's end of this engine's input closes when the window closes, the network drops or ssh is stopped.
  process.stdin.on("end", shutdown);
  process.stdin.on("error", shutdown);
  process.stdin.resume();
}
