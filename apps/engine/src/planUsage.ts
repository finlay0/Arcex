import { execFile } from "node:child_process";
import type { PlanUsage, PlanUsageWindow, Settings, UsageLimit } from "@arcex/contracts";
import { agentList, antigravityExecutable } from "./agents.ts";
import { readCodexPlan } from "./codexLimits.ts";
import { providerAccount, providerFamily, scopedProviderEnv } from "./providerAccounts.ts";
import { vendorCli } from "./vendorCli.ts";

type Reading = Pick<PlanUsage, "status" | "windows" | "message" | "workspace" | "resets"> & { codexLimit?: UsageLimit };
type Cache = { result?: PlanUsage; good?: PlanUsage; pending?: Promise<PlanUsage>; attemptedAt?: number; codexLimit?: UsageLimit };
const FRESH_FOR = 60_000;
// Claude Code's /usage takes a while to start, so it is asked at most every few minutes unless the user refreshes.
const CLAUDE_FRESH_FOR = 4 * 60_000;
const KEEP_LAST_FOR = 24 * 60 * 60_000;
const nativeClaude = "Run /usage in Claude Code to see all current windows.";

function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 10_000): Promise<{ output: string; ok: boolean }> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ output: stdout || stderr, ok: !error });
    });
  });
}

type AgBucket = { id?: string; name?: string; window?: string; remaining_fraction?: number; remaining_amount?: number; reset_time?: string; disabled?: boolean };
type AgResult = {
  status?: string;
  error?: string;
  command?: { name?: string; data?: { groups?: { name?: string; buckets?: AgBucket[] }[] } };
};

export function antigravityWindows(result: AgResult): PlanUsageWindow[] {
  if (result?.status !== "SUCCESS" || result.command?.name !== "usage") return [];
  const groups = result.command.data?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group) => {
    if (!Array.isArray(group?.buckets)) return [];
    const { name, buckets } = group;
    return buckets.flatMap((bucket) => {
      if (!bucket || bucket.disabled) return [];
      const fraction = bucket.remaining_fraction;
      const amount = bucket.remaining_amount;
      const parsedReset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      // The CLI returns Unix epoch zero when the window has no scheduled reset.
      const resetsAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : null;
      const remainingPercent = typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction * 100 : null;
      const remainingAmount = typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : null;
      if (remainingPercent === null && resetsAt === null && remainingAmount === null) return [];
      const bucketName = typeof bucket.name === "string" && /^[\p{L}\p{N} ()._-]{1,80}$/u.test(bucket.name) ? bucket.name : "Quota";
      const label = bucket.window === "5h" ? "5-hour" : bucket.window === "weekly" ? "Weekly" : bucketName;
      const groupName = typeof name === "string" && /^[\p{L}\p{N} ()._-]{1,80}$/u.test(name) ? name : undefined;
      const detail = [groupName, remainingAmount === null ? undefined : `${remainingAmount} remaining`].filter(Boolean).join(" · ");
      return [{ label, remainingPercent, resetsAt, detail }];
    });
  });
}

