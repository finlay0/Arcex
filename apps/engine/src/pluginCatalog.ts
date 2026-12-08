import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { PluginEntry, PluginSearchInput, PluginSearchResult, PluginSource } from "@arcex/contracts";

import { makeRoom } from "./inputs.ts";
import { isRecord } from "./steps.ts";
import { fetchCapped, listPluginSkillFolders, PLUGIN_SKILL_SLUG, pluginSkillRepository } from "./pluginSkillSource.ts";

type NativeProvider = "codex" | "claude";
type AgentId = PluginSearchInput["agentId"];
type CatalogMetadata =
  | { source: NativeProvider; nativeId: string; marketplace: string; marketplaceAdd?: string }
  | { source: "skills"; repository: string; slug: string }
  | { source: "mcp"; transport: "http"; remoteUrl: string }
  | { source: "mcp"; transport: "stdio"; packageType: "npm" | "pypi"; packageName: string; packageVersion: string }
  | { source: "mcp"; transport?: undefined };
export type CatalogPlugin = PluginEntry & CatalogMetadata;

type Options = {
  listNative?: (provider: NativeProvider, agentId?: AgentId) => Promise<unknown>;
  fetch?: typeof fetch;
};
type Page = { entries: CatalogPlugin[]; next?: string; warnings?: string[] };
type Position = Partial<Record<PluginSource, string | null>>;
type Cursor = { filter: string; index: number; positions: Position };

