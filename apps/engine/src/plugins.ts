import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import type { Connector, PluginEntry, PluginInstallation, PluginInstallInput, PluginSearchInput, PluginSkillTarget, Project, Settings } from "@arcex/contracts";
import type { Db } from "./db.ts";
import { createPluginCatalog, type CatalogPlugin } from "./pluginCatalog.ts";
import { createNativePlugins } from "./pluginNative.ts";
import { loadPluginSkill } from "./pluginSkillSource.ts";
import { deleteSkill, placeSkill, readSkill, recoverSkill, skillFolder, skillHash, SKILL_PLACES, statIfPresent, type SkillVersion } from "./pluginSkills.ts";

export type ManagedPlugin = {
  id: string;
  plugin: CatalogPlugin;
  agentId?: string;
  projectId?: string;
  projectRoot?: string;
  skills?: SkillVersion[];
  connector?: { name: string; endpoint: ConnectorEndpoint; previous?: ConnectorEndpoint };
};

type ConnectorEndpoint = { kind: "web"; url: string } | { kind: "command"; command: string };
type LookupAddresses = (hostname: string) => Promise<{ address: string; family: number }[]>;
const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9_-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const NPM_VERSION = /^\d+\.\d+\.\d+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?(?:\+[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/i;
const PYPI_PACKAGE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const PYPI_VERSION = /^\d+(?:\.\d+){0,5}(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/i;

export function registryPackageCommand(type: string, name: string, version: string) {
  if (version.length <= 80 && type === "npm" && NPM_PACKAGE.test(name) && NPM_VERSION.test(version)) return `npx --yes ${name}@${version}`;
  if (version.length <= 80 && type === "pypi" && PYPI_PACKAGE.test(name) && PYPI_VERSION.test(version)) return `uvx ${name}==${version}`;
  throw new Error("This registry package needs a supported package name and a fixed version.");
}

function sameEndpoint(connector: Connector, endpoint: ConnectorEndpoint | undefined) {
  return endpoint?.kind === "web" ? connector.kind === "web" && connector.url === endpoint.url
    : endpoint?.kind === "command" && connector.kind === "command" && connector.command === endpoint.command;
}

type Options = {
  dataDir: string;
  db: Pick<Db, "managedPlugins" | "saveManagedPlugin" | "removeManagedPlugin">;
  settings(): Settings;
  projectOf(id: string): Project;
  withProject<T>(project: Project, action: () => Promise<T>): Promise<T>;
  saveConnector(connector: Connector): void;
  removeConnector(id: string): void;
  catalog?: ReturnType<typeof createPluginCatalog>;
  native?: ReturnType<typeof createNativePlugins>;
  download?: typeof loadPluginSkill;
  lookupAddresses?: LookupAddresses;
};

const SOURCES = new Set(["codex", "claude", "skills", "mcp"]);
const KINDS = new Set(["bundle", "skill", "mcp"]);
// Node maps IPv4 addresses into the IPv6 address space for a mixed-family BlockList.
const PRIVATE_V4 = new BlockList();
const PRIVATE_V6 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) PRIVATE_V4.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) PRIVATE_V6.addSubnet(address, prefix, "ipv6");

async function publicEndpoint(raw: string | undefined, lookupAddresses: LookupAddresses) {
  if (!raw || raw.length > 2_048 || /[{}\\\s]/.test(raw)) throw new Error("This MCP server needs a public HTTPS endpoint.");
  const url = new URL(raw);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search ||
      !host.includes(".") || isIP(host) || /\.(?:local|internal|localhost|test|invalid|onion)$/.test(host)) {
    throw new Error("This MCP server needs a public HTTPS endpoint without credentials or configuration values.");
  }
  const addresses = await lookupAddresses(host).catch(() => []);
  if (!addresses.length || addresses.some(({ address, family }) => family === 6
    ? PRIVATE_V6.check(address, "ipv6") : PRIVATE_V4.check(address, "ipv4"))) {
    throw new Error("This MCP server’s address does not resolve to a public endpoint.");
  }
  return url.href;
}

