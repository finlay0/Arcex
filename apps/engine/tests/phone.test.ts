import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { Script } from "node:vm";
import { createPhone } from "../src/phone.ts";

test("private companion requires pairing and a current turn, restricts approvals and revokes access", async (t) => {
  const calls: unknown[] = [];
  let turn = {};
  let owner: string | null = "fixture";
  const phone = createPhone({
    accountId: () => owner,
    view: () => ({
      title: "Fixture", project: "Example", agent: "Mock", state: "needs_you", files: ["one.ts"], queued: 0, turn,
      ask: { id: "a", kind: "ask", title: "Apply?", body: "Fixture", detail: "Details", answer: null,
        options: [{ id: "once", kind: "allow_once", name: "Yes" }, { id: "all", kind: "allow_always", name: "Always" }] },
    }),
    apply(id, command) { calls.push([id, command]); },
  }, 0);
  t.after(phone.revoke);
  const host = "unit.test.ts.net";
  await assert.rejects(phone.start("thread", "example.org"));
  const { port, code } = await phone.start("thread", host);
  let cookie = "";
  function send(path: string, data: object = {}, headers = {}) {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method: path === "/" ? "GET" : "POST",
        headers: { host, "x-forwarded-host": host, "x-forwarded-proto": "https", origin: "https://" + host, "content-type": "application/json", "tailscale-user-login": "member", cookie, ...headers },
      }, (res) => {
        const value = res.headers["set-cookie"]?.[0];
        if (value) {
          assert.match(value, /Secure; HttpOnly; SameSite=Strict/);
          cookie = value.split(";")[0]!;
        }
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, text }));
      });
      req.on("error", reject);
      req.end(path === "/" ? undefined : JSON.stringify(data));
    });
  }
  const page = await send("/");
  new Script(page.text.split(/<script[^>]*>/)[1]!.split("</script>")[0]!);
  assert.equal((await send("/status")).status, 401);
  assert.equal((await send("/pair", { code }, { "tailscale-funnel-request": "?1" })).status, 403);
  assert.equal((await send("/pair", { code }, { "x-forwarded-proto": "http" })).status, 403);
  assert.equal((await send("/pair", { code }, { origin: "https://wrong.example" })).status, 403);
  assert.equal((await send("/pair", { code })).status, 200);
  assert.equal((await send("/pair", { code })).status, 403);
  assert.equal((await send("/status", {}, { "tailscale-user-login": "other" })).status, 401);
  assert.equal((await send("/agent/browser")).status, 404);
  const view = async () => JSON.parse((await send("/status")).text);
  const first = await view();
  assert.deepEqual(first.approval.options.map((o: { id: string }) => o.id), ["once"]);
  const act = async (version: string, command: object) => (await send("/act", { version, command })).status;
  turn = {};
  assert.equal(await act(first.version, { kind: "stop" }), 409);
  const second = await view();
  const answer = { kind: "answer", itemId: "a", optionId: "all", confirmed: true };
  assert.equal(await act(second.version, answer), 409);
  assert.equal(await act(second.version, { ...answer, optionId: "once" }), 200);
  assert.equal(await act(second.version, { kind: "stop" }), 409);
  assert.equal(await act((await view()).version, { kind: "queue", text: "fixture" }), 200);
  assert.equal(await act((await view()).version, { kind: "stop" }), 200);
  assert.equal(calls.length, 3);
  owner = "other";
  assert.equal((await send("/status")).status, 403);
  owner = null;
  assert.equal((await send("/status")).status, 403);
  phone.revoke();
  assert.equal(phone.status(), null);
  await assert.rejects(send("/status"));
});
