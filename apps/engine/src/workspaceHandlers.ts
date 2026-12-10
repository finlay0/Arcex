// Workspace-wide settings and stores: settings, plugins, connectors, built-in tools, storage, voice input and folders.
import { readdirSync, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { About, Project, Settings } from "@arcex/contracts";
import { builtinStatus, showExtension } from "./builtinTools.ts";
import { cancelSignIn, codexSignIn, connectorAuth } from "./connectorAuth.ts";
import { cleanConnector, MAX_CONNECTORS, testConnector } from "./connectors.ts";
import type { Db } from "./db.ts";
import type { Handlers } from "./handlerTypes.ts";
import { ok } from "./inputs.ts";
import { createPlugins } from "./plugins.ts";
import type { createSpeech } from "./speech.ts";
import { clearStorage, storageReport, type InUse } from "./storage.ts";
import { TOOLBOX } from "./toolbox.ts";

type WorkspaceHandlers = Pick<Handlers, Extract<keyof Handlers, `plugin.${string}` | `connectors.${string}` | `builtin.${string}` | `storage.${string}` | `speech.${string}`
  | "settings.set" | "usage.report" | "machine.folders" | "toolbox.list">>;

type Deps = {
  about: About;
  db: Db;
  settings: () => Settings;
  saveSettings: (next: Settings) => Settings;
  projectIds: () => Set<string>;
  projectOf: (id: string) => Project;
  enabledAgent: (id: string) => boolean;
  /** False until the user signs in to Arcex. */
  canRun: () => boolean;
  withFileOperation: <T>(folders: string[], perform: () => Promise<T>) => Promise<T>;
  inUse: () => InUse;
  speech: ReturnType<typeof createSpeech>;
};

/** Folders Windows keeps for itself, never a project. */
const systemFolder = (name: string) => process.platform === "win32" && /^\$|^System Volume Information$/i.test(name);

/** D12: folders on the engine's computer, for choosing a project where no folder dialog can reach. */
function listFolders(wanted: string | undefined) {
  const home = os.homedir();
  const dir = path.resolve((wanted === undefined || wanted === "" ? home : wanted).replace(/^~(?=$|[\\/])/, home));
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    throw new Error(`can't open ${dir}`);
  }
  const shown = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !systemFolder(entry.name))
    .map((entry) => ({ name: entry.name, path: path.join(dir, entry.name) }))
    .toSorted((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, home, folders: shown.slice(0, 500), more: shown.length > 500 };
}

export function workspaceHandlers(deps: Deps): WorkspaceHandlers {
  const { about, db, settings, saveSettings, projectIds, projectOf, enabledAgent, canRun, withFileOperation, inUse, speech } = deps;
  const requirePluginAccess = () => {
    if (!canRun()) throw new Error("Sign in to Arcex to manage plugins.");
  };
  const handlers: WorkspaceHandlers = {
    "settings.set"(patch) {
      const current = settings();
      const next: Settings = { ...current, ...patch };
      if (patch.defaultProvider !== undefined && patch.defaultProvider !== current.defaultProvider) {
        if (!enabledAgent(patch.defaultProvider)) throw new Error("unknown or disabled agent");
        next.defaultModel = patch.defaultModel ?? null;
      }
      return saveSettings(next);
    },
    "usage.report": ({ days }) => db.usageReport(days),
    "machine.folders": (params) => listFolders(params.path),
    "toolbox.list": () => TOOLBOX,

    "plugin.search": (params) => plugins.search(params),
    "plugin.installed": (params) => plugins.installed(params),
    "plugin.install"(params) {
      requirePluginAccess();
      return plugins.install(params);
    },
    "plugin.update"(params) {
      requirePluginAccess();
      return plugins.update(params.installationId);
    },
    "plugin.remove"(params) {
      requirePluginAccess();
      return plugins.remove(params.installationId);
    },

    "connectors.save"(params) {
      const current = settings();
      const others = current.connectors;
      const connector = cleanConnector(params.connector, others, projectIds());
      const exists = others.some((other) => other.id === connector.id);
      if (!exists && others.length >= MAX_CONNECTORS) throw new Error(`that is the most connectors Arcex keeps (${MAX_CONNECTORS})`);
      return saveSettings({ ...current, connectors: exists ? others.map((other) => (other.id === connector.id ? connector : other)) : [...others, connector] });
    },
    "connectors.remove": (params) => saveSettings({ ...settings(), connectors: settings().connectors.filter((connector) => connector.id !== params.id) }),
    "connectors.test": (params) => testConnector(cleanConnector(params.connector, [], projectIds())),
    "connectors.auth": () => connectorAuth(settings().connectors),
    async "connectors.codexSignIn"(params) {
      const connector = settings().connectors.find((entry) => entry.id === params.id);
      if (!connector) throw new Error("that connector was removed");
      await codexSignIn(connector);
      return { ok: true as const };
    },
    "connectors.cancelSignIn": () => ok(cancelSignIn()),

    "builtin.status": () => builtinStatus(settings(), about.dataDir),
    "builtin.showExtension": (params) => showExtension(params.browser),

    "storage.get": () => storageReport(about.dataDir, inUse()),
    async "storage.clear"({ kind }) {
      if (kind !== "speech") return { freed: await clearStorage(about.dataDir, kind, inUse()) };
      const before = (await storageReport(about.dataDir, inUse())).find((entry) => entry.kind === "speech")?.bytes ?? 0;
      await speech.forget();
      return { freed: before };
    },

    "speech.status": () => speech.status(),
    "speech.prepare": () => speech.prepare(),
    "speech.start": () => speech.start(),
    "speech.chunk": (params) => speech.chunk(params),
    "speech.finish": (params) => speech.finish(params),
    "speech.cancel": (params) => speech.cancel(params),
  };
  const plugins = createPlugins({
    dataDir: about.dataDir, db, settings, projectOf,
    withProject(project, action) {
      return withFileOperation([project.cwd], () => {
        projectOf(project.id);
        return action();
      });
    },
    saveConnector: (connector) => { void handlers["connectors.save"]({ connector }); },
    removeConnector: (id) => { void handlers["connectors.remove"]({ id }); },
  });
  return handlers;
}
