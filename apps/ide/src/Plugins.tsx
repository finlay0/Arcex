import { useEffect, useId, useRef, useState } from "react";
import type { Agent, PluginEntry, PluginInstallation, PluginSkillTarget, PluginSource, Project, Requests } from "@arcex/contracts";
import { Icon } from "./shared.tsx";
import { call } from "./store.ts";

const SOURCES = {
  codex: { name: "Codex", kind: "bundle" },
  claude: { name: "Claude Code", kind: "bundle" },
  skills: { name: "Skills.sh", kind: "skill" },
  mcp: { name: "MCP Registry", kind: "mcp" },
} as const;
const KINDS = { bundle: "Plugin bundles", skill: "Skills", mcp: "MCP servers" } as const;
const SKILL_TARGETS: { id: PluginSkillTarget; name: string; path: string }[] = [
  { id: "agents", name: "Codex", path: ".agents/skills" },
  { id: "claude", name: "Claude Code", path: ".claude/skills" },
  { id: "gemini", name: "Gemini", path: ".gemini/skills" },
  { id: "opencode", name: "OpenCode", path: ".opencode/skills" },
];
const COMPATIBILITY = {
  available: "Available",
  partial: "Partial support",
  unavailable: "Unavailable",
  configurationRequired: "Configuration required",
} as const;
const INSTALLATION_STATUS = {
  installed: "Installed",
  missing: "Installation missing",
  unknown: "Couldn’t verify installation",
  disabled: "Disabled",
} as const;

type Kind = keyof typeof KINDS;
type CatalogParams = Requests["plugin.search"]["params"];
type CatalogPage = Requests["plugin.search"]["result"];
type InstallParams = Requests["plugin.install"]["params"];
type Problem = { message: string };

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const sourceKeys = Object.keys(SOURCES) as PluginSource[];
const nativeSource = (source: PluginSource) => source === "codex" || source === "claude";
const accountsFor = (agents: Agent[], source: PluginSource) =>
  agents.filter((agent) => !agent.disabled && (agent.providerFamily ?? agent.id) === source);

function safeLink(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    // A catalog can omit its publisher URL or supply an invalid one.
  }
}

function ListingSource({ entry }: { entry: PluginEntry }) {
  const link = safeLink(entry.url);
  const label = entry.publisher || SOURCES[entry.source].name;
  return (
    <p className="plugin-meta">
      <span>{KINDS[SOURCES[entry.source].kind]}</span>
      <span aria-hidden="true">·</span>
      {link ? (
        <a
          className="link plugin-link"
          href={link}
          target="_blank"
          rel="noreferrer"
          title="Open the publisher page"
          onClick={(event) => {
            if (!window.arcex) return;
            event.preventDefault();
            window.arcex.openExternal(link);
          }}
        >
          {label} <Icon name="out" />
        </a>
      ) : <span>{label}</span>}
      {entry.publisher && entry.publisher !== SOURCES[entry.source].name && <span>· {SOURCES[entry.source].name}</span>}
    </p>
  );
}

function Compatibility({ entry }: { entry: PluginEntry }) {
  const fallback = {
    target: nativeSource(entry.source) ? SOURCES[entry.source].name : entry.source === "skills" ? "Project agents" : "Arcex",
    status: entry.installable ? "available" : "unavailable",
    detail: entry.unavailableReason,
  } as const;
  const rows = entry.compatibility?.length ? entry.compatibility : [fallback];
  return (
    <ul className="plugin-compat" aria-label="Compatibility">
      {rows.map((row) => (
        <li key={row.target}>
          <strong className={row.status === "configurationRequired" || row.status === "partial" ? "warnnote" : undefined}>
            {COMPATIBILITY[row.status]} · {row.target}
          </strong>
          {row.detail && <span>{row.detail}</span>}
        </li>
      ))}
      {entry.unavailableReason && !rows.some((row) => row.detail === entry.unavailableReason) && <li>{entry.unavailableReason}</li>}
    </ul>
  );
}

