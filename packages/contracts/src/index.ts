// The boundary between the Arcex engine and every client (desktop now; web and mobile later).
// Each request's params are a zod schema: one source for the type clients send and the check the engine runs.
import { z } from "zod";

const line = (max: number) => z.string().trim().min(1).max(max);
const key = line(160);
const ModelRef = z.object({ value: line(200), name: line(200) });

/** An agent's id: "claude", "codex", "opencode", "gemini", or one the user added. */
export type ProviderId = string;

/** A coding agent Arcex can start. Every agent speaks the Agent Client Protocol. */
/** Agents that can hold more than one sign-in at once, each kept in its own folder by the maker's own CLI. */
export type NamedProvider = "claude" | "codex" | "gemini";
/** `autoName`: Arcex names the account from what its maker reports (workspace, plan) until the user renames it. */
export type ProviderAccount = { id: string; provider: NamedProvider; name: string; disabled?: boolean; autoName?: boolean };
export type Agent = { id: string; name: string; builtin: boolean; /** The command that starts it, when it is not shipped with Arcex. */ command: string | null; providerFamily?: NamedProvider; disabled?: boolean };

/** One model an agent offers, as the agent itself describes it. */
export type ModelOption = { value: string; name: string; description: string };

/**
 * A setting the agent offers besides its model, such as how much it asks before acting ("mode"), how hard it
 * thinks ("thought_level"), fast mode ("model_config") or planning first ("collaboration_mode").
 */
/** A slash command the agent offers, such as /review. `hint` describes what to type after it, when it takes input. */
export type SlashCommand = { name: string; description: string; hint: string | null };

export type AgentChoice = { id: string; name: string; category: string; current: string; values: ModelOption[] };

/** A file the user attached to a message. The engine keeps a copy; images are served at `/attachments/<id>` for thumbnails. */
export type Attachment = { id: string; name: string; mime: string; size: number; image: boolean };

/** A message waiting for the current turn to finish. */
export type QueuedMessage = { readonly id: string; text: string; attachments: Attachment[] };

/** A script from the project's package.json, which Arcex can run on request. */
export type ProjectScript = { name: string; command: string };
export type ProjectCommand = ProjectScript & { id: string };

/**
 * An agent's plan limit, as the agent last reported it during a turn. `used` is 0 to 1 when known; `resetsAt` is a
 * time in ms. Only agents that report limits have one (Claude does).
 */
/** Work an agent left running in the background, such as a dev server it started. Only while the engine runs. */
export type AgentTask = { id: string; name: string; description: string; kind: string; state: "running" | "completed" | "failed" | "stopped"; startedAt: number; endedAt: number | null; canStop: boolean; summary: string };
export type UsageLimit = { status: "ok" | "warning" | "reached"; window: "five_hour" | "weekly" | "other"; used: number | null; resetsAt: number | null; at: number };
export type PlanUsageWindow = { label: string; remainingPercent: number | null; resetsAt: number | null; detail?: string };
export type PlanUsage = {
  agentId: string;
  accountId: string | null;
  status: "available" | "stale" | "unavailable" | "unsupported" | "signed-out";
  windows: PlanUsageWindow[];
  checkedAt: number;
  message?: string;
  /** The workspace and plan the account is signed in to, when its maker reports them (ChatGPT). Null name: personal. */
  workspace?: { name: string | null; plan: string | null };
  /** Earned limit resets, for makers that offer them (ChatGPT). Missing when the maker has none to offer. */
  resets?: { available: number; credits: { title: string | null; expiresAt: number | null }[] };
};

export type ResetOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";

/**
 * Where the project stands with its remote, for people who use GitHub. `remote` is null when there is none, and the
 * app then shows nothing. `ahead` counts saved versions not pushed yet. `gh` means the GitHub CLI is installed.
 */
/** A comment or review on a pull request or issue (G11). */
export type ThreadNote = { author: string; body: string; at: number; review: "approved" | "changes" | "commented" | null };
export type PullRequestDetail = {
  number: number; title: string; body: string; author: string; state: "open" | "closed" | "merged"; draft: boolean; url: string;
  branch: string; base: string; additions: number; deletions: number; createdAt: number; conflicts: boolean;
  files: { path: string; additions: number; deletions: number }[];
  notes: ThreadNote[];
  checks: { name: string; state: "passing" | "failing" | "running" | "skipped"; url: string }[];
};
export type IssueEntry = { number: number; title: string; author: string; updatedAt: number; labels: string[]; comments: number };
export type IssueDetail = { number: number; title: string; body: string; author: string; state: "open" | "closed"; url: string; createdAt: number; labels: string[]; notes: ThreadNote[] };
export type PullRequestEntry = { number: number; title: string; branch: string; author: string; updatedAt: number; draft: boolean };
export type PublishState = {
  remote: string | null;
  branch: string | null;
  ahead: number;
  upstream: boolean;
  /** The remote's default branch, such as main. */
  main: string | null;
  pr: { number: number; url: string; state: "open" | "closed" | "merged"; title: string; checks: "none" | "running" | "passing" | "failing" } | null;
  gh: boolean;
  /** The remote is on github.com. */
  github: boolean;
};

/** An agent's personal instructions file, read in every project. `text` is null when there is none yet. */
export type AgentMemory = { agent: string; path: string; text: string | null; available: boolean };

/** A note an agent saved for itself about a project. */
export type MemoryNote = { name: string; text: string; changed: number };

/** A skill an agent can load: a folder with a SKILL.md. `relative` is set for skills inside the project. */
export type SkillEntry = { path: string; relative: string | null; name: string; description: string; agent: string; scope: "project" | "personal"; enabled: boolean };

export type PluginSource = "codex" | "claude" | "skills" | "mcp";
export type PluginKind = "bundle" | "skill" | "mcp";
export type PluginSkillTarget = "agents" | "claude" | "gemini" | "opencode";
export type PluginEntry = {
  id: string;
  source: PluginSource;
  name: string;
  description: string;
  url?: string;
  publisher?: string;
  installable: boolean;
  unavailableReason?: string;
  compatibility?: { target: string; status: "available" | "partial" | "unavailable" | "configurationRequired"; detail?: string }[];
};
const PluginSearch = z.object({
  source: z.enum(["codex", "claude", "skills", "mcp"]).optional(),
  kind: z.enum(["bundle", "skill", "mcp"]).optional(),
  query: z.string().trim().max(160).optional(),
  cursor: z.string().max(2400).optional(),
  limit: z.int().min(1).max(60).optional(),
  agentId: line(80).optional(),
});
const PluginInstall = z.object({ pluginId: line(320), projectId: line(80).optional(), agentId: line(80).optional(), targets: z.array(z.enum(["agents", "claude", "gemini", "opencode"])).max(4).optional() });
export type PluginSearchInput = z.output<typeof PluginSearch>;
export type PluginSearchResult = { entries: PluginEntry[]; nextCursor?: string; warnings?: string[] };
export type PluginInstallInput = z.output<typeof PluginInstall>;
export type PluginInstallation = {
  id: string;
  entry: PluginEntry;
  projectId?: string;
  agentId?: string;
  targets?: PluginSkillTarget[];
  status: "installed" | "missing" | "unknown" | "disabled";
  detail?: string;
};

