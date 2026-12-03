// Run from the repository root after pnpm build. Everything this check writes belongs to a disposable local Worker.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { chromium } from "playwright";

const webRoot = fileURLToPath(new URL("../apps/web/", import.meta.url));
const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { createServer } = await import(pathToFileURL(requireWeb.resolve("vite")).href);
const port = Number(process.env.ARCEX_WEB_TEST_PORT ?? 15174);
const origin = "http://127.0.0.1:" + port;
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: "dist/worker.js", compatibilityDate: "2026-11-03",
  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"], d1Databases: ["DB"], kvNamespaces: ["OAUTH_KV"],
  bindings: {
    ENVIRONMENT: "development", ENABLE_DEV_AUTH: "true", DEV_AUTH_TOKEN: "ui-test-only",
    APP_ORIGIN: origin, API_ORIGIN: origin, COLLECTION_ENABLED: "false", EMAIL_ALERTS_ENABLED: "false",
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture", GITHUB_CLIENT_ID: "fixture", GITHUB_CLIENT_SECRET: "fixture",
    MCP_OWNER_GITHUB_ID: "fixture-owner",
  },
}));

let vite, browser;
try {
  const db = await mf.getD1Database("DB");
  for (const name of (await readdir("migrations")).filter(name => name.endsWith(".sql")).sort()) {
    const sql = await readFile("migrations/" + name, "utf8");
    for (const statement of sql.split(";").map(s => s.trim()).filter(Boolean)) await db.prepare(statement).run();
  }
  const id = "8a47588c-4eff-4100-8d98-6a2e908c9465", product = "Private UI fixture";
  await db.prepare(`INSERT INTO products (id,slug,name,url,domain,description,category,monetization,status,created_at,updated_at)
    VALUES (?,'ui-fixture',?,'https://fixture.invalid','fixture.invalid','Local UI check','coding_dev','subscription','published',?3,?3)`)
    .bind(id, product, new Date().toISOString()).run();
  const target = (await mf.ready).origin;
  vite = await createServer({ root: webRoot, mode: "test", logLevel: "error", server: {
    host: "127.0.0.1", port, strictPort: true, proxy: { "/api": target, "/auth": target },
  } });
  await vite.listen();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const open = path => page.goto(origin + path);
  const heading = name => page.getByRole("heading", { name, exact: true }).first().waitFor();

  await open("/");
  console.log("Opened private dashboard at", page.url());
  await heading("Radar");
  await page.getByRole("textbox", { name: "Search products" }).fill("Private UI fixture");
  await page.getByText(product, { exact: true }).first().waitFor();
  await open("/owner/customers");
  const github = page.getByRole("link", { name: "Continue with GitHub" });
  await github.waitFor();
  assert.equal(new URL(await github.getAttribute("href"), origin).searchParams.get("returnTo"), "/owner/customers");
  assert.equal(await page.getByRole("link", { name: "Continue with Google" }).count(), 0);
  console.log("Guest Radar search and owner sign-in entry passed.");

  const login = await context.request.post(origin + "/auth/dev/session", {
    headers: { authorization: "Bearer ui-test-only", origin }, data: { handle: "ui-fixture" },
  });
  assert.equal(login.status(), 200);
  await open("/app/ui-fixture");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await save.waitFor();
  async function mutation(action, path, method) {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method);
    await action();
    const result = await response;
    assert.ok(result.ok(), method + " " + path + " returned " + result.status());
  }
  await mutation(() => save.click(), "/api/v1/me/saves/" + id, "PUT");
  await mutation(() => page.getByRole("button", { name: "Track", exact: true }).click(), "/api/v1/me/watches/" + id, "PUT");
  for (const path of ["/saved", "/history", "/tracking"]) {
    await open(path);
    await page.getByText(product, { exact: true }).first().waitFor();
  }
  await open("/app/ui-fixture");
  await mutation(() => page.getByRole("button", { name: "Saved", exact: true }).click(), "/api/v1/me/saves/" + id, "DELETE");
  await mutation(() => page.getByRole("button", { name: "Tracking", exact: true }).click(), "/api/v1/me/watches/" + id, "DELETE");
  console.log("Signed-in product detail, save, history, tracking and removal passed.");

  await open("/developers");
  await page.getByRole("textbox", { name: "Key name" }).fill("Disposable UI fixture");
  await mutation(() => page.getByRole("button", { name: "Create key" }).click(), "/api/v1/me/api-keys", "POST");
  const revoke = page.getByRole("button", { name: "Revoke Disposable UI fixture" });
  await revoke.click();
  await revoke.waitFor({ state: "detached" });
  await open("/account/devices");
  await page.getByText("No active desktop sessions.", { exact: true }).waitFor();
  await open("/desktop/link");
  await heading("Connect Arcex desktop");
  const accountApi = origin + "/api/v1/accounts";
  const start = await context.request.post(accountApi + "/desktop/link");
  assert.equal(start.status(), 201);
  const link = await start.json();
  await page.getByLabel("Device code").fill(link.code);
  await page.getByRole("button", { name: "Approve this device" }).click();
  await page.getByText("Device approved. Return to the Arcex desktop app.").waitFor();
  const exchange = await context.request.post(accountApi + "/desktop/exchange", { data: { device: link.device } });
  assert.equal(exchange.status(), 200);
  const desktop = await exchange.json();
  assert.equal(desktop.status, "connected");
  const desktopStatus = () => context.request.get(accountApi + "/desktop/me", {
    headers: { authorization: "Bearer " + desktop.token },
  });
  assert.equal((await desktopStatus()).status(), 200);
  await open("/account/devices");
  await page.getByRole("button", { name: "Sign out device" }).click();
  await page.getByRole("button", { name: "Confirm sign out" }).click();
  await page.getByText("No active desktop sessions.").waitFor();
  assert.equal((await desktopStatus()).status(), 401);
  await open("/market");
  await heading("Market");
  const changesUrl = "**/api/v1/changes?*";
  await page.route(changesUrl, route => route.fulfill({
    status: 503, contentType: "application/json", body: JSON.stringify({ error: "Fixture feed unavailable" }),
  }));
  await open("/updates");
  await page.getByText("Fixture feed unavailable", { exact: true }).waitFor();
  assert.equal(await page.getByText("Nothing has changed yet", { exact: true }).count(), 0);
  await page.unroute(changesUrl);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("Nothing has changed yet", { exact: true }).waitFor();
  await open("/owner/customers");
  await page.getByText("Sign in with the owner's GitHub account.").waitFor();
  // A separate, local-only account represents the owner after GitHub has verified its identity.
  const adminSession = await context.request.post(origin + "/auth/dev/session", {
    headers: { authorization: "Bearer ui-test-only", origin }, data: { handle: "ui-owner" },
  });
  assert.equal(adminSession.status(), 200);
  const { userId } = await adminSession.json();
  await db.prepare("INSERT INTO identities(provider,provider_id,user_id) VALUES ('github','fixture-owner',?)").bind(userId).run();
  await open("/owner/customers");
  await page.getByLabel("Search by name, handle, or email").fill("ui-fixture");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const customer = page.getByRole("row").filter({ hasText: "ui-fixture" });
  await customer.getByText("1 web · 0 desktop").waitFor();
  await customer.getByRole("button", { name: "Revoke sessions" }).click();
  await customer.getByRole("button", { name: "Confirm sign out" }).click();
  await customer.getByText("0 web · 0 desktop").waitFor();
  assert.deepEqual(errors, []);
  console.log("Developer keys, device approval and revocation, owner search and session revocation, Market and Updates retry passed.");
} finally {
  await browser?.close();
  await vite?.close();
  await mf.dispose();
}
