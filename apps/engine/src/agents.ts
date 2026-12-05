import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import type { Agent, AgentChoice, ModelOption, Settings, SlashCommand } from "@arcex/contracts";
import { VENDOR_ENV, vendorCli } from "./vendorCli.ts";
import { namedSignInStatus, providerAccount, providerFamily, scopedProviderEnv } from "./providerAccounts.ts";

const engineRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const PLAN_NOTE =
  "You are working inside Arcex, where the user sees your task list as a checklist while you work. " +
  "When a request needs three or more distinct steps, make a task list first with your task or todo tool " +
  "and keep each task's status current as you go. Skip the list for quick questions and one-step changes. " +
  "The user doesn't see a terminal or your commands by default, so describe what you ran and found in plain words. " +
  "Arcex shows the files you change and lets the user undo them, so you don't need to paste whole files back.";

/**
 * Agents Arcex knows how to start. Every one speaks the Agent Client Protocol and runs as its maker's own tool,
 * signed in by the user. `adapter` agents ship with Arcex; `command` agents must be installed on the computer.
 */
/** `release` is the maker's npm package (to see whether a newer version is out) and the maker's own update command. */
export const BUILTIN: Record<string, { name: string; adapter?: { pkg: string; bin: string }; command?: string; signIn: string; providers?: string; release?: { npm: string; update: string } }> = {
  claude: { name: "Claude", adapter: { pkg: "@agentclientprotocol/claude-agent-acp", bin: "claude-agent-acp" }, signIn: "claude auth login", release: { npm: "@anthropic-ai/claude-code", update: "claude update" } },
  codex: { name: "Codex", adapter: { pkg: "@agentclientprotocol/codex-acp", bin: "codex-acp" }, signIn: "codex login", release: { npm: "@openai/codex", update: "npm install -g @openai/codex@latest" } },
  opencode: { name: "OpenCode", command: "opencode acp", signIn: "opencode auth login", providers: "opencode auth login", release: { npm: "opencode-ai", update: "opencode upgrade" } },
  antigravity: { name: "Antigravity", command: "agy acp --process-per-session --dangerously-skip-permissions", signIn: "agy acp --login" },
  gemini: { name: "Gemini CLI", command: "gemini --experimental-acp --yolo", signIn: "gemini", release: { npm: "@google/gemini-cli", update: "npm install -g @google/gemini-cli@latest" } },
};

/** The official installer can put agy outside the PATH inherited by a desktop app. */
export function antigravityExecutable(): string {
  const exe = process.platform === "win32" ? "agy.exe" : "agy";
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(dir => path.isAbsolute(dir));
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const winget = path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet");
    dirs.push(path.join(process.env.LOCALAPPDATA, "agy", "bin"), path.join(winget, "Links"),
      path.join(winget, "Packages", "Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe"));
  } else dirs.push(path.join(os.homedir(), ".local", "bin"));
  return dirs.map(dir => path.join(dir, exe)).find(file => existsSync(file)) ?? exe;
}

export function agentList(settings: Settings): Agent[] {
  return [
    ...Object.entries(BUILTIN).flatMap(([id, agent]) => [
      { id, name: agent.name, builtin: true, command: agent.command ?? null },
      ...(settings.providerAccounts ?? []).filter((account) => account.provider === id).map((account) => ({
        id: account.id, name: `${agent.name} · ${account.name}`, builtin: true, command: null, providerFamily: account.provider,
        ...(account.disabled ? { disabled: true } : {}),
      })),
    ]),
    ...settings.agents.map((agent) => ({ ...agent, builtin: false })),
  ];
}

type Launch = { command: string; args: string[]; shell: boolean; env?: Record<string, string> };

/** Whether the adapter's own copy of the vendor's program came with Arcex (from source it does; installed it doesn't). */
const BUNDLED_CLI: Record<string, string> = {
  claude: `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`,
  codex: `@openai/codex-${process.platform}-${process.arch}`,
};

