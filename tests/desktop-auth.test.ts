import { unstable_splitSqlQuery } from "wrangler";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { app } from "../src/index";
import { enqueueDue, expireAuthState } from "../src/jobs";
import { randomToken, sha256 } from "../src/lib";
import type { Bindings } from "../src/types";

test("desktop sign-in combines the local verifier and browser proof before granting a scoped session", async (t) => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("ok")}}',
      d1Databases: ["DB"],
      compatibilityDate: "2026-11-03",
    }),
  );
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database("DB");
  const origin = "https://api.arcex.example";
  const env = {
    DB,
    APP_ORIGIN: "https://arcex.example",
    API_ORIGIN: "https://api-worker.example",
    GOOGLE_AUTH_ORIGIN: origin,
    GITHUB_AUTH_ORIGIN: origin,
    RESEND_API_KEY: "simulated-key",
    EMAIL_AUTH_ENABLED: "true",
    RESEND_SENDER_VERIFIED: "true",
    GOOGLE_CLIENT_ID: "client-id",
    GOOGLE_CLIENT_SECRET: "client-secret",
    GITHUB_CLIENT_ID: "client-id",
    GITHUB_CLIENT_SECRET: "client-secret",
  } as Bindings;
  const base = "/api/v1/accounts/desktop";
  const post = (path: string, value: object) =>
    app.request(
      origin + base + path,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      },
      env,
    );
  for (const file of (await readdir("migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    if (file.startsWith("0039")) {
      const time = "2000-01-01T00:00:00.000Z";
      await DB.batch([
        DB.prepare(
          `INSERT INTO sources(id,name,url,kind,next_run_at,created_at)
          VALUES ('fixture','Fixture','https://fixture.example','public_page',?,?)`,
        ).bind(time, time),
        DB.prepare(
          `INSERT INTO jobs(id,source_id,dedupe_key,status,available_at,created_at,updated_at)
          VALUES ('old','fixture','old','succeeded',?,?,?)`,
        ).bind(time, time, time),
        DB.prepare(
          `INSERT INTO evidence(id,source_url,observed_at,kind,content_hash,summary,payload,created_at)
          VALUES ('observation-evidence','https://fixture.example',?,'public_page','hash','Fixture','{}',?)`,
        ).bind(time, time),
        DB.prepare(
          "INSERT INTO evidence_observations VALUES ('observation-evidence',?,'old')",
        ).bind(time),
      ]);
      await enqueueDue({ DB } as Bindings);
      assert.equal(
        await DB.prepare("SELECT status FROM jobs WHERE id='old'").first(
          "status",
        ),
        "succeeded",
      );
    }
    if (file.startsWith("0040")) {
      await expireAuthState(DB, 600_000);
      const [start, exchange] = await Promise.all([
        post("/flow", {
          provider: "github",
          challenge: randomToken(),
          port: 49050,
        }),
        post("/flow/exchange", {
          flow: randomToken(),
          code: randomToken(),
          verifier: randomToken(),
        }),
      ]);
      for (const response of [start, exchange]) {
        assert.equal(response.status, 503);
        const body = (await response.json()) as { code: string; error: string };
        assert.equal(body.code, "desktop_sign_in_updating");
        assert.match(body.error, /Try again shortly/);
      }
    }
    for (const sql of unstable_splitSqlQuery(await readFile("migrations/" + file, "utf8"))) {
      if (sql.trim()) await DB.prepare(sql.trim()).run();
    }
    if (file.startsWith("0039")) {
      await enqueueDue({ DB } as Bindings);
      assert.equal(
        await DB.prepare("SELECT status FROM jobs WHERE id='old'").first(
          "status",
        ),
        null,
      );
      const observation = await DB.prepare(
        "SELECT job_id FROM evidence_observations WHERE evidence_id='observation-evidence'",
      ).first();
      assert.deepEqual(observation, { job_id: null });
    }
  }
  const start = async (provider: string, verifier: string, email?: string) => {
    const response = await post("/flow", {
      provider,
      challenge: await sha256(verifier),
      port: 49050,
      email,
    });
    assert.equal(response.status, provider === "email" ? 202 : 201);
    return (await response.json()) as { flow: string; browserUrl?: string };
  };
  const fromCallback = (url: URL) => ({
    flow: url.searchParams.get("flow"),
    code: url.searchParams.get("code"),
  });
  const exchange = (url: URL, verifier: string) =>
    post("/flow/exchange", { ...fromCallback(url), verifier });
  let message = "";
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (resource: RequestInfo | URL, init?: RequestInit) => {
      const url = resource instanceof Request ? resource.url : String(resource);
      if (url === "https://api.resend.com/emails") {
        message = JSON.parse(String(init?.body)).text;
        return Response.json({ id: "simulated-send" });
      }
      if (url === "https://github.com/login/oauth/access_token")
        return Response.json({ access_token: "simulated-github-token" });
      if (url === "https://api.github.com/user")
        return Response.json({
          id: 42,
          login: "member",
          name: "GitHub member",
          avatar_url: null,
          email: null,
        });
      if (url === "https://api.github.com/user/emails")
        return Response.json([
          { email: "github@example.test", primary: true, verified: true },
        ]);
      assert.fail("Unexpected outbound fetch to " + url);
    },
  );

  const verifier = randomToken();
  const emailFlow = await start("email", verifier, "NewMember@example.test");
  assert.equal(emailFlow.browserUrl, undefined);
  const emailLink = new URL(message.match(/https:\/\/\S+/)![0]);
  assert.equal(emailLink.origin, origin);
  assert.equal(emailLink.search, "");
  const landing = await app.request(emailLink.href, undefined, env);
  const html = await landing.text();
  const [, nonce, script] = html.match(
    /<script nonce="([^"]+)">([\s\S]+?)<\/script>/,
  )!;
  assert.match(
    landing.headers.get("content-security-policy")!,
    new RegExp("script-src 'nonce-" + nonce + "'"),
  );
  let redirected = "";
  runInNewContext(script!, {
    URL,
    URLSearchParams,
    document: { getElementById: () => ({}) },
    history: { replaceState() {} },
    location: {
      hash: emailLink.hash,
      pathname: emailLink.pathname,
      replace(value: string) {
        redirected = value;
      },
    },
  });
  const emailCallback = new URL(redirected);
  assert.equal(emailCallback.origin, "http://127.0.0.1:49050");
  assert.equal(emailCallback.pathname, "/arcex/account/callback");
  assert.equal(fromCallback(emailCallback).flow, emailFlow.flow);
  assert.equal(
    await DB.prepare("SELECT count(*) FROM users").first<number>("count(*)"),
    0,
  );
  assert.equal((await exchange(emailCallback, randomToken())).status, 404);
  assert.equal(
    (
      await post("/flow/exchange", {
        flow: emailFlow.flow,
        code: randomToken(),
        verifier,
      })
    ).status,
    404,
  );
  const attempts = await Promise.all([
    exchange(emailCallback, verifier),
    exchange(emailCallback, verifier),
  ]);
  assert.deepEqual(
    attempts.map((response) => response.status).sort(),
    [200, 404],
  );
  const { token } = (await attempts
    .find((response) => response.ok)!
    .json()) as { token: string };
  const me = await app.request(
    origin + base + "/me",
    {
      headers: { authorization: "Bearer " + token },
    },
    env,
  );
  assert.equal(me.status, 200);
  const { account } = (await me.json()) as { account: { id: string } };
  assert.match(account.id, /^email:/);
  assert.equal(
    await DB.prepare("SELECT email FROM users WHERE id=?")
      .bind(account.id)
      .first("email"),
    "newmember@example.test",
  );
  const signedOut = await app.request(
    origin + base + "/session",
    {
      method: "DELETE",
      headers: { authorization: "Bearer " + token },
    },
    env,
  );
  assert.equal(signedOut.status, 200);
  assert.equal(
    (
      await app.request(
        origin + base + "/me",
        {
          headers: { authorization: "Bearer " + token },
        },
        env,
      )
    ).status,
    401,
  );
  // Start the returning attempt after the one-minute resend bucket.
  await DB.prepare(
    "DELETE FROM rate_limits WHERE key LIKE 'email-recipient-minute:%'",
  ).run();
  const returningEmail = await start(
    "email",
    verifier,
    "newmember@example.test",
  );
  const nextEmailLink = new URL(message.match(/https:\/\/\S+/)![0]);
  const nextEmailCallback = new URL(emailCallback);
  nextEmailCallback.search = nextEmailLink.hash.slice(1);
  assert.equal(fromCallback(nextEmailCallback).flow, returningEmail.flow);
  const returningSession = await exchange(nextEmailCallback, verifier);
  assert.equal(returningSession.status, 200);
  const { token: secondToken } = (await returningSession.json()) as {
    token: string;
  };
  const returningProfile = await app.request(
    origin + base + "/me",
    {
      headers: { authorization: "Bearer " + secondToken },
    },
    env,
  );
  assert.equal(
    ((await returningProfile.json()) as { account: { id: string } }).account.id,
    account.id,
  );

  const providerFlow = await start("github", verifier);
  const begin = async (browserUrl: string) => {
    const response = await app.request(browserUrl, undefined, env);
    assert.equal(response.status, 302);
    const authorization = new URL(response.headers.get("location")!);
    const state = authorization.searchParams.get("state")!;
    return {
      authorization,
      state,
      cookie: response.headers.get("set-cookie")!.split(";")[0]!,
    };
  };
  const github = await begin(providerFlow.browserUrl!);
  assert.equal(github.authorization.origin, "https://github.com");
  assert.equal(
    github.authorization.searchParams.get("redirect_uri"),
    origin + "/auth/github/callback",
  );
  const providerCallback = new URL("/auth/github/callback", origin);
  providerCallback.search = new URLSearchParams({
    state: github.state,
    code: "provider-code",
  }).toString();
  const callsBefore = fetchMock.mock.callCount();
  assert.equal(
    (await app.request(providerCallback.href, undefined, env)).status,
    400,
  );
  const counterfeit = github.cookie.split("=")[0] + "=" + github.state;
  assert.equal(
    (
      await app.request(
        providerCallback.href,
        { headers: { cookie: counterfeit } },
        env,
      )
    ).status,
    400,
  );
  assert.equal(fetchMock.mock.callCount(), callsBefore);
  const authorized = await app.request(
    providerCallback.href,
    { headers: { cookie: github.cookie } },
    env,
  );
  assert.equal(authorized.status, 302);
  assert.doesNotMatch(authorized.headers.get("set-cookie")!, /arcex_session/);
  assert.equal(
    (
      await app.request(
        providerCallback.href,
        { headers: { cookie: github.cookie } },
        env,
      )
    ).status,
    400,
  );
  const providerReturn = new URL(authorized.headers.get("location")!);
  assert.equal(providerReturn.origin, "http://127.0.0.1:49050");
  assert.equal(fromCallback(providerReturn).flow, providerFlow.flow);
  assert.equal((await exchange(providerReturn, randomToken())).status, 404);
  assert.equal((await exchange(providerReturn, verifier)).status, 200);

  const returningGithub = await start("github", verifier);
  const returningBrowser = await begin(returningGithub.browserUrl!);
  providerCallback.searchParams.set("state", returningBrowser.state);
  const reauthorized = await app.request(
    providerCallback.href,
    {
      headers: { cookie: returningBrowser.cookie },
    },
    env,
  );
  const newGitHubSession = await exchange(
    new URL(reauthorized.headers.get("location")!),
    verifier,
  );
  assert.equal(newGitHubSession.status, 200);
  assert.equal(
    await DB.prepare("SELECT count(*) AS count FROM users WHERE email=?")
      .bind("github@example.test")
      .first("count"),
    1,
  );

  const cancelledFlow = await start("google", verifier);
  const google = await begin(cancelledFlow.browserUrl!);
  assert.equal(
    google.authorization.searchParams.get("prompt"),
    "select_account",
  );
  const cancelled = await app.request(
    origin + "/auth/google/callback?error=access_denied&state=" + google.state,
    { headers: { cookie: google.cookie } },
    env,
  );
  const cancelReturn = new URL(cancelled.headers.get("location")!);
  assert.equal(cancelReturn.searchParams.get("error"), "cancelled");
  assert.equal(cancelReturn.searchParams.get("code"), null);
  assert.equal(
    (await app.request(cancelledFlow.browserUrl!, undefined, env)).status,
    404,
  );
});

test("account-related D1 quota failures explain when sign-in can be retried", async () => {
  const env = {
    DB: {
      prepare() {
        throw new Error("D1_ERROR", {
          cause: new Error(
            "Your account has exceeded D1's free tier daily row read limit.",
          ),
        });
      },
    },
  } as unknown as Bindings;
  const response = await app.request(
    "https://arcex.example/api/v1/accounts/desktop/me",
    {
      headers: { authorization: "Bearer " + randomToken() },
    },
    env,
  );
  assert.equal(response.status, 503);
  assert.ok(Number(response.headers.get("retry-after")) > 0);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, "sign_in_daily_limit");
  assert.match(body.error, /midnight UTC/);
});