/** One hook from an agent's settings file. `off` means that file turns all its hooks off. */
/**
 * A Claude Code hook. `off`: the whole file has hooks turned off (disableAllHooks). `enabled`: false when the user turned
 * this one off in Arcex, which keeps it aside in its data folder until it's turned back on.
 */
export type HookEntry = { id: string; event: string; matcher: string; run: string; agent: string; scope: "project" | "personal"; file: string; off: boolean; enabled: boolean };

/** One run of a project script. `url` is the local address it printed, such as a dev server's. */
export type ProcessInfo = {
  id: string;
  projectId: string;
  /** Stable identity for a saved command, independent of its display name. */
  commandId?: string;
  name: string;
  command: string;
  state: "running" | "exited" | "failed" | "stopped";
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  url: string | null;
};

export type Project = {
  id: string;
  name: string;
  /** What the user said they are building, in their words. */
  goal: string;
  cwd: string;
  previewUrl: string | null;
  createdAt: number;
};

/** `needs_you` means an agent is waiting on an approval. */
/** C22. `limit`: it used every turn it was allowed without saying the goal was met. */
export type Goal = { text: string; state: "working" | "paused" | "met" | "stopped" | "limit"; turns: number; maxTurns: number; startedAt: number; seconds: number };

export type ThreadState = "idle" | "starting" | "working" | "needs_you" | "stopping" | "stopped" | "interrupted" | "failed";

export type Thread = {
  id: string;
  projectId: string;
  provider: ProviderId;
  /** The model picked for this thread. Null means the agent's own default. */
  model: { value: string; name: string } | null;
  /** The thread's agent settings by choice id, such as { mode: "acceptEdits", effort: "high" }. Missing means the agent's default. */
  choices: Record<string, string>;
  /** Messages the user sent while the agent was working. The first goes out when the turn finishes. */
  queued: QueuedMessage[];
  title: string;
  state: ThreadState;
  /** Archived threads are hidden from the sidebar and the board but keep their history. */
  archived: boolean;
  deletedAt?: number | null;
  /** Short reason for the last failure, for the sidebar. */
  failureReason?: string;
  /** Pinned threads stay at the top of their project in the sidebar. */
  pinned: boolean;
  /** Folders outside the project the agent may also read and write in this thread. */
  folders: string[];
  /** The thread works in a separate copy of the project (a Git worktree) instead of the project folder. */
  copy?: { path: string } | null;
  /** The thread this one was started beside, as a side thread. Its state shows there. */
  parentId?: string | null;
  /** False once the thread's agent has said it can't use extra folders. */
  foldersSupported?: boolean;
  /** The thread's running agent takes messages into a turn that is under way. */
  steering?: boolean;
  /** The first turn after switching agents needs its saved handoff context until it finishes successfully. */
  pendingHandoff?: boolean;
  /** Background work the thread's agent started, newest first. */
  tasks?: AgentTask[];
  /** How full the agent's context window is, as its last report gave it. Missing until the agent reports it. */
  context?: { used: number; size: number };
  /** C22: a goal the agent keeps taking turns toward until it says it is met, or the turn limit is reached. */
  goal?: Goal | null;
  createdAt: number;
  updatedAt: number;
};

export type AskOption = { id: string; name: string; kind: string };

/** One entry in a thread's timeline. Items are upserted by id, so a step or a reply can grow in place. */
export type Item = (
  | { id: string; kind: "user"; text: string; attachments?: Attachment[] }
  | { id: string; kind: "say"; text: string }
  | {
      id: string;
      kind: "step";
      /** Plain-language description for the main view. */
      label: string;
      /** What the agent actually ran or touched, for the under-the-hood view. */
      detail: string;
      status: "running" | "done" | "failed" | "interrupted";
      files: string[];
      /** What sort of tool it was (execute, edit, read, search, fetch, browser...), for grouping. Older steps lack it. */
      tool?: string;
      /** Lines added and removed, for edits. */
      added?: number;
      removed?: number;
      /** The changed lines of an edit, each starting with "+" or "-". Bounded. */
      patch?: string;
      /** The end of what a command printed. Bounded. */
      output?: string;
      /** The step of the subagent call this step ran inside, by item id. Shown folded under it. */
      parent?: string;
      /**
       * H13: a connector tool with its own app (MCP Apps). The page is read from the connector when shown; `input` and
       * `result` are the call's arguments and its MCP result, as the agent reported them. Bounded.
       */
      app?: { connectorId: string; tool: string; uri: string; input?: Record<string, unknown>; result?: unknown };
    }
  /** The agent's reasoning before it acts. `seconds` is set once it stops thinking. */
  | { id: string; kind: "think"; text: string; seconds: number | null }
  /** The agent's own plan for the turn, kept up to date as it works. */
  | { id: string; kind: "plan"; entries: PlanEntry[] }
  /** `body` is what the agent wants approved in full, such as its plan, as markdown. */
  | { id: string; kind: "ask"; title: string; detail: string; body?: string; options: AskOption[]; answer: string | null }
  /** The agent's own questions (ACP form elicitation), answered by picking options or typing. Null answer: still open. */
  | { id: string; kind: "question"; title: string; questions: Question[]; answer: string | null }
  | { id: string; kind: "error"; text: string }
  /** Something to know about the turn that isn't a failure, such as an image the model couldn't see. */
  | { id: string; kind: "note"; text: string }
  /** Separate work the agent suggests as a side thread. Nothing starts until the user does; `started` is that thread. */
  | { id: string; kind: "suggest"; title: string; prompt: string; started: string | null; dismissed?: boolean }
  /** The agent's wrap-up of a turn, written after it in a follow-up call: a recap and messages the user might send next. */
  | { id: string; kind: "wrap"; recap: string; next: string[]; by: string }
  /** Closes a turn that changed files. Paths are relative to the project folder. */
  | {
      id: string;
      kind: "result";
      files: string[];
      /** Folder changes observed during this turn. Snapshots cannot determine who edited a file. */
      changes?: Change[];
      snapshots?: { before: string; after: string; copyPath?: string | null };
      /** Files whose changes from this turn the user has undone (and not redone). `true` from older builds means all. */
      undone?: string[] | boolean;
    }
  /** Closes every turn: how it ended and how long it took. */
  | { id: string; kind: "end"; outcome: "done" | "stopped" | "failed" | "interrupted"; seconds: number }) & {
  /** When the engine first saw the item (ms). Older items lack it. */
  at?: number;
  /** Steps: when it stopped running (ms). */
  end?: number;
};

