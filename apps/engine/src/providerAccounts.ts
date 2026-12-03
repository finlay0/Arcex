import { mkdirSync, realpathSync } from "node:fs";
import { exec, execFile } from "node:child_process";
import path from "node:path";
import type { NamedProvider, ProviderAccount, Settings } from "@arcex/contracts";

export function providerAccount(agentId: string, settings: Settings): ProviderAccount | undefined {
  return settings.providerAccounts?.find((account) => account.id === agentId);
}

export function providerFamily(agentId: string, settings: Settings): string {
  return providerAccount(agentId, settings)?.provider ?? agentId;
}

export const isNamedProvider = (value: unknown): value is NamedProvider => value === "claude" || value === "codex" || value === "gemini";

// These are child process settings. The vendor's CLI owns any credentials it writes there.
const accountOverlays: Record<NamedProvider, (home: string) => Record<string, string>> = {
  claude: (home) => ({ CLAUDE_CONFIG_DIR: home, ANTHROPIC_CONFIG_DIR: path.join(home, "anthropic") }),
  codex: (home) => ({ CODEX_HOME: home, CODEX_SQLITE_HOME: home }),
  // Gemini CLI keeps its Google sign-in under GEMINI_CLI_HOME; file storage keeps each account's apart from the
  // system keychain, which holds only one.
  gemini: (home) => ({ GEMINI_CLI_HOME: home, GEMINI_FORCE_FILE_STORAGE: "true" }),
};

const authEnvironment: Record<NamedProvider, RegExp> = {
  claude: /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_(OAUTH|SESSION_ACCESS_TOKEN|API_KEY_FILE_DESCRIPTOR|WEBSOCKET_AUTH|EXTRA_BODY|EXECUTABLE)|CLAUDE_CONFIG_DIR$|CLAUDECODE$|CLAUDE_CODE_REMOTE$)/i,
  codex: /^(OPENAI_|CODEX_(?:API_KEY|ACCESS_TOKEN|AUTH|HOME|SQLITE_HOME|CONFIG|INTERNAL_|MODEL_PROVIDER|CHATGPT|TEAM|WORKSPACE|PROFILE|PATH)|DEFAULT_AUTH_REQUEST$|MODEL_PROVIDER$|AZURE_OPENAI_)/i,
  gemini: /^(GEMINI_(?:API_KEY|CLI_HOME|FORCE_FILE_STORAGE|DEFAULT_AUTH_TYPE)|GOOGLE_(?:API_KEY|APPLICATION_CREDENTIALS|CLOUD_PROJECT|CLOUD_LOCATION|GENAI_USE_VERTEXAI|GENAI_USE_GCA))$/i,
};

export function scopedProviderEnv(agentId: string, settings: Settings, dataDir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const account = providerAccount(agentId, settings);
  if (!account) return env;
  if (!isNamedProvider(account.provider) || !/^account-[a-f\d-]{36}$/.test(account.id)) throw new Error("invalid provider account");
  if (!path.isAbsolute(dataDir)) throw new Error("the provider account has no local data directory");
  const root = path.join(realpathSync(dataDir), "provider-accounts");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (realpathSync(root) !== root) throw new Error("the provider accounts folder points outside its original location");
  const home = path.join(root, account.id);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (realpathSync(home) !== home) throw new Error("the provider account folder points outside its original location");
  const isolated = Object.fromEntries(Object.keys(env).filter((key) => !authEnvironment[account.provider].test(key)).map((key) => [key, env[key]]));
  return { ...isolated, ...accountOverlays[account.provider](home) };
}

/** Parse only vendor-reported sign-in status. No credential file is inspected by Arcex. */
export function namedSignInStatus(provider: NamedProvider, executable: string, cwd: string, env: NodeJS.ProcessEnv): Promise<boolean | null> {
  return new Promise((resolve) => {
    const options = { cwd, env, timeout: 5000, windowsHide: true, maxBuffer: 256 * 1024 };
    // Gemini CLI has no sign-in status command; its ACP session says whether it needs a sign-in.
    if (provider === "gemini") return resolve(null);
    const done = (error: (Error & { code?: string | number; killed?: boolean }) | null, stdout: string, stderr: string) => {
      if (error?.killed || typeof error?.code === "string") return resolve(null);
      if (provider === "codex") {
        const output = stdout + stderr;
        return resolve(!error && /logged in using chatgpt/i.test(output) ? true : /logged in|not logged in/i.test(output) ? false : null);
      }
      try {
        const status = JSON.parse(stdout) as { loggedIn?: unknown; authMethod?: unknown; configDirectory?: unknown };
        if (typeof status.configDirectory !== "string" || path.relative(status.configDirectory, env.CLAUDE_CONFIG_DIR!) !== "") return resolve(null);
        resolve(status.loggedIn === true ? status.authMethod === "claude.ai" : status.loggedIn === false ? false : null);
      } catch {
        resolve(null);
      }
    };
    if (process.platform === "win32" && /\.cmd$/i.test(executable)) {
      exec('"%ARCEX_ACCOUNT_CLI%" login status', { ...options, env: { ...env, ARCEX_ACCOUNT_CLI: executable } }, done);
    } else {
      execFile(executable, provider === "claude" ? ["auth", "status"] : ["login", "status"], options, done);
    }
  });
}
