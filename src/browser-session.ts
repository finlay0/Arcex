import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import type { AppEnv } from "./types";

export const BROWSER_SESSION_SECONDS = 14 * 86400;

export function setBrowserSession(c: Context<AppEnv>, token: string) {
  setCookie(c, "arcex_session", token, {
    httpOnly: true,
    secure: c.env.API_ORIGIN.startsWith("https:"),
    sameSite: "Lax",
    path: "/",
    maxAge: BROWSER_SESSION_SECONDS,
  });
}
