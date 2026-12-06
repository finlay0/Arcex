import { Hono, type Context } from "hono";
import { z } from "zod";
import { desktopEmailPage } from "./desktop-auth-page";
import {
  emailSignInAddress,
  emailSignInEnabled,
  limitEmailSignIn,
} from "./email-auth";
import {
  EMAIL_DAILY_LIMIT,
  EMAIL_MONTHLY_LIMIT,
  RESEND_SENDER,
  sendResendRequest,
} from "./email-delivery";
import {
  errorMessageMatches,
  fail,
  parse,
  randomToken,
  rateLimit,
  sha256,
} from "./lib";
import { later, now, type AppEnv } from "./types";

const flowLifetime = 600;
export const desktopSessionLifetime = 86400 * 14;
export const desktopAuthToken = z.string().regex(/^[0-9a-f]{64}$/);
const flowInput = z
  .object({
    provider: z.enum(["google", "github", "email"]),
    challenge: desktopAuthToken,
    port: z.number().int().min(1024).max(65535),
    email: emailSignInAddress.optional(),
  })
  .strict();

export const desktopAuth = new Hono<AppEnv>();
export const desktopAuthBrowser = new Hono<AppEnv>();

export async function batchWithDesktopFlowCleanup(
  db: D1Database,
  statements: D1PreparedStatement[],
  cleanup: D1PreparedStatement,
) {
  try {
    await db.batch([...statements, cleanup]);
  } catch (error) {
    // Older schemas can keep servicing existing sessions during migration.
    if (
      !errorMessageMatches(
        error,
        /no such table: (?:main\.)?desktop_auth_flows\b/i,
      )
    )
      throw error;
    await db.batch(statements);
  }
}

desktopAuth.post("/", async (c) => {
  const { provider, challenge, port, email } = await parse(c, flowInput);
  if ((provider === "email") !== !!email)
    fail(422, "Supply an email address for email sign-in only");
  const env = c.env;
  const db = env.DB;
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const flow = randomToken();
  const expiresAt = later(flowLifetime);

  if (provider !== "email") {
    const configured =
      provider === "google"
        ? env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        : env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET;
    if (!configured)
      fail(503, "This sign-in provider is temporarily unavailable");
    await rateLimit(db, "desktop-flow:" + (await sha256(ip)), 12, flowLifetime);
    const origin =
      provider === "google"
        ? (env.GOOGLE_AUTH_ORIGIN ?? env.API_ORIGIN)
        : (env.GITHUB_AUTH_ORIGIN ?? env.API_ORIGIN);
    const browser = new URL("/auth/" + provider + "/start", origin);
    browser.searchParams.set("flow", flow);
    await db
      .prepare(
        "INSERT INTO desktop_auth_flows(id,provider,challenge,port,expires_at) VALUES(?,?,?,?,?)",
      )
      .bind(flow, provider, challenge, port, expiresAt)
      .run();
    return c.json({ flow, expiresAt, browserUrl: browser.href }, 201);
  }

  if (!email || !emailSignInEnabled(env))
    fail(503, "Email sign-in is temporarily unavailable");
  await limitEmailSignIn(env, ip, email);
  const code = randomToken();
  const codeHash = await sha256(code);
  const timestamp = now();
  const day = "day:" + timestamp.slice(0, 10);
  const month = "month:" + timestamp.slice(0, 7);
  const [, reserved] = await db.batch([
    db
      .prepare(
        "INSERT INTO email_send_usage(period_key) VALUES (?),(?) ON CONFLICT DO NOTHING",
      )
      .bind(day, month),
    db
      .prepare(
        `INSERT INTO desktop_auth_flows(id,provider,challenge,port,expires_at,proof_hash,email)
       SELECT ?,'email',?,?,?,?,? WHERE (SELECT attempts FROM email_send_usage WHERE period_key=?)<?
       AND (SELECT attempts FROM email_send_usage WHERE period_key=?)<?`,
      )
      .bind(
        flow,
        challenge,
        port,
        expiresAt,
        codeHash,
        email,
        day,
        EMAIL_DAILY_LIMIT,
        month,
        EMAIL_MONTHLY_LIMIT,
      ),
    db
      .prepare(
        `UPDATE email_send_usage SET attempts=attempts+1 WHERE period_key IN (?,?)
       AND EXISTS(SELECT 1 FROM desktop_auth_flows WHERE id=?)`,
      )
      .bind(day, month, flow),
  ]);
  if (!reserved?.meta.changes)
    fail(
      429,
      "Email sign-in has reached its sending limit. Try Google or GitHub, or try again later.",
    );

  // The fragment keeps the mailbox proof out of HTTP requests and edge logs.
  const link = new URL(
    "/auth/desktop/email",
    env.GOOGLE_AUTH_ORIGIN ?? env.GITHUB_AUTH_ORIGIN ?? env.API_ORIGIN,
  );
  link.hash = new URLSearchParams({
    flow,
    code,
    port: String(port),
  }).toString();
  const delivered = await sendResendRequest(
    env,
    "arcex-desktop-sign-in/" + flow,
    JSON.stringify({
      from: RESEND_SENDER,
      to: [email],
      subject: "Sign in to Arcex",
      text: `Open this link on the computer where you started Arcex sign-in:\n\n${link.href}\n\nIt expires in 10 minutes. If you didn't request it, ignore this email.`,
    }),
  ).then(
    (response) => response.ok,
    () => false,
  );
  if (!delivered) {
    await db
      .prepare("DELETE FROM desktop_auth_flows WHERE id=?")
      .bind(flow)
      .run();
    fail(502, "Arcex couldn't send the sign-in email. Try again later.");
  }
  return c.json({ flow, expiresAt }, 202);
});