/** H15: what agents did, by day and by thread, from Arcex's own record of each turn. Tokens only where the agent reported them. */
export type UsageReport = {
  days: { day: string; agent: ProviderId; turns: number; seconds: number; tokens: number }[];
  threads: { threadId: string; title: string; agent: ProviderId; turns: number; seconds: number; tokens: number; last: number }[];
  /** When Arcex started keeping this record. */
  since: number | null;
};

export type Diagnostics = {
  version: string;
  system: string;
  runtime: string;
  uptime: number;
  engineMemory: number;
  agents: { threadId: string; title: string; provider: string; pid: number; memory: number; cpu: number; processes: number; state: ThreadState }[];
  log: string[];
};

const ClearableStorage = z.enum(["attachments", "copies", "snapshots", "speech", "logs"]);
/** What Settings › Storage can clear. Agents and the database are only measured. */
export type ClearableStorage = z.output<typeof ClearableStorage>;
export type StorageKind = ClearableStorage | "agents" | "database";
export type WorkspaceBackups = { entries: { id: string; bytes: number; savedAt: number }[]; pending: boolean; failed: boolean };
export type StorageEntry = { kind: StorageKind; bytes: number; files: number; freeable: number };

export type TextPage = {
  start: number; end: number; size: number; text: string; previous: number;
  search?: { found: boolean; next: number };
};
export type OfficePreview = { kind: "office"; parts: { name: string; xml: string }[]; limited: boolean };
export type FilePreview =
  | OfficePreview
  | { kind: "image" | "pdf" | "audio" | "video" | "font"; url: string }
  | { kind: "zip"; entries: { name: string; size: number; folder: boolean }[]; total: number };

export type PlanEntry = { content: string; status: "pending" | "in_progress" | "completed" };

/** One entry in a project folder. */
/** Files at the project's top level that agents read as standing instructions. */
export type InstructionFile = "AGENTS.md" | "CLAUDE.md" | "GEMINI.md";

export type FileEntry = { name: string; kind: "folder" | "file" };

/** A project file or folder found by "@" search. `path` is relative, with forward slashes. */
export type FileMatch = { path: string; kind: "folder" | "file" };

/**
 * One question in an agent's question card. "one" picks a single option, "many" any number, "text" is typed.
 * `otherId` is the field for typing your own answer instead of (or beside) the options.
 */
export type Question = {
  id: string;
  header?: string;
  text?: string;
  kind: "one" | "many" | "text";
  options: { value: string; label: string; description?: string }[];
  otherId?: string;
};

export type Change ={ path: string; status: "added" | "changed" | "removed"; added: number; removed: number };
export type VersionFile = {
  path: string;
  how: "added" | "changed" | "removed";
  staged: boolean;
  mixed: boolean;
  fromTurn: boolean;
  header: string;
  hunks: string[];
};
export type VersionReview = { token: string; files: VersionFile[] };
const versionSelection = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/),
  picks: z.array(z.object({
    path: z.string().min(1).max(4096), staged: z.boolean(),
    hunks: z.array(z.number().int().nonnegative()).min(1).max(5000).optional(),
  })).min(1).max(500),
});

/** One entry in the curated toolbox. No prices: they change too often to be trusted. */
export type Tool = { id: string; name: string; category: string; what: string; goodFor: string; tradeoffs: string; url: string };

export const BrowserKind = z.enum(["brave", "chrome", "edge"]);
export type BrowserKind = z.output<typeof BrowserKind>;

/** The preferences a client may change. Saved by the engine, so every client of the same engine agrees. */
export const Prefs = z.object({
  /** The local name used in the workspace. */
  name: z.string().trim().max(60),
  theme: z.enum(["light", "dark", "system"]),
  defaultProvider: line(80),
  /** The model new threads start with, for the default agent. Null means the agent's own default. */
  defaultModel: ModelRef.nullable(),
  sendWith: z.enum(["enter", "ctrl-enter"]),
  /** Open the details panel when the app starts. */
  showDetails: z.boolean(),
  /** Tell the user when a thread finishes or needs them while the window is in the background. */
  notify: z.boolean(),
  /** Let agents search the Arcex research library of real products. */
  research: z.boolean(),
  /** Show a terminal tab in the side panel. Off by default: most people never need one. */
  terminal: z.boolean(),
  /** After a turn, the thread's agent writes a recap, next steps and (early on) the title, in a small follow-up call. */
  wrapUp: z.boolean(),
  /** The first-run welcome has been seen (or skipped). */
  welcomed: z.boolean(),
  /** Interface size in percent (X7). Ctrl + and Ctrl − change it. */
  zoom: z.int().min(70).max(175),
  /** Size of the text in conversations (X7). */
  textSize: z.enum(["small", "default", "large"]),
  /** A font installed on the computer for code, or empty for Arcex's own (X7). */
  codeFont: z.string().trim().max(60).regex(/^[\w .-]*$/),
  /** "/goal" in a message starts a goal the agent works toward turn after turn (C22). Each turn uses the plan. */
  goals: z.boolean(),
  /** The most turns one goal may take before it stops and asks (C22). */
  goalTurns: z.int().min(1).max(50),
  /** Closing the desktop window keeps Arcex running in the tray, so threads carry on (D8). */
  background: z.boolean(),
  /** The desktop app keeps the computer from sleeping while a thread works (D7). */
  keepAwake: z.boolean(),
  /** Threads that were working when Arcex closed or its engine stopped carry on by themselves when it starts again. */
  resume: z.boolean(),
  /** Which versions an installed Arcex updates to: finished ones, or beta versions as well (D2). */
  updateTrack: z.enum(["stable", "beta"]),
  /** Agents may work in the user's own browser (Brave, Chrome or Edge) through Microsoft's Playwright tools. */
  yourBrowser: z.object({ on: z.boolean(), browser: BrowserKind.nullable() }).optional(),
  /** Agents may use apps on this computer through open-computer-use. `pointer` also lets them move the real mouse. */
  computerUse: z.object({ on: z.boolean(), pointer: z.boolean() }).optional(),
});

/** Preferences plus what the engine keeps itself: added agents, extra sign-ins and connectors. */
export type Settings = z.output<typeof Prefs> & { agents: AddedAgent[]; providerAccounts?: ProviderAccount[]; connectors: Connector[] };

/** A browser on this computer that agents can work in, and whether the Playwright extension is in it yet. */
export type BrowserFound = { id: BrowserKind; name: string; isDefault: boolean };
/** `extension.connected`: the Arcex extension is in the browser and connected, so agents use the real browser. */
export type BuiltinStatus = { browsers: BrowserFound[]; extension: { connected: boolean }; computer: { supported: boolean } };