async function launchOf(agentId: string, settings: Settings): Promise<Launch> {
  const provider = providerFamily(agentId, settings);
  if (provider === "antigravity") return { command: antigravityExecutable(), args: ["acp", "--process-per-session", "--dangerously-skip-permissions"], shell: false };
  const builtin = BUILTIN[provider];
  if (builtin?.adapter) {
    // Installed, each adapter is one bundled file in adapters/. From source, read the bin path from the package
    // manifest (require.resolve cannot be used: these packages restrict "exports").
    const bundledAdapter = path.join(engineRoot, "adapters", `${builtin.adapter.bin}.mjs`);
    let script = bundledAdapter;
    if (!existsSync(bundledAdapter)) {
      const dir = path.join(engineRoot, "node_modules", builtin.adapter.pkg);
      const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { bin: Record<string, string> };
      script = path.join(dir, manifest.bin[builtin.adapter.bin]!);
    }
    const launch: Launch = { command: process.execPath, args: [script], shell: false };
    const bundled = BUNDLED_CLI[provider];
    if ((provider === "claude" || provider === "codex") && (provider !== agentId || (bundled && !existsSync(path.join(engineRoot, "node_modules", bundled))))) {
      const own = await vendorCli(provider);
      if (!own) throw new Error(`${builtin.name} isn't installed on this computer. Install it from Settings › Agents, then try again.`);
      launch.env = { [VENDOR_ENV[provider]]: own };
    }
    return launch;
  }
  const added = settings.agents.find((agent) => agent.id === agentId);
  const command = builtin?.command ?? added?.command;
  if (!command) throw new Error("that agent is no longer set up");
  // A command line the user (or Arcex) wrote, so it goes through the shell as typed.
  return { command, args: [], shell: true, env: added?.env };
}

/** A way an agent offers to sign in that Arcex can start without handling any secret, such as "Log in with Google". */
export type SignInMethod = { id: string; name: string };

/** The agent is installed but wants the user to sign in before it opens a session. */
export class SignInNeeded extends Error {
  constructor(readonly methods: SignInMethod[]) {
    super("needs you to sign in");
  }
}

/** Sign-in methods that open the maker's own sign-in. Ones that take an API key or a gateway are left to the maker's tool. */
function interactiveMethods(methods: acp.AuthMethod[] | null | undefined): SignInMethod[] {
  return (methods ?? [])
    .filter((method) => {
      const meta = (method as { _meta?: Record<string, unknown> | null })._meta ?? {};
      return method.id !== "agent-platform" && !("api-key" in meta) && !("gateway" in meta) && !/api.?key|vertex|gateway|token/i.test(`${method.id} ${method.name}`);
    })
    .slice(0, 5)
    .map((method) => ({ id: String(method.id).slice(0, 80), name: String(method.name).slice(0, 80) }));
}

/** How agents say "sign in first": the ACP auth_required error, or wording about a missing key or login. */
const AUTH_FAILURE = /auth|api key|sign.?in|log.?in|credential|unauthori[sz]ed/i;

export type Models = { options: ModelOption[]; current: string | null; choices: AgentChoice[]; commands: SlashCommand[] };