async function readAntigravity(cwd: string, env: NodeJS.ProcessEnv): Promise<Reading> {
  // This is the native read-only subcommand. Print mode treats its argument as a prompt.
  const { output, ok } = await run(antigravityExecutable(), ["usage", "--json"], cwd, env);
  let result: AgResult | null = null;
  try {
    result = JSON.parse(output);
  } catch {
    // Older CLI versions and CLI startup errors may return text.
  }
  const windows = ok && result ? antigravityWindows(result) : [];
  const resets = mentionedResets(output);
  if (windows.length) return { status: "available", windows, ...(resets ? { resets } : {}) };
  if (/not (?:logged|signed) in|please (?:log|sign) in|authentication required|no credentials/i.test(typeof result?.error === "string" ? result.error : output)) {
    return { status: "signed-out", windows: [], message: "Sign in to Antigravity to check its plan limits." };
  }
  return { status: "unavailable", windows: [], message: "Antigravity did not report any plan windows. Check /usage in the Antigravity CLI." };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "Dec 3, 10:50pm (America/Halifax)" or "10:50pm" as Claude Code prints a reset time, in this computer's time. */
export function claudeReset(text: string, now = Date.now()): number | null {
  const match = text.replace(/\(.*?\)/g, "").trim().match(/^(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (!match) return null;
  const [, month, day, hour, minute, half] = match;
  const date = new Date(now);
  let hours = Number(hour) % 12 + (half!.toLowerCase() === "pm" ? 12 : 0);
  if (hours > 23) hours = 0;
  date.setHours(hours, Number(minute ?? 0), 0, 0);
  if (month) {
    const index = MONTHS.indexOf(month.toLowerCase());
    if (index === -1) return null;
    date.setMonth(index, Number(day));
    if (date.getTime() < now - 2 * 86_400_000) date.setFullYear(date.getFullYear() + 1);
  } else if (date.getTime() < now - 60_000) date.setDate(date.getDate() + 1);
  return date.getTime();
}

/** The windows in Claude Code's own /usage report: the current session (5 hours) and each weekly limit. */
export function claudeWindows(report: string, now = Date.now()): PlanUsageWindow[] {
  const windows: PlanUsageWindow[] = [];
  for (const line of report.split(/\r?\n/)) {
    const match = line.trim().match(/^Current (session|week)(?:\s*\(([^)]{1,60})\))?\s*:\s*(\d{1,3}(?:\.\d+)?)%\s*used(?:\s*·\s*resets\s+(.+))?$/i);
    if (!match) continue;
    const [, kind, group, used, reset] = match;
    const usedPercent = Math.max(0, Math.min(100, Number(used)));
    windows.push({
      label: kind!.toLowerCase() === "session" ? "5-hour" : "Weekly",
      remainingPercent: 100 - usedPercent,
      resetsAt: reset ? claudeReset(reset, now) : null,
      ...(group && /^[\p{L}\p{N} ._-]+$/u.test(group) ? { detail: group.charAt(0).toUpperCase() + group.slice(1) } : {}),
    });
  }
  return windows.slice(0, 6);
}

/**
 * Earned limit resets a maker mentions in its own usage report ("2 resets available"). Claude Code and Antigravity
 * don't list them in their reports yet; when they do, Arcex shows the count.
 */
export function mentionedResets(text: string): PlanUsage["resets"] {
  const match = text.match(/(\d{1,3})\s+(?:usage\s+|limit\s+|rate[- ]limit\s+)?resets?\s+(?:credits?\s+)?(?:available|left|remaining)/i)
    ?? text.match(/resets?\s+(?:credits?\s+)?(?:available|left|remaining)\s*:?\s*(\d{1,3})/i);
  return match ? { available: Number(match[1]), credits: [] } : undefined;
}

const PLAN_WORD = /^[a-z0-9_ -]{1,30}$/i;

async function readClaude(cwd: string, env: NodeJS.ProcessEnv): Promise<Reading> {
  const cli = await vendorCli("claude");
  if (!cli) return { status: "unavailable", windows: [], message: "Install Claude Code to check its plan limits." };
  const { output } = await run(cli, ["auth", "status"], cwd, env);
  let plan: string | null = null;
  try {
    const auth = JSON.parse(output) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: unknown };
    // The plan names the account (Max, Pro). The organisation name is left out, as it often holds an email address.
    if (typeof auth?.subscriptionType === "string" && PLAN_WORD.test(auth.subscriptionType)) plan = auth.subscriptionType;
    if (auth?.loggedIn === false) return { status: "signed-out", windows: [], message: "Sign in to this Claude account to check its plan limits." };
    if (auth?.loggedIn === true && auth.authMethod && auth.authMethod !== "claude.ai") {
      return { status: "unsupported", windows: [], message: "This Claude sign-in does not report Claude subscription windows." };
    }
  } catch {
    // Older Claude versions may lack the JSON status command.
  }
  // Claude Code's own /usage command, run on its own: it answers locally, without a model call or any tokens.
  const { output: usage } = await run(cli, ["-p", "/usage", "--output-format", "json"], cwd, env, 90_000);
  try {
    const report = JSON.parse(usage.slice(usage.indexOf("{"))) as { local_command?: unknown; result?: unknown; num_turns?: unknown };
    if (report.local_command === "usage" && typeof report.result === "string") {
      const windows = claudeWindows(report.result);
      const resets = mentionedResets(report.result);
      if (windows.length) return { status: "available", windows, ...(plan ? { workspace: { name: null, plan } } : {}), ...(resets ? { resets } : {}) };
      if (/api key|console|pay as you go/i.test(report.result)) return { status: "unsupported", windows: [], message: "This Claude sign-in does not have subscription windows." };
    }
  } catch {
    // Older Claude Code versions print /usage only in their own window.
  }
  return { status: "unavailable", windows: [], message: nativeClaude };
}

export function createPlanUsage(dataDir: string) {
  const cache = new Map<string, Cache>();
  const claude = new Map<string, Map<string, PlanUsageWindow & { at: number }>>();

  async function read(agentId: string, settings: Settings, refresh = false): Promise<PlanUsage> {
    const now = Date.now();
    const provider = providerFamily(agentId, settings);
    const accountId = providerAccount(agentId, settings)?.id ?? null;
    if (providerAccount(agentId, settings)?.disabled) return {
      agentId, accountId, status: "unavailable", windows: [], checkedAt: now, message: "This account is disabled.",
    };
    const entry = cache.get(agentId) ?? {};
    if (entry.pending) return entry.pending;
    if (!refresh && entry.result && now - (entry.attemptedAt ?? 0) < (provider === "claude" ? CLAUDE_FRESH_FOR : FRESH_FOR) &&
      entry.result.windows.every((window) => window.resetsAt === null || window.resetsAt > now)) return entry.result;
    const probe = async (): Promise<Reading> => {
      if (provider === "opencode") return { status: "unsupported", windows: [], message: "Check plan limits in OpenCode Console or with the provider that bills your account." };
      if (provider === "gemini") return { status: "unsupported", windows: [], message: "Gemini CLI doesn't report plan limits outside its own window. Antigravity reports your Google account's 5-hour and weekly limits." };
      const env = scopedProviderEnv(agentId, settings, dataDir);
      if (provider === "antigravity") return readAntigravity(dataDir, env);
      if (provider === "codex") return readCodexPlan(env, dataDir, accountId !== null);
      if (provider === "claude") return readClaude(dataDir, env);
      return { status: "unsupported", windows: [], message: "This agent does not provide account plan data to Arcex." };
    };
    const pending = probe().catch((): Reading => ({ status: "unavailable", windows: [], message: "The provider could not be checked." })).then(({ codexLimit, ...reading }) => {
      const checkedAt = Date.now();
      if (cache.get(agentId) !== entry) return {
        agentId, accountId, status: "unavailable" as const, windows: [], checkedAt, message: "Account changed while checking usage.",
      };
      entry.attemptedAt = checkedAt;
      let result: PlanUsage = { ...reading, agentId, accountId, checkedAt };
      if (reading.status === "available") {
        entry.good = result;
        entry.codexLimit = codexLimit;
      }
      if (reading.status === "signed-out" || reading.status === "unsupported") {
        entry.good = undefined;
        entry.codexLimit = undefined;
        claude.delete(agentId);
      }
      if (reading.status === "unavailable" && entry.good && checkedAt - entry.good.checkedAt < KEEP_LAST_FOR) {
        const windows = entry.good.windows.filter((window) => window.resetsAt === null || window.resetsAt > checkedAt);
        if (windows.length) result = { ...entry.good, status: "stale", windows, message: "The latest check failed. Showing the last reported limits." };
      }
      if (provider === "claude" && result.status === "unavailable") {
        const windows = [...(claude.get(agentId)?.values() ?? [])].filter((window) => checkedAt - window.at < KEEP_LAST_FOR && (window.resetsAt === null || window.resetsAt > checkedAt));
        if (windows.length) result = {
          ...result,
          status: "stale",
          checkedAt: Math.min(...windows.map((window) => window.at)),
          windows: windows.map(({ at: _, ...window }) => window),
          message: `Last reported during Arcex sessions. ${nativeClaude}`,
        };
      }
      entry.result = result;
      return result;
    }).finally(() => { entry.pending = undefined; });
    entry.pending = pending;
    cache.set(agentId, entry);
    return pending;
  }

  return {
    read,
    list: (settings: Settings, refresh: boolean) => Promise.all(agentList(settings).filter((agent) => !agent.disabled).map(({ id }) => read(id, settings, refresh))),
    codexLimit(agentId: string) {
      return cache.get(agentId)?.codexLimit;
    },
    clear(agentId: string) {
      cache.delete(agentId);
      claude.delete(agentId);
    },
    observeClaude(agentId: string, kind: string, limit: UsageLimit) {
      if (!/^[a-z0-9_]{1,64}$/i.test(kind) || (limit.used === null && limit.resetsAt === null)) return;
      const windows = claude.get(agentId) ?? new Map();
      const label = kind === "five_hour" ? "5-hour" : kind === "seven_day" ? "Weekly" : kind === "overage" ? "Extra usage" : kind.replaceAll("_", " ");
      windows.set(kind, { label, resetsAt: limit.resetsAt, remainingPercent: limit.used === null ? null : (1 - limit.used) * 100, at: limit.at });
      claude.set(agentId, windows);
      const entry = cache.get(agentId);
      if (entry) entry.attemptedAt = undefined;
    },
  };
}
