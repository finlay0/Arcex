import { createHash, randomBytes } from "node:crypto";
import type { DesktopAccount, DesktopAccountRecovery, DesktopSignIn, Params, Requests } from "@arcex/contracts";
import { z } from "zod";

const tokenFormat = z.string().regex(/^[0-9a-f]{64}$/);
const accountFormat = z.object({
  id: z.string().min(1).max(128), name: z.string(), handle: z.string(), pro: z.boolean(), expiresAt: z.iso.datetime(), devicesUrl: z.url(),
});
const flowFormat = z.object({
  flow: tokenFormat, expiresAt: z.iso.datetime(), browserUrl: z.url().optional(),
});
const exchangeFormat = z.object({ status: z.literal("connected"), token: tokenFormat });

type Vault = {
  read(): Promise<string | null>;
  write(token: string | null): Promise<void>;
};

class AccountError extends Error {
  constructor(readonly status: number, message: string, readonly retryAt?: number) { super(message); }
}

class NetworkError extends Error {
  constructor() { super("Couldn’t reach Arcex Accounts. Check your connection."); }
}

const ACCOUNT_REQUIRED = "Sign in to Arcex to open this workspace.";
const OWNER_REQUIRED = "This workspace belongs to a different Arcex account. Sign in with the account that first opened it.";
const VERIFY_FOR = 5 * 60_000;
const EXPIRED = "This sign-in attempt has expired or already been used. Start again.";
const UNAVAILABLE = "Arcex Accounts is temporarily unavailable.";
const DAILY_LIMIT = "Arcex Accounts has reached its daily service limit.";
const ADDRESS_IN_USE = "An Arcex account already uses that address. Continue with the provider you originally used.";
const EMAIL_NOT_SENT = "Arcex couldn't send the sign-in email. Try again later.";
const START_UNAVAILABLE = new Map([
  ["Email sign-in is temporarily unavailable", "Email sign-in is temporarily unavailable. Try another sign-in option."],
  ["This sign-in provider is temporarily unavailable", "This sign-in provider is temporarily unavailable. Try another sign-in option."],
]);
const callbackErrors = {
  cancelled: "Sign-in was cancelled. Try again when you’re ready.",
  "use-email": "This address already has an Arcex account. Sign in by email first.",
  "provider-error": "The sign-in provider couldn’t complete this request. Try again.",
};

class WrongOwner extends Error {
  constructor() { super(OWNER_REQUIRED); }
}

function serverRetryAt(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const at = /^\d+$/.test(header) ? now + Number(header) * 1000 : header.endsWith(" GMT") ? Date.parse(header) : NaN;
  // The account service can ask clients to wait up to one day.
  if (at >= now && at <= now + 86_400_000) return at;
}

function nextUtcMidnight(now: number): number {
  const midnight = new Date(now);
  return midnight.setUTCHours(24, 0, 0, 0);
}