const SOURCES: PluginSource[] = ["codex", "claude", "skills", "mcp"];
const LABELS = { codex: "Codex", claude: "Claude", skills: "skills.sh", mcp: "MCP Registry" };
const KINDS = { bundle: ["codex", "claude"], skill: ["skills"], mcp: ["mcp"] } satisfies Record<string, PluginSource[]>;
const SKILLS = "https://www.skills.sh";
const REGISTRY = "https://registry.modelcontextprotocol.io/v0.1/servers";
const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]*\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SKILL_SEARCH_LIMIT = 200;
const NATIVE_TTL = 60_000;
const DISCOVERED_LIMIT = 4000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const MANIFESTS = {
  codex: [
    { repository: "openai/plugins", path: ".agents/plugins/marketplace.json" },
    { repository: "openai/community-plugins", path: ".agents/plugins/marketplace.json", add: "openai/community-plugins" },
  ],
  claude: [
    { repository: "anthropics/claude-plugins-official", path: ".claude-plugin/marketplace.json", add: "anthropics/claude-plugins-official" },
  ],
} as const;

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => (isRecord(value) ? value : {});
const isSource = (value: string): value is PluginSource => SOURCES.some((source) => source === value);
const string = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
function rows(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Unexpected catalog response.");
  return value;
}
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}@[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const GITHUB = "https://github.com/";

function webLink(value: unknown): string | undefined {
  const input = string(value);
  if (!input || input.length > 2048) return undefined;
  try {
    const url = new URL(input);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function publisherFor(link: string | undefined): string | undefined {
  if (!link?.startsWith(GITHUB)) return undefined;
  return pluginSkillRepository(new URL(link).pathname.slice(1).split("/").slice(0, 2).join("/"))?.split("/")[0];
}

async function requestJson(fetcher: typeof fetch, url: string | URL): Promise<JsonObject> {
  const body = await fetchCapped(fetcher, url, MAX_RESPONSE_BYTES, { accept: "application/json", timeout: 8500, what: "The catalog" });
  return object(JSON.parse(body.toString("utf8")));
}

function nativeSetupReason(value: unknown): string | undefined {
  const source = object(value);
  return source.source === "command" || source.type === "command" || source.command ||
    source.headersHelper || object(source.url).headersHelper
    ? "This plugin needs additional setup in its native marketplace." : undefined;
}

function nativePlugin(provider: NativeProvider, value: unknown): CatalogPlugin | undefined {
  const plugin = object(value);
  const nativeId = string(plugin.pluginId ?? plugin.id);
  if (!nativeId || !NATIVE_ID.test(nativeId)) return undefined;
  const [slug = "", marketplace = ""] = nativeId.split("@");
  if (marketplace === "builtin" || marketplace === "skills-dir") return undefined;
  const ui = object(plugin.interface);
  const location = object(plugin.source);
  const publisherLink = webLink(plugin.homepage ?? ui.websiteUrl) ?? webLink(location.url);
  const officialLink = provider === "claude" && marketplace === "anthropic-plugin-directory"
    ? "https://claude.ai/directory"
    : provider === "codex" && marketplace.startsWith("openai-") ? "https://chatgpt.com/plugins" : undefined;
  const policy = string(plugin.installPolicy ?? object(plugin.policy).installation)?.toLowerCase().replaceAll("_", "");
  const unavailableReason = nativeSetupReason(plugin.source) ??
    (policy === "notavailable" || policy === "blocked" ? "The marketplace blocks installation." : undefined);
  return {
    id: `${provider}:${nativeId}`, source: provider, nativeId, marketplace,
    name: string(plugin.displayName ?? ui.displayName) ?? string(plugin.name) ?? slug,
    description: string(plugin.description ?? plugin.summary ?? ui.shortDescription ?? ui.longDescription) ?? "",
    url: publisherLink ?? officialLink,
    publisher: string(object(plugin.author).name ?? ui.developerName) ?? publisherFor(publisherLink),
    installable: !unavailableReason, unavailableReason,
  };
}

function manifestPlugin(
  provider: NativeProvider, repository: string, marketplace: string, add: string | undefined, value: unknown,
): CatalogPlugin | undefined {
  const plugin = object(value);
  const slug = string(plugin.name);
  if (!slug || !SLUG.test(slug)) return undefined;
  const policy = object(plugin.policy);
  const ui = object(plugin.interface);
  const location = object(plugin.source);
  const nativeId = `${slug}@${marketplace}`;
  if (!NATIVE_ID.test(nativeId)) return undefined;
  const path = string(location.path ?? plugin.source)?.replace(/^\.\//, "");
  const publisherLink = webLink(plugin.homepage) ?? webLink(location.url);
  const reference = path && path.split("/").every((segment) => SLUG.test(segment) && segment !== "..")
    ? `${GITHUB}${repository}/tree/main/${path.split("/").map(encodeURIComponent).join("/")}`
    : `${GITHUB}${repository}`;
  const unavailableReason = nativeSetupReason(plugin.source) ?? (!add
    ? "This listing needs the Codex native marketplace. It becomes installable when the vendor CLI lists it."
    : policy.installation === "NOT_AVAILABLE" ? "The marketplace blocks installation." : undefined);
  return {
    id: `${provider}:${nativeId}`, source: provider, nativeId, marketplace, marketplaceAdd: add,
    name: string(ui.displayName) ?? slug,
    description: string(plugin.description ?? ui.shortDescription ?? ui.longDescription ?? plugin.category) ?? "",
    publisher: string(object(plugin.author).name ?? ui.developerName) ?? publisherFor(publisherLink),
    url: publisherLink ?? reference, installable: !unavailableReason, unavailableReason,
  };
}

function skillPlugin(value: unknown): CatalogPlugin | undefined {
  const skill = object(value);
  const repository = pluginSkillRepository(string(skill.source) ?? "");
  const slug = string(skill.skillId);
  if (!repository || !slug || !PLUGIN_SKILL_SLUG.test(slug)) return undefined;
  return {
    id: `skills:${repository.toLowerCase()}/${slug}`, source: "skills", repository, slug,
    name: string(skill.name) ?? slug,
    description: string(skill.description) ?? "",
    url: `${SKILLS}/${repository}/${encodeURIComponent(slug)}`,
    publisher: repository.split("/")[0], installable: true,
  };
}

type SkillLookup = { repository: string; slug?: string; ref?: string; path?: string };

function skillLookup(query: string): SkillLookup | undefined {
  const repository = pluginSkillRepository(query);
  if (repository) return { repository };
  const href = webLink(query);
  if (!href) return undefined;
  const url = new URL(href);
  if (!["skills.sh", "www.skills.sh", "github.com", "www.github.com"].includes(url.hostname)) return undefined;
  const encoded = url.pathname.slice(1).replace(/\/$/, "");
  if (/%(?![a-fA-F0-9]{2})/.test(encoded)) return undefined;
  let parts: string[];
  try {
    parts = encoded.split("/").map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const [owner, repo, section, ...remaining] = parts;
  const target = pluginSkillRepository(`${owner}/${repo?.replace(/\.git$/, "")}`);
  if (!owner || !repo || !target) return undefined;
  if (url.hostname.endsWith("skills.sh")) {
    return section && PLUGIN_SKILL_SLUG.test(section) && remaining.length === 0
      ? { repository: target, slug: section } : undefined;
  }
  if (!section) return { repository: target };
  const [ref, ...path] = remaining;
  if (["tree", "blob"].includes(section) && ref && path.length > 0) {
    if (section === "blob" && path.pop() !== "SKILL.md") return undefined;
    return { repository: target, ref, path: path.join("/") };
  }
  return undefined;
}

/** A public HTTPS address on a named host, without credentials, query, fragment or template. */
export function publicHttpsUrl(value: unknown): string | undefined {
  const url = webLink(value);
  if (!url || typeof value !== "string" || /[{}<>\\\s]/.test(value) || /%(?:7b|7d|3c|3e)/i.test(url)) return undefined;
  const { hostname, hash, search } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return hash || search || isIP(host) !== 0 || !host.includes(".") || /\.(?:test|localhost|local|internal|invalid|onion)$/.test(host) ? undefined : url;
}

const PACKAGE_RULES = {
  npm: { name: /^(?:@[a-z0-9][a-z0-9_-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/, version: /^\d+\.\d+\.\d+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?(?:\+[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/i, run: (name: string, version: string) => `npx --yes ${name}@${version}` },
  pypi: { name: /^[a-z0-9][a-z0-9._-]{0,127}$/i, version: /^\d+(?:\.\d+){0,5}(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/i, run: (name: string, version: string) => `uvx ${name}==${version}` },
};

/** The pinned command that runs a registry package, or undefined for a name or version Arcex won't hand to a runner. */
export function packageCommand(type: unknown, name: string, version: string): string | undefined {
  const rules = type === "npm" || type === "pypi" ? PACKAGE_RULES[type] : undefined;
  return rules && version.length <= 80 && rules.name.test(name) && rules.version.test(version) ? rules.run(name, version) : undefined;
}

function registryPackage(value: unknown): Extract<CatalogMetadata, { transport: "stdio" }> | undefined {
  const record = object(value);
  if (object(record.transport).type !== "stdio") return undefined;
  const type = record.registryType;
  const name = string(record.identifier);
  const version = string(record.version);
  if (!name || !version || name.length > 150 || version.length > 80) return undefined;
  if (["runtimeArguments", "packageArguments", "environmentVariables", "variables", "headers"]
    .some((key) => record[key] !== undefined && !(Array.isArray(record[key]) && record[key].length === 0))) return undefined;
  const hint = record.runtimeHint;
  const baseUrl = string(record.registryBaseUrl)?.replace(/\/$/, "");
  if (type !== "npm" && type !== "pypi" || packageCommand(type, name, version) === undefined) return undefined;
  if (type === "npm" && (baseUrl && baseUrl !== "https://registry.npmjs.org" || hint && hint !== "npx" && hint !== "npm")) return undefined;
  if (type === "pypi" && (baseUrl && baseUrl !== "https://pypi.org" && baseUrl !== "https://pypi.org/simple" || hint && hint !== "uvx")) return undefined;
  return { source: "mcp", transport: "stdio", packageType: type, packageName: name, packageVersion: version };
}

function registryPlugin(value: unknown): CatalogPlugin | undefined {
  const row = object(value);
  const entry = object(row.server);
  const name = string(entry.name);
  if (!name || !MCP_NAME.test(name) || name.length > 200) return undefined;
  const remotes = Array.isArray(entry.remotes) ? entry.remotes.map(object) : [];
  const status = object(object(row._meta)["io.modelcontextprotocol.registry/official"]).status;
  let remoteUrl: string | undefined;
  for (const remote of remotes) {
    if (remote.type !== "streamable-http" || (Array.isArray(remote.headers) && remote.headers.length > 0)
      || Object.keys(object(remote.variables)).length > 0) continue;
    remoteUrl = publicHttpsUrl(remote.url);
    if (remoteUrl) break;
  }
  const retired = status === "deprecated" || status === "deleted";
  const pkg = Array.isArray(entry.packages) ? entry.packages.map(registryPackage).find((item) => item !== undefined) : undefined;
  const transport: Extract<CatalogMetadata, { source: "mcp" }> = retired ? { source: "mcp" }
    : remoteUrl ? { source: "mcp", remoteUrl, transport: "http" } : pkg ?? { source: "mcp" };
  const unavailableReason = retired ? "The publisher has retired this server version."
    : transport.transport ? undefined : "Requires local setup, a different transport, or custom connection settings.";
  return {
    id: `mcp:${name}`, name: string(entry.title) ?? name,
    description: string(entry.description) ?? "",
    url: webLink(entry.websiteUrl) ?? webLink(object(entry.repository).url) ?? `${REGISTRY}/${encodeURIComponent(name)}/versions/latest`,
    publisher: name.split("/")[0], ...transport, installable: !unavailableReason, unavailableReason,
  };
}

function compatibility(plugin: CatalogPlugin): PluginEntry["compatibility"] {
  const targetLabels = ["Codex", "Claude", "Gemini", "OpenCode"] as const;
  const targets = plugin.source === "codex" ? ["Codex"] : plugin.source === "claude" ? ["Claude"] : targetLabels;
  const http = plugin.source === "mcp" && plugin.transport === "http";
  const runner = plugin.source === "mcp" && plugin.transport === "stdio" ? (plugin.packageType === "npm" ? "npx" : "uvx") : undefined;
  const needsSetup = plugin.unavailableReason === "Requires local setup, a different transport, or custom connection settings.";
  return targets.map((target) => ({
    target, status: needsSetup ? "configurationRequired" : plugin.installable ? (http || runner ? "partial" : "available") : "unavailable",
    detail: plugin.unavailableReason ?? (http ? "Requires a new agent session that supports HTTP MCP." : runner ? `Requires ${runner} on this computer.` : undefined),
  }));
}

function publicEntry(plugin: CatalogPlugin): PluginEntry {
  const { id, source, name, description, url, publisher, installable, unavailableReason } = plugin;
  return { id, source, name, description, url, publisher, installable, unavailableReason, compatibility: compatibility(plugin) };
}

function localPage(entries: CatalogPlugin[], start: number, limit: number): Page {
  return { entries: entries.slice(start, start + limit), next: start + limit < entries.length ? String(start + limit) : undefined };
}

function decodeCursor(value: string | undefined, filter: string): Cursor {
  if (!value) return { filter, index: 0, positions: {} };
  try {
    if (value.length > 2400 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const raw = object(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    const index = raw.index;
    if (raw.filter !== filter || typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= SOURCES.length) throw new Error();
    const positions: Position = {};
    for (const [source, position] of Object.entries(object(raw.positions))) {
      if (!isSource(source) || !(position === null || typeof position === "string" && position.length <= 600)) throw new Error();
      positions[source] = position;
    }
    return { filter, index, positions };
  } catch {
    throw new Error("This page belongs to a different or expired catalog search.");
  }
}

function pageNumber(value: string | undefined): number {
  if (!value) return 0;
  if (!/^\d{1,8}$/.test(value)) throw new Error("Invalid catalog page.");
  return Number(value);
}

export function createPluginCatalog({ listNative, fetch: fetcher = fetch }: Options = {}) {
  const nativeCache = new Map<string, { expires: number; result: Promise<{ entries: CatalogPlugin[]; warnings: string[] }> }>();
  const publicCache = new Map<string, { expires: number; result: Promise<JsonObject> }>();
  const discovered = new Map<string, CatalogPlugin>();
  const skillLookups = new Map<string, { expires: number; entries: Promise<CatalogPlugin[]> }>();

  function upstream(url: URL | string) {
    const key = String(url);
    const stored = publicCache.get(key);
    if (stored && stored.expires > Date.now()) return stored.result;
    makeRoom(publicCache, 24);
    const result = requestJson(fetcher, url).catch((error: unknown) => {
      if (publicCache.get(key)?.result === result) publicCache.delete(key);
      throw error;
    });
    publicCache.set(key, { expires: Date.now() + NATIVE_TTL, result });
    return result;
  }

  function nativeEntries(provider: NativeProvider, agentId?: AgentId) {
    const key = `${provider}:${agentId ?? ""}`;
    const cached = nativeCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    const result = (async () => {
      const vendor = listNative
        ? Promise.resolve().then(() => listNative(provider, agentId)).then((data) => {
          const result = object(data);
          return [...rows(result.available), ...(Array.isArray(result.installed) ? result.installed : [])]
            .map((row) => nativePlugin(provider, row)).filter((row) => row !== undefined);
        })
        : Promise.resolve([]);
      const mirrors = MANIFESTS[provider].map(async (source) => {
        const document = await upstream(`https://raw.githubusercontent.com/${source.repository}/main/${source.path}`);
        const marketplace = string(document.name);
        if (!marketplace || !SLUG.test(marketplace)) throw new Error("Invalid marketplace name.");
        return rows(document.plugins)
          .map((row) => manifestPlugin(provider, source.repository, marketplace, "add" in source ? source.add : undefined, row))
          .filter((row) => row !== undefined);
      });
      const [native, ...publicResults] = await Promise.allSettled([vendor, ...mirrors]);
      const warnings: string[] = [];
      if (native?.status === "rejected") warnings.push(`${LABELS[provider]} CLI discovery is unavailable. Showing public listings where available.`);
      const available = native?.status === "fulfilled" ? native.value : [];
      const entries = new Map(available.map((plugin) => [plugin.id, plugin]));
      for (let index = 0; index < publicResults.length; index++) {
        const page = publicResults[index];
        if (page?.status !== "fulfilled") {
          warnings.push(`${LABELS[provider]} marketplace ${MANIFESTS[provider][index]?.repository ?? ""} is unavailable.`);
          continue;
        }
        for (const plugin of page.value) {
          const existing = entries.get(plugin.id);
          if (existing) {
            entries.set(plugin.id, {
              ...plugin, ...existing, description: existing.description || plugin.description,
              url: existing.url ?? plugin.url, publisher: existing.publisher ?? plugin.publisher,
            });
          } else {
            entries.set(plugin.id, plugin);
          }
        }
      }
      return { entries: [...entries.values()], warnings };
    })();
    nativeCache.set(key, { expires: Date.now() + NATIVE_TTL, result });
    return result;
  }

  async function sourcePage(source: PluginSource, query: string, position: string | undefined, limit: number, agentId?: AgentId): Promise<Page> {
    if (source === "codex" || source === "claude") {
      const { entries, warnings } = await nativeEntries(source, agentId);
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = entries.filter((entry) => {
        const text = [entry.name, entry.description, entry.publisher, entry.id].join(" ").toLowerCase();
        return terms.every((term) => text.includes(term));
      });
      const score = (entry: CatalogPlugin) => {
        const name = entry.name.toLowerCase();
        const filter = query.toLowerCase();
        return name === filter ? 0 : name.includes(filter) ? 1 : entry.publisher?.toLowerCase().includes(filter) ? 2 : 3;
      };
      if (query) matches.sort((a, b) => score(a) - score(b));
      return { ...localPage(matches, pageNumber(position), limit), warnings };
    }
    if (source === "skills") {
      const lookup = skillLookup(query);
      if (lookup) {
        const key = JSON.stringify(lookup);
        const cached = skillLookups.get(key);
        let entries = cached && cached.expires > Date.now() ? cached.entries : undefined;
        if (!entries) {
          makeRoom(skillLookups, 12);
          entries = listPluginSkillFolders(lookup.repository, fetcher, lookup.ref, lookup.path).then((folders) => folders
            .filter((folder) => !lookup.slug || folder.slug === lookup.slug)
            .flatMap((folder) => {
              const entry = skillPlugin({ source: lookup.repository, skillId: folder.slug });
              if (!entry) return [];
              const path = folder.path.split("/").map(encodeURIComponent).join("/");
              const source = `${GITHUB}${lookup.repository}/tree/${folder.commit}${path ? `/${path}` : ""}`;
              return [{ ...entry, url: lookup.slug ? entry.url : source }];
            }));
          skillLookups.set(key, { expires: Date.now() + NATIVE_TTL, entries });
        }
        const matches = await entries;
        return { ...localPage(matches, pageNumber(position), limit),
          warnings: matches.length > 0 ? undefined : ["No unique SKILL.md folders matched that GitHub source."] };
      }
      if (query.length === 1) return { entries: [], warnings: ["Use at least two characters to search skills.sh."] };
      if (query) {
        const url = new URL("/api/search", SKILLS);
        url.searchParams.set("q", query);
        url.searchParams.set("limit", String(SKILL_SEARCH_LIMIT));
        const raw = rows((await upstream(url)).skills);
        const entries = raw.map(skillPlugin).filter((item) => item !== undefined);
        return {
          ...localPage(entries, pageNumber(position), limit),
          warnings: raw.length >= SKILL_SEARCH_LIMIT ? ["skills.sh returns up to 200 matches. Refine your search for more specific results."] : undefined,
        };
      }
      const [page = 0, start = 0] = (position ?? "0:0").split(":").map(pageNumber);
      const data = await upstream(`${SKILLS}/api/skills/all-time/${page}`);
      const entries = rows(data.skills).map(skillPlugin).filter((item) => item !== undefined);
      const result = localPage(entries, start, limit);
      return { entries: result.entries, next: result.next ? `${page}:${result.next}` : data.hasMore === true ? `${page + 1}:0` : undefined };
    }
    const url = new URL(REGISTRY);
    url.searchParams.set("version", "latest");
    url.searchParams.set("limit", String(limit));
    if (query) url.searchParams.set("search", query);
    if (position) url.searchParams.set("cursor", position);
    const data = await upstream(url);
    return {
      entries: rows(data.servers).map(registryPlugin).filter((item) => item !== undefined),
      next: string(object(data.metadata).nextCursor),
    };
  }

  return {
    async search(input: PluginSearchInput): Promise<PluginSearchResult> {
      const query = input.query?.trim() ?? "";
      const limit = Math.max(1, Math.min(input.limit ?? 24, 60));
      const requested = input.source ? [input.source] : input.kind ? KINDS[input.kind] : SOURCES;
      const sources: PluginSource[] = requested.includes("skills") && skillLookup(query) ? ["skills"] : requested;
      const filter = createHash("sha256").update(JSON.stringify([sources, query, input.agentId])).digest("base64url").slice(0, 16);
      const cursor = decodeCursor(input.cursor, filter);
      const active = [...sources.slice(cursor.index), ...sources.slice(0, cursor.index)]
        .filter((source) => cursor.positions[source] !== null);
      const slots = Math.min(active.length, limit);
      const selected = active.slice(0, slots);
      const pages = await Promise.allSettled(selected.map((source, index) => sourcePage(
        source, query, cursor.positions[source] ?? undefined,
        Math.floor(limit / slots) + (index < limit % slots ? 1 : 0), input.agentId,
      )));
      const entries: PluginEntry[] = [];
      const warnings = new Set<string>();
      for (const [index, result] of pages.entries()) {
        const source = selected[index];
        if (source === undefined) continue;
        cursor.positions[source] = result.status === "fulfilled" ? result.value.next ?? null : null;
        if (result.status === "rejected") {
          warnings.add(`${LABELS[source]} could not load. Try a new search to retry.`);
          continue;
        }
        for (const warning of result.value.warnings ?? []) warnings.add(warning);
        for (const entry of result.value.entries) {
          if (entry.source === "skills") {
            discovered.delete(entry.id);
            makeRoom(discovered, DISCOVERED_LIMIT);
            discovered.set(entry.id, entry);
          }
          entries.push(publicEntry(entry));
        }
      }
      const last = selected.at(-1);
      if (last) cursor.index = (sources.indexOf(last) + 1) % sources.length;
      return {
        entries,
        nextCursor: sources.some((source) => cursor.positions[source] !== null)
          ? Buffer.from(JSON.stringify(cursor)).toString("base64url") : undefined,
        warnings: warnings.size > 0 ? [...warnings] : undefined,
      };
    },
    async resolve(id: string, agentId?: AgentId): Promise<CatalogPlugin | undefined> {
      const colon = id.indexOf(":");
      const source = id.slice(0, colon);
      const selector = id.slice(colon + 1);
      if ((source === "codex" || source === "claude") && NATIVE_ID.test(selector)) {
        const { entries } = await nativeEntries(source, agentId);
        return entries.find((entry) => entry.id === id);
      }
      if (source === "mcp" && selector.length <= 200 && MCP_NAME.test(selector)) {
        const endpoint = `${REGISTRY}/${encodeURIComponent(selector)}/versions/latest`;
        const plugin = registryPlugin(await requestJson(fetcher, endpoint));
        return plugin?.id === id ? plugin : undefined;
      }
      return discovered.get(id);
    },
  };
}
