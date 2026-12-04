import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import type { PlanUsage, PlanUsageWindow, ResetOutcome, UsageLimit } from "@arcex/contracts";
import { vendorCli } from "./vendorCli.ts";

type Window = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null };
type Snapshot = { limitId?: string; limitName?: string | null; primary?: Window | null; secondary?: Window | null; rateLimitReachedType?: string | null };
type Report = { rateLimits?: Snapshot; rateLimitsByLimitId?: Record<string, Snapshot> | null };
type Reading = Pick<PlanUsage, "status" | "windows" | "message" | "workspace" | "resets"> & { codexLimit?: UsageLimit };

/** The ChatGPT workspace and plan from Codex's account/read, kept short and plain. */
export function codexWorkspace(account: { workspaceName?: unknown; planType?: unknown } | null | undefined): PlanUsage["workspace"] {
  if (!account) return undefined;
  const clean = (value: unknown, max: number) => typeof value === "string" && value.trim() && /^[\p{L}\p{N}\p{Zs}'’&()._,-]+$/u.test(value.trim()) ? value.trim().slice(0, max) : null;
  const name = clean(account.workspaceName, 60);
  const plan = clean(account.planType, 30);
  return name || plan ? { name, plan } : undefined;
}

const unavailable: Reading = {
  status: "unavailable", windows: [], message: "Codex did not report any plan windows. Run /status in Codex to check.",
};

/** Starts the same Codex app server as the source adapter, or asks the installed Codex CLI. */
function codexScript(): string | null {
  try {
    const adapter = createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp/package.json");
    return createRequire(adapter).resolve("@openai/codex/bin/codex.js");
  } catch {
    return null;
  }
}

function windowLabel(minutes: number | null | undefined, fallback: string): string {
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) return fallback;
  if (minutes === 7 * 24 * 60) return "Weekly";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

export function codexWindows(report: Report | undefined): PlanUsageWindow[] {
  const snapshots = Object.entries(report?.rateLimitsByLimitId ?? {});
  const primary = report?.rateLimits;
  if (primary && !snapshots.some(([id]) => id === (primary.limitId ?? "codex"))) {
    snapshots.unshift([primary.limitId ?? "codex", primary]);
  }
  return snapshots.flatMap(([id, snapshot]) => {
    const name = typeof snapshot?.limitName === "string" ? snapshot.limitName.trim().slice(0, 80) : "";
    const group = /^[\p{L}\p{N} ()._-]+$/u.test(name) ? name : id === "codex" ? "Codex" : /^[\w.-]{1,80}$/.test(id) ? id : "Codex";
    const windows: PlanUsageWindow[] = [];
    for (const [window, fallback] of [[snapshot?.primary, "Primary"], [snapshot?.secondary, "Secondary"]] as const) {
      if (!window) continue;
      const used = window.usedPercent;
      const reset = window.resetsAt;
      const remainingPercent = typeof used === "number" && Number.isFinite(used) ? Math.max(0, Math.min(100, 100 - used)) : null;
      const resetsAt = typeof reset === "number" && Number.isFinite(reset) && reset > 0 && reset < 8.64e12 ? reset * 1000 : null;
      if (remainingPercent === null && resetsAt === null) continue;
      windows.push({ label: windowLabel(window.windowDurationMins, fallback), remainingPercent, resetsAt, detail: group });
    }
    return windows;
  });
}

function codexLimit(report: Report | undefined): UsageLimit | undefined {
  const main = report?.rateLimits ?? report?.rateLimitsByLimitId?.codex;
  if (!main) return;
  const windows = codexWindows({ rateLimits: main });
  let tightest: { window: PlanUsageWindow; remainingPercent: number } | undefined;
  for (const window of windows) {
    const remainingPercent = window.remainingPercent;
    if (remainingPercent !== null && (!tightest || remainingPercent < tightest.remainingPercent)) tightest = { window, remainingPercent };
  }
  if (!tightest) return;
  const used = (100 - tightest.remainingPercent) / 100;
  return {
    status: main.rateLimitReachedType || used >= 1 ? "reached" : used >= 0.8 ? "warning" : "ok",
    window: tightest.window.label === "5-hour" ? "five_hour" : tightest.window.label === "Weekly" ? "weekly" : "other",
    used,
    resetsAt: tightest.window.resetsAt,
    at: Date.now(),
  };
}

type Reply = { id?: number; result?: unknown; error?: unknown };

/**
 * Talks to Codex's own app server for one exchange: `start` sends the first requests once it is ready, and `onReply`
 * answers each reply, finishing with a result. Only account requests are sent; no session or model is involved.
 */
function withCodex<T>(env: NodeJS.ProcessEnv, cwd: string, named: boolean, fallback: T, onReply: (reply: Reply, send: (message: unknown) => void, finish: (value: T) => void) => void, waitMs = 12_000): Promise<T> {
  return (async () => {
    const script = named ? null : codexScript();
    const own = script ? null : await vendorCli("codex");
    if (!script && !own) return null;
    return new Promise<T>((resolve) => {
      const shim = own && process.platform === "win32" && /\.cmd$/i.test(own) ? own : null;
      const command = script ? process.execPath : shim ? "cmd.exe" : own!;
      const args = script ? [script, "app-server"] : shim
        ? ["/d", "/s", "/v:off", "/c", '""%ARCEX_CODEX_EXECUTABLE%" app-server"'] : ["app-server"];
      const child = spawn(command, args, {
        cwd, env: shim ? { ...env, ARCEX_CODEX_EXECUTABLE: shim } : env,
        windowsVerbatimArguments: shim !== null, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      });
      let buffer = "";
      let done = false;
      let cleanup: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: T) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // EOF shuts down the app server, including when it is running through the vendor's npm shim.
        child.stdin.end();
        cleanup = setTimeout(() => child.kill(), 1000);
        cleanup.unref();
        resolve(value);
      };
      const timer = setTimeout(() => finish(fallback), waitMs);
      const send = (message: unknown) => {
        if (!done) child.stdin.write(`${JSON.stringify(message)}\n`);
      };
      child.on("error", () => finish(fallback));
      child.stdin.on("error", () => finish(fallback));
      child.on("close", () => {
        finish(fallback);
        clearTimeout(cleanup);
      });
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        buffer = (buffer + chunk).slice(-200_000);
        let end: number;
        while (!done && (end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let reply: Reply;
          try {
            reply = JSON.parse(line);
          } catch {
            continue;
          }
          if (reply?.id === 1 && reply.result) {
            send({ method: "initialized" });
            send({ id: 2, method: "account/read", params: { refreshToken: false } });
          } else if (typeof reply?.id === "number" && reply.id >= 2) {
            onReply(reply, send, finish);
          }
        }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "arcex", title: "Arcex", version: "0.1.0" } } });
    });
  })().then((value) => value ?? fallback);
}