export function createAccountClient(
  vault?: Vault,
  origin = "https://api.arcex.dev",
  access: {
    owns?(accountId: string): boolean;
    changed?(account: DesktopAccount | null, problem?: string, recovery?: DesktopAccountRecovery): void;
    lease?(until: number): void;
  } = {},
) {
  const api = new URL(origin);
  const local = api.protocol === "http:" && ["localhost", "127.0.0.1"].includes(api.hostname);
  if (!local && api.origin !== "https://api.arcex.dev") throw new Error("Invalid Arcex account server");
  let token: string | null = null;
  let pending: { signIn: DesktopSignIn; verifier: string } | null = null;
  let loaded = false;
  let approved: DesktopAccount | null = null;
  let ownerId: string | undefined;
  let verifiedUntil = 0;
  let expiryTimer: NodeJS.Timeout | undefined;
  let networkDelay = 0;
  let retryProfile: { at: number; error: unknown; recovery?: DesktopAccountRecovery } | undefined;
  let lastReport = JSON.stringify([null, undefined, undefined]);
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>) => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  const website = (address: string, route: string) => {
    const url = new URL(address);
    const valid = local ? url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) : url.origin === "https://arcex.dev";
    if (!valid || url.pathname !== route) throw new Error("Arcex returned an invalid account address.");
    return url.href;
  };
  function browserAddress(address: string | undefined, provider: "google" | "github", flow: string) {
    if (!address) throw new Error(UNAVAILABLE);
    const url = new URL(address);
    if (url.origin !== api.origin || url.username || url.password || url.pathname !== `/auth/${provider}/start` ||
      url.searchParams.get("flow") !== flow || url.hash) throw new Error("Arcex returned an invalid account address.");
    return url.href;
  }

  async function request(endpoint: string, options: { method?: string; body?: object; bearer?: string } = {}) {
    let response: Response;
    try {
      response = await fetch(new URL("/api/v1/accounts/desktop/" + endpoint, api), {
        method: options.method, redirect: "error", signal: AbortSignal.timeout(8000),
        headers: {
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...(options.bearer ? { authorization: "Bearer " + options.bearer } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
    } catch {
      throw new NetworkError();
    }
    const body: unknown = await response.json().catch((error: unknown) => {
      if (response.ok && !(error instanceof SyntaxError)) throw new NetworkError();
      return null;
    });
    if (!response.ok) {
      const code = body && typeof body === "object" && "code" in body ? body.code : undefined;
      const isDailyLimit = response.status === 503 && code === "sign_in_daily_limit";
      const error = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "";
      const now = Date.now();
      const retryAt = response.status === 429 || response.status >= 500 ? serverRetryAt(response.headers.get("retry-after"), now) : undefined;
      const waitUntil = retryAt ?? (isDailyLimit ? nextUtcMidnight(now) : undefined);
      const time = retryAt === undefined ? null : new Date(retryAt).toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
      });
      const retryMessage = time ? `Try again after ${time}.` : isDailyLimit ? "Try again after midnight UTC." : undefined;
      const message = isDailyLimit ? DAILY_LIMIT
        : response.status === 429 ? "Too many Arcex account requests."
        : response.status === 404 || response.status === 410 ? EXPIRED
        : endpoint === "flow/exchange" && response.status === 409 ? ADDRESS_IN_USE
        : endpoint === "flow" && response.status === 502 && error === EMAIL_NOT_SENT ? EMAIL_NOT_SENT
        : response.status === 503 && code === "desktop_sign_in_updating" ? "Arcex is updating desktop sign-in. Try again shortly."
        : endpoint === "flow" && response.status === 503 && START_UNAVAILABLE.has(error) ? START_UNAVAILABLE.get(error)!
        : response.status === 401 ? "Your Arcex session expired."
        : UNAVAILABLE;
      throw new AccountError(response.status, retryMessage ? `${message} ${retryMessage}`
        : response.status === 429 ? `${message} Wait a moment and try again.` : message, waitUntil);
    }
    return body;
  }

  async function loadToken() {
    if (loaded) return;
    token = tokenFormat.safeParse(await vault?.read()).data ?? null;
    loaded = true;
  }
  async function saveToken(value: string | null) {
    await vault?.write(value);
    token = value;
    loaded = true;
    retryProfile = undefined;
    networkDelay = 0;
  }
  function reportAccount(account: DesktopAccount | null, problem?: string, recovery?: DesktopAccountRecovery) {
    const report = JSON.stringify([account, problem, recovery]);
    if (report === lastReport) return;
    lastReport = report;
    access.changed?.(account, problem, recovery);
  }
  function notify(account: DesktopAccount | null, problem?: string, recovery?: DesktopAccountRecovery) {
    clearTimeout(expiryTimer);
    approved = account;
    if (account) {
      retryProfile = undefined;
      networkDelay = 0;
    }
    verifiedUntil = account ? Math.min(Date.parse(account.expiresAt), Date.now() + VERIFY_FOR) : 0;
    access.lease?.(verifiedUntil);
    if (account) {
      // A renewal may still be waiting for the network when access expires.
      expiryTimer = setTimeout(() => {
        const pending = retryProfile?.recovery ?? { problem: "Arcex needs to verify your saved sign-in." };
        notify(null, pending.problem, pending);
      }, Math.max(0, verifiedUntil - Date.now())).unref();
    }
    reportAccount(account, problem, recovery);
  }

  function current() {
    return Date.now() < verifiedUntil ? approved : null;
  }

  async function readProfile(bearer: string) {
    const profile = z.object({ account: accountFormat }).safeParse(await request("me", { bearer }));
    if (!profile.success) throw new Error(UNAVAILABLE);
    const { account } = profile.data;
    if (Date.parse(account.expiresAt) <= Date.now()) throw new AccountError(401, "Your Arcex session expired.");
    return { ...account, devicesUrl: website(account.devicesUrl, "/account/devices") };
  }

  function verifyOwner(account: DesktopAccount) {
    if (ownerId === account.id) return;
    if (access.owns && !access.owns(account.id)) throw new WrongOwner();
    ownerId = account.id;
  }

  async function profile(refresh: boolean | "online" | "renew" = false): Promise<{ account: DesktopAccount | null }> {
    // The engine shares one lease and retry window across its windows and callers.
    const networkRestored = refresh === "online" && retryProfile?.recovery?.offline;
    if (retryProfile && Date.now() < retryProfile.at && !networkRestored &&
        (refresh !== true || retryProfile.recovery?.retryAt !== undefined)) throw retryProfile.error;
    try {
      await loadToken();
      if (!token) return { account: null };
      const cached = current();
      // Leave time for the 8s request and 5s clock, without polling short-lived sessions near expiry.
      const renew = refresh === "renew" && cached && verifiedUntil < Date.parse(cached.expiresAt) && verifiedUntil - Date.now() <= 15_000;
      if (cached && refresh !== true && !networkRestored && !renew && !retryProfile) return { account: cached };
      const account = await readProfile(token);
      verifyOwner(account);
      notify(account);
      return { account };
    } catch (error) {
      const problem = error instanceof Error ? error.message : "Could not verify your Arcex session.";
      if (error instanceof AccountError && error.status === 401) {
        retryProfile = undefined;
        notify(null, problem);
        await saveToken(null);
        return { account: null };
      }
      if (error instanceof WrongOwner && token) {
        retryProfile = undefined;
        notify(null, problem);
        await request("session", { method: "DELETE", bearer: token }).catch(() => {});
        await saveToken(null);
        throw error;
      }
      const retryAt = error instanceof AccountError ? error.retryAt : undefined;
      const offline = error instanceof NetworkError;
      networkDelay = offline ? Math.min(VERIFY_FOR, networkDelay ? networkDelay * 2 : 5000) : 0;
      const recovery = token ? { problem, retryAt, ...(offline ? { offline: true } : {}) } : undefined;
      retryProfile = { at: retryAt ?? Date.now() + (networkDelay || VERIFY_FOR), error, recovery };
      // A transport failure cannot renew or extend the original verified lease.
      const cached = offline && current();
      if (cached) reportAccount(cached, problem, recovery);
      else notify(null, problem, recovery);
      throw error;
    }
  }

  function signInAttempt() {
    if (pending && Date.now() >= Date.parse(pending.signIn.expiresAt)) pending = null;
    return pending;
  }

  async function status(refresh: boolean | "online"): Promise<Requests["account.status"]["result"]> {
    const result = await profile(refresh).catch((error: unknown) => {
      if (refresh === true || !retryProfile?.recovery) throw error;
      return { account: current(), recovery: retryProfile.recovery };
    });
    const attempt = signInAttempt();
    return attempt ? { ...result, signIn: attempt.signIn } : result;
  }

  return {
    current,
    requireAccount: async () => {
      const account = current() ?? (await serialize(profile)).account;
      if (!account) throw new Error(ACCOUNT_REQUIRED);
      return account;
    },
    status: (params?: Params<"account.status">) => {
      // All windows can observe the same network change while one check is in flight.
      const observed = retryProfile;
      const refresh = params?.refresh ?? true;
      return serialize(() => status(refresh === "online" && observed !== retryProfile ? false : refresh));
    },
    refreshLease: () => serialize(() => profile("renew")).then(() => {}, () => {}),
    start: ({ provider, port, email }: Params<"account.start">) => serialize(async (): Promise<DesktopSignIn> => {
      if (provider === "email" && !email) throw new Error("Enter your email address.");
      await loadToken();
      if (token) throw new Error("Arcex has a saved sign-in. Check your session before signing in again.");
      pending = null;
      const verifier = randomBytes(32).toString("hex");
      const challenge = createHash("sha256").update(verifier).digest("hex");
      const result = flowFormat.safeParse(await request("flow", {
        method: "POST", body: { provider, port, challenge, ...(provider === "email" ? { email } : {}) },
      }));
      if (!result.success) throw new Error(UNAVAILABLE);
      const { flow, expiresAt, browserUrl } = result.data;
      if (Date.parse(expiresAt) <= Date.now()) throw new Error(EXPIRED);
      const signIn: DesktopSignIn = {
        flow, expiresAt, provider,
        ...(provider === "email" ? {} : { browserUrl: browserAddress(browserUrl, provider, flow) }),
      };
      pending = { signIn, verifier };
      return signIn;
    }),
    finish: (callback: Params<"account.finish">) => serialize(async () => {
      const attempt = signInAttempt();
      if (!attempt || callback.flow !== attempt.signIn.flow) throw new Error(EXPIRED);
      if ("error" in callback) {
        pending = null;
        throw new Error(callbackErrors[callback.error]);
      }
      const { flow, code } = callback;
      let result: ReturnType<typeof exchangeFormat.safeParse>;
      try {
        result = exchangeFormat.safeParse(await request("flow/exchange", {
          method: "POST", body: { flow, code, verifier: attempt.verifier },
        }));
      } catch (error) {
        if (error instanceof AccountError && [404, 409, 410].includes(error.status)) pending = null;
        throw error;
      }
      pending = null;
      if (!result.success) throw new Error(UNAVAILABLE);
      const { token: connected } = result.data;
      try {
        // The exchange code is single-use. Only repeat the read, once, while the workspace stays locked.
        const account = await readProfile(connected).catch(async (error: unknown) => {
          const transient = error instanceof NetworkError ||
            (error instanceof AccountError && [500, 502, 503, 504].includes(error.status) && error.retryAt === undefined);
          if (!transient) throw error;
          await new Promise((resolve) => setTimeout(resolve, 350));
          return readProfile(connected);
        });
        await saveToken(connected);
        verifyOwner(account);
        notify(account);
        return { account };
      } catch (error) {
        await request("session", { method: "DELETE", bearer: connected }).catch(() => {});
        if (token === connected) await saveToken(null);
        notify(null, error instanceof Error ? error.message : undefined);
        throw error;
      }
    }),
    cancel: () => serialize(async () => {
      pending = null;
      return { ok: true as const };
    }),
    disconnect: () => serialize(async () => {
      pending = null;
      retryProfile = undefined;
      notify(null);
      await loadToken();
      if (token) {
        const previous = token;
        token = null;
        try {
          await saveToken(null);
        } finally {
          await request("session", { method: "DELETE", bearer: previous }).catch((error: unknown) => {
            if (!(error instanceof AccountError) || error.status !== 401) {
              throw new Error("Signed out on this computer. Arcex couldn’t close the server session.");
            }
          });
        }
      }
      return { ok: true as const };
    }),
  };
}
