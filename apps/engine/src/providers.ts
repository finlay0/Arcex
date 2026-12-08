import { exec, execFile, spawn } from "node:child_process";
import type { NamedProvider, ProviderStatus, Settings } from "@arcex/contracts";
import { BUILTIN, agentList, antigravityExecutable } from "./agents.ts";
import { namedSignInStatus, scopedProviderEnv } from "./providerAccounts.ts";
import { vendorCli } from "./vendorCli.ts";
import { isRecord } from "./steps.ts";

/**
 * For agents with no sign-in check of their own: whether a session opens. Null when it could not tell. Opening a
 * session sends no message, so it spends nothing.
 */
export type Probe = (agentId: string) => Promise<{ signedIn: boolean | null; methods: { id: string; name: string }[] }>;

// Fixed commands only. They ask each maker's own tool whether it is installed and signed in.
// Arcex never reads the credentials themselves.
const CHECKS: Record<string, { version: string | (() => string); auth?: string; signedIn?(output: string, ok: boolean): boolean | null }> = {
  claude: {
    version: "claude --version",
    auth: "claude auth status",
    signedIn: (output) => (/"loggedIn":\s*true/.test(output) ? true : /"loggedIn":\s*false/.test(output) ? false : null),
  },
  codex: {
    version: "codex --version",
    auth: "codex login status",
    signedIn: (output, ok) => (/not logged in/i.test(output) ? false : ok && /logged in/i.test(output) ? true : null),
  },
  opencode: { version: "opencode --version" },
  gemini: { version: "gemini --version" },
  antigravity: { version: antigravityExecutable },
  // OpenCode and Gemini have no status command: the probe asks the agent itself.
};

