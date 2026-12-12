import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { Item, PhoneStatus, ThreadState } from "@arcex/contracts";
import { z } from "zod";
import { phonePage } from "./phonePage.ts";

type Ask = Extract<Item, { kind: "ask" }>;
type PhoneView = {
  title: string; project: string; agent: string; state: ThreadState; queued: number;
  files: string[]; turn: object | null; ask?: Ask;
};
const action = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("stop") }),
  z.object({ kind: z.literal("queue"), text: z.string().trim().min(1).max(2000) }),
  z.object({ kind: z.literal("answer"), itemId: z.string().max(160), optionId: z.string().max(160), confirmed: z.literal(true) }),
]);
type Dependencies = {
  accountId(): string | null;
  view(id: string): PhoneView | null;
  apply(id: string, command: z.output<typeof action>): Promise<unknown> | unknown;
};

const digest = (text: string) => createHash("sha256").update(text).digest();
const token = () => randomBytes(32).toString("hex");
const lifetime = 8 * 3600_000;

// One listener, one thread and one device per pairing. No persisted secrets.
// Tailscale Serve terminates HTTPS. Never bind to the LAN or the workspace port.
export function createPhone(deps: Dependencies, port = 4519) {
  let active: Server | undefined;
  let status: PhoneStatus | null = null;
  let expiry: NodeJS.Timeout | undefined;

  function revoke() {
    clearTimeout(expiry);
    status = null;
    active?.close();
    active?.closeAllConnections();
    active = undefined;
  }

  async function start(threadId: string, host: string) {
    const owner = deps.accountId();
    if (!owner || !deps.view(threadId)) throw new Error("Choose an available chat.");
    if (!/^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9-]{0,62}\.ts\.net$/.test(host)) throw new Error("Enter this computer’s full Tailscale DNS name.");
    if (active) throw new Error("Disconnect the current phone first.");
    const code = randomInt(100_000_000).toString().padStart(8, "0");
    const codeHash = digest(code);
    let remaining = 5;
    let session: { hash: Buffer; user: string } | undefined;
    let snapshot: { turn: object | null; key: string; version: string } | undefined;
    const server = createServer({ requestTimeout: 10_000, headersTimeout: 8000 }, (req, res) => {
      void handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
    });
    const valid = () => active === server && status && Date.now() < status.expiresAt && owner === deps.accountId();
    const expire = (ms: number) => {
      clearTimeout(expiry);
      expiry = setTimeout(() => { if (active === server) revoke(); }, ms);
      expiry.unref();
      return Date.now() + ms;
    };
    async function handle(req: IncomingMessage, res: ServerResponse) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const reply = (http: number, body: object = {}) => res.writeHead(http, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      const user = req.headers["tailscale-user-login"];
      if (!valid() || req.headers.host !== host || req.headers["x-forwarded-host"] !== host ||
          req.headers["x-forwarded-proto"] !== "https" || req.headers["tailscale-funnel-request"] ||
          !user || typeof user !== "string") return reply(403);
      if (req.method === "GET" && req.url === "/") {
        const nonce = token();
        res.setHeader("Content-Security-Policy", `default-src 'none'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
        return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(phonePage(nonce));
      }
      if (req.method !== "POST" || req.headers.origin !== "https://" + host || req.headers["content-type"] !== "application/json") return reply(403);
      if (req.url !== "/pair" && req.url !== "/status" && req.url !== "/act") return reply(404);
      const parts: Buffer[] = [];
      let length = 0;
      for await (const chunk of req) {
        if ((length += chunk.length) > 12_000) return reply(413);
        parts.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(parts).toString());
      if (!valid() || !status) return reply(401);
      if (req.url === "/pair") {
        if (session || remaining <= 0) return reply(403);
        remaining--;
        if (typeof body?.code !== "string" || !timingSafeEqual(codeHash, digest(body.code))) {
          if (!remaining) res.once("finish", () => { if (active === server) revoke(); });
          return reply(401);
        }
        const secret = token();
        session = { hash: digest(secret), user };
        status = { ...status, paired: true, expiresAt: expire(lifetime) };
        res.setHeader("Set-Cookie", `__Host-arcexPhone=${secret}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime / 1000}`);
        return reply(200);
      }
      const cookie = /(?:^|;\s*)__Host-arcexPhone=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
      if (!session || user !== session.user || !cookie || !timingSafeEqual(session.hash, digest(cookie))) return reply(401);
      const view = deps.view(threadId);
      if (!view) {
        res.once("finish", () => { if (active === server) revoke(); });
        return reply(410);
      }
      const { turn, ask, ...publicView } = view;
      const options = ask?.options.slice(0, 12).filter((option) =>
        ["allow_once", "reject_once"].includes(option.kind) && option.name.length <= 160 && option.id.length <= 160 &&
        ask.options.filter((other) => other.id === option.id).length === 1,
      ).slice(0, 4) ?? [];
      const approval = turn && ask && options.length && ask.body && ask.body.length < 8000 && ask.detail.length < 2000 && ask.title.length < 500
        ? { id: ask.id, title: ask.title, detail: ask.detail, body: ask.body, options } : null;
      const key = JSON.stringify([publicView.state, publicView.agent, publicView.queued, approval]);
      if (req.url === "/status") {
        if (!snapshot || snapshot.turn !== turn || snapshot.key !== key) snapshot = { turn, key, version: token() };
        return reply(200, { ...publicView, approval, working: !!turn, version: snapshot.version });
      }
      if (!turn || !snapshot || snapshot.turn !== turn || snapshot.key !== key || body?.version !== snapshot.version) return reply(409);
      const command = action.parse(body.command);
      if (command.kind === "answer" && (!approval || approval.id !== command.itemId || !options.some((o) => o.id === command.optionId))) return reply(409);
      // Invalidate before dispatch. The engine validates and starts the operation synchronously.
      snapshot = undefined;
      await deps.apply(threadId, command);
      return reply(200);
    }

    active = server;
    server.maxConnections = 16;
    await new Promise<void>((resolve, reject) => {
      server.once("error", () => {
        if (active === server) revoke();
        reject(new Error("Could not open the private companion port."));
      });
      server.listen(port, "127.0.0.1", resolve);
    });
    if (active !== server || owner !== deps.accountId()) {
      if (active === server) revoke();
      server.close();
      throw new Error("Pairing was cancelled.");
    }
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Companion unavailable.");
    status = { host, threadId, paired: false, expiresAt: expire(120_000), port: address.port };
    return { ...status, code };
  }
  return { start, revoke, status: () => status };
}
