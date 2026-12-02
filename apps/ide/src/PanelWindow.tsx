// P12: a side panel tab (Details, Browser, Terminal) in its own window. The window opens the client with
// #panel=<tab>&project=<id>; it talks to the engine like the main window does, and asks the main window to open
// threads and drafts over a BroadcastChannel, so those land where the conversation is.
import { useEffect, useMemo, useState } from "react";
import type { Thread } from "@arcex/contracts";
import { Panel, type PanelTab } from "./views.tsx";
import { useStore } from "./store.ts";
import sprite from "./sprite.svg?raw";

export const PANEL_CHANNEL = "arcex:panels";
export type PanelMessage =
  | { kind: "open"; threadId: string }
  | { kind: "review"; projectId: string; prompt?: string }
  | { kind: "draft"; projectId: string; text: string };

/** The tab and project a popped-out window shows, from its address; null in the main window. */
export function poppedPanel(): { tab: PanelTab; projectId: string } | null {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const tab = params.get("panel");
  const projectId = params.get("project");
  if (!projectId || (tab !== "details" && tab !== "browser" && tab !== "terminal")) return null;
  return { tab, projectId };
}

export function PanelWindow({ tab: firstTab, projectId }: { tab: PanelTab; projectId: string }) {
  const store = useStore();
  const settings = store.settings;
  const [tab, setTab] = useState<PanelTab>(firstTab);
  const [problem, setProblem] = useState<string | null>(null);
  const channel = useMemo(() => new BroadcastChannel(PANEL_CHANNEL), []);
  useEffect(() => () => channel.close(), [channel]);
  const project = store.projects.find((entry) => entry.id === projectId) ?? null;
  const threads = useMemo(() => store.threads.filter((thread) => thread.projectId === projectId && !thread.archived), [store.threads, projectId]);
  const theme = settings?.theme === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : (settings?.theme ?? "dark");
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    const zoom = settings?.zoom ?? 100;
    document.documentElement.style.setProperty("zoom", zoom === 100 ? "" : String(zoom / 100));
    document.documentElement.dataset.text = settings?.textSize ?? "default";
  }, [settings?.zoom, settings?.textSize]);
  useEffect(() => {
    document.title = project ? `${project.name} · ${tab === "details" ? "Details" : tab === "browser" ? "Browser" : "Terminal"}` : "Arcex";
  }, [project?.name, tab]);
  useEffect(() => {
    if (!problem) return;
    const timer = setTimeout(() => setProblem(null), 6000);
    return () => clearTimeout(timer);
  }, [problem]);
  const send = (message: PanelMessage) => channel.postMessage(message);

  return (
    <div className="popout">
      <div style={{ position: "absolute", width: 0, height: 0 }} dangerouslySetInnerHTML={{ __html: sprite }} />
      {store.status !== "ready" && !project ? (
        <p className="popnote">Connecting…</p>
      ) : !project ? (
        <p className="popnote">This project was removed. You can close this window.</p>
      ) : (
        <Panel
          project={project}
          threads={threads}
          items={store.items}
          connected={store.status === "ready"}
          tab={tab}
          setTab={setTab}
          open={(thread: Thread) => send({ kind: "open", threadId: thread.id })}
          review={(prompt) => send({ kind: "review", projectId, prompt })}
          openFile={null}
          terminal={!!settings?.terminal}
          thread={null}
          startDraft={(text) => send({ kind: "draft", projectId, text })}
          fail={(error) => setProblem(error instanceof Error ? error.message : String(error))}
          close={() => window.close()}
          popped
        />
      )}
      {problem && <div className="toast" role="alert">{problem}</div>}
    </div>
  );
}