// The newest published version of each maker's tool, read from the public npm registry at most every six hours.
// Nothing about the user is sent: it is a plain request for the package's latest version.
const releases = new Map<string, { at: number; version: Promise<string | null> }>();
function latestRelease(pkg: string): Promise<string | null> {
  const cached = releases.get(pkg);
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.version;
  const version = fetch(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}/latest`, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } })
    .then((response): Promise<unknown> | null => (response.ok ? response.json() : null))
    .then((body) => (isRecord(body) && typeof body.version === "string" && /^\d+\.\d+\.\d+$/.test(body.version) ? body.version : null))
    .catch(() => null);
  releases.set(pkg, { at: Date.now(), version });
  return version;
}

/** Whether version `a` is older than `b`, both plain x.y.z. */
function older(a: string, b: string): boolean {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) < (right[index] ?? 0);
  return false;
}

function run(command: string | (() => string)): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const options = { timeout: 10_000, windowsHide: true };
    const done = (error: Error | null, stdout: string, stderr: string) =>
      resolve({ ok: !error, output: `${stdout}${stderr}`.slice(0, 4000) });
    if (typeof command === "function") execFile(command(), ["--version"], options, done);
    else exec(command, options, done);
  });
}

export async function providerStatus(settings: Settings, dataDir: string, probe?: Probe, agentId?: string): Promise<ProviderStatus[]> {
  return Promise.all(
    agentList(settings).filter((agent) => !agentId || agent.id === agentId).map(async (agent): Promise<ProviderStatus> => {
      if (agent.disabled) return { id: agent.id, name: agent.name, installed: false, signedIn: null, version: null, signInCommand: "" };
      if (agent.providerFamily) {
        const executable = await vendorCli(agent.providerFamily);
        let signedIn: boolean | null = null;
        let signInMethods: ProviderStatus["signInMethods"];
        if (executable && agent.providerFamily === "gemini") {
          const result = await probe?.(agent.id);
          signedIn = result?.signedIn ?? null;
          signInMethods = result?.methods;
        } else if (executable) {
          try {
            signedIn = await namedSignInStatus(agent.providerFamily, executable, dataDir, scopedProviderEnv(agent.id, settings, dataDir));
          } catch {
            // A broken account directory should not prevent other agents from reporting their status.
          }
        }
        return { id: agent.id, name: agent.name, installed: !!executable, signedIn, signInMethods, version: null, signInCommand: BUILTIN[agent.providerFamily]?.signIn ?? "" };
      }
      const check = CHECKS[agent.id];
      const signInCommand = BUILTIN[agent.id]?.signIn ?? "";
      // Agents the user added are started with their own command. Arcex cannot tell more until one runs.
      if (!check) {
        const asked = probe ? await probe(agent.id) : null;
        return { id: agent.id, name: agent.name, installed: true, signedIn: asked?.signedIn ?? null, version: null, signInCommand, signInMethods: asked?.methods ?? [] };
      }
      const version = await run(check.version);
      if (!version.ok) return { id: agent.id, name: agent.name, installed: false, signedIn: null, version: null, signInCommand };
      const release = BUILTIN[agent.id]?.release;
      const [auth, latest] = await Promise.all([check.auth ? run(check.auth) : null, release ? latestRelease(release.npm) : null]);
      const asked = !check.auth && probe ? await probe(agent.id) : null;
      const current = version.output.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
      const providersCommand = BUILTIN[agent.id]?.providers;
      return {
        id: agent.id,
        name: agent.name,
        installed: true,
        signedIn: auth && check.signedIn ? check.signedIn(auth.output, auth.ok) : asked?.signedIn ?? null,
        signInMethods: asked?.methods ?? [],
        version: current,
        signInCommand,
        ...(providersCommand ? { providersCommand } : {}),
        ...(release && current && latest && older(current, latest) ? { update: { latest, command: release.update } } : {}),
      };
    }),
  );
}

/** Opens an account's own vendor CLI with the same environment used for its model sessions. */
export async function openAccountTerminal(agentId: string, provider: NamedProvider, settings: Settings, dataDir: string): Promise<void> {
  const executable = await vendorCli(provider);
  if (!executable) throw new Error("Install the provider CLI first.");
  const env = scopedProviderEnv(agentId, settings, dataDir);
  const args = provider === "claude" ? ["auth", "login", "--claudeai"] : provider === "gemini" ? [] : ["login"];
  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/d", "/c", `start "Arcex sign-in" /d "." cmd.exe /d /v:off /k ""%ARCEX_ACCOUNT_CLI%" ${args.join(" ")}"`], {
      detached: true, stdio: "ignore", windowsVerbatimArguments: true, windowsHide: true, cwd: dataDir, env: { ...env, ARCEX_ACCOUNT_CLI: executable },
    });
    await spawned(child);
  } else if (process.platform === "darwin") {
    // Terminal can source a login shell profile with different auth variables than the engine inherited.
    const profileVariables = provider === "claude" ? ["CLAUDE_CONFIG_DIR", "ANTHROPIC_CONFIG_DIR"] : provider === "gemini" ? ["GEMINI_CLI_HOME", "GEMINI_FORCE_FILE_STORAGE"] : ["CODEX_HOME", "CODEX_SQLITE_HOME"];
    const shellVariables = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "TERM", "SSL_CERT_FILE", ...profileVariables];
    const setup = shellVariables.filter((key) => env[key] !== undefined).map((key) => `${key}=${env[key]}`);
    const child = spawn("osascript", ["-e", `on run argv
set invocation to "cd " & quoted form of item 1 of argv & " && exec /usr/bin/env -i"
repeat with token in items 2 thru -1 of argv
  set invocation to invocation & " " & quoted form of (contents of token)
end repeat
tell application "Terminal"
  do script invocation
  activate
end tell
end run`, "--", dataDir, ...setup, executable, ...args], { detached: true, stdio: "ignore", cwd: dataDir });
    await spawned(child);
  } else {
    await spawned(spawn("x-terminal-emulator", ["-e", executable, ...args], { detached: true, stdio: "ignore", cwd: dataDir, env }));
  }
}

function spawned(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Opens a terminal window running one of Arcex's own fixed sign-in commands, for sign-ins that only work in a terminal
 * (OpenCode's provider picker, Claude's and Codex's logins). The user finishes there; the maker's tool keeps the result.
 */
export function openTerminal(command: string): void {
  if (!/^[\w .@/-]{1,80}$/.test(command)) throw new Error("that command can't be opened");
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/d", "/c", `start "Arcex sign-in" cmd.exe /k ${command}`], { detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
  } else if (process.platform === "darwin") {
    spawn("osascript", ["-e", `tell application "Terminal" to do script "${command}"`, "-e", 'tell application "Terminal" to activate'], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("x-terminal-emulator", ["-e", command], { detached: true, stdio: "ignore" }).unref();
  }
}
