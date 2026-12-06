import { Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { BROWSER_SESSION_SECONDS, setBrowserSession } from "./browser-session";
import {
  EMAIL_DAILY_LIMIT,
  EMAIL_MONTHLY_LIMIT,
  RESEND_SENDER,
  sendResendRequest,
} from "./email-delivery";
import { fail, parse, randomToken, rateLimit, sha256 } from "./lib";
import { later, now, type AppEnv, type Bindings } from "./types";

const challengeCookie = "arcex_email_challenge";
const challengePath = "/auth/email";
const challengeLifetime = 600;
const maxAttempts = 5;
const digitRange = 100_000_000;
const invalidCode =
  "That sign-in code is invalid or has expired. Request a new code if needed.";

export const emailSignInEnabled = (env: Bindings) =>
  env.EMAIL_AUTH_ENABLED === "true" &&
  env.RESEND_SENDER_VERIFIED === "true" &&
  !!env.RESEND_API_KEY;

export const emailSignInAddress = z
  .string()
  .trim()
  .max(254)
  .pipe(z.email())
  .transform((value) => value.toLowerCase());

export async function limitEmailSignIn(
  env: Bindings,
  ip: string,
  email: string,
) {
  await rateLimit(env.DB, "email-request-ip:" + (await sha256(ip)), 8, 600);
  // A secret makes the short-lived recipient rate key harder to reverse from a database copy.
  const recipientKey = await sha256(
    "arcex-email-recipient:" + email + ":" + env.RESEND_API_KEY,
  );
  await rateLimit(env.DB, "email-recipient:" + recipientKey, 3, 900);
  await rateLimit(env.DB, "email-recipient-minute:" + recipientKey, 1, 60);
}

function createCode() {
  const value = new Uint32Array(1);
  // Rejection sampling covers every eight-digit code with equal probability.
  do crypto.getRandomValues(value);
  while (value[0]! >= Math.floor(2 ** 32 / digitRange) * digitRange);
  return String(value[0]! % digitRange).padStart(8, "0");
}

const requestGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.header("origin") !== c.env.APP_ORIGIN)
    fail(403, "Invalid request origin");
  if (!emailSignInEnabled(c.env))
    fail(503, "Email sign-in is temporarily unavailable");
  await next();
};

export const emailAuth = new Hono<AppEnv>();

emailAuth.post("/request", requestGuard, async (c) => {
  const { email } = await parse(
    c,
    z
      .object({
        email: emailSignInAddress,
      })
      .strict(),
  );
  const db = c.env.DB;
  await limitEmailSignIn(
    c.env,
    c.req.header("cf-connecting-ip") ?? "local",
    email,
  );

  const browser = randomToken();
  const code = createCode();
  const previous = getCookie(c, challengeCookie);
  const [browserHash, codeHash, previousHash] = await Promise.all([
    sha256(browser),
    sha256(browser + ":" + code),
    previous && /^[0-9a-f]{64}$/.test(previous)
      ? sha256(previous)
      : Promise.resolve(null),
  ]);
  const timestamp = now();
  const day = "day:" + timestamp.slice(0, 10);
  const month = "month:" + timestamp.slice(0, 7);
  // Reservation, shared send counters and replacement of the previous challenge are one transaction.
  const [, reserved] = await db.batch([
    db
      .prepare(
        "INSERT INTO email_send_usage(period_key) VALUES (?),(?) ON CONFLICT DO NOTHING",
      )
      .bind(day, month),
    db
      .prepare(
        `INSERT INTO email_sign_in_challenges (browser_hash,code_hash,email,expires_at)
       SELECT ?,?,?,? WHERE (SELECT attempts FROM email_send_usage WHERE period_key=?)<?
       AND (SELECT attempts FROM email_send_usage WHERE period_key=?)<?`,
      )
      .bind(
        browserHash,
        codeHash,
        email,
        later(challengeLifetime),
        day,
        EMAIL_DAILY_LIMIT,
        month,
        EMAIL_MONTHLY_LIMIT,
      ),
    db
      .prepare(
        `UPDATE email_send_usage SET attempts=attempts+1 WHERE period_key IN (?,?)
       AND EXISTS(SELECT 1 FROM email_sign_in_challenges WHERE browser_hash=?)`,
      )
      .bind(day, month, browserHash),
    db
      .prepare(
        `DELETE FROM email_sign_in_challenges WHERE browser_hash=?
       AND EXISTS(SELECT 1 FROM email_sign_in_challenges WHERE browser_hash=?)`,
      )
      .bind(previousHash, browserHash),
  ]);
  if (!reserved?.meta.changes)
    fail(
      429,
      "Email sign-in has reached its sending limit. Try Google or GitHub, or try again later.",
    );

  const delivered = await sendResendRequest(
    c.env,
    "arcex-sign-in/" + browserHash,
    JSON.stringify({
      from: RESEND_SENDER,
      to: [email],
      subject: "Your Arcex sign-in code",
      text: `Your Arcex sign-in code is ${code}. Enter it in the browser where you requested it. It expires in 10 minutes. If you didn't request this code, ignore this email.`,
    }),
  ).then(
    (response) => response.ok,
    () => false,
  );
  if (!delivered) {
    await db
      .prepare("DELETE FROM email_sign_in_challenges WHERE browser_hash=?")
      .bind(browserHash)
      .run();
    fail(502, "Arcex couldn't send a code. Try again later.");
  }

  setCookie(c, challengeCookie, browser, {
    httpOnly: true,
    secure: c.env.API_ORIGIN.startsWith("https:"),
    sameSite: "Strict",
    path: challengePath,
    maxAge: challengeLifetime,
  });
  return c.json({ ok: true }, 202);
});

