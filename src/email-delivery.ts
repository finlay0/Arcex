import type { Bindings } from "./types";

// Shared by account email and product alerts, below Resend Free quotas.
export const EMAIL_DAILY_LIMIT = 50;
export const EMAIL_MONTHLY_LIMIT = 1500;
export const RESEND_SENDER = "Arcex <alerts@arcex.dev>";

export function sendResendRequest(
  env: Bindings,
  idempotencyKey: string,
  envelope: string,
) {
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: envelope,
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });
}