function bounded(value: unknown, label: string, limit: number) {
  if (typeof value !== "string" || !value || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
}

function projectTargets(value: unknown): PluginSkillTarget[] {
  if (!Array.isArray(value) || !value.length || value.length > Object.keys(SKILL_PLACES).length ||
      value.some((target) => typeof target !== "string" || !Object.hasOwn(SKILL_PLACES, target))) {
    throw new Error("Choose one or more agents for the project skill.");
  }
  return [...new Set<PluginSkillTarget>(value)];
}

function view(record: ManagedPlugin, status: PluginInstallation["status"], detail?: string): PluginInstallation {
  const { plugin, projectId, agentId, skills, id } = record;
  const entry: PluginEntry = {
    id: plugin.id, source: plugin.source, name: plugin.name, description: plugin.description, publisher: plugin.publisher,
    url: plugin.url, installable: plugin.installable, unavailableReason: plugin.unavailableReason, compatibility: plugin.compatibility,
  };
  return { id, entry, projectId, agentId, targets: skills?.map((version) => version.target), status, detail };
}

export function createPlugins(options: Options) {
  const native = options.native ?? createNativePlugins(options.dataDir, options.settings);
  const catalog = options.catalog ?? createPluginCatalog({ listNative: native.listAvailable });
  const download = options.download ?? loadPluginSkill;
  const lookupAddresses = options.lookupAddresses ?? ((host: string) => lookup(host, { all: true }));
  const db = options.db;
  // Serialize writes: a concurrent install cannot adopt a vendor plugin or a skill directory another request just wrote.
  let queue = Promise.resolve();
  function mutate<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action);
    queue = result.then(() => {}, () => {});
    return result;
  }
  const get = (id: string) => db.managedPlugins().find((entry) => entry.id === bounded(id, "installation ID", 80));
  const connectors = () => options.settings().connectors;

  function assertConnector(record: ManagedPlugin, current: Connector) {
    if (!record.connector || current.name !== record.connector.name || current.scope !== (record.projectId ?? "all") ||
        (!sameEndpoint(current, record.connector.endpoint) && !sameEndpoint(current, record.connector.previous))) {
      throw new Error("This managed connector was changed in Settings. Review the existing connector there.");
    }
  }

  async function placedRoot(record: ManagedPlugin, project: Project) {
    const cwd = await realpath(project.cwd);
    if (record.projectRoot && path.relative(record.projectRoot, cwd) !== "") throw new Error("The skill was installed into a different project folder.");
    return cwd;
  }

  async function writeSkills(record: ManagedPlugin, project: Project, targets: PluginSkillTarget[]) {
    const plugin = record.plugin;
    if (plugin.source !== "skills") throw new Error("This plugin is not a project skill.");
    return options.withProject(project, async () => {
      record.projectRoot = await placedRoot(record, project);
      const files = await download(plugin.repository, plugin.slug);
      const hash = skillHash(files);
      const versions = record.skills ??= [];
      const apply = [];
      for (const target of targets) {
        const { slug } = plugin;
        const folder = await skillFolder(record.projectRoot, target, slug, true);
        const old = versions.find((version) => version.target === target);
        if (old) await recoverSkill(folder, record.id, old);
        if (!old && await statIfPresent(folder)) throw new Error(`A skill folder named ${slug} already exists for this agent.`);
        const current = await readSkill(folder);
        if (current && current.hash !== old?.hash && current.hash !== old?.prior) throw new Error("The installed skill was edited locally. Save those changes before updating.");
        apply.push({ folder, target, current });
      }
      for (const { folder, target, current } of apply) {
        const version = { target, hash, prior: current?.hash };
        const at = versions.findIndex((previous) => previous.target === target);
        if (at >= 0) versions[at] = version;
        else versions.push(version);
        db.saveManagedPlugin(record);
        if (current?.hash !== hash) await placeSkill(folder, record.id, files, current);
        delete version.prior;
        db.saveManagedPlugin(record);
      }
    });
  }

  async function writeConnector(record: ManagedPlugin) {
    const plugin = record.plugin;
    if (plugin.source !== "mcp" || !plugin.transport) throw new Error("This MCP server needs compatible registry configuration.");
    const endpoint: ConnectorEndpoint = plugin.transport === "http"
      ? { kind: "web", url: await publicEndpoint(plugin.remoteUrl, lookupAddresses) }
      : { kind: "command", command: registryPackageCommand(plugin.packageType, plugin.packageName, plugin.packageVersion) };
    if (record.projectId) options.projectOf(record.projectId);
    const scope = record.projectId ?? "all";
    const current = connectors().find((connector) => connector.id === record.id);
    if (current) assertConnector(record, current);
    if (connectors().some((connector) => connector.id !== record.id && sameEndpoint(connector, endpoint) && (connector.scope === scope || connector.scope === "all" || scope === "all"))) {
      throw new Error("That connector is already configured in Settings › Connectors.");
    }
    const slug = plugin.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const name = record.connector?.name ?? `mcp-${slug.slice(0, 22)}-${createHash("sha256").update(plugin.id).digest("hex").slice(0, 8)}`;
    const previous = current?.kind === "web" && current.url ? { kind: "web" as const, url: current.url }
      : current?.kind === "command" && current.command ? { kind: "command" as const, command: current.command } : undefined;
    if (current && current.kind !== endpoint.kind && ((current.env?.length ?? 0) > 0 || (current.headers?.length ?? 0) > 0)) {
      throw new Error("The updated server uses a different transport. Review your custom configuration in Settings › Connectors.");
    }
    record.connector = { name, endpoint, previous };
    db.saveManagedPlugin(record);
    options.saveConnector({
      id: record.id, name, scope, on: current?.on ?? true, ...endpoint,
      ...(endpoint.kind === "web" ? { headers: current?.headers ?? [] } : { env: current?.env ?? [] }),
    });
    delete record.connector.previous;
    db.saveManagedPlugin(record);
  }

  async function inspect(record: ManagedPlugin, lists: Map<string, ReturnType<typeof native.installed>>) {
    const { plugin, agentId, projectId } = record;
    try {
      if (plugin.source === "codex" || plugin.source === "claude") {
        if (!agentId) return view(record, "unknown", "No provider account was recorded.");
        let list = lists.get(agentId);
        if (!list) lists.set(agentId, list = native.installed(plugin.source, agentId));
        const status = (await list).get(plugin.nativeId) ?? "missing";
        return view(record, status, status === "installed" ? "Start a new session to use this plugin. Bundled apps, hooks, and sign-in depend on the provider." : undefined);
      }
      if (plugin.source === "mcp") {
        const current = connectors().find((connector) => connector.id === record.id);
        if (!current) return view(record, "missing");
        assertConnector(record, current);
        return view(record, current.on ? "installed" : "disabled");
      }
      if (plugin.source !== "skills" || !projectId || !record.skills?.length) return view(record, "missing");
      const root = await placedRoot(record, options.projectOf(projectId));
      let disabled = false;
      for (const version of record.skills) {
        const folder = await skillFolder(root, version.target, plugin.slug);
        const installed = await readSkill(folder);
        if (!installed) return view(record, "missing", "One or more skill folders are missing.");
        if (installed.hash !== version.hash && installed.hash !== version.prior) return view(record, "unknown", "The project skill has been edited.");
        disabled ||= installed.disabled;
      }
      return view(record, disabled ? "disabled" : "installed", disabled ? "One or more installed skill copies are disabled." : undefined);
    } catch {
      return view(record, "unknown", "Arcex could not verify this installation.");
    }
  }

  function resolve(id: string, agentId?: string) {
    return catalog.resolve(bounded(id, "plugin ID", 320), agentId).then((plugin) => {
      if (!plugin) throw new Error("That plugin is no longer listed. Refresh the directory and try again.");
      if (!plugin.installable) throw new Error(plugin.unavailableReason ?? "This plugin requires setup through its publisher.");
      return plugin;
    });
  }

  return {
    search(input: PluginSearchInput) {
      if (input.source !== undefined && !SOURCES.has(input.source)) throw new Error("Invalid plugin source.");
      if (input.kind !== undefined && !KINDS.has(input.kind)) throw new Error("Invalid plugin type.");
      const query = input.query === "" || input.query === undefined ? undefined : bounded(input.query, "search", 160).trim();
      const cursor = input.cursor === undefined ? undefined : bounded(input.cursor, "cursor", 2400);
      const agentId = input.agentId === undefined ? undefined : bounded(input.agentId, "agent", 80);
      const limit = input.limit === undefined ? undefined : Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 60 ? input.limit : undefined;
      return catalog.search({ source: input.source, kind: input.kind, query, cursor, limit, agentId });
    },
    async installed(input: { projectId?: string; agentId?: string }) {
      if (input.projectId !== undefined) options.projectOf(bounded(input.projectId, "project ID", 80));
      if (input.agentId !== undefined) bounded(input.agentId, "agent ID", 80);
      await queue;
      const records = db.managedPlugins().filter((record) =>
        (!input.projectId || !record.projectId || record.projectId === input.projectId) &&
        (!input.agentId || !record.agentId || record.agentId === input.agentId));
      const lists = new Map<string, ReturnType<typeof native.installed>>();
      return Promise.all(records.map((record) => inspect(record, lists)));
    },
    install(input: PluginInstallInput) {
      return mutate(async () => {
        const project = input.projectId === undefined ? undefined : options.projectOf(bounded(input.projectId, "project ID", 80));
        const agentInput = input.agentId === undefined ? undefined : bounded(input.agentId, "agent ID", 80);
        const plugin = await resolve(input.pluginId, agentInput);
        const isNative = plugin.source === "codex" || plugin.source === "claude";
        const agentId = isNative ? native.account(plugin.source as "codex" | "claude", agentInput).id : undefined;
        if ((isNative && project) || (!isNative && agentInput) || (plugin.source !== "skills" && input.targets !== undefined)) throw new Error("Invalid installation location for this plugin.");
        const old = db.managedPlugins().find((record) => record.plugin.id === plugin.id && record.projectId === project?.id && record.agentId === agentId);
        const record: ManagedPlugin = old ?? { id: randomUUID(), plugin, agentId, projectId: project?.id };
        if (!old && db.managedPlugins().length >= 100) throw new Error("Arcex manages at most 100 plugin installations.");
        if (plugin.source === "skills") {
          if (!project) throw new Error("Choose a project for this skill.");
          await writeSkills(record, project, projectTargets(input.targets));
        } else if (plugin.source === "mcp") {
          record.plugin = plugin;
          await writeConnector(record);
        } else if (agentId) {
          const existing = (await native.installed(plugin.source, agentId)).get(plugin.nativeId);
          if (existing && !old) throw new Error("This plugin was already installed by the provider. Manage it in the provider’s own plugin settings.");
          if (!existing) {
            db.saveManagedPlugin(record);
            await native.change(plugin, agentId, "install");
          }
        }
        return inspect(record, new Map());
      });
    },
    update(id: string) {
      return mutate(async () => {
        const record = get(id);
        if (!record) throw new Error("Plugin installation not found.");
        const { plugin, agentId, projectId } = record;
        if (plugin.source === "skills") {
          if (!projectId || !record.skills?.length) throw new Error("No managed targets were recorded for this skill.");
          await writeSkills(record, options.projectOf(projectId), record.skills.map(({ target }) => target));
        } else if (plugin.source === "mcp") {
          const updated = await resolve(plugin.id);
          record.plugin = updated;
          await writeConnector(record);
        } else if (agentId) {
          const existing = (await native.installed(plugin.source, agentId)).get(plugin.nativeId);
          await native.change(plugin, agentId, existing ? "update" : "install");
        }
        return inspect(record, new Map());
      });
    },
    remove(id: string) {
      return mutate(async () => {
        const record = get(id);
        if (!record) return false;
        const { plugin, agentId, projectId } = record;
        if (plugin.source === "skills" && projectId) {
          const project = options.projectOf(projectId);
          await options.withProject(project, async () => {
            const root = await placedRoot(record, project);
            const removable = [];
            for (const version of record.skills ?? []) {
              const folder = await skillFolder(root, version.target, plugin.slug);
              await recoverSkill(folder, record.id, version);
              const current = await readSkill(folder);
              if (current && current.hash !== version.hash && current.hash !== version.prior) throw new Error("The installed skill was edited locally. Remove the folder manually to keep control of those changes.");
              removable.push({ folder, version });
            }
            for (const { folder, version } of removable) await deleteSkill(folder, record.id, version);
          });
        } else if (plugin.source === "mcp") {
          const current = connectors().find((connector) => connector.id === record.id);
          if (current) {
            assertConnector(record, current);
            options.removeConnector(record.id);
          }
        } else if (agentId && (plugin.source === "codex" || plugin.source === "claude")) {
          if ((await native.installed(plugin.source, agentId)).has(plugin.nativeId)) {
            await native.change(plugin, agentId, "remove");
            if ((await native.installed(plugin.source, agentId)).has(plugin.nativeId)) throw new Error("The provider still reports this plugin installed.");
          }
        }
        db.removeManagedPlugin(id);
        return true;
      });
    },
  };
}