type ViewProps = { agents: Agent[]; projects: Project[]; projectId: string | null };

/** The engine owns catalog entries and installation state. The renderer only sends IDs and selected targets. */
export function PluginsView({ agents, projects, projectId, manageConnectors }: ViewProps & { manageConnectors(): void }) {
  const [tab, setTab] = useState<"browse" | "installed">("browse");
  const [search, setSearch] = useState("");
  const [catalogQuery, setCatalogQuery] = useState<CatalogParams>({});
  const [cursors, setCursors] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<CatalogPage | Problem | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [installed, setInstalled] = useState<PluginInstallation[] | Problem | null>(null);
  const [installedRevision, setInstalledRevision] = useState(0);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [working, setWorking] = useState<{ id: string; action: string } | null>(null);
  const operation = useRef(false);
  const [problem, setProblem] = useState("");
  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    if (tab !== "browse") return;
    let active = true;
    setCatalog(null);
    const cursor = cursors.at(-1);
    call("plugin.search", { ...catalogQuery, ...(cursor ? { cursor } : {}), limit: 18 })
      .then((page) => { if (active) setCatalog(page); })
      .catch((error) => { if (active) setCatalog({ message: messageOf(error) }); });
    return () => { active = false; };
  }, [catalogQuery, cursors, tab, catalogRevision]);

  useEffect(() => {
    if (tab !== "installed") return;
    let active = true;
    setInstalled(null);
    call("plugin.installed", {})
      .then((list) => { if (active) setInstalled(list); })
      .catch((error) => { if (active) setInstalled({ message: messageOf(error) }); });
    return () => { active = false; };
  }, [installedRevision, tab]);

  const changeTab = (next: typeof tab) => {
    if (next === tab || operation.current) return;
    setTab(next);
    setChoosing(null);
    setRemoving(null);
    setProblem("");
  };

  const searchFor = (next: CatalogParams) => {
    setChoosing(null);
    setProblem("");
    setFeedback("");
    setCursors([]);
    setCatalogQuery(next);
  };

  const showPage = (next: string[]) => {
    setChoosing(null);
    setProblem("");
    setFeedback("");
    setCursors(next);
  };

  const run = async (id: string, action: string, work: () => Promise<string>) => {
    if (operation.current) return;
    operation.current = true;
    setWorking({ id, action });
    setProblem("");
    setFeedback("");
    try {
      setFeedback(await work());
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      operation.current = false;
      setWorking(null);
    }
  };

  const install = (entry: PluginEntry, params: InstallParams) => {
    void run(entry.id, "Installing", async () => {
      const installation = await call("plugin.install", params);
      setChoosing(null);
      return installation.status === "installed"
        ? `${entry.name} installed. See Installed to manage it.`
        : `${entry.name} added. ${installation.detail || INSTALLATION_STATUS[installation.status]}.`;
    });
  };

  const update = (installation: PluginInstallation) => {
    void run(installation.id, "Updating", async () => {
      const next = await call("plugin.update", { installationId: installation.id });
      setInstalled((list) => Array.isArray(list) ? list.map((item) => item.id === installation.id ? next : item) : list);
      return next.status === "installed"
        ? `${next.entry.name} updated.`
        : `${next.entry.name}. ${next.detail || INSTALLATION_STATUS[next.status]}.`;
    });
  };

  const remove = (installation: PluginInstallation) => {
    void run(installation.id, "Removing", async () => {
      const removed = await call("plugin.remove", { installationId: installation.id });
      setInstalled((list) => Array.isArray(list) ? list.filter((item) => item.id !== installation.id) : list);
      setRemoving(null);
      return removed ? `${installation.entry.name} removed.` : `${installation.entry.name} was already removed.`;
    });
  };

  const catalogPage = catalog && "entries" in catalog ? catalog : null;
  const source = catalogQuery.source;
  const kind = catalogQuery.kind;
  const account = catalogQuery.agentId;
  const sourceAccounts = source && nativeSource(source) ? accountsFor(agents, source) : [];

  return (
    <div className="sbody plugins">
      <div className="scol">
        <div className="plugin-tabs" role="group" aria-label="Plugin views">
          <button type="button" className="btn" aria-pressed={tab === "browse"} onClick={() => changeTab("browse")} disabled={!!working}>
            <Icon name="search" /> Browse
          </button>
          <button type="button" className="btn" aria-pressed={tab === "installed"} onClick={() => changeTab("installed")} disabled={!!working}>
            <Icon name="check" /> Installed
          </button>
        </div>
        {problem && <p className="oops plugin-notice" role="alert">{problem}</p>}
        {(working || feedback) && <p className="muted plugin-notice" role="status">{working ? `${working.action}…` : feedback}</p>}
        {tab === "browse" ? (
          <>
            <form className="plugin-filters" onSubmit={(event) => { event.preventDefault(); searchFor({ ...catalogQuery, query: search.trim() || undefined }); }}>
              <label className="plugin-search">
                <span>Search plugins</span>
                <input className="textfield" type="search" value={search} maxLength={160} placeholder="Name, description, or skill URL" onChange={(event) => setSearch(event.target.value)} disabled={!!working} />
              </label>
              <button className="btn" disabled={!!working} type="submit">Search</button>
              <label>
                <span>Source</span>
                <select className="textfield" value={source ?? ""} disabled={!!working} onChange={(event) => {
                  const next = (event.target.value || undefined) as PluginSource | undefined;
                  searchFor({ ...catalogQuery, source: next, kind: next && kind !== SOURCES[next].kind ? undefined : kind, agentId: undefined });
                }}>
                  <option value="">All sources</option>
                  {sourceKeys.map((value) => <option key={value} value={value}>{SOURCES[value].name}</option>)}
                </select>
              </label>
              <label>
                <span>Type</span>
                <select className="textfield" value={kind ?? ""} disabled={!!working} onChange={(event) => {
                  const next = (event.target.value || undefined) as Kind | undefined;
                  const keepSource = source && (!next || SOURCES[source].kind === next);
                  searchFor({ ...catalogQuery, kind: next, source: keepSource ? source : undefined, agentId: keepSource ? account : undefined });
                }}>
                  <option value="">All types</option>
                  {Object.entries(KINDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              {sourceAccounts.length > 1 && (
                <label>
                  <span>Catalog account</span>
                  <select className="textfield" value={account ?? ""} disabled={!!working} onChange={(event) => searchFor({ ...catalogQuery, agentId: event.target.value || undefined })}>
                    <option value="">Default account</option>
                    {sourceAccounts.filter((agent) => agent.id !== source).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  </select>
                </label>
              )}
            </form>
            {!catalog && <p className="muted" role="status">Loading plugins…</p>}
            {catalog && "message" in catalog && (
              <div className="plugin-notice" role="alert">
                <p className="oops">Couldn’t load the plugin catalog. {catalog.message}</p>
                <button className="btn" onClick={() => setCatalogRevision((value) => value + 1)}>Try again</button>
              </div>
            )}
            {!!catalogPage?.warnings?.length && (
              <ul className="plugin-warnings" aria-label="Catalog notices">
                {catalogPage.warnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
            )}
            {catalogPage?.entries.length === 0 && <p className="muted" role="status">{catalogQuery.query || source || kind ? "No plugins match. Try a different search or clear a filter." : "No plugins are available in the catalog right now."}</p>}
            {!!catalogPage?.entries.length && (
              <ul className="card plugin-list" aria-label="Catalog results">
                {catalogPage.entries.map((entry) => (
                  <li key={entry.id} className="plugin-entry">
                    <div className="plugin-row">
                      <div className="plugin-copy">
                        <h2>{entry.name}</h2>
                        <ListingSource entry={entry} />
                        {entry.description && <p>{entry.description}</p>}
                        <Compatibility entry={entry} />
                      </div>
                      {entry.installable && (
                        <button
                          className="btn"
                          aria-expanded={choosing === entry.id}
                          disabled={!!working}
                          onClick={() => { setProblem(""); setChoosing(choosing === entry.id ? null : entry.id); }}
                        >
                          <Icon name="plus" /> Install<span className="sronly"> {entry.name}</span>
                        </button>
                      )}
                    </div>
                    {choosing === entry.id && (
                      <InstallForm
                        entry={entry}
                        agents={agents}
                        projects={projects}
                        projectId={projectId}
                        accountId={account}
                        working={working?.id === entry.id}
                        close={() => setChoosing(null)}
                        install={(params) => install(entry, params)}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
            {(cursors.length > 0 || catalogPage?.nextCursor) && (
              <nav className="plugin-pages" aria-label="Catalog pages">
                <button className="btn" disabled={!cursors.length || !!working || !catalog} onClick={() => showPage(cursors.slice(0, -1))}>Previous</button>
                <span className="muted" aria-live="polite">Page {cursors.length + 1}</span>
                <button className="btn" disabled={!catalogPage?.nextCursor || !!working} onClick={() => {
                  if (catalogPage?.nextCursor) showPage([...cursors, catalogPage.nextCursor]);
                }}>Next</button>
              </nav>
            )}
          </>
        ) : (
          <>
            {!installed && <p className="muted" role="status">Loading installed plugins…</p>}
            {installed && "message" in installed && (
              <div className="plugin-notice" role="alert">
                <p className="oops">Couldn’t load installed plugins. {installed.message}</p>
                <button className="btn" onClick={() => setInstalledRevision((value) => value + 1)}>Try again</button>
              </div>
            )}
            {Array.isArray(installed) && (
              <>
                <div className="plugin-installed-head">
                  <p className="muted">{installed.length ? `${installed.length} ${installed.length === 1 ? "installation" : "installations"}` : "Plugins you install from Browse will appear here."}</p>
                  <button className="btn" disabled={!!working} onClick={() => { setProblem(""); setRemoving(null); setInstalledRevision((value) => value + 1); }}>
                    <Icon name="reload" /> Refresh
                  </button>
                </div>
                {!!installed.length && (
                  <ul className="card plugin-list" aria-label="Installed plugins">
                    {installed.map((item) => {
                      const target = item.projectId ? projects.find((project) => project.id === item.projectId)?.name ?? "Removed project"
                        : item.agentId ? agents.find((agent) => agent.id === item.agentId)?.name ?? "Unavailable account" : "All projects";
                      const skills = SKILL_TARGETS.filter(({ id }) => item.targets?.includes(id)).map(({ name }) => name);
                      return (
                        <li key={item.id} className="plugin-entry">
                          <div className="plugin-row">
                            <div className="plugin-copy">
                              <h2>{item.entry.name}</h2>
                              <ListingSource entry={item.entry} />
                              <p>{target}{skills.length > 0 && ` · ${skills.join(", ")}`}</p>
                              <p><strong>{INSTALLATION_STATUS[item.status]}</strong>{item.detail && ` · ${item.detail}`}</p>
                            </div>
                            <div className="plugin-actions">
                              {item.entry.source === "mcp" && <button className="btn" disabled={!!working} onClick={manageConnectors}>Connector settings</button>}
                              <button className="btn" disabled={!!working} onClick={() => update(item)}>
                                {working?.id === item.id && working.action === "Updating" ? "Updating…" : "Update"}<span className="sronly"> {item.entry.name}</span>
                              </button>
                              <button className="btn" disabled={!!working} aria-expanded={removing === item.id} onClick={() => { setProblem(""); setRemoving(removing === item.id ? null : item.id); }}>
                                Remove<span className="sronly"> {item.entry.name}</span>
                              </button>
                            </div>
                          </div>
                          {removing === item.id && (
                            <div className="plugin-targets">
                              <p>{item.projectId || item.agentId ? `Remove ${item.entry.name} from ${target}?` : `Remove ${item.entry.name} from all projects?`}</p>
                              <div className="plugin-actions">
                                <button className="btn" disabled={!!working} onClick={() => setRemoving(null)}>Cancel</button>
                                <button className="btn primary" disabled={!!working} onClick={() => remove(item)}>
                                  {working?.id === item.id && working.action === "Removing" ? "Removing…" : "Remove plugin"}
                                </button>
                              </div>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function InstallForm({ entry, agents, projects, projectId, accountId, working, close, install }: ViewProps & {
  entry: PluginEntry;
  accountId?: string;
  working: boolean;
  close(): void;
  install(params: InstallParams): void;
}) {
  const label = useId();
  const native = nativeSource(entry.source);
  const skill = entry.source === "skills";
  const accounts = native ? accountsFor(agents, entry.source) : [];
  const [agent, setAgent] = useState(() => accountId && accounts.some(({ id }) => id === accountId) ? accountId : accounts.length === 1 ? accounts[0]!.id : "");
  const [project, setProject] = useState(() => {
    if (!skill) return "";
    return projects.find(({ id }) => id === projectId)?.id ?? (projects.length === 1 ? projects[0]!.id : "");
  });
  const [targets, setTargets] = useState<PluginSkillTarget[]>([]);
  const unavailable = native ? !accounts.some(({ id }) => id === agent) : skill ? !projects.some(({ id }) => id === project) || !targets.length : !!project && !projects.some(({ id }) => id === project);
  return (
    <form className="plugin-targets" aria-labelledby={label} onSubmit={(event) => {
      event.preventDefault();
      if (unavailable || working) return;
      install({ pluginId: entry.id, ...(native ? { agentId: agent } : {}), ...(project ? { projectId: project } : {}), ...(skill ? { targets } : {}) });
    }}>
      <strong id={label}>Install {entry.name}</strong>
      {native ? (
        <label className="plugin-field">
          <span>Agent account</span>
          <select className="textfield" value={agent} onChange={(event) => setAgent(event.target.value)} disabled={working || !accounts.length} required>
            <option value="">{accounts.length ? "Choose an account" : "No available accounts"}</option>
            {accounts.map((item) => <option key={item.id} value={item.id}>{item.id === entry.source ? `${item.name} (default)` : item.name}</option>)}
          </select>
        </label>
      ) : (
        <label className="plugin-field">
          <span>Project</span>
          <select className="textfield" value={project} onChange={(event) => setProject(event.target.value)} disabled={working || (skill && !projects.length)} required={skill}>
            <option value="">{skill ? projects.length ? "Choose a project" : "No projects yet" : "All projects"}</option>
            {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      )}
      {native && !accounts.length && <p>Enable {SOURCES[entry.source].name} in Settings › Agents to install this plugin.</p>}
      {skill && !projects.length && <p>Open or create a project before installing this skill.</p>}
      {skill && (
        <fieldset className="plugin-skill-targets" disabled={working || !projects.length}>
          <legend>Make the skill available to</legend>
          {SKILL_TARGETS.map(({ id, name, path }) => (
            <label key={id}>
              <input type="checkbox" checked={targets.includes(id)} onChange={(event) => setTargets(event.target.checked ? [...targets, id] : targets.filter((target) => target !== id))} />
              <span>{name}</span> <code>{path}</code>
            </label>
          ))}
        </fieldset>
      )}
      <div className="plugin-actions">
        <button type="button" className="btn" disabled={working} onClick={close}>Cancel</button>
        <button className="btn primary" type="submit" disabled={working || unavailable}>{working ? "Installing…" : "Install"}</button>
      </div>
    </form>
  );
}
