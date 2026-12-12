import { ThreadDialog, type ThreadAction } from "./ThreadDialog.tsx";
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { checkProvider, clearProviderStatus, useProviderStatus } from "./providerStatus.ts";
import type { Thread } from "@arcex/contracts";
import type { Choice } from "./ModelPicker.tsx";
import { dragMention, threadMention } from "./ContextChips.tsx";
import { actionOf, shown, useKeys } from "./keys.ts";
import { BackupSettings, SECTION_NAMES, SETTINGS_INDEX, SettingsView, initials, showSetting, type Section } from "./Settings.tsx";
import { ContextMenuHost, Icon, Menu, Resizer, contextMenu, ZOOM_STEPS, ago, busy, dotClass, nameOf, plural, prefs, setAgents, stateLabel, type Actions, type UpdateInfo } from "./shared.tsx";
import sprite from "./sprite.svg?raw";
import { call, reconnect, saveDraft, setDraftFiles, setUnassignedDraft, showTimelines, useStore } from "./store.ts";
import { ToolboxView } from "./Toolbox.tsx";
import { PlanUsageView, SideUsage } from "./PlanUsage.tsx";
import { Titlebar, type Place } from "./Titlebar.tsx";
import { SchedulesView } from "./Schedules.tsx";
import { PluginsView } from "./Plugins.tsx";
import { Welcome } from "./Welcome.tsx";
import { Palette, type PaletteEntry } from "./Palette.tsx";
import { OPEN_FILE } from "./md.tsx";
import { Feedback, OPEN_FEEDBACK } from "./Feedback.tsx";
import { copyThread, saveThread } from "./exportThread.ts";
import { OPEN_FILE_SEARCH, SearchFiles } from "./SearchFiles.tsx";
import { GitHubView } from "./GitHub.tsx";
import { FolderPickerHost } from "./FolderPicker.tsx";
import { PANEL_CHANNEL, type PanelMessage } from "./PanelWindow.tsx";
import { ADD_TO_DRAFT, Conversation, FILES_CHANGED, NewProject, OPEN_BESIDE, OPEN_GITHUB, OPEN_PREVIEW, prDraft, OPEN_THREAD, forkThread, Panel, ProjectPage, REVIEW_PROMPT, SheetTabs, addThreadFolder, type PanelTab, type SheetTab } from "./views.tsx";

/** An arcex:// link to open, from the desktop app. */
const OPEN_LINK = "arcex:open-link";

/** What the main column is showing. */
type Screen =
  | { kind: "thread"; threadId: string | null }
  | { kind: "new-project" }
  | { kind: "toolbox" }
  | { kind: "plan-usage" }
  | { kind: "schedules" }
  | { kind: "plugins" }
  | { kind: "github" }
  | { kind: "settings"; section: Section };

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const remembered = (key: string) => localStorage.getItem(key);


/**
 * The Update button: quiet until there is something new. Installed, that is a newer version already downloaded in the
 * background, and Restart installs it. From source, it is newer code, and Arcex rebuilds and restarts onto it. It
 * waits while a thread works, so an update never cuts an agent off.
 */
function UpdateButton({ fail, working }: { fail: (error: unknown) => void; working: number }) {
  const desktop = window.arcex;
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!desktop?.checkForUpdate) return;
    const check = () => void desktop.checkForUpdate?.().then(setInfo).catch(() => {});
    check();
    desktop.onUpdateReady?.(check);
    const timer = setInterval(check, 120_000);
    window.addEventListener("focus", check);
    return () => (clearInterval(timer), window.removeEventListener("focus", check));
  }, [desktop]);
  const ready = !!info && (info.behind > 0 || info.changed || info.ready === true);
  if (!desktop?.update || !ready) return null;
  const hint = working
    ? `Waiting for ${working === 1 ? "a thread" : `${working} threads`} to finish, so the update doesn't stop an agent mid-task.`
    : info.ready ? `Arcex ${info.version ?? "update"} is downloaded. Restart to use it; your threads stay as they are.${info.notes ? `

${info.notes}` : ""}`
    : info.behind > 0
    ? `${info.behind} new ${info.behind === 1 ? "change" : "changes"} on GitHub. Arcex rebuilds and restarts onto them.`
    : "The code changed since Arcex started. Arcex rebuilds and restarts onto it.";
  const update = async () => {
    setBusy(true);
    try {
      const result = await desktop.update!();
      // Show the error and the last few lines of what went wrong, so it can be pasted to an agent to fix.
      if (result.error) fail(new Error(result.detail ? [result.error, "", ...result.detail.trim().split(/\r?\n/).slice(-6)].join("\n") : result.error));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="updatebar">
      <button className="update" title={hint} disabled={busy || working > 0} onClick={() => void update()}>
        <span className="dot ok" />
        <span className="fill">{busy ? "Updating Arcex…" : info.ready && info.version ? `Arcex ${info.version} ready` : "Update ready"}</span>
        {!busy && <span className="go">{working ? "After this turn" : "Restart"}</span>}
      </button>
    </div>
  );
}

/** S12: a project's own site icon when it has one, else a folder. */
function ProjectIcon({ id }: { id: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Icon name="folder" />;
  return <img className="i picon" src={`${import.meta.env.DEV ? "http://127.0.0.1:4517" : ""}/project-icons/${id}`} alt="" onError={() => setFailed(true)} />;
}

type SidebarFilter = { show: "all" | "working" | "needs" | "unread"; onlyProject: boolean };
const FILTER_NAMES: Record<SidebarFilter["show"], string> = { all: "All threads", working: "Working", needs: "Needs you", unread: "Unread" };

type Edge = "sidebar" | "panel";

function measurements() {
  const width = window.innerWidth;
  const saved = (key: string, fallback: number) => parseFloat(document.documentElement.style.getPropertyValue(key)) || fallback;
  return { width, side: saved("--side-w", 264), rail: saved("--panel-w", Math.max(300, Math.min(348, width * .26))) };
}

// Preferred widths and visibility survive temporary collapses at high interface zoom.
function useLayout(details: boolean, hasProject: boolean) {
  const [size, measure] = useState(measurements);
  const [preferSide, showSide] = useState(true);
  const [preferRail, showRail] = useState<boolean | null>(null);
  const [recent, setRecent] = useState<Edge>("sidebar");
  const [drawer, setDrawer] = useState<Edge | null>(null);
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  const [sheetWidth, setSheetWidth] = useState(0);
  useLayoutEffect(() => {
    const read = () => measure(measurements());
    window.addEventListener("resize", read);
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    return () => { observer.disconnect(); window.removeEventListener("resize", read); };
  }, []);
  useLayoutEffect(() => {
    if (!sheet) return;
    const read = () => setSheetWidth(sheet.clientWidth);
    const observer = new ResizeObserver(read);
    observer.observe(sheet);
    read();
    return () => observer.disconnect();
  }, [sheet]);
  const sideFits = size.width >= 720 && size.width >= size.side + 452;
  const railFits = size.width >= 940 && size.width >= size.rail + 452;
  const both = size.width >= 940 && size.width >= size.side + size.rail + 440;
  const rail = hasProject && (preferRail ?? details);
  const sideDock = sideFits && preferSide && (both || !rail || !railFits || recent === "sidebar");
  const railDock = railFits && rail && (both || !preferSide || !sideFits || recent === "panel");
  const overlay = drawer === "sidebar" && !sideFits ? drawer : drawer === "panel" && hasProject && !railFits ? drawer : null;
  useLayoutEffect(() => { if (drawer && !overlay) setDrawer(null); }, [drawer, overlay]);
  useLayoutEffect(() => {
    if (!overlay) return;
    const previous = document.activeElement;
    const root = document.querySelector<HTMLElement>(`.app .${overlay}`);
    root?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus({ preventScroll: true }); };
  }, [overlay]);
  const set = (edge: Edge, open: boolean) => {
    const fits = edge === "sidebar" ? sideFits : railFits;
    setDrawer(!fits && open ? edge : null);
    if (!fits) return;
    if (open) setRecent(edge);
    if (edge === "sidebar") showSide(open);
    else showRail(open);
  };
  return {
    sidebar: sideDock || overlay === "sidebar", panelOpen: railDock || overlay === "panel",
    setSidebar: (open: boolean) => set("sidebar", open), setPanel: (open: boolean) => set("panel", open),
    drawer: overlay, dismiss: () => setDrawer(null), setSheet, sheetWidth, setRecent,
  };
}

