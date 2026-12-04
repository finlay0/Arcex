import type { DesktopAccount, DesktopLink, DesktopProvider } from "@arcex/contracts";
import { z } from "zod";

const tokenFormat = z.string().regex(/^[0-9a-f]{64}$/);
const accountFormat = z.object({
  id: z.string().min(1).max(128), name: z.string(), handle: z.string(), pro: z.boolean(), expiresAt: z.iso.datetime(), devicesUrl: z.url(),
});
const linkFormat = z.object({
  device: tokenFormat, code: z.string().regex(/^[0-9A-F]{10}$/), expiresAt: z.iso.datetime(),
  verificationUrl: z.url(), interval: z.number().int().min(5).max(60),
});
const exchangeFormat = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("connected"), token: tokenFormat }),
]);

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
const providerFormat = z.enum(["google", "github", "email"]);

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
  let pending: z.infer<typeof linkFormat> | null = null;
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
      const message = response.status === 429 ? "Wait before checking again."
        : response.status === 404 ? "This sign-in is unavailable or expired."
        : response.status === 401 ? "Your Arcex session expired."
        : "Arcex Accounts is temporarily unavailable.";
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

  async function status(): Promise<{ account: DesktopAccount | null; link?: DesktopLink }> {
    const result = await profile(true);
    if (!pending || Date.now() >= Date.parse(pending.expiresAt)) return result;
    const { device: _device, ...link } = pending;
    return { ...result, link };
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
    start: (params: { provider?: DesktopProvider } = {}) => serialize(async (): Promise<DesktopLink> => {
      const provider = params?.provider === undefined ? undefined : providerFormat.parse(params.provider);
      await loadToken();
      if (token) throw new Error("Your account is already connected. Check your connection and try again.");
      const { device, ...link } = linkFormat.parse(await request("link", { method: "POST" }));
      const url = new URL(website(link.verificationUrl, "/desktop/link"));
      if (provider) url.hash = new URLSearchParams({ provider }).toString();
      link.verificationUrl = url.href;
      pending = { device, ...link };
      return link;
    }),
    finish: () => serialize(async () => {
      if (!pending) return profile();
      let result: z.infer<typeof exchangeFormat>;
      try {
        result = exchangeFormat.parse(await request("exchange", { method: "POST", body: { device: pending.device } }));
      } catch (error) {
        if (error instanceof AccountError && error.status === 429) return { account: null };
        if (error instanceof AccountError && error.status === 404) pending = null;
        throw error;
      }
      if (result.status === "pending") return { account: null };
      pending = null;
      try {
        const account = await readProfile(result.token);
        await saveToken(result.token);
        verifyOwner(account);
        notify(account);
        return { account };
      } catch (error) {
        await request("session", { method: "DELETE", bearer: result.token }).catch(() => {});
        if (token === result.token) await saveToken(null);
        notify(null, error instanceof Error ? error.message : undefined);
        throw error;
      }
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
