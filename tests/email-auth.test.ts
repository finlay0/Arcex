import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { app } from "../src/index";
import { EMAIL_DAILY_LIMIT, EMAIL_MONTHLY_LIMIT } from "../src/email-delivery";
import { expireAuthState } from "../src/jobs";
import { later, now, type Bindings } from "../src/types";

test("email signup verifies the browser challenge, protects existing identities, and shares delivery capacity", async (t) => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("ok")}}',
      d1Databases: ["DB"],
      compatibilityDate: "2026-11-03",
    }),
  );
  const realFetch = globalThis.fetch;
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date("2026-12-03T12:00:00Z"),
  });
  try {
    const DB = await mf.getD1Database("DB");
    for (const file of (await readdir("migrations"))
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      for (const sql of (await readFile("migrations/" + file, "utf8"))
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean))
        await DB.prepare(sql).run();
    }
    const site = "https://arcex.example.test";
    const origin = "https://api.arcex.example.test";
    const env = {
      DB,
      APP_ORIGIN: site,
      API_ORIGIN: origin,
      ENVIRONMENT: "production",
      EMAIL_AUTH_ENABLED: "true",
      RESEND_SENDER_VERIFIED: "true",
      RESEND_API_KEY: "fixture-only",
      MEDIA_SIGNING_SECRET: "fixture",
      ADMIN_TOKEN: "fixture",
      GITHUB_CLIENT_ID: "fixture-github",
      GITHUB_CLIENT_SECRET: "fixture-github-secret",
      MCP_OWNER_GITHUB_ID: "42",
    } as Bindings;
    const request = (
      method: string,
      path: string,
      body?: object,
      headers: Record<string, string> = {},
      bindings = env,
    ) =>
      app.request(
        origin + path,
        {
          method,
          headers: {
            origin: site,
            "cf-connecting-ip": "192.0.2.1",
            ...headers,
            ...(body && { "content-type": "application/json" }),
          },
          body: body && JSON.stringify(body),
        },
        bindings,
      );
    const requestCode = (email: string, headers?: Record<string, string>) =>
      request("POST", "/auth/email/request", { email }, headers);
    const verify = (code: string, cookie?: string, name?: string) =>
      request(
        "POST",
        "/auth/email/verify",
        { code, name },
        cookie ? { cookie } : {},
      );

    const sent: { to: string; text: string }[] = [];
    let githubId = 51;
    let verifiedGitHubEmail = "member@example.test";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://api.resend.com/emails") {
        const { to, text } = JSON.parse(String(init?.body)) as {
          to: string[];
          text: string;
        };
        sent.push({ to: to[0]!, text });
        return Response.json({ id: "fixture-provider-id" });
      }
      if (url === "https://github.com/login/oauth/access_token")
        return Response.json({ access_token: "fixture" });
      if (url === "https://api.github.com/user")
        return Response.json({
          id: githubId,
          login: "fixture-github",
          name: null,
          avatar_url: null,
          email: null,
        });
      if (url === "https://api.github.com/user/emails")
        return Response.json([
          { email: verifiedGitHubEmail, verified: true, primary: true },
        ]);
      return realFetch(input, init);
    };
    const receivedCode = () => sent.at(-1)!.text.match(/\b\d{8}\b/)![0];
    const cookieFrom = (response: Response, name = "arcex_email_challenge") =>
      response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(name + "="))!
        .split(";")[0]!;

    assert.equal(
      (
        await request(
          "POST",
          "/auth/email/request",
          { email: "member@example.test" },
          {},
          { ...env, EMAIL_AUTH_ENABLED: "false" },
        )
      ).status,
      503,
    );
    assert.equal(
      (
        await requestCode("member@example.test", {
          origin: "https://another.example.test",
        })
      ).status,
      403,
    );
    assert.equal(sent.length, 0);
    const start = await requestCode(" Member@Example.Test ");
    assert.equal(start.status, 202);
    assert.equal(sent.at(-1)!.to, "member@example.test");
    const code = receivedCode();
    const cookieAttributes = start.headers
      .get("set-cookie")!
      .split("; ")
      .slice(1);
    for (const attribute of [
      "Secure",
      "HttpOnly",
      "SameSite=Strict",
      "Path=/auth/email",
    ])
      assert.ok(cookieAttributes.includes(attribute));
    assert.deepEqual(await start.json(), { ok: true });
    const emailCookie = cookieFrom(start);
    const challenge = await DB.prepare(
      "SELECT * FROM email_sign_in_challenges",
    ).first();
    assert.match(String(challenge?.code_hash), /^[0-9a-f]{64}$/);
    assert.notEqual(challenge?.browser_hash, emailCookie.split("=")[1]);
    assert.equal((await verify(code)).status, 401);
    assert.equal(
      (await verify(code, "arcex_email_challenge=" + "a".repeat(64))).status,
      401,
    );
    const attempts = await Promise.all([
      verify(code, emailCookie, "Avery"),
      verify(code, emailCookie, "Avery"),
    ]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 401]);
    const session = cookieFrom(
      attempts.find(({ status }) => status === 200)!,
      "arcex_session",
    );
    const member = await DB.prepare(
      "SELECT id, name, handle FROM users WHERE email='member@example.test'",
    ).first<{ id: string; name: string; handle: string }>();
    assert.equal(member?.name, "Avery");
    assert.match(member!.handle, /^member_[0-9a-f]{16}$/);
    assert.equal(
      await DB.prepare("SELECT 1 FROM alert_settings WHERE user_id=?")
        .bind(member!.id)
        .first(),
      null,
    );
    assert.equal(
      (
        await request(
          "POST",
          "/api/v1/accounts/owner/customers/search",
          {},
          { cookie: session },
        )
      ).status,
      403,
    );

    const link = (await (
      await request("POST", "/api/v1/accounts/desktop/link")
    ).json()) as { device: string; code: string };
    assert.equal(
      (
        await request(
          "POST",
          "/api/v1/accounts/desktop/approve",
          { code: link.code },
          { cookie: session },
        )
      ).status,
      200,
    );
    const exchanged = (await (
      await request("POST", "/api/v1/accounts/desktop/exchange", {
        device: link.device,
      })
    ).json()) as { token: string };
    const desktop = (await (
      await request("GET", "/api/v1/accounts/desktop/me", undefined, {
        authorization: `Bearer ${exchanged.token}`,
      })
    ).json()) as { account: { id: string } };
    assert.equal(desktop.account.id, member?.id);

    const githubCallback = async (cancelled = false) => {
      const began = await request(
        "GET",
        "/auth/github/start?returnTo=%2Fdesktop%2Flink",
      );
      const state = new URL(began.headers.get("location")!).searchParams.get(
        "state",
      );
      const result = cancelled ? "error=access_denied" : "code=fixture";
      return request(
        "GET",
        `/auth/github/callback?${result}&state=${state}`,
        undefined,
        {
          cookie: cookieFrom(began, "arcex_oauth"),
        },
      );
    };
    const collision = await githubCallback();
    assert.equal(
      collision.headers.get("location"),
      site + "/desktop/link#signInError=use-email",
    );
    assert.equal(
      await DB.prepare(
        "SELECT 1 FROM identities WHERE provider='github' AND provider_id='51'",
      ).first(),
      null,
    );
    assert.equal(
      (await githubCallback(true)).headers.get("location"),
      site + "/desktop/link#signInError=cancelled",
    );
    githubId = 42;
    verifiedGitHubEmail = "owner@example.test";
    const owner = await githubCallback();
    assert.equal(owner.headers.get("location"), site + "/desktop/link");
    assert.equal(
      (
        await request(
          "POST",
          "/api/v1/accounts/owner/customers/search",
          {},
          { cookie: cookieFrom(owner, "arcex_session") },
        )
      ).status,
      200,
    );
    const ownerEmailStart = await requestCode(verifiedGitHubEmail);
    assert.equal(ownerEmailStart.status, 202);
    assert.equal(
      (await verify(receivedCode(), cookieFrom(ownerEmailStart))).status,
      409,
    );
    assert.equal(
      await DB.prepare("SELECT 1 FROM email_identities WHERE email=?")
        .bind(verifiedGitHubEmail)
        .first(),
      null,
    );

    t.mock.timers.tick(60_000);
    const returningStart = await requestCode("member@example.test");
    assert.equal(
      (
        await verify(
          receivedCode(),
          cookieFrom(returningStart),
          "Unwanted rename",
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await DB.prepare("SELECT name FROM users WHERE id=?")
          .bind(member!.id)
          .first()
      )?.name,
      "Avery",
    );
    const guessStart = await requestCode("guesses@example.test");
    const correct = receivedCode();
    const wrong = correct === "00000000" ? "00000001" : "00000000";
    for (let guess = 0; guess < 5; guess++)
      assert.equal((await verify(wrong, cookieFrom(guessStart))).status, 401);
    assert.equal((await verify(correct, cookieFrom(guessStart))).status, 401);

    const expiringStart = await requestCode("expires@example.test");
    const expiredCode = receivedCode();
    const remainingStart = await requestCode("cleanup@example.test");
    assert.equal(remainingStart.status, 202);
    t.mock.timers.tick(600_000);
    assert.equal(
      (await verify(expiredCode, cookieFrom(expiringStart))).status,
      401,
    );
    await expireAuthState(DB);
    assert.equal(
      await DB.prepare("SELECT 1 FROM email_sign_in_challenges").first(),
      null,
    );
    await DB.prepare("DELETE FROM users WHERE id=?").bind(member!.id).run();
    assert.equal(
      await DB.prepare("SELECT 1 FROM email_identities WHERE user_id=?")
        .bind(member!.id)
        .first(),
      null,
    );

    const day = "day:" + now().slice(0, 10);
    const month = "month:" + now().slice(0, 7);
    await DB.prepare(
      "UPDATE email_send_usage SET attempts=? WHERE period_key=?",
    )
      .bind(EMAIL_DAILY_LIMIT - 1, day)
      .run();
    const beforeContention = sent.length;
    const contention = await Promise.all([
      requestCode("capacity-a@example.test"),
      requestCode("capacity-b@example.test"),
      request("POST", "/api/v1/admin/alerts/simulator", undefined, {
        authorization: "Bearer fixture",
      }),
    ]);
    assert.equal(contention.filter((response) => response.ok).length, 1);
    assert.equal(sent.length, beforeContention + 1);
    assert.equal(
      (
        await DB.prepare(
          "SELECT attempts FROM email_send_usage WHERE period_key=?",
        )
          .bind(day)
          .first()
      )?.attempts,
      EMAIL_DAILY_LIMIT,
    );
    await DB.prepare(
      "UPDATE email_send_usage SET attempts=0 WHERE period_key=?",
    )
      .bind(day)
      .run();
    await DB.prepare(
      "UPDATE email_send_usage SET attempts=? WHERE period_key=?",
    )
      .bind(EMAIL_MONTHLY_LIMIT, month)
      .run();
    assert.equal((await requestCode("monthly@example.test")).status, 429);
    assert.equal(sent.length, beforeContention + 1);
  } finally {
    globalThis.fetch = realFetch;
    t.mock.timers.reset();
    await mf.dispose();
  }
});
