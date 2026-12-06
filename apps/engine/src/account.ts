import { createHash, randomBytes } from "node:crypto";
import type { DesktopAccount, DesktopSignIn } from "@arcex/contracts";
import { z } from "zod";

const tokenFormat = z.string().regex(/^[0-9a-f]{64}$/);
const accountFormat = z.object({
  id: z.string().min(1).max(128), name: z.string(), handle: z.string(), pro: z.boolean(), expiresAt: z.iso.datetime(), devicesUrl: z.url(),
});
const provider = z.enum(["google", "github", "email"]);
const startFormat = z.object({
  provider, port: z.number().int().min(1024).max(65535), email: z.email().max(254).optional(),
});
const flowFormat = z.object({
  flow: tokenFormat, expiresAt: z.iso.datetime(), browserUrl: z.url().optional(),
});
const callbackFormat = z.union([
  z.object({ flow: tokenFormat, code: tokenFormat, error: z.undefined().optional() }),
  z.object({ flow: tokenFormat, code: z.undefined().optional(), error: z.enum(["cancelled", "use-email", "provider-error"]) }),
]);
const exchangeFormat = z.object({ status: z.literal("connected"), token: tokenFormat });

type Vault = {
  read(): Promise<string | null>;
  write(token: string | null): Promise<void>;
};

class AccountError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const ACCOUNT_REQUIRED = "Sign in to Arcex to open this workspace.";
const OWNER_REQUIRED = "This workspace belongs to a different Arcex account. Sign in with the account that first opened it.";
const VERIFY_FOR = 5 * 60_000;
const EXPIRED = "This sign-in is unavailable or expired.";
const UNAVAILABLE = "Arcex Accounts is temporarily unavailable.";
const DAILY_LIMIT = "Arcex sign-in has reached its daily service limit. Try again after midnight UTC.";
const ADDRESS_IN_USE = "An Arcex account already uses that address. Continue with the provider you originally used.";
const EMAIL_NOT_SENT = "Arcex couldn't send the sign-in email. Try again later.";
const START_UNAVAILABLE = new Set([
  "Email sign-in is temporarily unavailable",
  "This sign-in provider is temporarily unavailable",
]);
const callbackErrors = {
  cancelled: "Sign-in was cancelled. Try again when you’re ready.",
  "use-email": "This address already has an Arcex account. Sign in by email first.",
  "provider-error": "The sign-in provider couldn’t complete this request. Try again.",
};

class WrongOwner extends Error {
  constructor() { super(OWNER_REQUIRED); }
}

export function createAccountClient(
  vault?: Vault,
  origin = "https://api.arcex.dev",
  access: {
    owns?(accountId: string): boolean;
    changed?(account: DesktopAccount | null, problem?: string): void;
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
  let retryLeaseAt = 0;
  let lastReport = JSON.stringify([null, undefined]);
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
      throw new Error("Couldn't reach Arcex Accounts. Check your connection and try again.");
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const isDailyLimit = response.status === 503 && !!body && typeof body === "object" &&
        "code" in body && body.code === "sign_in_daily_limit";
      const error = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "";
      const message = isDailyLimit ? DAILY_LIMIT
        : response.status === 429 ? "Wait a moment before trying again."
        : response.status === 404 || response.status === 410 ? EXPIRED
        : endpoint === "flow/exchange" && response.status === 409 ? ADDRESS_IN_USE
        : endpoint === "flow" && response.status === 502 && error === EMAIL_NOT_SENT ? EMAIL_NOT_SENT
        : endpoint === "flow" && response.status === 503 && START_UNAVAILABLE.has(error) ? error
        : response.status === 401 ? "Your Arcex session expired."
        : UNAVAILABLE;
      throw new AccountError(response.status, message);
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
  }
  function notify(account: DesktopAccount | null, problem?: string) {
    approved = account;
    if (account) retryLeaseAt = 0;
    verifiedUntil = account ? Math.min(Date.parse(account.expiresAt), Date.now() + VERIFY_FOR) : 0;
    access.lease?.(verifiedUntil);
    const report = JSON.stringify([account, problem]);
    if (report === lastReport) return;
    lastReport = report;
    access.changed?.(account, problem);
  }

  function current() {
    return Date.now() < verifiedUntil ? approved : null;
  }

  async function readProfile(bearer: string) {
    const { account } = z.object({ account: accountFormat }).parse(await request("me", { bearer }));
    if (Date.parse(account.expiresAt) <= Date.now()) throw new AccountError(401, "Your Arcex session expired.");
    return { ...account, devicesUrl: website(account.devicesUrl, "/account/devices") };
  }

  function verifyOwner(account: DesktopAccount) {
    if (ownerId === account.id) return;
    if (access.owns && !access.owns(account.id)) throw new WrongOwner();
    ownerId = account.id;
  }

  async function profile(recheck = false): Promise<{ account: DesktopAccount | null }> {
    try {
      await loadToken();
      if (!token) return { account: null };
      const cached = recheck ? null : current();
      if (cached) return { account: cached };
      const account = await readProfile(token);
      verifyOwner(account);
      notify(account);
      return { account };
    } catch (error) {
      const problem = error instanceof Error ? error.message : "Could not verify your Arcex session.";
      notify(null, problem);
      if (error instanceof AccountError && error.status === 401) {
        await saveToken(null);
        return { account: null };
      }
      if (error instanceof WrongOwner && token) {
        await request("session", { method: "DELETE", bearer: token }).catch(() => {});
        await saveToken(null);
      }
      throw error;
    }
  }

  function signInAttempt() {
    if (pending && Date.now() >= Date.parse(pending.signIn.expiresAt)) pending = null;
    return pending;
  }

  async function status(): Promise<{ account: DesktopAccount | null; signIn?: DesktopSignIn }> {
    const result = await profile(true);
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
    status: () => serialize(status),
    refreshLease: () => serialize(async () => {
      if (current() || Date.now() < retryLeaseAt) return;
      try {
        await profile();
      } catch {
        retryLeaseAt = Date.now() + VERIFY_FOR;
      }
    }),
    start: (params: unknown) => serialize(async (): Promise<DesktopSignIn> => {
      const inputs = startFormat.safeParse(params);
      if (!inputs.success) throw new Error("Enter a valid email address or choose a sign-in provider.");
      const { provider, port, email } = inputs.data;
      if (provider === "email" && !email) throw new Error("Enter your email address.");
      await loadToken();
      if (token) throw new Error("Your account is already connected. Check your connection and try again.");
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
    finish: (params: unknown) => serialize(async () => {
      const callback = callbackFormat.safeParse(params);
      const attempt = signInAttempt();
      if (!callback.success || !attempt || callback.data.flow !== attempt.signIn.flow) throw new Error(EXPIRED);
      const { flow, code, error } = callback.data;
      if (error) {
        pending = null;
        throw new Error(callbackErrors[error]);
      }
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
        const account = await readProfile(connected);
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
      notify(null);
      await loadToken();
      if (token) {
        const previous = token;
        token = null;
        try {
          await saveToken(null);
        } finally {
          await request("session", { method: "DELETE", bearer: previous }).catch((error: unknown) => {
            if (!(error instanceof AccountError) || error.status !== 401) throw error;
          });
        }
      }
      return { ok: true as const };
    }),
  };
}