emailAuth.post("/verify", requestGuard, async (c) => {
  const { code, name } = await parse(
    c,
    z
      .object({
        code: z.string().regex(/^\d{8}$/),
        name: z
          .string()
          .trim()
          .max(80)
          .regex(/^[^\p{Cc}]*$/u)
          .optional(),
      })
      .strict(),
  );
  const browser = getCookie(c, challengeCookie);
  if (!browser || !/^[0-9a-f]{64}$/.test(browser)) fail(401, invalidCode);

  const db = c.env.DB;
  const time = now();
  const claim = crypto.randomUUID();
  const userId = "email:" + crypto.randomUUID();
  const handle = "member_" + randomToken().slice(0, 16);
  const session = randomToken();
  const [browserHash, codeHash, sessionHash] = await Promise.all([
    sha256(browser),
    sha256(browser + ":" + code),
    sha256(session),
  ]);
  // A successful claim, first-time signup, session and challenge deletion commit together.
  // The email proves only the dedicated email identity. Legacy profiles with that address
  // stay behind their own provider, and the collision response follows proof of the mailbox.
  const [attempt, , , created] = await db.batch<{ claim: string | null }>([
    db
      .prepare(
        `UPDATE email_sign_in_challenges SET attempts=attempts+1,
       claim=CASE WHEN code_hash=? THEN ? ELSE NULL END
       WHERE browser_hash=? AND expires_at>? AND attempts<? AND claim IS NULL RETURNING claim`,
      )
      .bind(codeHash, claim, browserHash, time, maxAttempts),
    db
      .prepare(
        `INSERT INTO users(id,handle,name,email) SELECT ?,?,?,c.email FROM email_sign_in_challenges c
       WHERE c.browser_hash=? AND c.claim=?
       AND NOT EXISTS(SELECT 1 FROM email_identities i WHERE i.email=c.email)
       AND NOT EXISTS(SELECT 1 FROM users u WHERE u.email IS NOT NULL AND lower(u.email)=c.email)`,
      )
      .bind(userId, handle, name || "Arcex member", browserHash, claim),
    db
      .prepare(
        `INSERT INTO email_identities(email,user_id) SELECT email,id FROM users WHERE id=?`,
      )
      .bind(userId),
    db
      .prepare(
        `INSERT INTO sessions(token_hash,user_id,expires_at)
       SELECT ?,i.user_id,? FROM email_sign_in_challenges c JOIN email_identities i ON i.email=c.email
       WHERE c.browser_hash=? AND c.claim=?`,
      )
      .bind(sessionHash, later(BROWSER_SESSION_SECONDS), browserHash, claim),
    db
      .prepare(
        "DELETE FROM email_sign_in_challenges WHERE browser_hash=? AND (claim=? OR attempts>=? OR expires_at<=?)",
      )
      .bind(browserHash, claim, maxAttempts, time),
  ]);
  if (attempt?.results[0]?.claim !== claim) fail(401, invalidCode);
  deleteCookie(c, challengeCookie, { path: challengePath });
  if (!created?.meta.changes)
    fail(
      409,
      "An Arcex account already uses that address. Continue with the provider you originally used.",
    );
  setBrowserSession(c, session);
  return c.json({ ok: true });
});