export function App() {
  const store = useStore();
  const settings = store.settings;
  // The project a new thread will go into. Never guessed: it is the one last worked in, or nothing.
  const [projectId, setProjectId] = useState<string | null>(() => remembered("arcex:project"));
  const [screen, setScreenRaw] = useState<Screen>({ kind: "thread", threadId: null });
  const [last, setLast] = useState<Screen>({ kind: "thread", threadId: null });
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(JSON.parse(remembered("arcex:expanded") ?? "[]") as string[]));
  const layout = useLayout(settings?.showDetails ?? true, screen.kind === "thread" && store.projects.length > 0);
  const { sidebar, panelOpen, setSidebar, setPanel, drawer, sheetWidth } = layout;
  const currentLayout = useRef(layout);
  currentLayout.current = layout;
  const [pairedActive, setPairedActive] = useState(false);
  const [pinReview, setPinReview] = useState(false);
  const [tab, setTab] = useState<PanelTab>("details");
  // What the sheet shows for the open project: the conversation, its changes, or its files.
  const [sheetTab, setSheetTab] = useState<SheetTab>("chat");
  // "Open preview" in a turn shows the project's running app in the side panel.
  useEffect(() => {
    const show = () => {
      currentLayout.current.setPanel(true);
      setTab("browser");
    };
    window.addEventListener(OPEN_PREVIEW, show);
    return () => window.removeEventListener(OPEN_PREVIEW, show);
  }, []);
  useEffect(() => {
    const show = () => setScreen({ kind: "github" });
    window.addEventListener(OPEN_GITHUB, show);
    return () => window.removeEventListener(OPEN_GITHUB, show);
  }, []);
  // A file named in a reply opens in the side panel's file viewer.
  const [openFile, setOpenFile] = useState<{ path: string; line: number | null; nonce: number } | null>(null);
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ path: string; line: number | null }>).detail;
      if (!detail?.path) return;
      currentLayout.current.setPanel(true);
      setTab("details");
      setOpenFile({ path: detail.path, line: detail.line, nonce: Date.now() });
    };
    window.addEventListener(OPEN_FILE, show);
    return () => window.removeEventListener(OPEN_FILE, show);
  }, []);
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [threadAction, setThreadAction] = useState<ThreadAction | null>(null);
  const [undo, setUndo] = useState<{ text: string; undo(): void } | null>(null);
  const lastClosed = useRef<string | null>(null);
  const [palette, setPalette] = useState(false);
  // The feedback dialog, about a thread or about Arcex in general (null).
  const [feedback, setFeedback] = useState<{ threadId: string | null } | null>(null);
  const [fileSearch, setFileSearch] = useState(false);
  useEffect(() => {
    const show = () => setFileSearch(true);
    window.addEventListener(OPEN_FILE_SEARCH, show);
    return () => window.removeEventListener(OPEN_FILE_SEARCH, show);
  }, []);
  useEffect(() => {
    const open = (event: Event) => setFeedback({ threadId: (event as CustomEvent<string | null>).detail ?? null });
    window.addEventListener(OPEN_FEEDBACK, open);
    return () => window.removeEventListener(OPEN_FEEDBACK, open);
  }, []);
  // Pinned projects and snoozed threads are how this computer shows the sidebar, so they live here, not in the engine.
  const [pinnedProjects, setPinnedProjects] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("arcex:pinned-projects") ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const [snoozed, setSnoozed] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem("arcex:snoozed") ?? "{}") as Record<string, number>;
    } catch {
      return {};
    }
  });
  const [showSnoozed, setShowSnoozed] = useState<Set<string>>(new Set());
  const keys = useKeys();
  // S12: folders dropped on the sidebar become projects (or open, if they already are one).
  const [folderDrop, setFolderDrop] = useState(false);
  const addDroppedFolders = async (dropped: File[]) => {
    const same = (a: string, b: string) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
    for (const file of dropped.slice(0, 10)) {
      const folder = window.arcex?.pathOf?.(file);
      if (!folder) continue;
      const known = store.projects.find((p) => same(p.cwd, folder));
      if (known) {
        newThreadIn(known.id);
        continue;
      }
      try {
        const made = await call("project.create", { goal: "", cwd: folder });
        newThreadIn(made.id);
      } catch (error) {
        fail(file.type || /\.[a-z0-9]{1,6}$/i.test(file.name) ? `${file.name} is a file. Drop a folder to add it as a project.` : error);
      }
    }
  };
  // Sidebar filter (S11): which threads show, and whether only the open project does. Remembered.
  const [filter, setFilter] = useState<SidebarFilter>(() => {
    try {
      return { show: "all", onlyProject: false, ...(JSON.parse(localStorage.getItem("arcex:sidebar-filter") ?? "{}") as Partial<SidebarFilter>) };
    } catch {
      return { show: "all", onlyProject: false };
    }
  });
  useEffect(() => localStorage.setItem("arcex:sidebar-filter", JSON.stringify(filter)), [filter]);
  const [, setMinute] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setMinute((value) => value + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => localStorage.setItem("arcex:pinned-projects", JSON.stringify(pinnedProjects)), [pinnedProjects]);
  useEffect(() => localStorage.setItem("arcex:snoozed", JSON.stringify(snoozed)), [snoozed]);
  // A snoozed thread that needs you, or whose time is up, is back.
  const isSnoozed = (t: Thread) => (snoozed[t.id] ?? 0) > Date.now() && t.state !== "needs_you";
  const snooze = (id: string, until: number | null) =>
    setSnoozed((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([key, time]) => key !== id && time > Date.now()));
      if (until) next[id] = until;
      return next;
    });
  const tomorrowMorning = () => {
    const when = new Date();
    when.setDate(when.getDate() + 1);
    when.setHours(9, 0, 0, 0);
    return when.getTime();
  };
  // Split view: a second thread beside the open one.
  const [split, setSplit] = useState<string | null>(null);
  const status = useProviderStatus();
  // The last agent, model and options picked for a new thread, kept across restarts like the other apps do.
  const [choice, setChoiceState] = useState<Choice | null>(() => {
    try {
      const saved = JSON.parse(remembered("arcex:choice") ?? "null") as Choice | null;
      return saved && typeof saved.agentId === "string" ? saved : null;
    } catch {
      return null;
    }
  });
  const setChoice = (next: Choice) => {
    setChoiceState(next);
    try {
      localStorage.setItem("arcex:choice", JSON.stringify(next));
    } catch {
      // Not saved; the pick still applies until the app closes.
    }
  };
  // Text placed in the new-thread box by another screen, such as the toolbox.
  const [seed, setSeed] = useState("");
  // A second agent or model to send a new thread's first message to as well, side by side.
  const [compare, setCompare] = useState<Choice | null>(null);
  // The next new thread works in a separate copy of the project.
  const [separate, setSeparate] = useState(false);
  const { unassignedDraft } = store;

  const overlay = screen.kind === "settings" || screen.kind === "toolbox" || screen.kind === "plugins" || screen.kind === "plan-usage";
  // When an agent uses the browser of the project on screen, show it so the user can watch.
  useEffect(() => {
    if (!store.browse || store.browse.projectId !== projectId || window.innerWidth < 940) return;
    setPanel(true);
    setTab("browser");
  }, [store.browse]);
  /** Moves to a screen, remembering where to return after leaving an overlay. */
  const setScreen = (next: Screen) => {
    layout.dismiss();
    if (screen.kind === "thread" || screen.kind === "new-project") setLast(screen);
    setScreenRaw(next);
  };
  const back = () => setScreenRaw(last);

  const live = useMemo(() => store.threads.filter((t) => !t.archived), [store.threads]);
  const thread = screen.kind === "thread" ? live.find((t) => t.id === screen.threadId) ?? null : null;
  const project = store.projects.find((p) => p.id === (thread?.projectId ?? projectId)) ?? null;
  // When each thread was last looked at. A thread that moved on since, while the user was elsewhere, shows a dot.
  const splitThread = screen.kind === "thread" && split && split !== thread?.id ? live.find((t) => t.id === split) ?? null : null;
  const activeThread = pairedActive && splitThread ? splitThread : thread;
  const [seen, setSeen] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(remembered("arcex:seen") ?? "null") ?? {};
    } catch {
      return {};
    }
  });
  useEffect(() => {
    // The first time, everything already there counts as read.
    if (remembered("arcex:seen") === null && store.threads.length) {
      setSeen(Object.fromEntries(store.threads.map((t) => [t.id, t.updatedAt])));
    }
  }, [store.threads.length > 0]);
  useEffect(() => {
    const mark = () => {
      if (activeThread && document.hasFocus() && sheetTab === "chat" && (seen[activeThread.id] ?? 0) < activeThread.updatedAt) {
        setSeen((current) => ({ ...current, [activeThread.id]: activeThread.updatedAt }));
      }
    };
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [activeThread?.id, activeThread?.updatedAt, sheetTab]);
  useEffect(() => {
    try {
      const known = new Set(store.threads.map((t) => t.id));
      if (store.threads.length) localStorage.setItem("arcex:seen", JSON.stringify(Object.fromEntries(Object.entries(seen).filter(([id]) => known.has(id)))));
    } catch {
      // Not saved; dots may come back after a restart.
    }
  }, [seen]);
  const hasHistory = Object.keys(seen).length > 0;
  const unread = (t: Thread) => t.id !== activeThread?.id && !busy(t) && t.state !== "needs_you" && t.updatedAt > (seen[t.id] ?? (hasHistory ? 0 : Infinity));
  const passes = (t: Thread) =>
    filter.show === "all" ? true
    : filter.show === "working" ? busy(t) && t.state !== "needs_you"
    : filter.show === "needs" ? t.state === "needs_you"
    : unread(t);
  const filtering = filter.show !== "all";
  const returning = live.filter((item) => (!filter.onlyProject || item.projectId === project?.id) &&
    (item.state === "needs_you" || unread(item))).sort((a, b) => b.updatedAt - a.updatedAt);
  const groups = [
    { label: "Decisions", action: "Respond", items: returning.filter((item) => item.state === "needs_you") },
    { label: "Failures", action: "Inspect", items: returning.filter((item) => item.state === "failed" || item.state === "interrupted") },
    { label: "Ready to review", action: "Review", items: returning.filter((item) => item.state === "idle") },
  ].filter((group) => group.items.length);
  const threads = useMemo(() => live.filter((t) => t.projectId === project?.id), [live, project?.id]);
  useEffect(() => {
    showTimelines(thread?.id, splitThread?.id);
  }, [thread?.id, splitThread?.id, store.status]);
  // Side threads open beside the thread on screen.
  useEffect(() => {
    const beside = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (id && id !== thread?.id) setSplit(id);
    };
    window.addEventListener(OPEN_BESIDE, beside);
    return () => window.removeEventListener(OPEN_BESIDE, beside);
  }, [thread?.id]);
  useEffect(() => {
    const show = (event: Event) => {
      const t = store.threads.find((entry) => entry.id === (event as CustomEvent<string>).detail);
      if (t) openThread(t);
      else setScreen({ kind: "thread", threadId: (event as CustomEvent<string>).detail });
    };
    window.addEventListener(OPEN_THREAD, show);
    return () => window.removeEventListener(OPEN_THREAD, show);
  }, [store.threads]);
  const view: Screen = store.projects.length === 0 && screen.kind === "thread" ? { kind: "new-project" } : screen;
  const compactPair = !!splitThread && sheetWidth < 880;
  const beside = pinReview && sheetWidth >= 880 && !splitThread && sheetTab !== "chat";
  useEffect(() => setPairedActive(false), [thread?.id, splitThread?.id]);
  const preferred = status?.find((agent) => agent.id === settings?.defaultProvider);
  const namedDefault = store.agents.some((agent) => agent.id === settings?.defaultProvider && agent.providerFamily);
  const alternative = !namedDefault && preferred && (!preferred.installed || preferred.signedIn === false)
    ? store.agents.find((agent) => !agent.disabled && status?.some((entry) => entry.id === agent.id && entry.installed && entry.signedIn === true))
    : undefined;
  const picked: Choice = choice && store.agents.some((agent) => agent.id === choice.agentId && !agent.disabled)
    ? choice
    : { agentId: alternative?.id ?? settings?.defaultProvider ?? "claude", model: alternative ? null : settings?.defaultModel ?? null };

  setAgents(store.agents);
  if (settings) prefs.sendWith = settings.sendWith;

  // Theme, including following the system setting.
  const [systemIsDark, setSystemIsDark] = useState(systemDark.matches);
  useEffect(() => {
    const onChange = () => setSystemIsDark(systemDark.matches);
    systemDark.addEventListener("change", onChange);
    return () => systemDark.removeEventListener("change", onChange);
  }, []);
  const theme = settings?.theme === "system" ? (systemIsDark ? "dark" : "light") : settings?.theme ?? "dark";
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.arcex?.setTheme(theme);
  }, [theme]);

  // X7: interface size, conversation text size and the code font.
  const zoom = settings?.zoom ?? 100;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  useEffect(() => {
    const root = document.documentElement;
    if (window.arcex?.setZoom) window.arcex.setZoom(zoom / 100);
    else root.style.setProperty("zoom", zoom === 100 ? "" : String(zoom / 100));
    root.dataset.text = settings?.textSize ?? "default";
    const font = settings?.codeFont?.trim();
    if (font) root.style.setProperty("--mono", `"${font}", "Geist Mono", ui-monospace, monospace`);
    else root.style.removeProperty("--mono");
  }, [zoom, settings?.textSize, settings?.codeFont]);
  useEffect(() => {
    const step = (direction: number) => {
      const sizes = ZOOM_STEPS;
      const current = zoomRef.current;
      const next = direction === 0 ? 100 : direction > 0 ? sizes.find((size) => size > current) ?? sizes.at(-1)! : [...sizes].reverse().find((size) => size < current) ?? sizes[0]!;
      if (next !== current) call("settings.set", { zoom: next }).catch(() => {});
    };
    window.arcex?.onZoomKey?.(step);
    const onKey = (event: KeyboardEvent) => {
      if (window.arcex?.onZoomKey || !(event.ctrlKey || event.metaKey) || event.altKey) return;
      const direction = event.key === "=" || event.key === "+" ? 1 : event.key === "-" ? -1 : event.key === "0" ? 0 : null;
      if (direction === null) return;
      event.preventDefault();
      step(direction);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (project) localStorage.setItem("arcex:project", project.id);
  }, [project?.id]);
  useEffect(() => localStorage.setItem("arcex:expanded", JSON.stringify([...expanded])), [expanded]);
  const providerIds = store.agents.filter((agent) => !agent.disabled).map((agent) => agent.id).join(",");
  const checkedProviders = useRef(new Set<string>());
  useEffect(() => {
    if (store.status !== "ready") {
      checkedProviders.current.clear();
      clearProviderStatus();
      return;
    }
    const enabled = new Set(providerIds.split(",").filter(Boolean));
    for (const id of enabled) {
      if (!checkedProviders.current.has(id)) void checkProvider(id).catch(() => {});
    }
    checkedProviders.current = enabled;
  }, [store.status, providerIds]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), 8000);
    return () => clearTimeout(timer);
  }, [undo]);
  const overlayRef = useRef(overlay);
  overlayRef.current = overlay;
  const backRef = useRef(back);
  backRef.current = back;
  const screenRef = useRef(setScreen);
  screenRef.current = setScreen;
  const terminalOn = useRef(false);
  terminalOn.current = settings?.terminal ?? false;
  // Alt+Up and Alt+Down step through threads in sidebar order: projects as listed, pinned first, then newest.
  // Ctrl+Shift+T opens the thread you last left, archived or not.
  const reopenRef = useRef(() => {});
  reopenRef.current = () => {
    const t = store.threads.find((entry) => entry.id === lastClosed.current);
    if (!t) return;
    if (t.deletedAt) void call("thread.restoreDeleted", { threadId: t.id }).then(openThread).catch(fail);
    else if (t.archived) void call("thread.update", { threadId: t.id, archived: false }).then(openThread).catch(fail);
    else openThread(t);
  };
  const leftThread = useRef<string | null>(null);
  useEffect(() => {
    if (leftThread.current && leftThread.current !== thread?.id) lastClosed.current = leftThread.current;
    leftThread.current = thread?.id ?? null;
  }, [thread?.id]);
  const stepThread = useRef((_by: number) => {});
  stepThread.current = (by: number) => {
    const order = store.projects.flatMap((p) => live.filter((t) => t.projectId === p.id).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt));
    if (!order.length) return;
    const at = order.findIndex((t) => t.id === thread?.id);
    const next = order[at === -1 ? (by > 0 ? 0 : order.length - 1) : (at + by + order.length) % order.length]!;
    openThread(next);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const layout = currentLayout.current;
      if (event.key === "Escape" && layout.drawer && !document.querySelector(".mpop, .menu, .palette")) {
        layout.dismiss();
        return;
      }
      if (event.key === "Escape" && overlayRef.current && !document.querySelector(".mpop, .menu, .palette")) return backRef.current();
      // X6: shortcuts come from the keymap, which the user can change. A shortcut being recorded is left alone.
      if (document.querySelector(".keyrecord")) return;
      const action = actionOf(event);
      if (!action || action === "find") return;
      if (action === "prevThread" || action === "nextThread") {
        if (document.querySelector(".mpop, .menu, .palette")) return;
        stepThread.current(action === "prevThread" ? -1 : 1);
      }
      else if (action === "sidebar") layout.setSidebar(!layout.sidebar);
      else if (action === "panel") layout.setPanel(!layout.panelOpen);
      else if (action === "newThread") screenRef.current({ kind: "thread", threadId: null });
      else if (action === "settings") screenRef.current({ kind: "settings", section: "general" });
      else if (action === "palette") setPalette((open) => !open);
      else if (action === "shortcuts") screenRef.current({ kind: "settings", section: "shortcuts" });
      else if (action === "focusBox") document.querySelector<HTMLTextAreaElement>(".pane.active .composer textarea, .single .composer textarea")?.focus();
      else if (action === "reopen") reopenRef.current();
      else if (action === "searchFiles") setFileSearch(true);
      else if (action === "snip") void snipToDraft();
      else if (action === "terminal") {
        if (!terminalOn.current) return;
        layout.setPanel(true);
        setTab("terminal");
      }
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // D6: arcex://new?project=<folder or name>&prompt=<text> opens a new thread in that project with the message filled
  // in (never sent); arcex://open?project=... just opens the project. A link can come from any web page, so it only
  // ever fills the box.
  const linkRef = useRef((_url: string) => {});
  linkRef.current = (raw: string) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return fail("That Arcex link isn't valid.");
    }
    const action = (url.hostname || url.pathname.replace(/^\/+/, "").split("/")[0] || "").toLowerCase();
    if (url.protocol !== "arcex:" || (action !== "new" && action !== "open")) return fail("That Arcex link isn't one Arcex knows.");
    const wanted = (url.searchParams.get("project") ?? "").trim().slice(0, 1000);
    const norm = (value: string) => value.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
    const target = wanted ? store.projects.find((p) => norm(p.cwd) === norm(wanted)) ?? store.projects.find((p) => p.name.toLowerCase() === wanted.toLowerCase()) : null;
    if (wanted && !target) return fail(`The link is for “${wanted.slice(0, 80)}”, which isn't one of your projects. Add it first, then open the link again.`);
    if (target) pickProject(target.id);
    setScreen({ kind: "thread", threadId: null });
    const prompt = (url.searchParams.get("prompt") ?? "").slice(0, 5000);
    if (action === "new" && prompt.trim()) setTimeout(() => window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: prompt })), 150);
  };
  useEffect(() => {
    const onLink = (event: Event) => linkRef.current(String((event as CustomEvent<string>).detail));
    window.addEventListener(OPEN_LINK, onLink);
    if (store.status === "ready") window.arcex?.onOpenLink?.((url) => window.dispatchEvent(new CustomEvent(OPEN_LINK, { detail: url })));
    return () => window.removeEventListener(OPEN_LINK, onLink);
  }, [store.status]);
  // D7: the desktop app keeps the computer awake while threads work, and asks before quitting.
  const workingCount = store.threads.filter((t) => busy(t)).length;
  useEffect(() => {
    window.arcex?.setWorking?.(workingCount, settings?.keepAwake !== false);
  }, [workingCount, settings?.keepAwake]);
  useEffect(() => window.arcex?.setBackground?.(settings?.background === true), [settings?.background]);
  useEffect(() => window.arcex?.setUpdateTrack?.(settings?.updateTrack ?? "stable"), [settings?.updateTrack]);
  // Tell the user when a thread finishes or needs them while they are looking elsewhere, and tell screen readers
  // always (D13), in a polite live region that speaks without moving focus.
  const lastStates = useRef(new Map<string, Thread["state"]>());
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const spoken: string[] = [];
    for (const t of store.threads) {
      const before = lastStates.current.get(t.id);
      lastStates.current.set(t.id, t.state);
      if (!before || before === t.state) continue;
      const wasBusy = before === "working" || before === "starting" || before === "needs_you" || before === "stopping";
      // A failure says why when the reason has arrived, so "Failed" never reads like "Finished".
      const failed = t.state === "failed" || t.state === "interrupted" ? `${stateLabel(t)}${t.failureReason ? `: ${t.failureReason}` : ""}` : null;
      const body = t.state === "needs_you" ? "Needs your OK to continue" : t.state === "idle" && wasBusy ? "Finished" : failed;
      if (!body) continue;
      spoken.push(`${t.title}: ${body}.`);
      if (settings?.notify && !document.hasFocus() && "Notification" in window && Notification.permission === "granted") new Notification(t.title, { body });
    }
    if (spoken.length) {
      // Emptied first, so the same words twice in a row are still read out.
      setAnnouncement("");
      setTimeout(() => setAnnouncement(spoken.join(" ")), 100);
    }
  }, [store.threads, settings?.notify]);

  const fail = (error: unknown) => setToast(error instanceof Error ? error.message : String(error));
  // K17: drag out part of the screen; it lands in the message box as an image, like a pasted one.
  const snipToDraft = async () => {
    if (!window.arcex?.snip) return;
    try {
      const png = await window.arcex.snip();
      if (!png) return;
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const file = new File([bytes], "screenshot.png", { type: "image/png" });
      window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: { text: "", files: [file] } }));
    } catch (error) {
      fail(error);
    }
  };
  const actions: Actions = {
    fail,
    prompt: (id, text, attachments) => call("thread.prompt", { threadId: id, text, attachments }),
    cancel: (id) => call("thread.cancel", { threadId: id }).catch(fail),
    answer: (id, itemId, optionId) => call("ask.answer", { threadId: id, itemId, optionId }).catch(fail),
  };
  const openThread = (t: Thread) => {
    setPairedActive(false);
    setProjectId(t.projectId);
    setExpanded((open) => new Set(open).add(t.projectId));
    setSheetTab("chat");
    setScreen({ kind: "thread", threadId: t.id });
  };
  const newThreadIn = (id: string | null) => {
    if (id) pickProject(id);
    setScreen({ kind: "thread", threadId: null });
  };
  const pickProject = (id: string) => {
    const files = store.draftFiles[""] ?? [];
    if (files.length + (store.draftFiles[id]?.length ?? 0) > 10) {
      fail("The combined draft would have more than 10 files. Remove some files first.");
      return;
    }
    if (unassignedDraft) {
      const existing = store.drafts[id];
      if (existing && existing.length + unassignedDraft.length + 2 > 20_000) {
        fail("This project already has a long draft. Send or clear it before moving the other draft here.");
        return;
      }
      saveDraft({ projectId: id }, [existing, unassignedDraft].filter(Boolean).join("\n\n"));
      setUnassignedDraft("");
    }
    if (files.length) {
      setDraftFiles(store.account?.id, id, current => [...current, ...files]);
      setDraftFiles(store.account?.id, "", []);
    }
    setProjectId(id);
  };
  const startThread = async (text: string, attachments: string[] = [], also: Choice | null = null, copy = false) => {
    if (!project) throw new Error("Choose a project for this thread.");
    const created = await call("thread.create", { projectId: project.id, provider: picked.agentId, model: picked.model, choices: picked.choices ?? {}, text, attachments, ...(copy ? { separate: true } : {}) });
    if (copy) setSeparate(false);
    if (also) {
      // The same message to a second agent or model, opened beside the first. Both work in the same project folder.
      setCompare(null);
      const second = await call("thread.create", { projectId: project.id, provider: also.agentId, model: also.model, choices: also.choices ?? {}, text, attachments, ...(copy ? { separate: true } : {}) }).catch((error) => {
        fail(error);
        return null;
      });
      if (second) setSplit(second.id);
    }
    void call("settings.set", { defaultProvider: picked.agentId, defaultModel: picked.model }).catch(() => {});
    setSeed("");
    setExpanded((open) => new Set(open).add(project.id));
    setScreen({ kind: "thread", threadId: created.id });
  };
  // P12: a side panel tab in its own window asks this window to open threads and drafts, where the conversation is.
  const fromPanel = useRef<(message: PanelMessage) => void>(() => {});
  fromPanel.current = (message) => {
    if (message.kind === "open") {
      const t = live.find((entry) => entry.id === message.threadId);
      if (t) openThread(t);
    } else if (message.kind === "review" && message.projectId === project?.id) {
      void startThread(message.prompt ?? REVIEW_PROMPT).catch(fail);
    } else if (store.projects.some((entry) => entry.id === message.projectId)) {
      pickProject(message.projectId);
      setSeed(message.kind === "draft" ? message.text : (message.prompt ?? REVIEW_PROMPT));
      setScreen({ kind: "thread", threadId: null });
    }
    window.focus();
  };
  useEffect(() => {
    const channel = new BroadcastChannel(PANEL_CHANNEL);
    channel.onmessage = (event: MessageEvent<PanelMessage>) => fromPanel.current(event.data);
    return () => channel.close();
  }, []);
  const leaveIfOpen = (t: Thread) => {
    lastClosed.current = t.id;
    if (thread?.id === t.id) setScreen({ kind: "thread", threadId: null });
  };
  const archiveThread = async (t: Thread) => {
    try {
      await call("thread.update", { threadId: t.id, archived: true });
      leaveIfOpen(t);
      setUndo({ text: `Archived “${t.title}”.`, undo: () => void call("thread.update", { threadId: t.id, archived: false }).then(() => openThread(t)).catch(fail) });
    } catch (error) {
      fail(error);
    }
  };
  const deleteThread = async (t: Thread) => {
    try {
      await call("thread.remove", { threadId: t.id });
      leaveIfOpen(t);
      setUndo({
        text: `Moved “${t.title}” to Recently deleted.`,
        undo: () => void call("thread.restoreDeleted", { threadId: t.id }).then(openThread).catch(fail),
      });
    } catch (error) { fail(error); }
  };
  const threadMenu = (t: Thread) => [
    {
      label: "Rename",
      run: () => {
        setSidebar(true);
        setExpanded((open) => new Set(open).add(t.projectId));
        setRenaming(t.id);
      },
    },
    ...(t.id !== thread?.id && screen.kind === "thread" ? [{ label: "Open beside", run: () => setSplit(t.id) }] : []),
    ...(isSnoozed(t)
      ? [{ label: "Wake now", run: () => snooze(t.id, null) }]
      : [
          { label: "Snooze for an hour", run: () => snooze(t.id, Date.now() + 3_600_000) },
          { label: "Snooze until tomorrow", run: () => snooze(t.id, tomorrowMorning()) },
        ]),
    ...(t.folders.length < 5 ? [{ label: "Add a folder…", run: () => void addThreadFolder(t, fail) }] : []),
    { label: "Fork", run: () => void forkThread(t.id).catch(fail) },
    ...(!t.copy ? [{ label: "Move to a separate copy…", run: () => setThreadAction({ thread: t, kind: "move" }) }] : []),
    { label: "Fork into a separate copy", run: () => void forkThread(t.id, undefined, true).catch(fail) },
    { label: "Copy as Markdown", run: () => void copyThread(t, projectName(t.projectId)).catch(fail) },
    { label: "Save as Markdown…", run: () => void saveThread(t, projectName(t.projectId)).catch(fail) },
    { label: "Send feedback about this thread…", run: () => setFeedback({ threadId: t.id }) },
    { label: t.pinned ? "Unpin" : "Pin to top", run: () => void call("thread.update", { threadId: t.id, pinned: !t.pinned }).catch(fail) },
    { label: "Archive", run: () => void archiveThread(t) },
    { label: "Delete…", danger: true, run: () => setThreadAction({ thread: t, kind: "delete" }) },
  ];

  // Everything Ctrl+K can reach. Threads waiting on the user come first, so one place lists them all.
  const projectName = (id: string) => store.projects.find((p) => p.id === id)?.name ?? "";
  const threadEntry = (t: Thread, group: string, hint?: string): PaletteEntry => ({
    id: `thread:${t.id}`,
    group,
    label: t.title,
    hint: hint ?? [projectName(t.projectId), stateLabel(t)].filter(Boolean).join(" · "),
    icon: "chat",
    run: () => openThread(t),
  });
  const paletteEntries = (): PaletteEntry[] => {
    const byRecent = [...live].sort((a, b) => b.updatedAt - a.updatedAt);
    const waiting = byRecent.filter((t) => t.state === "needs_you");
    const settingsAt = (section: Section, label: string, icon = "gear"): PaletteEntry => ({ id: `settings:${section}`, group: "Settings", label, icon, run: () => setScreen({ kind: "settings", section }) });
    return [
      ...waiting.map((t) => threadEntry(t, "Needs you")),
      { id: "new-thread", group: "Actions", label: "New thread", icon: "plus", keys: shown(keys.newThread), run: () => newThreadIn(project?.id ?? null) },
      ...(window.arcex?.snip ? [{ id: "snip", group: "Actions", label: "Screenshot part of the screen into the message box", icon: "snip", keys: shown(keys.snip), run: () => void snipToDraft() }] : []),
      { id: "new-project", group: "Actions", label: "New project", icon: "folder", run: () => setScreen({ kind: "new-project" }) },
      ...(project ? [{ id: "review", group: "Actions", label: `Review unsaved changes in ${project.name}`, icon: "search", run: () => void startThread(REVIEW_PROMPT).catch(fail) }] : []),
      { id: "sidebar", group: "Actions", label: sidebar ? "Hide sidebar" : "Show sidebar", icon: "sidebar", keys: shown(keys.sidebar), run: () => setSidebar(!sidebar) },
      ...(project ? [
        { id: "details", group: "Actions", label: panelOpen && tab === "details" ? "Hide details panel" : "Show details panel", icon: "panel", keys: shown(keys.panel), run: () => { setPanel(!(panelOpen && tab === "details")); setTab("details"); } },
        { id: "browser", group: "Actions", label: "Show the project's browser", icon: "globe", run: () => { setPanel(true); setTab("browser"); } },
        { id: "github", group: "Actions", label: "Pull requests and issues", icon: "branch", run: () => setScreen({ kind: "github" }) },
        ...(settings?.terminal ? [{ id: "terminal", group: "Actions", label: "Show the terminal", icon: "code", keys: shown(keys.terminal), run: () => { setPanel(true); setTab("terminal"); } }] : []),
      ] : []),
      { id: "toolbox", group: "Actions", label: "Open the toolbox", icon: "box", run: () => setScreen({ kind: "toolbox" }) },
      { id: "plan-usage", group: "Actions", label: "Accounts and usage", icon: "target", words: "plan usage quota limits remaining reset 5-hour weekly accounts sign in", run: () => setScreen({ kind: "plan-usage" }) },
      { id: "plugins", group: "Actions", label: "Plugins", icon: "grid", words: "marketplace extensions skills install", run: () => setScreen({ kind: "plugins" }) },
      { id: "schedules", group: "Actions", label: "Schedules", icon: "bell", run: () => setScreen({ kind: "schedules" }) },
      ...(project ? [{ id: "grep", group: "Actions", label: "Search in files", icon: "search", run: () => setFileSearch(true) }] : []),
    ...(thread ? [{ id: "fork", group: "Actions", label: "Fork this thread", icon: "branch", run: () => void forkThread(thread.id).catch(fail) }] : []),
    { id: "feedback", group: "Actions", label: thread ? "Send feedback about this thread" : "Send feedback", icon: "chat", run: () => setFeedback({ threadId: thread?.id ?? null }) },
      ...(["dark", "light", "system"] as const).filter((value) => value !== settings?.theme).map((value) => ({
        id: `theme:${value}`, group: "Actions", label: value === "system" ? "Match the system theme" : `Switch to ${value} theme`, icon: value === "light" ? "sun" : "moon",
        run: () => void call("settings.set", { theme: value }).catch(fail),
      })),
      ...byRecent.filter((t) => t.state !== "needs_you").map((t) => threadEntry(t, "Threads")),
      ...store.projects.map((p) => ({ id: `project:${p.id}`, group: "Projects", label: p.name, hint: "New thread here", icon: "folder", run: () => newThreadIn(p.id) })),
      settingsAt("general", "General settings", "gear"),
      settingsAt("agents", "Agents and sign-in", "layers"),
      settingsAt("skills", "Skills and hooks", "spark"),
      settingsAt("memory", "Memory and personal instructions", "edit"),
      settingsAt("appearance", "Appearance", "sun"),
      settingsAt("voice", "Voice dictation", "mic"),
      settingsAt("notifications", "Notifications", "bell"),
      settingsAt("projects", "Projects and instructions for agents", "folder"),
      settingsAt("archived", "Archived threads", "box"),
      settingsAt("shortcuts", "Keyboard shortcuts", "sliders"),
      settingsAt("profile", "Profile and account", "chat"),
      settingsAt("about", "About Arcex", "spark"),
      ...SETTINGS_INDEX.map(([section, label, words]) => ({
        id: `setting:${section}:${label}`, group: "Settings", label, hint: SECTION_NAMES[section], words, icon: "gear", searchOnly: true,
        run: () => { setScreen({ kind: "settings", section }); showSetting(label); },
      })),
    ];
  };

  const connectionNotice = store.accountRecovery?.offline
    ? <div className="connection" role="status"><span className="dot needs" />Can’t reach Arcex Accounts. Retrying…</div>
    : store.status === "lost"
    ? <div className="connection problem" role="status"><span className="dot needs" />Still reconnecting to the Arcex engine. <button className="btn" onClick={() => void reconnect().catch(fail)}>Try now</button></div>
    : store.status === "reconnecting" ? <div className="connection" role="status"><span className="dot working" />Reconnecting…</div> : null;
  if (store.workspaceProblem) return <main className="settings"><h2>Arcex could not open this workspace</h2><BackupSettings fail={fail} />{toast && <p role="alert">{toast}</p>}</main>;
  if (!settings || !store.about) return <div className="lost">{store.status === "lost" ? connectionNotice : <span className="starting" role="status">Starting Arcex…</span>}{toast && <p role="alert">{toast}</p>}</div>;

  const showPanel = panelOpen && !!project && view.kind === "thread";
  const welcoming = view.kind === "new-project" && store.projects.length === 0 && !!settings && !settings.welcomed && store.status === "ready";
  const title = welcoming ? "Welcome" : view.kind === "toolbox" ? "Toolbox" : view.kind === "plan-usage" ? "Accounts and usage" : view.kind === "schedules" ? "Schedules" : view.kind === "plugins" ? "Plugins" : view.kind === "github" ? "Pull requests and issues" : view.kind === "new-project" ? "New project" : view.kind === "settings" ? "Settings" : thread ? thread.title : "New thread";
  const needle = query.trim().toLowerCase();
  const place: Place | null = view.kind === "thread" || view.kind === "new-project" ? "threads" : view.kind === "schedules" ? "schedules" : view.kind === "plugins" ? "plugins" : view.kind === "toolbox" ? "tools" : view.kind === "plan-usage" ? "usage" : null;
  const go = (to: Place) => {
    layout.dismiss();
    if (to === "threads") {
      setSheetTab("chat");
      if (place !== "threads") setScreenRaw(last.kind === "thread" || last.kind === "new-project" ? last : { kind: "thread", threadId: null });
    } else setScreen({ kind: to === "schedules" ? "schedules" : to === "tools" ? "toolbox" : to === "plugins" ? "plugins" : "plan-usage" });
  };

  return (
    <div className={["app", window.arcex && "desktop", window.arcex?.platform === "darwin" && "mac", (!sidebar || drawer === "sidebar") && "noside", drawer && `drawer-${drawer}`].filter(Boolean).join(" ")}>
      <div style={{ position: "absolute", width: 0, height: 0 }} dangerouslySetInnerHTML={{ __html: sprite }} />
      <div className="sronly" role="status" aria-live="polite" aria-atomic="true">{announcement}</div>

      <Titlebar
        sidebar={sidebar}
        toggleSidebar={() => setSidebar(!sidebar)}
        sidebarKey={shown(keys.sidebar)}
        projects={store.projects}
        project={project}
        pickProject={(id) => { setSheetTab("chat"); newThreadIn(id); }}
        newProject={() => setScreen({ kind: "new-project" })}
        place={place}
        go={go}
        threads={live}
        open={openThread}
        find={() => setPalette(true)}
        findKey={shown(keys.palette)}
        settings={() => setScreen({ kind: "settings", section: "general" })}
      />
      {drawer && <button className="drawer-shade" tabIndex={-1} aria-label="Close overlay" onClick={layout.dismiss} />}
      <aside inert={drawer === "panel"} onPointerDown={() => layout.setRecent("sidebar")} className={sidebar ? "sidebar" : "sidebar shut"}>
        <div className="sidetop">
          {drawer === "sidebar" && <button className="icon" aria-label="Close navigation" onClick={layout.dismiss}><Icon name="x" /></button>}
          <button className="newbtn" onClick={() => newThreadIn(null)}>
            <Icon name="plus" /> New thread <kbd>{shown(keys.newThread)}</kbd>
          </button>
        </div>
        <div
          className={folderDrop ? "tree dropping" : "tree"}
          onDragOver={(event) => {
            if (!window.arcex?.pathOf || !event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setFolderDrop(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFolderDrop(false);
          }}
          onDrop={(event) => {
            if (!window.arcex?.pathOf || !event.dataTransfer.files.length) return;
            event.preventDefault();
            setFolderDrop(false);
            void addDroppedFolders([...event.dataTransfer.files]);
          }}
        >
          <nav className="drawer-places" aria-label="Places">
            {(["threads", "schedules", "tools", "plugins", "usage"] as const).map((id) => (
              <button key={id} aria-current={place === id ? "page" : undefined} onClick={() => go(id)}>{id === "tools" ? "Toolbox" : id}</button>
            ))}
          </nav>
          {!!groups.length && (
            <details className="returning" open={groups[0]?.label === "Decisions"}>
              <summary>While you were away <span>{groups.reduce((count, group) => count + group.items.length, 0)}</span></summary>
              <small className="trunc">{store.about.machine?.host ?? window.arcex?.remote ?? "This computer"} · {store.account?.handle}</small>
              {groups.map((group) => (
                <section key={group.label}>
                  <h3>{group.label}</h3>
                  {group.items.map((item) => (
                    <button key={item.id} onClick={() => openThread(item)} title={item.title}>
                      <span className={dotClass(item) ?? "dot unread"} />
                      <span className="trunc">{item.title}</span>
                      <small className="trunc">{nameOf(item.provider)} · {group.action}</small>
                    </button>
                  ))}
                </section>
              ))}
            </details>
          )}
          <div className="label heading">
            <span className="trunc">{filtering || filter.onlyProject ? `Projects · ${[filter.onlyProject ? "this one" : "", filtering ? FILTER_NAMES[filter.show].toLowerCase() : ""].filter(Boolean).join(", ")}` : "Projects"}</span>
            <span className="headtools">
            <Menu
              label="Filter threads"
              icon="sliders"
              items={[
                ...(Object.keys(FILTER_NAMES) as SidebarFilter["show"][]).map((show) => ({ label: FILTER_NAMES[show], checked: filter.show === show, run: () => setFilter((current) => ({ ...current, show })) })),
                { label: "Only the open project", checked: filter.onlyProject, run: () => setFilter((current) => ({ ...current, onlyProject: !current.onlyProject })) },
              ]}
            />
            <button className="icon" aria-label="New project" title="New project" onClick={() => setScreen({ kind: "new-project" })}>
              <Icon name="plus" />
            </button>
            </span>
          </div>
          {store.projects.length === 0 && <div className="none flat">Start your first project to see it here.</div>}
          {[...store.projects].filter((p) => !filter.onlyProject || p.id === project?.id).sort((a, b) => Number(pinnedProjects.includes(b.id)) - Number(pinnedProjects.includes(a.id))).map((p) => {
            const projectMenu = [
              { label: "New thread", run: () => newThreadIn(p.id) },
              pinnedProjects.includes(p.id)
                ? { label: "Unpin", run: () => setPinnedProjects((current) => current.filter((id) => id !== p.id)) }
                : { label: "Pin to top", run: () => setPinnedProjects((current) => [...current.filter((id) => id !== p.id), p.id]) },
              { label: expanded.has(p.id) ? "Collapse" : "Expand", run: () => setExpanded((current) => { const next = new Set(current); if (next.has(p.id)) next.delete(p.id); else next.add(p.id); return next; }) },
              { label: "Copy folder path", run: () => void navigator.clipboard.writeText(p.cwd).catch(fail) },
              { label: "Project settings", run: () => { pickProject(p.id); setScreen({ kind: "settings", section: "projects" }); } },
            ];
            const all = live.filter((t) => t.projectId === p.id).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
            const sleeping = all.filter((t) => isSnoozed(t) && t.id !== thread?.id);
            const awake = showSnoozed.has(p.id) ? all : all.filter((t) => !sleeping.includes(t));
            const mine = nestSide((needle ? all.filter((t) => t.title.toLowerCase().includes(needle)) : filtering ? all : awake).filter(passes));
            const shownIds = new Set(mine.map((t) => t.id));
            if ((needle || filtering) && mine.length === 0) return null;
            const open = Boolean(needle) || filtering || expanded.has(p.id);
            const attention = all.some((t) => t.state === "needs_you") ? "dot needs" : all.some(busy) ? "dot working" : null;
            return (
              <div key={p.id} className={open ? "group open" : "group"}>
                <div className="row phead" onContextMenu={contextMenu(projectMenu)}>
                  <button
                    className="ptoggle"
                    aria-expanded={open}
                    onClick={() =>
                      setExpanded((current) => {
                        const next = new Set(current);
                        if (open) next.delete(p.id);
                        else next.add(p.id);
                        return next;
                      })
                    }
                  >
                    <Icon name="chev" /> <ProjectIcon id={p.id} /> <span className="trunc">{p.name}</span>
                    {pinnedProjects.includes(p.id) && <span className="pinmark" role="img" aria-label="Pinned"><Icon name="pin" /></span>}
                    {!open && attention && <span className={attention} />}
                    {!open && !attention && all.length > 0 && <span className="when">{all.length}</span>}
                  </button>
                  <button className="icon padd" aria-label={`New thread in ${p.name}`} title={`New thread in ${p.name}`} onClick={() => newThreadIn(p.id)}>
                    <Icon name="plus" />
                  </button>
                  <Menu label={`Options for ${p.name}`} items={projectMenu} />
                </div>
                {open && all.length === 0 && (
                  <button className="none link" onClick={() => newThreadIn(p.id)}>
                    Start the first thread
                  </button>
                )}
                {open &&
                  mine.map((t) => {
                    const dot = dotClass(t) ?? (unread(t) ? "dot unread" : null);
                    if (renaming === t.id) {
                      return (
                        <input
                          key={t.id}
                          className="rename"
                          autoFocus
                          defaultValue={t.title}
                          maxLength={80}
                          aria-label="Thread name"
                          onFocus={(event) => event.currentTarget.select()}
                          onBlur={(event) => {
                            const name = event.currentTarget.value.trim();
                            if (name && name !== t.title) call("thread.update", { threadId: t.id, title: name }).catch(fail);
                            setRenaming(null);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") event.currentTarget.blur();
                            if (event.key === "Escape") setRenaming(null);
                          }}
                        />
                      );
                    }
                    return (
                      <div key={t.id} className={t.parentId && shownIds.has(t.parentId) ? "row thread side" : "row thread"} aria-current={t.id === thread?.id} onContextMenu={contextMenu(threadMenu(t))}>
                        <button className="thread-select" aria-current={t.id === thread?.id} title={stateLabel(t) || t.title} draggable onDragStart={(event) => dragMention(event, threadMention(t.id))} onClick={() => openThread(t)}>
                          <Icon name="chat" />
                          <span className={dot === "dot unread" ? "trunc unread" : "trunc"}>{t.title}</span>
                          {dot ? <span className={dot} aria-label={stateLabel(t) || "New activity"} role="img" /> : isSnoozed(t) ? <span className="when" title={`Snoozed until ${new Date(snoozed[t.id]!).toLocaleString()}`}>snoozed</span> : t.pinned ? <span className="pinmark" role="img" aria-label="Pinned"><Icon name="pin" /></span> : <span className="when">{ago(t.updatedAt)}</span>}
                        </button>
                        <Menu label={`Options for ${t.title}`} items={threadMenu(t)} />
                      </div>
                    );
                  })}
                {open && !needle && !filtering && sleeping.length > 0 && (
                  <button
                    className="none link"
                    onClick={() =>
                      setShowSnoozed((current) => {
                        const next = new Set(current);
                        if (next.has(p.id)) next.delete(p.id);
                        else next.add(p.id);
                        return next;
                      })
                    }
                  >
                    {showSnoozed.has(p.id) ? "Hide snoozed" : `${plural(sleeping.length, "snoozed thread")}`}
                  </button>
                )}
              </div>
            );
          })}
          {needle && !live.some((t) => t.title.toLowerCase().includes(needle)) && <div className="none flat">No thread matches "{query}".</div>}
          {!needle && filtering && !live.some((t) => passes(t) && (!filter.onlyProject || t.projectId === project?.id)) && (
            <div className="none flat">
              {filter.show === "needs" ? "Nothing needs you right now." : filter.show === "working" ? "No thread is working." : "Nothing unread."} <button className="link" onClick={() => setFilter((current) => ({ ...current, show: "all" }))}>Show all</button>
            </div>
          )}
        </div>
        <UpdateButton fail={fail} working={store.threads.filter(busy).length} />
        <Resizer name="side-w" edge="right" min={220} max={() => Math.min(460, window.innerWidth - 640)} label="Resize the sidebar" />
        {store.status === "ready" && <SideUsage agents={store.agents} open={() => setScreen({ kind: "plan-usage" })} fail={fail} />}
        <div className="foot">
          <button className="row profile" title="Profile and settings" onClick={() => setScreen({ kind: "settings", section: "profile" })}>
            <span className="avatar">{initials(settings.name)}</span>
            <span className="trunc">{settings.name.trim() || "Your profile"}</span>
            <Icon name="gear" />
          </button>
        </div>
      </aside>

      <section className="main" inert={drawer === "sidebar"} onPointerDown={(event) => {
        if ((event.target as Element).closest(".panel")) layout.setRecent("panel");
      }}>
        <div className="sheet" ref={layout.setSheet} inert={drawer === "panel"}>
        <header className="top">
          {overlay && (
            <button className="backbtn" onClick={back}>
              <Icon name="back" /> Back <kbd>Esc</kbd>
            </button>
          )}
          <nav className="crumbs" aria-label="Where you are">
          {project && view.kind === "thread" && (
            <>
              <button className="crumb" title={project.cwd} onClick={() => { setSheetTab("chat"); newThreadIn(project.id); }}><ProjectIcon id={project.id} /><span className="trunc">{project.name}</span></button>
              <span className="slash">/</span>
            </>
          )}
          <h1 className="trunc">{title}</h1>
          </nav>
          {window.arcex?.remote && <span className="tag machine" title={`Projects, agents and threads in this window are on ${window.arcex.remote}`}><Icon name="globe" /> {window.arcex.remote}</span>}
          {thread && <Menu label="Thread options" items={threadMenu(thread)} />}
          <span className="fill" />
          {project && view.kind === "thread" && <SheetTabs project={project} tab={sheetTab} setTab={setSheetTab} watch={threads.map((t) => `${t.id}:${t.state}`).join()} />}
          <span className="fill" />
          {project && view.kind === "thread" && !splitThread && sheetTab !== "chat" && sheetWidth >= 880 &&
            <button className="icon pin-review" aria-pressed={pinReview} aria-label="Pin beside chat" title={pinReview ? "Show review on its own" : "Pin beside chat"} onClick={() => setPinReview(!pinReview)}><Icon name="pin" /></button>}
          {thread && <span className={stateLabel(thread) ? "tag live" : "tag idle"} role="status">{stateLabel(thread) ?? "Idle"}</span>}
          {thread && (
            <span className="tag">
              {nameOf(thread.provider)}
            </span>
          )}
          {project && view.kind === "thread" && (
            <>
              <button
                className="icon"
                aria-pressed={panelOpen && tab === "browser"}
                aria-label="Browser"
                title="Browser"
                onClick={() => {
                  setPanel(!(panelOpen && tab === "browser"));
                  setTab("browser");
                }}
              >
                <Icon name="globe" />
              </button>
              <button
                className="icon"
                aria-pressed={panelOpen && tab === "details"}
                aria-label="Details"
                title="Details"
                onClick={() => {
                  setPanel(!(panelOpen && tab === "details"));
                  setTab("details");
                }}
              >
                <Icon name="panel" />
              </button>
            </>
          )}
        </header>
          <div className="stage">
          {connectionNotice}

        {view.kind === "settings" ? (
          <SettingsView
            projectId={project?.id ?? null}
            draft={(id, text) => {
              pickProject(id);
              setSeed(text);
              setScreen({ kind: "thread", threadId: null });
            }}
            openFile={(id, path) => {
              pickProject(id);
              setScreen({ kind: "thread", threadId: null });
              setPanel(true);
              setTab("details");
              setOpenFile({ path, line: null, nonce: Date.now() });
            }}
            section={view.section}
            openThread={(id) => window.dispatchEvent(new CustomEvent(OPEN_THREAD, { detail: id }))}
            go={(section) => setScreenRaw({ kind: "settings", section })}
            settings={settings}
            about={store.about}
            agents={store.agents}
            projects={store.projects}
            threads={store.threads}
            fail={fail}
          />
        ) : view.kind === "plan-usage" ? (
          <PlanUsageView
            agents={store.agents}
            connected={store.status === "ready"}
            manageAccounts={() => setScreen({ kind: "settings", section: "agents" })}
            openHistory={() => setScreen({ kind: "settings", section: "usage" })}
            fail={fail}
          />
        ) : view.kind === "plugins" ? (
          <PluginsView
            key={store.account?.id}
            agents={store.agents}
            projects={store.projects}
            projectId={project?.id ?? null}
            manageConnectors={() => setScreen({ kind: "settings", section: "connectors" })}
          />
        ) : view.kind === "schedules" && settings ? (
          <SchedulesView
            projects={store.projects}
            projectId={project?.id ?? null}
            settings={settings}
            open={(threadId) => {
              const t = live.find((entry) => entry.id === threadId);
              if (t) openThread(t);
            }}
            fail={fail}
          />
        ) : view.kind === "github" && project ? (
          <GitHubView
            key={project.id}
            project={project}
            startDraft={(text) => { setSeed(text); setScreen({ kind: "thread", threadId: null }); }}
            workOn={async (number) => {
              const pr = await call("project.checkoutPr", { projectId: project.id, number });
              window.dispatchEvent(new Event(FILES_CHANGED));
              setSeed(prDraft(pr));
              setScreen({ kind: "thread", threadId: null });
            }}
            fail={fail}
          />
        ) : view.kind === "toolbox" ? (
          <ToolboxView
            fail={fail}
            use={(tool) => {
              setSeed(`Explain what ${tool.name} would add to this project, what I would need to sign up for, and the trade-offs. Wait for my approval before setting it up.`);
              setScreen({ kind: "thread", threadId: null });
            }}
          />
        ) : welcoming && settings ? (
          <Welcome agents={store.agents} defaultAgent={settings.defaultProvider} done={() => {}} fail={fail} />
        ) : view.kind === "new-project" ? (
          <NewProject
            ready={store.status === "ready"}
            agents={store.agents}
            choice={picked}
            setChoice={setChoice}
            manageAgents={() => setScreen({ kind: "settings", section: "agents" })}
            fail={fail}
            start={async (p, text) => {
              setExpanded((open) => new Set(open).add(p.id));
              setProjectId(p.id);
              if (!text) return newThreadIn(p.id);
              const created = await call("thread.create", { projectId: p.id, provider: picked.agentId, model: picked.model, choices: picked.choices ?? {}, text });
              void call("settings.set", { defaultProvider: picked.agentId, defaultModel: picked.model }).catch(() => {});
              setScreen({ kind: "thread", threadId: created.id });
            }}
          />
        ) : (
          <div className={beside ? "work-area beside" : "work-area"}>
          <div className={splitThread ? compactPair ? "split paired" : "split" : "single"} inert={sheetTab !== "chat" && !beside}>
          {compactPair && (
            <nav className="paired-picker" aria-label="Open threads">
              {[thread, splitThread].map((item, index) => (
                <button key={index} aria-pressed={pairedActive === !!index} onClick={() => setPairedActive(!!index)}>
                  {item && <span className={dotClass(item) ?? "dot"} title={stateLabel(item) ?? "Idle"} />}
                  <span className="trunc">{item?.title ?? "New thread"}</span>
                </button>
              ))}
              <button className="icon" aria-label="Close split view" onClick={() => setSplit(null)}><Icon name="x" /></button>
            </nav>
          )}
          <div className={pairedActive && splitThread ? "pane" : "pane active"} inert={compactPair && pairedActive} onFocusCapture={() => setPairedActive(false)} onPointerDown={() => setPairedActive(false)}>
          <Conversation
            key={thread?.id ?? `new:${project?.id ?? ""}`}
            seed={thread ? "" : seed}
            consumeSeed={() => setSeed("")}
            projects={store.projects}
            project={project}
            thread={thread}
            timeline={thread ? store.timelines[thread.id] : undefined}
            agents={store.agents}
            status={status}
            choice={picked}
            setChoice={setChoice}
            pickProject={pickProject}
            newProject={() => setScreen({ kind: "new-project" })}
            manageAgents={() => setScreen({ kind: "settings", section: "agents" })}
            actions={actions}
            start={(text, attachments) => startThread(text, attachments, compare, separate)}
            compare={compare}
            setCompare={setCompare}
            separate={separate}
            setSeparate={setSeparate}
            name={settings.name}
            drafts={store.drafts}
            unassignedDraft={unassignedDraft}
            setUnassignedDraft={setUnassignedDraft}
            connected={store.status === "ready"}
          />
          </div>
          {splitThread && (
            <div className={pairedActive ? "pane second active" : "pane second"} inert={compactPair && !pairedActive} onFocusCapture={() => setPairedActive(true)} onPointerDown={() => setPairedActive(true)}>
              <header className="panehead">
                <span className="trunc" title={splitThread.title}>{splitThread.title}</span>
                <button className="icon" aria-label="Open this thread on its own" title="Open on its own" onClick={() => { openThread(splitThread); setSplit(null); }}>
                  <Icon name="out" />
                </button>
                <button className="icon" aria-label="Close split view" title="Close split view" onClick={() => setSplit(null)}>
                  <Icon name="x" />
                </button>
              </header>
          <Conversation
            key={`split:${splitThread.id}`}
            seed=""
            consumeSeed={() => {}}
            projects={store.projects}
            project={store.projects.find((p) => p.id === splitThread.projectId) ?? null}
            thread={splitThread}
            timeline={store.timelines[splitThread.id]}
            agents={store.agents}
            status={status}
            choice={picked}
            setChoice={setChoice}
            pickProject={pickProject}
            newProject={() => setScreen({ kind: "new-project" })}
            manageAgents={() => setScreen({ kind: "settings", section: "agents" })}
            actions={actions}
            start={startThread}
            name={settings.name}
            drafts={store.drafts}
            unassignedDraft={unassignedDraft}
            setUnassignedDraft={setUnassignedDraft}
            connected={store.status === "ready"}
          />
            </div>
          )}
          </div>
          {project && sheetTab !== "chat" &&
            <ProjectPage key={`${project.id}:${sheetTab}`} kind={sheetTab} project={project} threads={threads} connected={store.status === "ready"} review={(prompt) => { setSheetTab("chat"); void startThread(prompt ?? REVIEW_PROMPT).catch(fail); }} fail={fail} />}
          </div>
        )}
          </div>
        </div>
          {showPanel && project && (
            <Panel key={project.id} project={project} threads={threads} connected={store.status === "ready"} tab={tab} setTab={setTab} open={openThread} review={(prompt) => void startThread(prompt ?? REVIEW_PROMPT).catch(fail)} openFile={openFile} terminal={settings.terminal} thread={thread} startDraft={(text) => { setSeed(text); setScreen({ kind: "thread", threadId: null }); }} fail={fail} close={() => setPanel(false)} showChanges={() => { layout.dismiss(); setSheetTab("changes"); }} />
          )}
      </section>

      {palette && (
        <Palette
          entries={paletteEntries()}
          threadEntry={(id, snippet) => {
            const t = live.find((entry) => entry.id === id);
            return t ? threadEntry(t, "In messages", snippet) : null;
          }}
          close={() => setPalette(false)}
        />
      )}
      {threadAction && <ThreadDialog action={threadAction} close={() => setThreadAction(null)}
        archive={() => { setThreadAction(null); void archiveThread(threadAction.thread); }}
        remove={() => { setThreadAction(null); void deleteThread(threadAction.thread); }} />}
      {feedback && <Feedback threadId={feedback.threadId} close={() => setFeedback(null)} />}
      <FolderPickerHost />
      {fileSearch && project && <SearchFiles projectId={project.id} projectName={project.name} close={() => setFileSearch(false)} />}
      {toast && <div className="toast" role="alert">{toast}</div>}
      {undo && !toast && (
        <div className="toast undotoast" role="status">
          <span>{undo.text}</span>
          <button className="link" onClick={() => { undo.undo(); setUndo(null); }}>Undo</button>
        </div>
      )}
      <ContextMenuHost />
    </div>
  );
}

/** Puts each side thread right under the thread it was started from, keeping the list's order otherwise. */
function nestSide(list: Thread[]): Thread[] {
  const ids = new Set(list.map((t) => t.id));
  const under = new Map<string, Thread[]>();
  for (const t of list) if (t.parentId && ids.has(t.parentId)) under.set(t.parentId, [...(under.get(t.parentId) ?? []), t]);
  const out: Thread[] = [];
  const add = (t: Thread) => {
    out.push(t);
    for (const child of under.get(t.id) ?? []) add(child);
  };
  for (const t of list) if (!(t.parentId && ids.has(t.parentId))) add(t);
  return out;
}
