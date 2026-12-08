// The agents Arcex can run and the accounts they sign in with: their models, sign-in, plan usage and limits.
import { randomUUID } from "node:crypto";
import type { About, EventMessage, PlanUsage, Settings, UsageLimit } from "@arcex/contracts";
import { BUILTIN, SignInNeeded, agentList, listModels, signIn, type Models } from "./agents.ts";
import { consumeCodexReset, limitWindow, windowLabel } from "./codexLimits.ts";
import { isRecord } from "./steps.ts";
import type { createDirectory } from "./directory.ts";
import type { Handlers } from "./handlerTypes.ts";
import type { createPlanUsage } from "./planUsage.ts";
import { providerAccount, providerFamily, scopedProviderEnv } from "./providerAccounts.ts";
import { openAccountTerminal, openTerminal, providerStatus } from "./providers.ts";

type AgentHandlers = Pick<Handlers, Extract<keyof Handlers, `agents.${string}` | "providers.status">>;

const fieldsOf = (raw: unknown): Record<string, unknown> => (isRecord(raw) ? raw : {});
const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const STATUS = new Map<unknown, UsageLimit["status"]>([["rejected", "reached"], ["allowed_warning", "warning"], ["allowed", "ok"]]);

/** What an agent reported about its plan limit (Claude's `_claude/rateLimit`), or null when it reported none. */
export function limitOf(raw: unknown): UsageLimit | null {
  const info = fieldsOf(raw);
  const status = STATUS.get(info.status);
  if (status === undefined) return null;
  const kind = typeof info.rateLimitType === "string" ? info.rateLimitType : "";
  const resets = finite(info.resetsAt);
  const utilization = finite(info.utilization);
  return {
    status,
    // Every seven-day limit (all models, or one model) is a weekly window.
    window: kind.startsWith("seven_day") ? "weekly" : limitWindow(windowLabel(kind, "")),
    used: utilization === null ? null : Math.min(1, Math.max(0, utilization > 1 ? utilization / 100 : utilization)),
    // Seconds since 1970 from Claude; a value that big is already milliseconds.
    resetsAt: resets === null || resets >= 1e12 ? resets : resets * 1000,
    at: Date.now(),
  };
}

/**
 * An account added without a name is named from what its maker reports once it's signed in: the ChatGPT workspace
 * ("Arcex", "Personal") or the Claude plan ("Max"). Renaming it stops this.
 */
const PLAN_NAMES = new Map(Object.entries({ free: "Free", go: "Go", plus: "Plus", pro: "Pro", max: "Max", team: "Business", business: "Business", enterprise: "Enterprise", edu: "Edu" }));

/** A ChatGPT personal plan names the account "Personal"; otherwise the workspace, or the plan by its own name. */
function reportedName(provider: string, workspace: { name: string | null; plan: string | null }) {
  const { name, plan } = workspace;
  const planName = plan ? (PLAN_NAMES.get(plan.toLowerCase()) ?? plan.charAt(0).toUpperCase() + plan.slice(1)) : null;
  if (name !== null) return name;
  return provider === "codex" && planName !== null && /^(Free|Go|Plus|Pro)$/.test(planName) ? "Personal" : planName;
}

function accountLabel(settings: Settings, usage: PlanUsage): { id: string; label: string } | null {
  const account = providerAccount(usage.agentId, settings);
  if (!account?.autoName || usage.status !== "available" || !usage.workspace) return null;
  const base = reportedName(account.provider, usage.workspace);
  if (!base) return null;
  const taken = new Set((settings.providerAccounts ?? []).filter((entry) => entry.provider === account.provider && entry.id !== account.id).map((entry) => entry.name.toLowerCase()));
  let label = base.slice(0, 36);
  for (let n = 2; taken.has(label.toLowerCase()); n++) label = `${base.slice(0, 33)} ${n}`;
  return label === account.name ? null : { id: account.id, label };
}

/** A free name for a new account of one provider: the one given, or "Account N". */
function newAccountName(settings: Settings, provider: string, given: string | undefined) {
  const mine = (settings.providerAccounts ?? []).filter((account) => account.provider === provider);
  if (mine.length >= 10) throw new Error("that is the most accounts Arcex keeps for this provider");
  const used = (name: string) => mine.some((account) => account.name.toLowerCase() === name.toLowerCase());
  if (given !== undefined && given !== "") {
    if (used(given)) throw new Error("an account already uses this name");
    return given;
  }
  let n = mine.length + 2;
  while (used(`Account ${n}`)) n++;
  return `Account ${n}`;
}

type Deps = {
  about: About;
  emit: (message: EventMessage) => void;
  settings: () => Settings;
  saveSettings: (next: Settings) => Settings;
  directory: ReturnType<typeof createDirectory>;
  planUsage: ReturnType<typeof createPlanUsage>;
};