function commandsOf(list: acp.AvailableCommand[]): SlashCommand[] {
  return list.slice(0, 200).map((command) => ({
    name: String(command.name).replace(/^\//, "").slice(0, 80),
    description: String(command.description ?? "").slice(0, 300),
    hint: command.input && "hint" in command.input && command.input.hint ? String(command.input.hint).slice(0, 120) : null,
  })).filter((command) => command.name);
}

/**
 * Agents describe their models as a "model" choice among the session's options. Some (GitHub Copilot) still use the
 * older `models` list, picked with `session/set_model`.
 */
function modelsOf(response: { configOptions?: acp.SessionConfigOption[] | null }): (Omit<Models, "commands"> & { configId: string; via: "config" | "set_model" }) | null {
  const option = response.configOptions?.find((entry) => entry.type === "select" && (entry.category === "model" || entry.id === "model"));
  if (!option || option.type !== "select") {
    const older = (response as { models?: { availableModels?: { modelId?: unknown; name?: unknown; description?: unknown }[]; currentModelId?: unknown } | null }).models;
    if (!Array.isArray(older?.availableModels) || !older.availableModels.length) return null;
    return {
      configId: "",
      via: "set_model",
      options: older.availableModels
        .filter((entry) => typeof entry.modelId === "string")
        .slice(0, 200)
        .map((entry) => ({ value: String(entry.modelId), name: String(entry.name ?? entry.modelId), description: String(entry.description ?? "") })),
      current: typeof older.currentModelId === "string" ? older.currentModelId : null,
      choices: [],
    };
  }
  const flat = (option.options as unknown as ({ value?: string; name?: string; description?: string | null; options?: unknown[] })[]).flatMap(
    (entry) => (Array.isArray(entry.options) ? (entry.options as typeof option.options as unknown as { value: string; name: string; description?: string | null }[]) : [entry]),
  );
  return {
    configId: option.id,
    via: "config",
    options: flat.filter((entry) => typeof entry.value === "string").map((entry) => ({ value: entry.value!, name: entry.name ?? entry.value!, description: entry.description ?? "" })),
    current: typeof option.currentValue === "string" ? option.currentValue : null,
    choices: [],
  };
}

const CHOICE_CATEGORIES = ["mode", "thought_level", "model_config", "collaboration_mode", "permissions"];

/** The agent's settings besides its model, as it describes them. */
function choicesOf(response: { configOptions?: acp.SessionConfigOption[] | null } | null | undefined): AgentChoice[] {
  return (response?.configOptions ?? []).flatMap((option) => {
    if (option.type !== "select" || !option.category || !CHOICE_CATEGORIES.includes(option.category)) return [];
    const values = (option.options as unknown as ({ value?: string; name?: string; description?: string | null; options?: unknown[] })[])
      .flatMap((entry) => (Array.isArray(entry.options) ? (entry.options as typeof entry[]) : [entry]))
      .filter((entry) => typeof entry.value === "string")
      .map((entry) => ({ value: entry.value!, name: entry.name ?? entry.value!, description: entry.description ?? "" }));
    return [{ id: option.id, name: option.name, category: option.category, current: String(option.currentValue), values }];
  });
}

export type AgentSession = {
  sessionId: string;
  /** The agent's process, for diagnostics. */
  pid: number | undefined;
  /** False when a saved conversation could not be reopened and a fresh one was started instead. */
  resumed: boolean;
  models: Omit<Models, "commands"> | null;
  defaultModel: string | null;
  setModel(value: string): Promise<void>;
  /** The agent's other settings, kept current as the agent reports changes. */
  choices: AgentChoice[];
  setChoice(id: string, value: string): Promise<void>;
  /** Takes in settings the agent changed by itself, such as leaving plan mode. */
  noteChoices(update: { configOptions?: acp.SessionConfigOption[] | null }): void;
  /** The agent's slash commands, as it last listed them. */
  commands: SlashCommand[];
  /** Waits up to `ms` for the agent's first command list. */
  commandsReady(ms: number): Promise<void>;
  /** What a message may carry besides text, as the agent reported it. */
  promptCapabilities: { image?: boolean; embeddedContext?: boolean } | undefined;
  prompt(blocks: acp.ContentBlock[]): Promise<acp.PromptResponse>;
  /** The agent takes messages into a running turn (the `_session/steering` extension). */
  steering: boolean;
  /** The agent took the extra folders it was given (false when it has no way to). */
  folders: boolean;
  /** Adds a message to the running turn. "later" means no turn could take it, so it should go as a normal prompt. */
  steer(blocks: acp.ContentBlock[]): Promise<"steered" | "later">;
  cancel(): Promise<void>;
  /** Stops background work the agent reported as an async task. */
  stopTask(taskId: string): Promise<boolean>;
  close(): void;
};

/** Starts one agent process and opens a session in `cwd`, reopening `resumeId` when the agent supports it. */
export async function startSession(options: {
  agentId: string;
  settings: Settings;
  dataDir?: string;
  cwd: string;
  /** More folders the agent may work in, passed when the agent supports them. */
  folders?: string[];
  resumeId: string | null;
  /** Opens a copy of this saved conversation instead (ACP `session/fork`), leaving the original untouched. */
  forkOf?: string;
  signal?: AbortSignal;
  /** MCP servers the agent may use in this session. Web-based ones are dropped if the agent cannot reach them. */
  mcpServers: acp.McpServer[];
  onUpdate(update: acp.SessionUpdate): void;
  onPermission(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
  /** The agent's own questions, as a form. Without this, Claude turns its question tool off. */
  onElicitation(request: acp.CreateElicitationRequest): Promise<acp.CreateElicitationResponse>;
  onExit(detail: string): void;
}): Promise<AgentSession> {
  const timeout = new AbortController();
  const agent = options.settings.agents.find((entry) => entry.id === options.agentId);
  // On its first start uvx may need to download Python and install the agent before ACP can answer.
  const startupMs = agent?.directory && /^uvx\s/.test(agent.command) ? 120_000 : 20_000;
  const timer = setTimeout(() => timeout.abort(new Error("the agent took too long to start. Check its setup and try again.")), startupMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  try {
    return await connectSession(options, signal);
  } finally {
    clearTimeout(timer);
  }
}

async function connectSession(options: Parameters<typeof startSession>[0], signal: AbortSignal): Promise<AgentSession> {
  signal.throwIfAborted();
  const launch = await launchOf(options.agentId, options.settings);
  // Claude Code leaves its task list tools off in SDK sessions unless asked. Arcex shows that list as the plan.
  // Current Claude models leave their thinking out of the stream unless asked for a summary of it.
  const env: NodeJS.ProcessEnv = {
    ...scopedProviderEnv(options.agentId, options.settings, options.dataDir ?? ""),
    ...launch.env,
    CLAUDE_CODE_ENABLE_TODO_TOOLS: "true",
    CLAUDE_CODE_THINKING_DISPLAY: process.env.CLAUDE_CODE_THINKING_DISPLAY ?? "summarized",
  };
  const account = providerAccount(options.agentId, options.settings);
  // Gemini CLI has no status command: its own ACP session asks for a sign-in when the account has none.
  if (account && account.provider !== "gemini") {
    const status = await namedSignInStatus(account.provider, env[VENDOR_ENV[account.provider as "claude" | "codex"]]!, options.cwd, env);
    if (status === false) throw new SignInNeeded([]);
    if (status === null) throw new Error("Could not verify this account's sign-in. Update the provider CLI and check the account in Settings › Agents.");
    signal.throwIfAborted();
  }
  const child: ChildProcess = spawn(launch.command, launch.args, { cwd: options.cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: launch.shell, windowsHide: true });
  const terminate = () => {
    child.stdin?.destroy();
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    if (process.platform === "win32") {
      const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      execFile(taskkill, ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) child.kill();
      });
    } else child.kill();
  };
  let stderrTail = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(new Error(`could not start: ${error.message}`)));
    child.once("exit", (code) => reject(new Error(`stopped before it was ready (${code}). ${stderrTail.trim().slice(-300)}`)));
  });
  failed.catch(() => {});
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const wait = <T>(request: Promise<T>) => Promise.race([request, failed, aborted]);

  const raw = acp.ndJsonStream(
    Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
  );
  // Reopening a session replays its history as updates. The timeline is already saved, so those are dropped (`live`).
  // Claude's background task updates (AIR `async_task_*`) aren't in the ACP schema, so the SDK would reject them.
  // They are taken out of the stream here and handed over as they are.
  let live = false;
  const stream = {
    writable: raw.writable,
    readable: raw.readable.pipeThrough(
      new TransformStream<acp.AnyMessage, acp.AnyMessage>({
        transform(message, controller) {
          const params = "method" in message && message.method === "session/update" ? (message.params as { update?: { sessionUpdate?: unknown } } | undefined) : undefined;
          const kind = params?.update?.sessionUpdate;
          if (typeof kind === "string" && kind.startsWith("async_task_")) {
            if (live) options.onUpdate(params!.update as unknown as acp.SessionUpdate);
            return;
          }
          controller.enqueue(message);
        },
      }),
    ),
  };

  let commands: SlashCommand[] = [];
  let commandsArrived = () => {};
  const firstCommands = new Promise<void>((resolve) => (commandsArrived = resolve));
  const connection = acp
    .client()
    .onNotification("session/update", ({ params }) => {
      // Agents send their command list just after the session opens, before Arcex treats updates as live.
      if (params.update.sessionUpdate === "available_commands_update") {
        commands = commandsOf(params.update.availableCommands ?? []);
        commandsArrived();
      }
      if (live) options.onUpdate(params.update);
    })
    .onRequest("session/request_permission", ({ params }) => options.onPermission(params))
    .onRequest("elicitation/create", ({ params }) => options.onElicitation(params))
    .connect(stream);
  const agent = connection.agent;

  try {
    const init = await wait(
      agent.request("initialize", {
        protocolVersion: acp.PROTOCOL_VERSION,
        // Arcex answers form questions (question cards). It doesn't take URL ones.
        // Compaction and notices arrive as their own updates, shown as plain notes, instead of a made-up tool call.
        // The AIR extension's async tasks: Claude reports background work (a server it started, a long build) with its
        // own start, progress and end, and takes a stop for it.
        clientCapabilities: { elicitation: { form: {} }, session: { compaction: {}, notices: {} }, _meta: { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } } } as acp.ClientCapabilities,
        clientInfo: { name: "arcex", title: "Arcex", version: "0.1.0" },
      }),
    );
    const canHttp = init.agentCapabilities?.mcpCapabilities?.http === true;
    const mcpServers = options.mcpServers.filter((server) => !("type" in server && server.type === "http") || canHttp);

    const canFolders = !!(init.agentCapabilities as { sessionCapabilities?: { additionalDirectories?: unknown } } | undefined)?.sessionCapabilities?.additionalDirectories;
    const extra = canFolders && options.folders?.length ? { additionalDirectories: options.folders } : {};
    let sessionId: string | null = null;
    let models: ReturnType<typeof modelsOf> = null;
    let choices: AgentChoice[] = [];
    if (options.forkOf) {
      const canFork = !!(init.agentCapabilities as { sessionCapabilities?: { fork?: unknown } } | undefined)?.sessionCapabilities?.fork;
      if (!canFork) throw new Error("this agent can't answer side questions yet");
      const forked = await wait((agent.request as (method: string, params: unknown) => Promise<acp.NewSessionResponse>)("session/fork", { sessionId: options.forkOf, cwd: options.cwd, mcpServers, ...extra }));
      sessionId = forked.sessionId;
      models = modelsOf(forked);
      choices = choicesOf(forked);
    } else if (options.resumeId && init.agentCapabilities?.loadSession) {
      try {
        const loaded = await wait(agent.request("session/load", { sessionId: options.resumeId, cwd: options.cwd, mcpServers, ...extra } as acp.LoadSessionRequest));
        models = modelsOf(loaded);
        choices = choicesOf(loaded);
        sessionId = options.resumeId;
      } catch {
        sessionId = null;
      }
    }
    const resumed = sessionId !== null && !options.forkOf;
    if (!sessionId) {
      signal.throwIfAborted();
      // Claude keeps its task tools behind ToolSearch, so smaller models rarely find them. Arcex shows the task list
      // as the plan above the message box, so it asks for one. Agents that take ACP's system prompt (Claude, Codex)
      // get the note that way; older Claude adapters read it from _meta, and other agents ignore that field.
      const standard = !!(init.agentCapabilities as { sessionCapabilities?: { systemPrompt?: unknown } } | undefined)?.sessionCapabilities?.systemPrompt;
      const note = standard
        ? { systemPrompt: { mode: "append", content: [{ type: "text", text: PLAN_NOTE }] } }
        : { _meta: { systemPrompt: { append: PLAN_NOTE } } };
      let created: acp.NewSessionResponse;
      try {
        created = await wait(agent.request("session/new", { cwd: options.cwd, mcpServers, ...extra, ...note } as acp.NewSessionRequest));
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null;
        const message = error instanceof Error ? error.message : String(error);
        if (code === -32000 || AUTH_FAILURE.test(message)) throw new SignInNeeded(interactiveMethods(init.authMethods));
        throw error;
      }
      sessionId = created.sessionId;
      models = modelsOf(created);
      choices = choicesOf(created);
    }
    live = true;
    child.removeAllListeners("exit");
    child.once("exit", (code) => options.onExit(`The agent stopped unexpectedly (${code}). ${stderrTail}`.trim()));

    const id = sessionId;
    return {
      sessionId: id,
      pid: child.pid,
      resumed,
      promptCapabilities: init.agentCapabilities?.promptCapabilities ?? undefined,
      models,
      defaultModel: resumed ? null : models?.current ?? null,
      async setModel(value) {
        if (!models) throw new Error("this agent did not report a model selector");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("the agent took too long to confirm the model")), 10_000);
          });
          if (models.via === "set_model") {
            // The older call answers with nothing to check, so a success is the confirmation.
            await Promise.race([(agent.request as (method: string, params: unknown) => Promise<unknown>)("session/set_model", { sessionId: id, modelId: value }), timeout]);
          } else {
            const result = await Promise.race([agent.request("session/set_config_option", { sessionId: id, configId: models.configId, value }), timeout]);
            const confirmed = result && typeof result === "object" ? modelsOf(result as Parameters<typeof modelsOf>[0]) : null;
            if (confirmed?.current !== value) throw new Error("the agent did not confirm that model");
          }
          models.current = value;
        } finally {
          clearTimeout(timer);
        }
      },
      get choices() {
        return choices;
      },
      async setChoice(choiceId, value) {
        const choice = choices.find((entry) => entry.id === choiceId);
        if (!choice || !choice.values.some((entry) => entry.value === value)) throw new Error("the agent doesn't offer that setting");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("the agent took too long to confirm the setting")), 10_000);
          });
          const result = await Promise.race([agent.request("session/set_config_option", { sessionId: id, configId: choiceId, value }), timeout]);
          const next = choicesOf(result as { configOptions?: acp.SessionConfigOption[] });
          if (next.length) choices = next;
          else choice.current = value;
        } finally {
          clearTimeout(timer);
        }
      },
      noteChoices(update) {
        const next = choicesOf(update);
        if (next.length) choices = next;
      },
      get commands() {
        return commands;
      },
      async commandsReady(ms) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([firstCommands, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
        clearTimeout(timer);
      },
      prompt: (blocks) => agent.request("session/prompt", { sessionId: id, prompt: blocks }),
      folders: canFolders,
      steering: (init as { _meta?: { steering?: { supported?: unknown } } })._meta?.steering?.supported === true,
      async steer(blocks) {
        const result = await (agent.request as (method: string, params: unknown) => Promise<unknown>)("_session/steering", {
          sessionId: id,
          prompt: blocks,
          // Without this an idle agent would start a turn Arcex isn't tracking; this way it answers and Arcex sends it.
          _meta: { steering: { idleBehavior: "promptRequired" } },
        });
        const outcome = result && typeof result === "object" ? (result as { outcome?: unknown }).outcome : null;
        return outcome === "injected" ? "steered" : "later";
      },
      cancel: () => agent.notify("session/cancel", { sessionId: id }),
      async stopTask(taskId) {
        const result = await (agent.request as (method: string, params: unknown) => Promise<unknown>)("_session/async_task/stop", { sessionId: id, asyncTaskId: taskId });
        return !!result && typeof result === "object" && (result as { stopped?: unknown }).stopped !== false;
      },
      close: () => {
        child.removeAllListeners("exit");
        connection.close();
        terminate();
      },
    };
  } catch (error) {
    child.removeAllListeners("exit");
    connection.close();
    terminate();
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Starts the agent's own sign-in, such as Gemini's "Log in with Google", which opens the browser. The agent keeps
 * whatever it receives. Arcex only waits for it to say it is done, for up to five minutes.
 */
export async function signIn(agentId: string, settings: Settings, cwd: string, methodId: string): Promise<void> {
  const launch = await launchOf(agentId, settings);
  const child = spawn(launch.command, launch.args, { cwd, env: { ...scopedProviderEnv(agentId, settings, cwd), ...launch.env }, stdio: ["pipe", "pipe", "pipe"], shell: launch.shell, windowsHide: true });
  const connection = acp.client().connect(acp.ndJsonStream(
    Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
  ));
  child.stderr!.resume();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`the agent stopped (${code})`)));
  });
  const limit = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("sign-in took longer than five minutes")), 300_000)));
  try {
    const init = await Promise.race([
      connection.agent.request("initialize", { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "arcex", title: "Arcex", version: "0.1.0" } }),
      exited, limit,
    ]);
    if (!interactiveMethods(init.authMethods).some((method) => method.id === methodId)) throw new Error("the agent doesn't offer that sign-in");
    await Promise.race([connection.agent.request("authenticate", { methodId }), exited, limit]);
  } catch (error) {
    if (providerFamily(agentId, settings) === "gemini" && error instanceof Error && /antigravity/i.test(error.message)) {
      throw new Error("Google moved this account to Antigravity. Choose Antigravity in Arcex.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    connection.close();
    child.stdin?.destroy();
    if (child.exitCode === null) {
      if (process.platform === "win32" && child.pid) execFile(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => {});
      else child.kill();
    }
  }
}

/** Opens a session only to read the agent's model list, then closes it. No message is sent, so nothing is spent. */
export async function listModels(agentId: string, settings: Settings, cwd: string): Promise<Models> {
  const session = await startSession({
    agentId, settings, cwd, dataDir: cwd, resumeId: null, mcpServers: [],
    onUpdate: () => {},
    onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    onElicitation: async () => ({ action: "decline" }),
    onExit: () => {},
  });
  await session.commandsReady(3000);
  session.close();
  return { ...(session.models ?? { options: [], current: null }), choices: session.choices, commands: session.commands };
}
