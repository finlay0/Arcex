import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

test("only the verified workspace owner can run the engine's workspace requests", { timeout: 25_000 }, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arcex-account-gate-"));
  let user = "alice";
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const token = "a".repeat(64);
  const device = "b".repeat(64);
  const authority = createServer(async (req, res) => {
    const endpoint = req.url?.split("/").at(-1);
    const origin = `http://127.0.0.1:${(authority.address() as AddressInfo).port}`;
    const reply = (status: number, data: object) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };
    if (endpoint === "link") {
      return reply(200, { device, code: "A1B2C3D4E5", expiresAt, interval: 5, verificationUrl: origin + "/desktop/link" });
    }
    if (endpoint === "exchange") {
      let body = "";
      for await (const chunk of req) body += chunk;
      return JSON.parse(body).device === device ? reply(200, { status: "connected", token }) : reply(404, {});
    }
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, {});
    if (endpoint === "session") return reply(200, { ok: true });
    if (endpoint === "me") return reply(200, {
      account: { id: user, name: user, handle: user, pro: false, expiresAt, devicesUrl: origin + "/account/devices" },
    });
    reply(404, {});
  });
  authority.listen(0, "127.0.0.1");
  await once(authority, "listening");
  const script = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", script, "--data-dir", dataDir], {
    env: { ...process.env, ARCEX_ENGINE_PORT: "0", ARCEX_ACCOUNTS_API: `http://127.0.0.1:${(authority.address() as AddressInfo).port}` },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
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
    const signIn = async () => {
      const link = await call("account.start", { provider: "google" }) as { verificationUrl: string };
      assert.equal(new URL(link.verificationUrl).hash, "#provider=google");
      return call("account.finish");
    };
    assert.deepEqual(await call("account.status"), { account: null });
    await assert.rejects(readFile(path.join(dataDir, "arcex.db")), { code: "ENOENT" });
    await assert.rejects(call("state.get"), /Sign in to Arcex/);
    await assert.rejects(call("storage.backups"), /Sign in to Arcex/);
    await assert.rejects(call("storage.restore", { id: null }), /Sign in to Arcex/);
    assert.match(await schedule(), /Sign in to Arcex/);
    assert.equal((await fetch(new URL("/preview/AAAAAAAAAAAAAAAAAAAA/fixture", address))).status, 401);

    await signIn();
    await call("project.create", { cwd: dataDir, goal: "" });
    assert.match(await schedule(), /schedule is gone/);

    await call("account.disconnect");
    await assert.rejects(call("state.get"), /Sign in to Arcex/);
    user = "bob";
    await assert.rejects(signIn(), /belongs to a different Arcex account/);
    await assert.rejects(call("state.get"), /Sign in to Arcex/);

    user = "alice";
    await signIn();
    const state = await call("state.get") as { projects: unknown[] };
    assert.equal(state.projects.length, 1);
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