type Account = { account?: { type?: string; workspaceName?: unknown; planType?: unknown } | null; requiresOpenaiAuth?: boolean } | undefined;

/** The account's earned limit resets, as Codex lists them. */
export function codexResets(raw: unknown): PlanUsage["resets"] {
  if (!raw || typeof raw !== "object") return undefined;
  const summary = raw as { availableCount?: unknown; credits?: unknown };
  const available = typeof summary.availableCount === "number" && Number.isSafeInteger(summary.availableCount) && summary.availableCount >= 0 ? Math.min(summary.availableCount, 999) : null;
  if (available === null) return undefined;
  const credits = (Array.isArray(summary.credits) ? summary.credits : []).slice(0, 20).flatMap((credit) => {
    if (!credit || typeof credit !== "object") return [];
    const { title, expiresAt, status } = credit as { title?: unknown; expiresAt?: unknown; status?: unknown };
    if (status !== undefined && status !== "available") return [];
    return [{
      title: typeof title === "string" && title.trim() ? title.trim().replace(/[<>]/g, "").slice(0, 80) : null,
      expiresAt: typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt < 8.64e9 ? expiresAt * 1000 : null,
    }];
  });
  return { available, credits };
}

/** Only account RPCs are sent. No session is started and no model is invoked. */
export function readCodexPlan(env: NodeJS.ProcessEnv, cwd: string, named: boolean): Promise<Reading> {
  let workspace: PlanUsage["workspace"];
  return withCodex<Reading>(env, cwd, named, unavailable, (reply, send, finish) => {
    if (reply.id === 2) {
      const account = reply.result as Account;
      workspace = codexWorkspace(account?.account);
      if (account?.account === null && account.requiresOpenaiAuth === true) {
        finish({ status: "signed-out", windows: [], message: "Sign in to this Codex account to check its plan limits." });
      } else if (account?.account?.type === "apiKey") {
        finish({ status: "unsupported", windows: [], message: "Codex reports subscription windows for ChatGPT sign-ins." });
      } else {
        send({ id: 3, method: "account/rateLimits/read" });
      }
    } else if (reply.id === 3) {
      const report = reply.result as (Report & { rateLimitResetCredits?: unknown }) | undefined;
      const windows = codexWindows(report);
      const resets = codexResets(report?.rateLimitResetCredits);
      finish(windows.length ? { status: "available", windows, codexLimit: codexLimit(report), ...(workspace ? { workspace } : {}), ...(resets ? { resets } : {}) } : unavailable);
    }
  });
}

/** Spends one earned reset on this Codex account. The key makes a retried attempt count once. */
export function consumeCodexReset(env: NodeJS.ProcessEnv, cwd: string, named: boolean, idempotencyKey: string): Promise<ResetOutcome | null> {
  return withCodex<ResetOutcome | null>(env, cwd, named, null, (reply, send, finish) => {
    if (reply.id === 2) {
      const account = reply.result as Account;
      if (!account?.account || account.account.type === "apiKey") return finish(null);
      send({ id: 3, method: "account/rateLimitResetCredit/consume", params: { idempotencyKey } });
    } else if (reply.id === 3) {
      const outcome = (reply.result as { outcome?: unknown } | undefined)?.outcome;
      finish(outcome === "reset" || outcome === "nothingToReset" || outcome === "noCredit" || outcome === "alreadyRedeemed" ? outcome : null);
    }
  }, 30_000);
}
