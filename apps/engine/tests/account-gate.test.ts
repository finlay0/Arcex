import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import type { DesktopAccount, DesktopAccountCallback, DesktopSignIn } from "@arcex/contracts";
import { createAccountClient } from "../src/account.ts";

const { listenForAccountCallback } = createRequire(import.meta.url)("../../desktop/src/account-callback.cjs") as {
  listenForAccountCallback(onCallback: (callback: DesktopAccountCallback) => void): Promise<{
    port: number;
    setFlow(flow: string): void;
    close(): void;
  }>;
};

test("only the verified workspace owner can run the engine's workspace requests", { timeout: 25_000 }, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arcex-account-gate-"));
  let user = "alice";
  let revoked = false;
  let conflictingEmail = false;
  let unavailable: "service" | "quota" | "email-delivery" | "email-disabled" | null = null;
  const attempts = new Map<string, { code: string; challenge: string; port: number }>();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const token = "a".repeat(64);
  const authority = createServer(async (req, res) => {
    const endpoint = req.url?.replace("/api/v1/accounts/desktop/", "");
    const origin = `http://127.0.0.1:${(authority.address() as AddressInfo).port}`;
    const reply = (status: number, data: object) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };
    if (unavailable === "service") return reply(503, {});
    if (unavailable === "quota") return reply(503, { code: "sign_in_daily_limit" });
    if (unavailable === "email-delivery") return reply(502, { error: "Arcex couldn't send the sign-in email. Try again later." });
    if (unavailable === "email-disabled") return reply(503, { error: "Email sign-in is temporarily unavailable" });
    if (endpoint === "flow" || endpoint === "flow/exchange") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (endpoint === "flow") {
        const flow = randomBytes(32).toString("hex");
        const { port, challenge, provider, email } = body;
        if (provider === "email" && email !== "alice@example.test") return reply(400, {});
        if (!/^[0-9a-f]{64}$/.test(challenge) || body.verifier) return reply(400, {});
        attempts.set(flow, { code: randomBytes(32).toString("hex"), port, challenge });
        return provider === "email"
          ? reply(202, { flow, expiresAt })
          : reply(201, { flow, expiresAt, browserUrl: `${origin}/auth/${provider}/start?flow=${flow}` });
      }
      const attempt = attempts.get(body.flow);
      if (!attempt || attempt.code !== body.code || createHash("sha256").update(body.verifier).digest("hex") !== attempt.challenge) {
        return reply(404, {});
      }
      attempts.delete(body.flow);
      if (conflictingEmail) return reply(409, {});
      return reply(200, { status: "connected", token, expiresAt });
    }
    if (revoked || req.headers.authorization !== `Bearer ${token}`) return reply(401, {});
    if (endpoint === "session") return reply(200, { ok: true });
    if (endpoint === "me") return reply(200, {
      account: { id: user, name: user, handle: user, pro: false, expiresAt, devicesUrl: origin + "/account/devices" },
    });
    reply(404, {});
  });
  authority.listen(0, "127.0.0.1");
  await once(authority, "listening");
  const accountOrigin = `http://127.0.0.1:${(authority.address() as AddressInfo).port}`;
  let saved: string | null = null;
  const vault = {
    read: async () => saved,
    write: async (value: string | null) => { saved = value; },
  };
  const script = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", script, "--data-dir", dataDir], {
    env: { ...process.env, ARCEX_ENGINE_PORT: "0", ARCEX_ACCOUNTS_API: accountOrigin },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  child.on("message", async (message: { channel?: string; id?: string; action?: string; token?: string | null }) => {
    if (message.channel !== "account-vault") return;
    if (message.action === "write") await vault.write(message.token ?? null);
    child.send({ channel: message.channel, id: message.id, token: await vault.read() });
  });
  let socket: WebSocket | undefined;
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let output = "";
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`Engine stopped with code ${code}: ${output}`)));
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const found = /ARCEX_ENGINE_READY (\S+)/.exec(output);
        if (found?.[1]) resolve(found[1]);
      });
      child.stderr.on("data", (chunk) => { output += chunk; });
    });
    const ws = socket = new WebSocket(address, { origin: new URL(address).origin });
    await once(ws, "open");
    let id = 0;
    const call = (method: string, params: object = {}) => new Promise<unknown>((resolve, reject) => {
      const request = ++id;
      ws.send(JSON.stringify({ id: request, method, params }));
      ws.on("message", function response(raw) {
        const message = JSON.parse(String(raw));
        if (message.id !== request) return;
        ws.off("message", response);
        if (message.error) reject(new Error(message.error));
        else resolve(message.result);
      });
    });
    const { key } = JSON.parse(await readFile(path.join(dataDir, "engine.json"), "utf8"));
    const schedule = async () => {
      const result = await fetch(new URL("/schedule/run", address), {
        method: "POST", headers: { "x-arcex-key": key }, body: JSON.stringify({ id: "fixture" }),
      });
      return (await result.json() as { error: string }).error;
    };
    const signIn = async (provider: "google" | "email" = "google") => {
      let callback: DesktopAccountCallback | undefined;
      const listener = await listenForAccountCallback((data) => { callback = data; });
      try {
        const email = provider === "email" ? { email: "alice@example.test" } : {};
        const attempt = await call("account.start", { provider, port: listener.port, ...email }) as DesktopSignIn;
        assert.match(attempt.flow, /^[0-9a-f]{64}$/);
        assert.equal(attempt.provider, provider);
        assert.deepEqual(await call("account.status"), { account: null, signIn: attempt });
        if (provider === "email") assert.equal(attempt.browserUrl, undefined);
        else assert.equal(new URL(attempt.browserUrl!).searchParams.get("flow"), attempt.flow);
        const issued = attempts.get(attempt.flow)!;
        assert.equal(issued.port, listener.port);
        const destination = `http://127.0.0.1:${issued.port}/arcex/account/callback`;
        listener.setFlow(attempt.flow);
        assert.equal((await fetch(`${destination}?flow=${"0".repeat(64)}&code=${issued.code}`)).status, 404);
        assert.equal(callback, undefined);
        const response = await fetch(`${destination}?flow=${attempt.flow}&code=${issued.code}`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(callback, { flow: attempt.flow, code: issued.code });
        return await call("account.finish", callback);
      } finally {
        listener.close();
      }
    };
    assert.deepEqual(await call("account.status"), { account: null });
    await assert.rejects(readFile(path.join(dataDir, "arcex.db")), { code: "ENOENT" });
    await assert.rejects(call("state.get"), /Sign in to Arcex/);
    await assert.rejects(call("storage.backups"), /Sign in to Arcex/);
    await assert.rejects(call("storage.restore", { id: null }), /Sign in to Arcex/);
    assert.match(await schedule(), /Sign in to Arcex/);
    assert.equal((await fetch(new URL("/preview/AAAAAAAAAAAAAAAAAAAA/fixture", address))).status, 401);

    unavailable = "service";
    await assert.rejects(call("account.start", { provider: "google", port: 43124 }), /Arcex Accounts is temporarily unavailable/);
    assert.deepEqual(await call("account.status"), { account: null });
    unavailable = "quota";
    await assert.rejects(call("account.start", { provider: "email", port: 43124, email: "alice@example.test" }), /daily service limit.*midnight UTC/);
    unavailable = "email-delivery";
    await assert.rejects(call("account.start", { provider: "email", port: 43124, email: "alice@example.test" }), /couldn't send the sign-in email/);
    unavailable = "email-disabled";
    await assert.rejects(call("account.start", { provider: "email", port: 43124, email: "alice@example.test" }), /Email sign-in is temporarily unavailable/);
    unavailable = null;

    let attempt = await call("account.start", { provider: "google", port: 43124 }) as DesktopSignIn;
    await assert.rejects(call("account.finish", { flow: attempt.flow, error: "cancelled" }), /Sign-in was cancelled/);
    assert.deepEqual(await call("account.status"), { account: null });
    attempt = await call("account.start", { provider: "google", port: 43124 }) as DesktopSignIn;
    await assert.rejects(call("account.finish", { flow: attempt.flow, error: "use-email" }), /Sign in by email first/);
    attempt = await call("account.start", { provider: "google", port: 43124 }) as DesktopSignIn;
    await call("account.cancel");
    await assert.rejects(call("account.finish", { flow: attempt.flow, code: attempts.get(attempt.flow)!.code }), /expired/);
    attempt = await call("account.start", { provider: "google", port: 43124 }) as DesktopSignIn;
    const proof = attempts.get(attempt.flow)!.code;
    attempts.delete(attempt.flow);
    await assert.rejects(call("account.finish", { flow: attempt.flow, code: proof }), /expired/);
    assert.deepEqual(await call("account.status"), { account: null });

    conflictingEmail = true;
    await assert.rejects(signIn("email"), /Continue with the provider you originally used/);
    assert.deepEqual(await call("account.status"), { account: null });
    conflictingEmail = false;
    const connected = await signIn("email") as { account: DesktopAccount };
    assert.equal(connected.account.id, user);
    assert.equal(saved, token);
    assert.deepEqual(await createAccountClient(vault, accountOrigin).status(), connected);
    await call("project.create", { cwd: dataDir, goal: "" });
    assert.match(await schedule(), /schedule is gone/);

    await call("account.disconnect");
    assert.equal(saved, null);
    await assert.rejects(call("state.get"), /Sign in to Arcex/);
    user = "bob";
    await assert.rejects(signIn(), /belongs to a different Arcex account/);
    assert.equal(saved, null);
    await assert.rejects(call("state.get"), /Sign in to Arcex/);

    user = "alice";
    await signIn();
    const state = await call("state.get") as { projects: unknown[] };
    assert.equal(state.projects.length, 1);
    revoked = true;
    assert.deepEqual(await call("account.status"), { account: null });
    assert.equal(saved, null);
    await assert.rejects(call("state.get"), /Sign in to Arcex/);
  } finally {
    socket?.terminate();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    authority.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
