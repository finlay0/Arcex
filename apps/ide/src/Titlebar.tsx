// The window's top bar: the project switcher, the main places, what is running, and Find.
import { useEffect, useRef, useState } from "react";
import type { Project, Thread } from "@arcex/contracts";
import { Icon, busy, stateLabel } from "./shared.tsx";

export type Place = "threads" | "schedules" | "tools" | "plugins" | "usage";

const PLACES: { id: Place; label: string; icon: string }[] = [
  { id: "threads", label: "Threads", icon: "chat" },
  { id: "schedules", label: "Schedules", icon: "bell" },
  { id: "tools", label: "Tools", icon: "box" },
  { id: "plugins", label: "Plugins", icon: "grid" },
  { id: "usage", label: "Usage", icon: "target" },
];

export function Titlebar(props: {
  sidebar: boolean;
  toggleSidebar(): void;
  sidebarKey: string;
  projects: Project[];
  project: Project | null;
  pickProject(id: string): void;
  newProject(): void;
  place: Place | null;
  go(place: Place): void;
  threads: Thread[];
  open(thread: Thread): void;
  find(): void;
  findKey: string;
  settings(): void;
}) {
  const working = props.threads.filter((t) => busy(t) && t.state !== "needs_you");
  const waiting = props.threads.filter((t) => t.state === "needs_you");
  const active = [...waiting, ...working];
  const summary = waiting.length && working.length
    ? `${waiting.length} need${waiting.length === 1 ? "s" : ""} you · ${working.length} working`
    : waiting.length ? `${waiting.length} need${waiting.length === 1 ? "s" : ""} you` : working.length ? `${working.length} working` : "All quiet";
  return (
    <header className="titlebar">
      <button className="icon" aria-pressed={props.sidebar} aria-label={props.sidebar ? "Hide sidebar" : "Show sidebar"} title={`${props.sidebar ? "Hide" : "Show"} sidebar (${props.sidebarKey})`} onClick={props.toggleSidebar}>
        <Icon name="sidebar" />
      </button>
      <Switcher projects={props.projects} project={props.project} pick={props.pickProject} create={props.newProject} />
      <nav className="places" aria-label="Places">
        {PLACES.map((place) => (
          <button key={place.id} className="place" title={place.label} aria-current={props.place === place.id} onClick={() => props.go(place.id)}>
            <Icon name={place.icon} />
            {place.label}
          </button>
        ))}
      </nav>
      <span className="fill" />
      <button
        className="fleet"
        aria-label={summary}
        title={active.length ? active.map((t) => `${t.title}: ${stateLabel(t) || "Working"}`).join("\n") : "No agent is working"}
        disabled={!active.length}
        onClick={() => active[0] && props.open(active[0])}
      >
        <span className="fleetdots" aria-hidden="true">
          {Array.from({ length: 8 }, (_, index) => <i key={index} className={index < waiting.length ? "needs" : index < active.length ? "on" : undefined} />)}
        </span>
        <span className="fleettext">{summary}</span>
      </button>
      <button className="findbtn" onClick={props.find} aria-label={`Find (${props.findKey})`} title="Search threads, messages, settings and actions">
        <Icon name="search" />
        <span>Find</span>
        <kbd>{props.findKey}</kbd>
      </button>
      <button className="icon" aria-label="Settings" title="Settings" onClick={props.settings}>
        <Icon name="gear" />
      </button>
    </header>
  );
}

/** The open project, and a list to move to another or start a new one. */
function Switcher({ projects, project, pick, create }: { projects: Project[]; project: Project | null; pick(id: string): void; create(): void }) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    (list.current?.querySelector<HTMLButtonElement>("[aria-current='true']") ?? list.current?.querySelector("button"))?.focus();
    const close = () => setOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [open]);
  return (
    <span className="switcher">
      <button className="switchbtn" ref={trigger} aria-haspopup="menu" aria-expanded={open} title="Switch project" onClick={(event) => { event.stopPropagation(); setOpen(!open); }}>
        <span className="wsmark"><img src="./mark.png" alt="" /></span>
        <span className="trunc">{project?.name ?? "Arcex"}</span>
        <Icon name="down" />
      </button>
      {open && (
        <div className="menu switchmenu" role="menu" ref={list} onBlur={(event) => {
          if (event.relatedTarget && event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
        }} onKeyDown={(event) => {
          const buttons = [...event.currentTarget.querySelectorAll("button")];
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (event.key === "Escape") {
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            buttons[(at + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length]?.focus();
          }
        }}>
          <span className="menulabel">Projects</span>
          {projects.map((p) => (
            <button key={p.id} role="menuitemradio" aria-checked={p.id === project?.id} aria-current={p.id === project?.id} className="choice" onClick={() => { pick(p.id); setOpen(false); }}>
              <span className="tick">{p.id === project?.id && <Icon name="check" />}</span>
              <span className="trunc">{p.name}</span>
            </button>
          ))}
          <button role="menuitem" className="choice" onClick={() => { create(); setOpen(false); }}>
            <span className="tick"><Icon name="plus" /></span> New project
          </button>
        </div>
      )}
    </span>
  );
}