/** When a schedule runs, in local time ("09:00"). `day` is 0 for Sunday to 6 for Saturday. */
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "choose a time, such as 09:00");
export const ScheduleWhen = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["daily", "weekdays"]), time }),
  z.object({ kind: z.literal("weekly"), day: z.int().min(0).max(6), time }),
  z.object({ kind: z.literal("hourly"), every: z.int().min(1).max(12) }),
]);
export type ScheduleWhen = z.output<typeof ScheduleWhen>;

export type PhoneStatus = { host: string; threadId: string; paired: boolean; expiresAt: number; port: number };
export type ScheduleStepState = "pending" | "running" | "completed" | "failed" | "stopped" | "interrupted";
export type ScheduleEntry = {
  steps?: ScheduleStepState[];
  copyPath?: string | null;
  overridden?: boolean;
  id: string;
  at: number;
  revision?: string;
  threadId: string | null;
  state: "running" | "completed" | "failed" | "stopped" | "interrupted" | "skipped";
  detail?: string;
  manual: boolean;
  retryOf?: string;
  review?: { base: string; head: string; findings: string[] };
};
export type Schedule = {
  followUps?: string[];
  ownerHash?: string;
  history?: ScheduleEntry[];
  lastSuccess?: ScheduleEntry;
  separate?: boolean;
  threadId?: string | null;
  copyPath?: string | null;
  pullRequest?: number | null;
  revision?: string;
  id: string;
  name: string;
  projectId: string;
  prompt: string;
  provider: ProviderId;
  model: { value: string; name: string } | null;
  when: ScheduleWhen;
  on: boolean;
  createdAt: number;
  nextRun: number | null;
  lastRun: { at: number; threadId: string | null; skipped?: string } | null;
  background: "task" | "app" | "failed";
  problem?: string;
};

/**
 * An MCP server the user added: a command Arcex's agents start, or a web address they reach. `scope` is "all" or one
 * project's id. Environment values and headers may hold the server's own keys; they stay on this computer.
 */
/** H12: what Claude Code and Codex already have on this computer, as an import scan found it. */
export type ImportScan = {
  servers: { source: "Claude Code" | "Codex"; name: string; kind: "command" | "web"; detail?: string; secretsLeft: string[]; added: boolean }[];
  sessions: { agent: "claude" | "codex"; id: string; cwd: string; title: string; updatedAt: number }[];
};

/**
 * H13: a web connector's sign-in. `needsSignIn` means it answers 401 without credentials. `codex` is Codex's own
 * record: signed in, signed out, not needed (no sign-in), unknown, or missing (Codex isn't installed).
 */
export type ConnectorAuth = {
  id: string;
  needsSignIn: boolean;
  codex: "signed-in" | "signed-out" | "not-needed" | "unknown" | "missing";
  /** Codex has its own connector of that name at another address, and uses that one instead. */
  codexUrlDiffers: boolean;
};

/** H13: a connector app's page, with the origins it declared it needs and the tool it belongs to. */
export type ConnectorAppPage = {
  html: string;
  csp: { connect: string[]; resource: string[]; frame: string[] };
  prefersBorder: boolean | null;
  tool: { name: string; description?: string; inputSchema?: unknown };
};

const pairs = (pattern: RegExp) => z.array(z.object({ name: z.string().trim().regex(pattern), value: z.string().max(4000) })).max(20).default([]);
const connectorBase = {
  id: z.string().regex(/^[\w-]{1,60}$/).optional(),
  name: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/i, "name it with letters, numbers, dashes or underscores, up to 40 characters"),
  /** "all" or one project's id. */
  scope: key,
  on: z.boolean().default(true),
};
/**
 * An MCP server the user added: a command Arcex's agents start, or a web address they reach. Environment values and
 * headers may hold the server's own keys; they stay on this computer.
 */
export const ConnectorInput = z.discriminatedUnion("kind", [
  z.object({ ...connectorBase, kind: z.literal("command"), command: line(2000), env: pairs(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/) }),
  z.object({ ...connectorBase, kind: z.literal("web"), url: z.url({ protocol: /^https?$/ }), headers: pairs(/^[A-Za-z0-9-]{1,100}$/) }),
]);
export type Connector = z.output<typeof ConnectorInput> & { id: string };
/** A connector as a client sends it to save or test. */
export type ConnectorInput = z.input<typeof ConnectorInput>;

/** An agent the user added: by hand with its command, or from the agent directory. */
export type AddedAgent = {
  id: string;
  name: string;
  command: string;
  /** Extra environment the agent needs, from its directory entry. */
  env?: Record<string, string>;
  /** Set when it came from the agent directory: its id there and the version added. */
  directory?: { id: string; version: string };
};

/** One agent in the ACP registry, the directory of coding agents that speak the Agent Client Protocol. */
export type DirectoryAgent = {
  id: string;
  name: string;
  description: string;
  version: string;
  website: string | null;
  /** A model maker's own agent, shown first. */
  featured: boolean;
  /** How it runs on this computer, or null when it has no build for it. */
  runs: "npx" | "uvx" | "binary" | null;
};

/** Whether an agent's own command-line tool is installed and signed in on this computer. */
export type ProviderStatus = {
  id: ProviderId;
  name: string;
  installed: boolean;
  /** Null when the tool is installed but did not say. */
  signedIn: boolean | null;
  version: string | null;
  /** The command the user runs in a terminal to sign in. Arcex never handles the sign-in itself. */
  signInCommand: string;
  /** Sign-ins the agent can start itself, such as "Log in with Google". Arcex starts them; the agent keeps what it gets. */
  signInMethods?: { id: string; name: string }[];
  /** For agents that reach many model makers (OpenCode): the command that connects another maker's account. */
  providersCommand?: string;
  /** A newer release of the agent's own tool, when there is one, and the maker's command that installs it. */
  update?: { latest: string; command: string };
};

/** `machine` is set when the engine runs on another computer (D12): its name, and its system. */
export type About = { version: string; dataDir: string; projectsDir: string; machine?: { host: string; system: string } };

/** D12: folders on the engine's computer, for choosing a project where no folder dialog can reach. */
export type FolderList = { path: string; parent: string | null; home: string; folders: { name: string; path: string }[]; more: boolean };

export type DesktopAccount = { id: string; name: string; handle: string; pro: boolean; expiresAt: string; devicesUrl: string };
export type DesktopAccountRecovery = { problem: string; retryAt?: number; offline?: boolean };
export type DesktopProvider = "google" | "github" | "email";
export type DesktopSignIn = { flow: string; provider: DesktopProvider; expiresAt: string; browserUrl?: string };

export type TimelinePage = {
  /** In chronological order. Includes transient streaming items on the newest page. */
  items: Item[];
  /** Pass this value back to read the previous page. */
  before: number | null;
  /** The user message starting a turn whose later items straddle the page boundary. */
  leadingUser: Extract<Item, { kind: "user" }> | null;
  /** A plan or outstanding decision can precede the newest page in a long live turn. */
  active?: Item[];
};