export function createAgentAccounts({ about, emit, settings, saveSettings, directory, planUsage }: Deps) {
  /** Model lists, read once per agent while the engine runs. */
  const modelCache = new Map<string, Models>();
  // Plan limits by agent, as agents report them during turns. Account-wide, so every thread of that agent shares one.
  const limits = new Map<string, UsageLimit>();
  // Codex doesn't report its limits over ACP, so Arcex asks Codex for them: after a Codex turn, and when they're stale.
  // Usage is checked again after each turn on an account, as the makers' own apps do. Claude's check takes a while.
  const usageAskedAt = new Map<string, number>();

  /** Forgets what Arcex learned about an agent's sign-in: its models, plan usage and limits. */
  const forgetAgent = (agentId: string) => {
    modelCache.delete(agentId);
    planUsage.clear(agentId);
    limits.delete(agentId);
  };
  const enabledAgent = (id: string) => agentList(settings()).some((agent) => agent.id === id && agent.disabled !== true);
  const nameFromUsage = (usage: PlanUsage) => {
    const renamed = accountLabel(settings(), usage);
    if (renamed === null) return;
    const current = settings();
    saveSettings({ ...current, providerAccounts: (current.providerAccounts ?? []).map((entry) => (entry.id === renamed.id ? { ...entry, name: renamed.label } : entry)) });
  };

  function refreshCodexLimit(agentId: string, olderThan = 0) {
    const known = limits.get(agentId);
    // A check already running is shared: plan usage asks Codex once at a time per account.
    if (!known || Date.now() - known.at >= olderThan) void askCodexLimit(agentId, olderThan === 0);
  }

  async function askCodexLimit(agentId: string, fresh: boolean) {
    try {
      const plan = await planUsage.read(agentId, settings(), fresh);
      const limit = plan.status === "available" ? planUsage.codexLimit(agentId) : null;
      if (!limit) return;
      limits.set(agentId, limit);
      emit({ event: "limit", agentId, limit });
    } catch {
      // Asked again after the next turn.
    }
  }

  function refreshUsage(agentId: string) {
    const family = providerFamily(agentId, settings());
    if (family !== "claude" && family !== "codex" && family !== "antigravity") return;
    if (Date.now() - (usageAskedAt.get(agentId) ?? 0) < (family === "claude" ? 90_000 : 30_000)) return;
    usageAskedAt.set(agentId, Date.now());
    void planUsage.read(agentId, settings(), true).then((usage) => {
      nameFromUsage(usage);
      emit({ event: "planUsage", usage });
      return usage;
    }).catch(() => {});
  }

  /** An agent's models, asked of the agent itself the first time; a sign-in it needs surfaces as SignInNeeded. */
  async function models(agentId: string, refresh = false) {
    if (refresh) modelCache.delete(agentId);
    const cached = modelCache.get(agentId);
    if (cached) return cached;
    const listed = await listModels(agentId, settings(), about.dataDir);
    modelCache.set(agentId, listed);
    return listed;
  }

  const handlers: AgentHandlers = {
    async "agents.models"({ agentId, refresh }) {
      if (!agentList(settings()).some((agent) => agent.id === agentId)) throw new Error("unknown agent");
      return models(agentId, refresh);
    },
    "agents.directory": (params) => directory.list(params.refresh),
    async "agents.addFromDirectory"({ id }) {
      const has = () => settings().agents.some((agent) => agent.directory?.id === id);
      if (has()) throw new Error("that agent is already added");
      if (settings().agents.length >= 20) throw new Error("that is the most agents Arcex keeps");
      const installed = await directory.install(id);
      // Settings may have changed while the download ran.
      if (has()) return settings();
      const added = { id: `dir-${id}`, name: installed.name, command: installed.command, env: installed.env, directory: { id, version: installed.version } };
      return saveSettings({ ...settings(), agents: [...settings().agents, added] });
    },
    "agents.add"({ name, command }) {
      if (settings().agents.length >= 20) throw new Error("that is the most agents Arcex keeps");
      return saveSettings({ ...settings(), agents: [...settings().agents, { id: `custom-${randomUUID().slice(0, 8)}`, name, command }] });
    },
    "agents.remove"({ agentId }) {
      const current = settings();
      forgetAgent(agentId);
      const fallback = current.defaultProvider === agentId ? { defaultProvider: "claude", defaultModel: null } : {};
      return saveSettings({ ...current, agents: current.agents.filter((agent) => agent.id !== agentId), ...fallback });
    },
    "agents.addAccount"({ provider, name }) {
      const current = settings();
      // No name: a placeholder until the account signs in and reports its workspace or plan.
      const autoName = name === undefined || name === "";
      const account = { id: `account-${randomUUID()}`, provider, name: newAccountName(current, provider, name), ...(autoName ? { autoName: true } : {}) };
      const next = { ...current, providerAccounts: [...(current.providerAccounts ?? []), account] };
      scopedProviderEnv(account.id, next, about.dataDir);
      return saveSettings(next);
    },
    "agents.renameAccount"({ agentId, name }) {
      const current = settings();
      const account = providerAccount(agentId, current);
      if (!account) throw new Error("unknown provider account");
      const accounts = current.providerAccounts ?? [];
      if (accounts.some((entry) => entry.provider === account.provider && entry.id !== account.id && entry.name.toLowerCase() === name.toLowerCase())) throw new Error("an account already uses this name");
      const renamed = { id: account.id, provider: account.provider, name, ...(account.disabled ? { disabled: true } : {}) };
      return saveSettings({ ...current, providerAccounts: accounts.map((entry) => (entry.id === agentId ? renamed : entry)) });
    },
    async "agents.applyReset"({ agentId }) {
      if (!enabledAgent(agentId)) throw new Error("unknown agent");
      if (providerFamily(agentId, settings()) !== "codex") throw new Error("this agent doesn't let Arcex apply its resets yet");
      const named = providerAccount(agentId, settings()) !== undefined;
      const outcome = await consumeCodexReset(scopedProviderEnv(agentId, settings(), about.dataDir), about.dataDir, named, randomUUID());
      if (!outcome) throw new Error("Codex didn't confirm the reset. Check the account's limits before trying again, in case it went through.");
      const usage = await planUsage.read(agentId, settings(), true);
      limits.delete(agentId);
      emit({ event: "planUsage", usage });
      return { outcome, usage };
    },
    "agents.setAccountEnabled"({ agentId, enabled }) {
      const current = settings();
      const account = providerAccount(agentId, current);
      if (!account) throw new Error("unknown provider account");
      if (!enabled) forgetAgent(agentId);
      const fallback = !enabled && current.defaultProvider === agentId ? { defaultProvider: account.provider, defaultModel: null } : {};
      return saveSettings({ ...current, providerAccounts: (current.providerAccounts ?? []).map((entry) => (entry.id === agentId ? { ...entry, disabled: !enabled } : entry)), ...fallback });
    },
    "providers.status": (params) =>
      providerStatus(settings(), about.dataDir, async (agentId) => {
        try {
          await models(agentId, true);
          return { signedIn: true, methods: [] };
        } catch (error) {
          modelCache.delete(agentId);
          if (error instanceof SignInNeeded) return { signedIn: false, methods: error.methods };
          return { signedIn: null, methods: [] };
        }
      }, params.agentId),
    async "agents.signIn"({ agentId, methodId }) {
      if (!enabledAgent(agentId)) throw new Error("unknown or disabled agent");
      const account = providerAccount(agentId, settings());
      if (account && account.provider !== "gemini") throw new Error("open this account's sign-in from Settings › Agents");
      forgetAgent(agentId);
      await signIn(agentId, settings(), about.dataDir, methodId);
      forgetAgent(agentId);
      if (agentId !== "antigravity" && providerFamily(agentId, settings()) !== "gemini") return { ok: true };
      try {
        await models(agentId);
      } catch (error) {
        if (error instanceof SignInNeeded) throw new Error("Google finished sign-in, but the CLI could not open a session. Check your account in Settings › Agents.", { cause: error });
        throw error;
      }
      return { ok: true };
    },
    async "agents.openTerminal"({ agentId, purpose }) {
      const account = providerAccount(agentId, settings());
      if (account) {
        if (account.disabled) throw new Error("enable this account first");
        if (purpose !== "signIn") throw new Error("only sign-in opens a terminal for this account");
        await openAccountTerminal(agentId, account.provider, settings(), about.dataDir);
        forgetAgent(agentId);
        return { ok: true };
      }
      const builtin = BUILTIN[agentId];
      // Only Arcex's own fixed commands for built-in agents, never text from the request.
      const command = { providers: builtin?.providers, signIn: builtin?.signIn, update: builtin?.release?.update }[purpose];
      if (!command) throw new Error("that agent has nothing to open for that");
      openTerminal(command);
      // New accounts bring new models, so ask the agent again next time.
      if (purpose === "update") modelCache.delete(agentId);
      else forgetAgent(agentId);
      return { ok: true };
    },
    "agents.limits": () => {
      for (const { id, disabled } of agentList(settings())) {
        if (disabled !== true && providerFamily(id, settings()) === "codex") refreshCodexLimit(id, 5 * 60_000);
      }
      return Object.fromEntries(limits);
    },
    async "agents.planUsage"(params) {
      const usage = await planUsage.list(settings(), params.refresh);
      for (const entry of usage) nameFromUsage(entry);
      return usage;
    },
  };

  return {
    handlers,
    forgetAgent,
    enabledAgent,
    /** The models already read for an agent, if any. */
    cached: (agentId: string) => modelCache.get(agentId),
    /** A limit an agent reported during a turn (Claude sends them as usage updates). */
    observeLimit(agentId: string, reported: unknown) {
      const limit = limitOf(reported);
      if (!limit) return;
      const kind = fieldsOf(reported).rateLimitType;
      if (typeof kind === "string" && providerAccount(agentId, settings())?.disabled !== true) planUsage.observeClaude(agentId, kind, limit);
      limits.set(agentId, limit);
      emit({ event: "limit", agentId, limit });
    },
    /** After each turn: Codex's limits and every maker's plan usage are asked for again. */
    afterTurn(agentId: string) {
      if (providerFamily(agentId, settings()) === "codex") refreshCodexLimit(agentId);
      refreshUsage(agentId);
    },
  };
}