desktopAuth.post("/exchange", async (c) => {
  const { flow, code, verifier } = await parse(
    c,
    z
      .object({
        flow: desktopAuthToken,
        code: desktopAuthToken,
        verifier: desktopAuthToken,
      })
      .strict(),
  );
  const db = c.env.DB;
  const time = now();
  const token = randomToken();
  const expiresAt = later(desktopSessionLifetime);
  const [challenge, proofHash, tokenHash] = await Promise.all([
    sha256(verifier),
    sha256(code),
    sha256(token),
  ]);
  const match =
    "f.id=? AND f.challenge=? AND f.proof_hash=? AND f.expires_at>?";
  const proof = [flow, challenge, proofHash, time] as const;
  const userId = "email:" + crypto.randomUUID();
  const handle = "member_" + randomToken().slice(0, 16);
  // The browser proof, local verifier and live flow must match throughout this
  // transaction. Only the first exchange can create a session or an email identity.
  const [, , session, consumed] = await db.batch<{ provider: string }>([
    db
      .prepare(
        `INSERT INTO users(id,handle,name,email)
       SELECT ?,?,'Arcex member',f.email FROM desktop_auth_flows f
       WHERE ${match} AND f.provider='email'
       AND NOT EXISTS(SELECT 1 FROM email_identities i WHERE i.email=f.email)
       AND NOT EXISTS(SELECT 1 FROM users u WHERE u.email IS NOT NULL AND lower(u.email)=f.email)`,
      )
      .bind(userId, handle, ...proof),
    db
      .prepare(
        "INSERT INTO email_identities(email,user_id) SELECT email,id FROM users WHERE id=?",
      )
      .bind(userId),
    db
      .prepare(
        `INSERT INTO desktop_sessions(id,token_hash,user_id,created_at,expires_at)
       SELECT ?,?,COALESCE(f.user_id,i.user_id),?,? FROM desktop_auth_flows f
       LEFT JOIN email_identities i ON f.provider='email' AND i.email=f.email
       WHERE ${match} AND COALESCE(f.user_id,i.user_id) IS NOT NULL`,
      )
      .bind(crypto.randomUUID(), tokenHash, time, expiresAt, ...proof),
    db
      .prepare(
        `DELETE FROM desktop_auth_flows AS f WHERE ${match} RETURNING provider`,
      )
      .bind(...proof),
  ]);
  if (!consumed?.results[0])
    fail(404, "This sign-in is invalid or expired. Start again in Arcex.");
  if (!session?.meta.changes)
    fail(
      409,
      "An Arcex account already uses that address. Continue with the provider you originally used.",
    );
  return c.json({ status: "connected" as const, token, expiresAt });
});

export function pendingDesktopOAuth(
  db: D1Database,
  flow: string,
  provider: string,
) {
  return db
    .prepare(
      `SELECT port FROM desktop_auth_flows WHERE id=? AND provider=? AND provider IN ('google','github')
     AND expires_at>? AND proof_hash IS NULL`,
    )
    .bind(flow, provider, now())
    .first<{ port: number }>();
}

export async function completeDesktopOAuth(
  db: D1Database,
  flow: string,
  provider: string,
  userId: string,
) {
  const code = randomToken();
  const result = await db
    .prepare(
      `UPDATE desktop_auth_flows SET user_id=?,proof_hash=?
     WHERE id=? AND provider=? AND expires_at>? AND proof_hash IS NULL RETURNING port`,
    )
    .bind(userId, await sha256(code), flow, provider, now())
    .first<{ port: number }>();
  if (!result) fail(404, "This sign-in expired. Start again in Arcex.");
  return desktopReturn(flow, result.port, { code });
}

type OAuthError = "cancelled" | "use-email" | "provider-error";

export async function failDesktopOAuth(
  db: D1Database,
  flow: string,
  port: number,
  error: OAuthError,
) {
  await db
    .prepare("DELETE FROM desktop_auth_flows WHERE id=? AND proof_hash IS NULL")
    .bind(flow)
    .run();
  return desktopReturn(flow, port, { error });
}

function desktopReturn(
  flow: string,
  port: number,
  result: { code: string } | { error: OAuthError },
) {
  const target = new URL("/arcex/account/callback", "http://127.0.0.1:" + port);
  target.searchParams.set("flow", flow);
  for (const [key, value] of Object.entries(result))
    target.searchParams.set(key, value);
  return target.href;
}

desktopAuthBrowser.get("/email", (c: Context<AppEnv>) => {
  const nonce = randomToken();
  c.header(
    "content-security-policy",
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-" +
      nonce +
      "'; style-src 'nonce-" +
      nonce +
      "'",
  );
  return c.html(desktopEmailPage(nonce));
});