export type SpeechState = {
  state: "missing" | "downloading" | "ready" | "failed";
  /** 0 to 1 while downloading. */
  progress: number;
  /** Download size in bytes. */
  size: number;
  model: string;
  error?: string;
};

const none = z.object({});
const project = { projectId: key };
const thread = { threadId: key };
const item = { threadId: key, itemId: key };
const path = line(1000);
const num = z.int().positive();
const agentId = { agentId: line(80) };
const attachments = z.array(z.string().regex(/^[0-9a-f-]{36}$/)).max(10).default([]);
/** A message's text. It may be empty only when files are attached; the engine checks that. */
const message = z.string().trim().max(20_000);
const choices = z.record(z.string().regex(/^[\w.-]{1,80}$/), z.string().regex(/^[\w.:/#-]{1,120}$/)).refine((value) => Object.keys(value).length <= 10, "too many settings");
const size = (max: number) => z.int().min(2).max(max);
const token = z.string().regex(/^[0-9a-f]{64}$/);

/** A request's params schema, and the type it resolves with (only a type: `result` is never read). */
const req = <S extends z.ZodType>(params: S) => ({ returns: <R>() => ({ params, result: undefined as unknown as R }) });

/** Client to engine. Every request gets exactly one response with the same id. Comments say what each one does. */
export const requests = {
  "plugin.search": req(PluginSearch).returns<PluginSearchResult>(),
  "plugin.installed": req(z.object({ projectId: line(80).optional(), agentId: line(80).optional() })).returns<PluginInstallation[]>(),
  "plugin.install": req(PluginInstall).returns<PluginInstallation>(),
  "plugin.update": req(z.object({ installationId: key })).returns<PluginInstallation>(),
  "plugin.remove": req(z.object({ installationId: key })).returns<boolean>(),
  /** Pass refresh: false for passive checks that can reuse the engine's verification. */
  "account.status": req(z.object({ refresh: z.union([z.boolean(), z.literal("online")]).optional() })).returns<{ account: DesktopAccount | null; signIn?: DesktopSignIn; recovery?: DesktopAccountRecovery }>(),
  "account.start": req(z.object({ provider: z.enum(["google", "github", "email"]), port: z.int().min(1024).max(65535), email: z.email().max(254).optional() })).returns<DesktopSignIn>(),
  "account.finish": req(z.union([
    z.object({ flow: token, code: token }),
    z.object({ flow: token, error: z.enum(["cancelled", "use-email", "provider-error"]) }),
  ])).returns<{ account: DesktopAccount | null }>(),
  "account.cancel": req(none).returns<Ok>(),
  "account.disconnect": req(none).returns<Ok>(),
  "state.get": req(none).returns<{ agents: Agent[]; projects: Project[]; threads: Thread[]; settings: Settings; about: About; drafts: Record<string, string> }>(),
  "draft.set": req(z.object({ ...project, threadId: key.optional(), text: z.string().max(20_000) })).returns<Ok>(),
  "settings.set": req(Prefs.partial()).returns<Settings>(),
  /** The browsers agents can work in and what the built-in browser and computer tools need. */
  "builtin.status": req(none).returns<BuiltinStatus>(),
  /** On the user's click: shows the Arcex extension's folder and opens the browser's extensions page to load it. */
  "builtin.showExtension": req(z.object({ browser: BrowserKind })).returns<{ folder: string }>(),
  /** C22: pause, resume or stop a thread's goal. */
  "thread.goal": req(z.object({ ...thread, action: z.enum(["pause", "resume", "stop"]) })).returns<Thread>(),
  "usage.report": req(z.object({ days: z.int().min(1).max(90).default(14) })).returns<UsageReport>(),
  /** Versions, each running agent's memory and processor use, and the end of Arcex's log (X10). */
  "diagnostics.get": req(none).returns<Diagnostics>(),
  /** Folders inside a folder on the engine's computer (home when none is given). Hidden ones are left out. */
  "machine.folders": req(z.object({ path: z.string().trim().max(1000).optional() })).returns<FolderList>(),
  "storage.backups": req(none).returns<WorkspaceBackups>(),
  "storage.restore": req(z.object({ id: key.nullable() })).returns<WorkspaceBackups>(),
  /** What Arcex keeps on this computer, by kind (X9). */
  "storage.get": req(none).returns<StorageEntry[]>(),
  /** Removes what nothing needs from one kind. */
  "storage.clear": req(z.object({ kind: ClearableStorage })).returns<{ freed: number }>(),
  /** Adds or changes a connector (matched by id). */
  "connectors.save": req(z.object({ connector: ConnectorInput })).returns<Settings>(),
  "connectors.remove": req(z.object({ id: key })).returns<Settings>(),
  "connectors.auth": req(none).returns<ConnectorAuth[]>(),
  /** Runs Codex's own sign-in for a web connector; resolves when the browser sign-in finishes. */
  "connectors.codexSignIn": req(z.object({ id: key })).returns<Ok>(),
  "connectors.cancelSignIn": req(none).returns<Ok>(),
  /** Starts a connector to list its tools. */
  "connectors.test": req(z.object({ connector: ConnectorInput })).returns<{ tools: string[] }>(),
  /** Prompts that run on a schedule. Saving makes or updates the Windows task; removing deletes it. */
  "phone.start": req(z.object({ ...thread, host: line(150) })).returns<PhoneStatus & { code: string }>(),
  "phone.status": req(none).returns<PhoneStatus | null>(),
  "phone.revoke": req(none).returns<Ok>(),
  "schedules.list": req(none).returns<Schedule[]>(),
  "schedules.save": req(z.object({
    schedule: z.object({
      followUps: z.array(line(20_000)).max(4).optional(),
      separate: z.boolean().optional(), threadId: key.nullable().optional(), pullRequest: z.int().positive().max(999999999).nullable().optional(),
      id: key.optional(), name: line(80).optional(), projectId: key.optional(), prompt: line(20_000).optional(), provider: line(80).optional(), model: ModelRef.nullable().optional(), when: ScheduleWhen.optional(), on: z.boolean().optional() }),
  })).returns<Schedule[]>(),
  "schedules.remove": req(z.object({ id: key })).returns<Schedule[]>(),
  "schedules.retry": req(z.object({ id: key, entryId: key, confirmRepeat: z.literal(true) })).returns<Thread | null>(),
  "schedules.runNow": req(z.object({ id: key, confirmedRevision: key.optional() })).returns<Thread | null>(),
  /** H13: the page of a step's connector app. */
  "app.page": req(z.object(item)).returns<ConnectorAppPage>(),
  /** H13: a tool call made by a connector app, on that same connector. Returns the MCP result. */
  "app.callTool": req(z.object({ ...item, name: line(200), arguments: z.record(z.string(), z.unknown()).default({}) })).returns<unknown>(),
  "import.scan": req(none).returns<ImportScan>(),
  "import.servers": req(z.object({ names: z.array(line(100)).max(50) })).returns<{ added: string[] }>(),
  "import.session": req(z.object({ agent: line(20), id: line(200) })).returns<Thread>(),
  "providers.status": req(z.object({ agentId: line(80).optional() })).returns<ProviderStatus[]>(),
  /** The models an agent offers. Reading them starts the agent briefly but sends no message. */
  "agents.models": req(z.object({ ...agentId, refresh: z.boolean().default(false) })).returns<Models>(),
  /** Starts the agent's own sign-in (it may open the browser) and waits for it to finish, up to five minutes. */
  "agents.signIn": req(z.object({ ...agentId, methodId: line(80) })).returns<Ok>(),
  /** Opens a terminal window running a built-in agent's own sign-in, or its "connect a provider" command. */
  "agents.openTerminal": req(z.object({ ...agentId, purpose: z.enum(["signIn", "providers", "update"]) })).returns<Ok>(),
  /** The ACP registry of agents, read at most daily. Icons are served at `/agent-icons/<id>.svg`. */
  "agents.directory": req(z.object({ refresh: z.boolean().default(false) })).returns<DirectoryAgent[]>(),
  /** Adds an agent from the directory, downloading it first when it ships as a program. */
  "agents.addFromDirectory": req(z.object({ id: line(80) })).returns<Settings>(),
  "agents.add": req(z.object({ name: line(40), command: line(300) })).returns<Settings>(),
  /** With no name, Arcex names the account from its workspace or plan once it is signed in. */
  "agents.addAccount": req(z.object({ provider: z.enum(["claude", "codex", "gemini"]), name: z.string().trim().max(40).optional() })).returns<Settings>(),
  "agents.renameAccount": req(z.object({ ...agentId, name: line(40) })).returns<Settings>(),
  /** Spends one of the account's earned limit resets (ChatGPT). The user confirms first. */
  "agents.applyReset": req(z.object(agentId)).returns<{ outcome: ResetOutcome; usage: PlanUsage }>(),
  "agents.setAccountEnabled": req(z.object({ ...agentId, enabled: z.boolean() })).returns<Settings>(),
  "agents.remove": req(z.object(agentId)).returns<Settings>(),
  /** Plan limits agents reported since Arcex started, by agent id. */
  "agents.limits": req(none).returns<Record<string, UsageLimit>>(),
  "agents.planUsage": req(z.object({ refresh: z.boolean().default(false) })).returns<PlanUsage[]>(),
  "toolbox.list": req(none).returns<Tool[]>(),
  "project.create": req(z.union([z.object({ cwd: path, goal: z.string().trim().max(2000) }), z.object({ goal: line(2000) })])).returns<Project>(),
  "project.update": req(z.object({ ...project, name: line(60).optional(), goal: line(2000).optional() })).returns<Project>(),
  /** Forgets the project and its threads. The folder and its files are left alone. */
  "project.remove": req(z.object(project)).returns<Ok>(),
  "project.previewSuggestions": req(z.object(project)).returns<string[]>(),
  "project.setPreview": req(z.object({ ...project, url: z.url({ protocol: /^https?$/ }).max(500).nullable() })).returns<Project>(),
  /** Whether anything answers at the project's preview address (P11). */
  "project.probePreview": req(z.object(project)).returns<{ reachable: boolean }>(),
  /** Lists one folder of the project. `dir` is relative to the project folder; empty means the top. */
  "project.files": req(z.object({ ...project, dir: z.string().max(1000).default("") })).returns<FileEntry[]>(),
  /** The project's instruction files for agents. `text` is null when the file doesn't exist. */
  "project.instructions": req(z.object(project)).returns<{ name: InstructionFile; text: string | null }[]>(),
  /** Saves one; saving AGENTS.md with no CLAUDE.md also creates a CLAUDE.md that imports it, so Claude follows it. */
  "project.saveInstructions": req(z.object({ ...project, name: z.enum(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]), text: z.string().max(200_000) })).returns<{ created: string[] }>(),
  /** Code editors found on this computer, plus the system's file manager. */
  "project.editors": req(none).returns<{ id: string; name: string }[]>(),
  /** Opens the project, or one file in it, in an editor or the file manager. */
  "project.openIn": req(z.object({ ...project, editor: line(40), path: path.optional() })).returns<Ok>(),
  /** The project's own scripts and the package manager that runs them. */
  "project.scripts": req(z.object(project)).returns<{ runner: string; scripts: ProjectScript[]; commands: ProjectCommand[] }>(),
  "project.saveCommand": req(z.object({ ...project, commandId: line(80).optional(), name: line(80), command: line(4000) })).returns<ProjectCommand>(),
  "project.removeCommand": req(z.object({ ...project, commandId: line(80) })).returns<Ok>(),
  "project.publishState": req(z.object(project)).returns<PublishState>(),
  /** The current branch and the branch it grew from, with how many saved versions it has beyond that. */
  "project.branch": req(z.object(project)).returns<{ branch: string | null; base: string | null; ahead: number }>(),
  /** Pushes saved versions to the remote with the user's own Git sign-in. */
  "project.push": req(z.object(project)).returns<PublishState>(),
  /** Opens a pull request for the current branch with the GitHub CLI. */
  "project.createPr": req(z.object(project)).returns<PublishState>(),
  "project.pullRequests": req(z.object(project)).returns<PullRequestEntry[]>(),
  "project.pullRequest": req(z.object({ ...project, number: num })).returns<PullRequestDetail>(),
  "project.pullRequestDiff": req(z.object({ ...project, number: num })).returns<{ text: string; cut: boolean }>(),
  "project.issues": req(z.object(project)).returns<IssueEntry[]>(),
  "project.issue": req(z.object({ ...project, number: num })).returns<IssueDetail>(),
  /** Whether the project can be put on GitHub from here (G10). */
  "project.githubSetup": req(z.object(project)).returns<{ gh: boolean; signedIn: boolean; account: string | null; saved: boolean; remote: boolean }>(),
  /** Creates a GitHub repository for a project with no remote and pushes it, with the GitHub CLI's own sign-in. */
  "project.createRepository": req(z.object({ ...project, name: line(100), visibility: z.enum(["private", "public"]) })).returns<PublishState>(),
  /** Switches the project to a pull request's branch, returning its details for a new thread. */
  "project.checkoutPr": req(z.object({ ...project, number: num })).returns<PrCheckout>(),
  "memory.personal": req(none).returns<AgentMemory[]>(),
  "memory.savePersonal": req(z.object({ agent: line(40), text: z.string().max(200_000) })).returns<Ok>(),
  /** Notes Claude saved for itself about the project, read only. */
  "memory.notes": req(z.object(project)).returns<MemoryNote[]>(),
  /** Skills and hooks the project's agents will load, from the project and the user's home folder. */
  "project.skills": req(z.object(project)).returns<{ skills: SkillEntry[]; hooks: HookEntry[] }>(),
  /** Turns a listed skill on or off by renaming its SKILL.md. */
  "project.toggleSkill": req(z.object({ ...project, path, enabled: z.boolean() })).returns<{ skills: SkillEntry[] }>(),
  "project.toggleHook": req(z.object({ ...project, id: line(40), enabled: z.boolean() })).returns<{ hooks: HookEntry[] }>(),
  /** Runs one script with no terminal window. Running it again while it runs returns the same run. */
  "process.run": req(z.object({ ...project, script: line(80) })).returns<ProcessInfo>(),
  "process.runCommand": req(z.object({ ...project, commandId: line(80) })).returns<ProcessInfo>(),
  "process.stop": req(z.object({ processId: line(80) })).returns<Ok>(),
  "process.list": req(none).returns<ProcessInfo[]>(),
  /** The end of what the run printed, up to 200 KB. */
  "process.output": req(z.object({ processId: line(80) })).returns<{ text: string }>(),
  /** Opens the project's terminal, or returns the one already open with what it has shown so far. */
  "terminal.open": req(z.object({ ...project, cols: size(500), rows: size(200) })).returns<{ id: string; buffer: string }>(),
  "terminal.write": req(z.object({ id: line(80), data: z.string().max(64 * 1024) })).returns<Ok>(),
  "terminal.resize": req(z.object({ id: line(80), cols: size(500), rows: size(200) })).returns<Ok>(),
  "terminal.close": req(z.object({ id: line(80) })).returns<Ok>(),
  /** One project file for the side panel, at most 1 MB. `text` is missing for binary files and files too large to show. */
  "project.textPage": req(z.object({ ...project, path, offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    query: z.string().min(1).max(256).optional() })).returns<TextPage>(),
  "project.readFile": req(z.object({ ...project, path })).returns<FileRead>(),
  /** Saves a file edited by hand. With `expect`, refuses (`changed: true`) when the file no longer matches that hash. */
  "project.writeFile": req(z.object({ ...project, path, text: z.string().max(1024 * 1024), expect: z.string().max(80).optional() })).returns<{ changed?: true; hash?: string }>(),
  /** Text across the project's files, up to 300 lines. */
  "project.grep": req(z.object({ ...project, query: line(200), matchCase: z.boolean().default(false) })).returns<{ matches: { path: string; line: number; text: string }[]; truncated: boolean }>(),
  /** Finds project files and folders by a few letters of their path, best first. Empty query lists the top ones. */
  "project.search": req(z.object({ ...project, query: z.string().max(200) })).returns<FileMatch[]>(),
  "project.changes": req(z.object(project)).returns<Change[]>(),
  /** Files the current branch changed since it grew from its base, and one file's diff across the branch. */
  "project.branchChanges": req(z.object(project)).returns<Change[]>(),
  "project.branchDiff": req(z.object({ ...project, path })).returns<{ text: string }>(),
  /** Saves everything in the project folder as a version (a Git commit, kept out of sight). */
  "project.reviewVersion": req(z.object({ ...project, turn: z.object({ threadId: key, itemId: key }).optional() })).returns<VersionReview>(),
  "project.saveVersion": req(z.object({ ...project, message: z.string().trim().max(2000).default(""), selection: versionSelection.optional() })).returns<{ id: string }>(),
  /** Saved versions, newest first. */
  "project.versions": req(z.object(project)).returns<Commit[]>(),
  /** Puts the folder back the way it was in a saved version. The difference shows as unsaved changes. */
  "project.restoreVersion": req(z.object({ ...project, id: line(80) })).returns<{ files: number }>(),
  "project.diff": req(z.object({ ...project, path })).returns<{ text: string }>(),
  /** One file's diff within one turn, from that turn's result. */
  "thread.turnDiff": req(z.object({ ...item, path })).returns<{ text: string }>(),
  /** Restores one explicitly reviewed file. Redo puts an undone snapshot back. */
  "thread.undoTurn": req(z.object({
    ...item,
    confirmSnapshot: z.literal(true, { error: "Review and choose one file to restore. Changes recorded during a turn can include edits by other writers." }),
    path,
    redo: z.boolean().default(false),
  })).returns<{ undone: string[]; changedSince: string[] }>(),
  /** Preview eligible files, then rewind the conversation and restore only the paths the user selected. */
  "thread.rewind": req(z.union([
    z.object({ ...item, preview: z.literal(true), path: path.optional() }),
    z.object({ ...item, paths: z.array(path).max(1000), revision: z.string().max(80) }),
  ])).returns<Rewind>(),
  /** Stores one attached file before it is sent. `data` is base64, at most 10 MB decoded. */
  "attachment.add": req(z.object({ name: z.string().max(1000), mime: z.string().max(200), data: z.base64().max(14_000_000) })).returns<Attachment>(),
  /** `attachments` are ids from attachment.add. Text may be empty when there are attachments. */
  "thread.create": req(z.object({
    ...project, provider: line(80), model: ModelRef.nullable().default(null), choices: choices.default({}), text: message, attachments,
    /** Work in a separate copy of the project. */
    separate: z.boolean().default(false),
    /** Start as a side thread of this thread. */
    parentId: key.optional(),
  })).returns<Thread>(),
  /** Starts a side thread: from the agent's suggestion card (`itemId`), or from the user's own words (`text`). */
  "thread.side": req(z.union([z.object({ ...thread, itemId: key }), z.object({ ...thread, text: line(20_000) })])).returns<Thread>(),
  /** A new thread with this one's conversation up to `itemId` (the whole of it without one), optionally in a separate copy. */
  "thread.fork": req(z.object({ ...thread, itemId: key.optional(), separate: z.boolean().default(false) })).returns<Thread>(),
  "thread.dismissSuggestion": req(z.object(item)).returns<Ok>(),
  /** What a thread changed in its separate copy, and one file's diff there. */
  "thread.copyChanges": req(z.object(thread)).returns<Change[]>(),
  "thread.copyDiff": req(z.object({ ...thread, path })).returns<{ text: string }>(),
  /** Brings a separate copy's changes into the project folder as unsaved changes, then removes the copy. */
  "thread.bringIn": req(z.object(thread)).returns<{ files: string[]; overlaps: string[]; blocked: { path: string; reason: string }[] }>(),
  /** Removes a separate copy without bringing its changes in. */
  "thread.copyReview": req(z.object(thread)).returns<{ changed: number; token: string; commits: boolean }>(),
  "thread.moveToCopy": req(z.object({ ...thread, token: key })).returns<Ok>(),
  "thread.discardCopy": req(z.object({ ...thread, token: key })).returns<Ok>(),
  "thread.update": req(z.object({
    ...thread, title: line(80).optional(), archived: z.boolean().optional(), pinned: z.boolean().optional(),
    folders: z.array(path).max(5).optional(), model: ModelRef.nullable().optional(), choices: choices.optional(),
  })).returns<Thread>(),
  /** Explicitly send a continuation to a different agent in the same thread. */
  "thread.continue": req(z.object({ ...thread, source: line(80), target: line(80), text: message, attachments })).returns<Ok>(),
  "thread.remove": req(z.object(thread)).returns<Ok>(),
  "thread.restoreDeleted": req(z.object(thread)).returns<Thread>(),
  "thread.purge": req(z.object({ ...thread, deletedAt: z.number().int().positive() })).returns<Ok>(),
  /** Threads whose messages contain `query`, with a snippet around the first match. */
  "thread.search": req(z.object({ query: z.string().trim().max(200) })).returns<{ threadId: string; snippet: string }[]>(),
  "thread.find": req(z.object({ ...thread, query: z.string().trim().max(200) })).returns<{ matches: { itemId: string; count: number }[]; limited: boolean }>(),
  "thread.findPage": req(z.object(item)).returns<TimelinePage>(),
  "thread.timeline": req(z.object({ ...thread, before: z.int().positive().optional() })).returns<TimelinePage>(),
  /** Whole-timeline snapshot for export and existing clients. */
  "thread.items": req(z.object({ ...thread, snapshot: z.literal(true).optional() })).returns<Item[]>(),
  /** Asks a throwaway copy of the thread's conversation a question, without touching the thread or its running turn. */
  "thread.aside": req(z.object({ ...thread, text: line(4000) })).returns<{ asideId: string }>(),
  "thread.asideStop": req(z.object({ asideId: key })).returns<Ok>(),
  /** Stops background work the thread's agent started. */
  "thread.stopTask": req(z.object({ ...thread, taskId: key })).returns<Ok>(),
  "thread.prompt": req(z.object({
    ...thread, text: message, attachments, expectedProvider: line(80).optional(),
    /** While the agent works, add it to the queue instead. */
    queue: z.boolean().default(false),
    /** While the agent works, add it to the running turn when the agent can take it, else queue it. */
    steer: z.boolean().default(false),
  })).returns<{ ok: true; queued?: boolean; steered?: boolean }>(),
  "thread.unqueue": req(z.object({ ...thread, messageId: key })).returns<QueuedMessage>(),
  "thread.swapQueued": req(z.object({ ...thread, firstId: key, secondId: key })).returns<Ok>(),
  "thread.editQueued": req(z.object({ ...thread, messageId: key, expectedText: message, text: message })).returns<Ok>(),
  "thread.cancel": req(z.object(thread)).returns<Ok>(),
  "ask.answer": req(z.object({ ...item, optionId: key.nullable() })).returns<Ok>(),
  /** Answers a question card, keyed by question (and "other") id. Null skips it. */
  "question.answer": req(z.object({ ...item, answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).nullable() })).returns<Ok>(),
  /** Voice dictation runs on this computer. The speech model downloads once, when the user first asks for it. */
  "speech.status": req(none).returns<SpeechState>(),
  "speech.prepare": req(none).returns<SpeechState>(),
  "speech.start": req(none).returns<{ recordingId: string }>(),
  /** `pcm` is base64 of 16 kHz mono 16-bit little-endian samples, at most about a second per chunk. */
  "speech.chunk": req(z.object({ recordingId: key, pcm: z.base64().max(200_000) })).returns<Ok>(),
  "speech.finish": req(z.object({ recordingId: key })).returns<{ text: string }>(),
  "speech.cancel": req(z.object({ recordingId: key })).returns<Ok>(),
};

type Ok = { ok: true };
type Commit = { id: string; message: string; time: number };
type Rewind = { changedSince: string[]; restored: string[]; candidates?: string[]; diff?: string; revision?: string; text?: string; attachments?: Attachment[] };
type FileRead = { path: string; size: number; text?: string; binary?: boolean; tooLarge?: boolean; hash?: string; preview?: FilePreview };
type Models = { options: ModelOption[]; current: string | null; choices: AgentChoice[]; commands: SlashCommand[] };
type PrCheckout = { number: number; title: string; body: string; branch: string; base: string; author: string; url: string };


type Requested = typeof requests;
export type Method = keyof Requested;
/** What each request resolves with. */
export type Results = { [M in Method]: Requested[M]["result"] };
/** What a client sends and gets back. Params are the schema's input: defaults may be left out. */
export type Requests = { [M in Method]: { params: z.input<Requested[M]["params"]>; result: Results[M] } };
/** Params as the engine sees them, after the schema checked them and filled in defaults. */
export type Params<M extends Method> = z.output<Requested[M]["params"]>;
/** A checked request: switching on `method` narrows `params`. */
export type Request = { [M in Method]: { method: M; params: Params<M> } }[Method];
/** Checks a request against its method's schema. Throws the first problem in words a client can show. */
export function parseRequest(method: string, raw: unknown): Request {
  if (!Object.hasOwn(requests, method)) throw new Error("unknown request");
  const schema: z.ZodType = requests[method as Method].params;
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "invalid request");
  return { method, params: parsed.data } as Request;
}
export type DraftTarget = { projectId: string; threadId?: string };
export type DesktopAccountCallback = Params<"account.finish">;
export type RequestMessage = { [M in Method]: { id: number; method: M; params: Requests[M]["params"] } }[Method];
export type ResponseMessage = { id: number; result: unknown } | { id: number; error: string };

