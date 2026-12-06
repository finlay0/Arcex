import { exec, execFile } from "node:child_process";
import type { Settings } from "@arcex/contracts";
import { providerFamily, scopedProviderEnv } from "./providerAccounts.ts";
import { vendorCli } from "./vendorCli.ts";
import type { CatalogPlugin } from "./pluginCatalog.ts";

type Vendor = "codex" | "claude";
type NativePlugin = Extract<CatalogPlugin, { source: Vendor }>;
type PluginState = "installed" | "disabled" | "missing";

const TOKEN = /^[a-z\d][a-z\d._-]{0,79}$/i;
const REPO = /^[a-z\d][a-z\d._-]{0,99}\/[a-z\d][a-z\d._-]{0,99}$/i;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

export function installedNative(provider: Vendor, value: unknown): Map<string, PluginState> {
  const rows = provider === "claude" && Array.isArray(value) ? value : object(value)?.installed;
  if (!Array.isArray(rows)) throw new Error("The provider CLI returned an unfamiliar plugin list.");
  const found = new Map<string, PluginState>();
  for (const item of rows) {
    const row = object(item);
    const id = provider === "claude" ? row?.id : row?.pluginId;
    if (typeof id !== "string" || (provider === "claude" && row?.scope !== "user")) continue;
    found.set(id, row?.enabled === false ? "disabled" : "installed");
  }
  return found;
}

export function createNativePlugins(dataDir: string, settings: () => Settings) {
  function account(provider: Vendor, selected: string | undefined, allowDisabled = false) {
    const id = selected ?? provider;
    const current = settings();
    if (providerFamily(id, current) !== provider) throw new Error(`Choose a ${provider === "codex" ? "Codex" : "Claude"} account for this plugin.`);
    if (!allowDisabled && current.providerAccounts?.some((entry) => entry.id === id && entry.disabled)) {
      throw new Error("Enable this agent in Settings before installing or updating plugins.");
    }
    return { id, current };
  }

  async function run(provider: Vendor, selected: string | undefined, args: string[], allowDisabled = false, timeout = 30_000): Promise<unknown> {
    const { id, current } = account(provider, selected, allowDisabled);
    const executable = await vendorCli(provider);
    const label = provider === "codex" ? "Codex" : "Claude Code";
    if (!executable) throw new Error(`Install ${label} from Settings, then try again.`);
    // All args passed to a Windows npm shim are fixed switches, validated selectors or GitHub owner/repo names.
    if (args.some((arg) => !/^[a-z\d@._/-]+$/i.test(arg))) throw new Error("Invalid provider plugin arguments.");
    const env = { ...scopedProviderEnv(id, current, dataDir) };
    const gitConfigCount = Number(env.GIT_CONFIG_COUNT ?? 0);
    if (process.platform === "win32" && Number.isInteger(gitConfigCount) && gitConfigCount >= 0 && gitConfigCount < 100) {
      env.GIT_CONFIG_COUNT = String(gitConfigCount + 1);
      env[`GIT_CONFIG_KEY_${gitConfigCount}`] = "core.longpaths";
      env[`GIT_CONFIG_VALUE_${gitConfigCount}`] = "true";
    }
    const options = { cwd: dataDir, env, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
    return new Promise((resolve, reject) => {
      const done = (err: Error | null, stdout: string) => {
        if (err) {
          reject(new Error(`${label} could not ${args[1]} this plugin. Check the marketplace and CLI version in the provider, then try again.`));
          return;
        }
        if (!args.includes("--json")) {
          resolve(undefined);
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`${label} returned an unfamiliar plugin response.`));
        }
      };
      const child = process.platform === "win32" && /\.cmd$/i.test(executable)
        ? exec(`"%ARCEX_PLUGIN_CLI%" ${args.join(" ")}`, { ...options, env: { ...env, ARCEX_PLUGIN_CLI: executable } }, done)
        : execFile(executable, args, options, done);
      // No install-time command approvals or authentication prompts are accepted from the CLI.
      child.stdin?.end();
    });
  }

  return {
    account,
    listAvailable: (provider: Vendor, selected?: string) => {
      const sameFamily = selected && providerFamily(selected, settings()) === provider;
      return run(provider, sameFamily ? selected : undefined, ["plugin", "list", "--available", "--json"], true);
    },
    async installed(provider: Vendor, selected: string) {
      return installedNative(provider, await run(provider, selected, ["plugin", "list", "--json"], true));
    },
    async change(plugin: NativePlugin, selected: string, action: "install" | "update" | "remove") {
      const provider = plugin.source;
      const parts = plugin.nativeId.split("@");
      if (parts.length !== 2 || !parts.every((part) => TOKEN.test(part)) || parts[1] !== plugin.marketplace || parts[1] === "builtin" || parts[1] === "skills-dir" ||
          (plugin.marketplaceAdd !== undefined && !REPO.test(plugin.marketplaceAdd))) {
        throw new Error("The provider marketplace gave this plugin an invalid selector.");
      }
      const id = plugin.nativeId;
      if (action === "remove") {
        const args = provider === "codex" ? ["plugin", "remove", id, "--json"] : ["plugin", "uninstall", id, "--scope", "user", "--json"];
        await run(provider, selected, args, true, 120_000);
        return;
      }
      if (provider === "claude" && action === "update") {
        await run(provider, selected, ["plugin", "update", id, "--scope", "user", "--json"], false, 120_000);
        return;
      }
      if (plugin.marketplaceAdd && action === "install") {
        const args = provider === "codex"
          ? ["plugin", "marketplace", "add", plugin.marketplaceAdd, "--json"]
          : ["plugin", "marketplace", "add", plugin.marketplaceAdd, "--scope", "user"];
        await run(provider, selected, args, false, 120_000);
      }
      if (provider === "codex" && action === "update") {
        const rows = object(await run(provider, selected, ["plugin", "list", "--json"]))?.installed;
        const current = Array.isArray(rows) ? rows.map(object).find((row) => row?.pluginId === id) : undefined;
        const origin = object(current?.marketplaceSource)?.sourceType;
        if (plugin.marketplaceAdd || origin === "git" || origin === "github") {
          await run(provider, selected, ["plugin", "marketplace", "upgrade", plugin.marketplace, "--json"], false, 120_000);
        }
      }
      const args = provider === "codex" ? ["plugin", "add", id, "--json"] : ["plugin", "install", id, "--scope", "user", "--json"];
      await run(provider, selected, args, false, 120_000);
    },
  };
}