/** Engine to client, unprompted. */
export type EventMessage =
  | { event: "accountChanged"; account: DesktopAccount | null; problem?: string; recovery?: DesktopAccountRecovery }
  | { event: "project"; project: Project }
  | { event: "thread"; thread: Thread }
  | { event: "item"; threadId: string; item: Item; seq?: number }
  | { event: "itemRemoved"; threadId: string; itemId: string }
  | { event: "timelineReset"; threadId: string }
  /** The thread's whole timeline, after a rewind removed part of it. */
  | { event: "items"; threadId: string; items: Item[] }
  | { event: "settings"; settings: Settings; agents: Agent[] }
  | { event: "schedules"; schedules: Schedule[] }
  | { event: "gone"; kind: "project" | "thread"; id: string }
  /** An agent is using the project's browser, so the client shows the Browser tab. */
  | { event: "browse"; projectId: string }
  | { event: "speech"; speech: SpeechState }
  | { event: "process"; process: ProcessInfo }
  | { event: "terminal"; id: string; data: string }
  | { event: "terminalExit"; id: string; code: number }
  /** An agent's slash commands changed, for example when it found a project's own skills. */
  | { event: "commands"; agentId: string; commands: SlashCommand[] }
  | { event: "limit"; agentId: string; limit: UsageLimit }
  | { event: "planUsage"; usage: PlanUsage }
  /** A side question's answer so far. */
  | { event: "aside"; threadId: string; asideId: string; text: string; state: "working" | "done" | "failed" | "stopped"; error?: string };
