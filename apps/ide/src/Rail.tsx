// The top of the details rail for the open thread: where it stands, what it runs on, how full things are, what it
// produced, and an execution timeline of its latest turn with a popover for each stretch of work.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Item, Project, Thread } from "@arcex/contracts";
import { Icon, busy, nameOf, plural, stateLabel } from "./shared.tsx";
import { call, useStore } from "./store.ts";
import { OPEN_FILE } from "./md.tsx";
import { Ring, forkThread } from "./views.tsx";
import { usePlanUsage } from "./usage.ts";
import { WindowRow } from "./PlanUsage.tsx";

type Step = Extract<Item, { kind: "step" }>;

/** A step row in the conversation was picked: the timeline shows that stretch of work. */
export const SELECT_STEP = "arcex:select-step";

/** The latest turn's items: from the last message the user sent to the end. */
function latestTurn(items: Item[]): Item[] {
  const start = items.findLastIndex((item) => item.kind === "user");
  return start === -1 ? items : items.slice(start);
}

const clock = (seconds: number) => {
  const tenths = Math.round(seconds * 10);
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, "0")}.${tenths % 10}`;
};
const elapsed = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 3600 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
};

export function RunCard({ thread, threads, project, open, showChanges, showPreview }: {
  thread: Thread;
  threads: Thread[];
  project: Project;
  open(thread: Thread): void;
  showChanges(): void;
  showPreview(): void;
}) {
  const store = useStore();
  const items = store.timelines[thread.id]?.items ?? [];
  const turn = useMemo(() => latestTurn(items), [items]);
  const working = busy(thread) && thread.state !== "needs_you";
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working]);

  // Previous and next follow the sidebar's order: most recently active first.
  const order = [...threads].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  const at = order.findIndex((t) => t.id === thread.id);
  const started = turn[0]?.at;
  const ended = turn.findLast((item) => item.kind === "end");
  const lastAt = Math.max(...turn.map((item) => item.end ?? item.at ?? 0));
  const time = started ? elapsed((working ? now : lastAt || now) - started) : null;
  const state = thread.state === "needs_you" ? "Needs you" : working ? stateLabel(thread) || "Working" : thread.state === "failed" ? "Stopped with a problem" : ended?.kind === "end" && ended.outcome !== "done" ? "Stopped" : "Done";

  const model = thread.model?.name ?? "Default model";
  const limit = store.limits[thread.provider];
  // Every plan window of the account this thread runs on; the agent's own last report fills in until it's checked.
  const windows = usePlanUsage().usage?.find((entry) => entry.agentId === thread.provider)?.windows ?? [];
  const context = thread.context && thread.context.size > 0 ? Math.min(1, thread.context.used / thread.context.size) : null;
  const steps = turn.filter((item): item is Step => item.kind === "step" && item.status !== "failed");
  const added = steps.reduce((sum, step) => sum + (step.added ?? 0), 0);
  const removed = steps.reduce((sum, step) => sum + (step.removed ?? 0), 0);
  const changed = new Set(steps.filter((step) => step.added !== undefined).flatMap((step) => step.files)).size;
  const commands = steps.filter((step) => step.tool === "execute").length;

  return (
    <div className="runcard">
      <div className="runhead">
        <h2 className="trunc" title={thread.title}>{thread.title}</h2>
        <span className="stepper">
          <button className="icon sm" aria-label="Previous thread" title="Previous thread" disabled={at <= 0} onClick={() => open(order[at - 1]!)}><Icon name="back" /></button>
          <button className="icon sm flip" aria-label="Next thread" title="Next thread" disabled={at === -1 || at >= order.length - 1} onClick={() => open(order[at + 1]!)}><Icon name="back" /></button>
        </span>
        <span className="fill" />
        <span className={`status ${thread.state === "needs_you" ? "needs" : working ? "live" : thread.state === "failed" ? "bad" : "ok"}`} role="status">
          {working ? <Ring /> : <span className="sdot" />}
          <span>{state}</span>
          {time && <time>{time}</time>}
          {working && (
            <button className="status-btn" aria-label="Stop" title="Stop" disabled={thread.state === "stopping"} onClick={() => void call("thread.cancel", { threadId: thread.id }).catch(() => {})}>
              <Icon name="stop" />
            </button>
          )}
        </span>
      </div>
      <div className="rows">
        <div className="rrow">
          <span className="rlabel">Agent</span>
          <span className="rval">{nameOf(thread.provider)} <span>{model}</span></span>
        </div>
        {context !== null && (
          <div className="rrow" title={`${Math.round(thread.context!.used / 1000)}k of ${Math.round(thread.context!.size / 1000)}k tokens in the agent's context`}>
            <span className="rfill" style={{ width: `${Math.max(4, context * 100)}%` }} />
            <span className="rlabel">Context</span>
            <span className="rval">{Math.round(context * 100)}% <span>full</span></span>
          </div>
        )}
        {windows.map((window, index) => <WindowRow key={`${window.label}-${window.detail ?? ""}-${index}`} window={window} compact />)}
        {!windows.length && limit?.used !== null && limit?.used !== undefined && (
          <div className={limit.status === "ok" ? "rrow" : "rrow warn"} title={limit.resetsAt ? `Resets ${new Date(limit.resetsAt).toLocaleString()}` : "As the agent last reported it"}>
            <span className="rfill" style={{ width: `${Math.max(4, limit.used * 100)}%` }} />
            <span className="rlabel">{limit.window === "five_hour" ? "5-hour limit" : limit.window === "weekly" ? "Weekly limit" : "Plan limit"}</span>
            <span className="rval">{Math.round(limit.used * 100)}% <span>used</span></span>
          </div>
        )}
      </div>
      {(changed > 0 || commands > 0 || project.previewUrl) && (
        <>
          <div className="rlabel2">Outputs <span>{[changed > 0, commands > 0, !!project.previewUrl].filter(Boolean).length}</span></div>
          <div className="rows">
            {changed > 0 && (
              <button className="rrow" onClick={showChanges}>
                <Icon name="file" />
                <span>Changed files</span>
                <span className="rval"><span className="stat">+{added} <i>−{removed}</i></span> <span>{plural(changed, "file")}</span></span>
              </button>
            )}
            {commands > 0 && (
              <div className="rrow">
                <Icon name="code" />
                <span>Commands run</span>
                <span className="rval"><span>{commands}</span></span>
              </div>
            )}
            {project.previewUrl && (
              <button className="rrow" onClick={showPreview}>
                <Icon name="globe" />
                <span>Preview</span>
                <span className="rval"><span>{project.previewUrl.replace(/^https?:\/\//, "")}</span></span>
              </button>
            )}
          </div>
        </>
      )}
      <ExecTimeline thread={thread} turn={turn} working={working} now={now} showChanges={showChanges} />
    </div>
  );
}

type Lane = "model" | "tools" | "files";
type Mark = { lane: Lane; t0: number; t1: number; name: string; kind: "dot" | "bar" | "sq" | "pass" | "fail"; file?: string };
type Stretch = { t0: number; t1: number; steps: Step[]; lastId: string; live: boolean };

const LANES: { id: Lane; label: string }[] = [{ id: "model", label: "Model" }, { id: "tools", label: "Tools" }, { id: "files", label: "Files" }];
const isEdit = (step: Step) => step.tool === "edit" || step.tool === "delete" || step.tool === "move" || step.added !== undefined;
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** Lanes for what the model said or thought, the tools it ran, and the files it wrote, over the turn's time. */
function ExecTimeline({ thread, turn, working, now, showChanges }: { thread: Thread; turn: Item[]; working: boolean; now: number; showChanges(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(300);
  useLayoutEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  const start = turn.find((item) => item.at !== undefined)?.at;
  const { events, stretches, total } = useMemo(() => {
    const events: Mark[] = [];
    const stretches: Stretch[] = [];
    if (start === undefined) return { events, stretches, total: 1 };
    const end = Math.max(working ? now : 0, ...turn.map((item) => item.end ?? item.at ?? start));
    const total = Math.max(1, (end - start) / 1000);
    const sec = (ms: number | undefined) => ms === undefined ? 0 : Math.max(0, (ms - start) / 1000);
    let current: Stretch | null = null;
    for (const item of turn) {
      if (item.at === undefined) continue;
      if (item.kind === "step") {
        if (item.parent) continue;
        const t0 = sec(item.at);
        const t1 = sec(item.end ?? (working && item.status === "running" ? now : item.at));
        const running = working && item.status === "running";
        if (isEdit(item)) {
          for (const file of item.files.length ? item.files : [item.label]) events.push({ lane: "files", t0, t1: t0, name: `${item.label}`, kind: "sq", file: fileName(file) });
        } else {
          const long = (t1 - t0) / total > 0.04;
          events.push({ lane: "tools", t0, t1: long ? t1 : t0, name: `${item.label}${long ? ` · ${(t1 - t0).toFixed(1)}s` : ""}`, kind: item.status === "failed" ? "fail" : long ? "bar" : "dot" });
        }
        if (!current) stretches.push((current = { t0, t1, steps: [], lastId: item.id, live: false }));
        current.steps.push(item);
        current.t1 = Math.max(current.t1, t1);
        current.lastId = item.id;
        current.live ||= running;
      } else {
        if (item.kind === "say" || item.kind === "think") {
          const t0 = sec(item.at);
          const t1 = item.kind === "think" && item.end ? sec(item.end) : t0;
          events.push({ lane: "model", t0, t1, name: item.kind === "think" ? "Thinking" : (item.text.replace(/\s+/g, " ").slice(0, 48) || "Reply"), kind: t1 - t0 > total * 0.04 ? "bar" : "dot" });
        }
        if (item.kind !== "plan") current = null;
      }
    }
    return { events, stretches, total };
  }, [turn, working, working ? now : 0, start]);

  const pad = 56;
  const track = Math.max(80, width - pad - 8);
  const x = (t: number) => pad + (t / total) * track;
  const [kept, setKept] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const [peek, setPeek] = useState<number | null>(null);
  const [probe, setProbe] = useState<{ t: number; event: Mark | null } | null>(null);
  const [related, setRelated] = useState<string | null>(null);
  const shown = peek ?? kept;
  const stretch = shown !== null ? stretches[shown] : undefined;

  // The newest stretch while it runs, unless the user picked another.
  useEffect(() => {
    if (!pinned && working && stretches.length) setKept(stretches.length - 1);
  }, [stretches.length, working, pinned]);
  useEffect(() => {
    setKept(null);
    setPinned(false);
  }, [thread.id]);
  useEffect(() => {
    const pick = (event: globalThis.Event) => {
      const id = (event as CustomEvent<string>).detail;
      const index = stretches.findIndex((entry) => entry.steps.some((step) => step.id === id));
      if (index !== -1) {
        setKept(index);
        setPinned(true);
      }
    };
    window.addEventListener(SELECT_STEP, pick as EventListener);
    return () => window.removeEventListener(SELECT_STEP, pick as EventListener);
  }, [stretches]);

  if (start === undefined) {
    return (
      <div className="tlempty">
        <span className="rlabel2">Timeline</span>
        <p>Each turn's steps show here on a timeline, from the next message on.</p>
      </div>
    );
  }

  const sample = (clientX: number, clientY: number) => {
    const rect = box.current!.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top - 26;
    if (px < pad - 4 || px > pad + track + 4) return null;
    const t = Math.max(0, Math.min(total, ((px - pad) / track) * total));
    const lane = py >= 0 && py < 72 ? LANES[Math.floor(py / 24)]!.id : null;
    let event: Mark | null = null;
    let best = 7;
    for (const entry of events) {
      if (entry.lane !== lane) continue;
      const distance = Math.max(entry.t0 - t, t - entry.t1, 0) * (track / total);
      if (distance < best) { best = distance; event = entry; }
    }
    const at = event ? Math.max(event.t0, Math.min(event.t1, t)) : t;
    let index = stretches.findIndex((entry) => at <= entry.t1 + 0.0001);
    if (index === -1) index = stretches.length - 1;
    return { t: at, event, index };
  };
  const ticks = Array.from({ length: 5 }, (_, index) => (index * total) / 4);

  return (
    <div className="tl" ref={box} data-probing={probe ? "" : undefined}
      onPointerMove={(event) => {
        if (event.pointerType === "touch" || (event.target as HTMLElement).closest(".tlpop")) return;
        const point = sample(event.clientX, event.clientY);
        if (!point) { setProbe(null); setPeek(null); return; }
        setProbe({ t: point.t, event: point.event });
        setPeek(stretches.length ? point.index : null);
        setRelated(point.event?.file ?? null);
      }}
      onPointerLeave={() => { setProbe(null); setPeek(null); setRelated(null); }}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest(".tlpop, button")) return;
        const point = sample(event.clientX, event.clientY);
        if (point && stretches.length) { setKept(point.index); setPinned(true); }
      }}
    >
      {stretch && (
        <StretchPop
          key="pop"
          stretch={stretch}
          index={shown!}
          count={stretches.length}
          caretX={probe ? x(probe.t) : x((stretch.t0 + stretch.t1) / 2)}
          width={width}
          caption={probe?.event?.name ?? null}
          related={related}
          setRelated={setRelated}
          pinned={pinned}
          pin={() => setPinned(!pinned)}
          close={() => { setKept(null); setPinned(false); }}
          page={(to) => { setKept(to); setPinned(true); }}
          fork={() => void forkThread(thread.id, stretch.lastId).catch(() => {})}
          showChanges={showChanges}
          working={working}
        />
      )}
      <div className="rlabel2 tlhead">Timeline <span>{clock(total)}</span></div>
      <div className="tlbody">
        {stretch && <span className="tlband" style={{ left: x(stretch.t0) - 3, width: Math.max(6, x(stretch.t1) - x(stretch.t0) + 6) }} />}
        <div className="tltrack" style={{ left: pad, width: track }}>
          {stretches.map((entry, index) => (
            <button
              key={index}
              className={["tlseg", index === shown && "sel", entry.live && "live"].filter(Boolean).join(" ")}
              style={{ left: x(entry.t0) - pad, width: Math.max(3, x(entry.t1) - x(entry.t0)) }}
              aria-label={`Work ${index + 1} of ${stretches.length}`}
              onClick={() => { setKept(index); setPinned(true); }}
            />
          ))}
        </div>
        {LANES.map((lane, laneIndex) => (
          <div key={lane.id} className={probe?.event?.lane === lane.id ? "tllane sampled" : "tllane"} style={{ top: 14 + laneIndex * 24 }}>
            <span>{lane.label}</span>
            {events.filter((entry) => entry.lane === lane.id).map((entry, index) => {
              const inside = stretch ? entry.t0 >= stretch.t0 - 0.001 && entry.t0 <= stretch.t1 + 0.001 : false;
              const sampled = probe?.event === entry || (related !== null && entry.file === related);
              const bar = entry.t1 > entry.t0;
              return (
                <i
                  key={index}
                  className={["ev", entry.kind, inside && "on", sampled && "sampled", bar && "barred"].filter(Boolean).join(" ")}
                  style={bar ? { left: x(entry.t0), width: Math.max(4, x(entry.t1) - x(entry.t0)) } : { left: x(entry.t0) }}
                />
              );
            })}
          </div>
        ))}
        <div className="tlruler" style={{ left: pad, width: track }} />
        <div className="tlaxis">
          {ticks.map((tick, index) => (
            <span key={index} style={{ left: x(tick) }} className={probe && Math.abs(x(tick) - x(probe.t)) < 26 ? "covered" : undefined}>{tick < 60 ? `${Math.round(tick)}s` : `${Math.floor(tick / 60)}m`}</span>
          ))}
        </div>
        {working && <span className="tlnow" style={{ left: x(total) }} />}
        {probe && (
          <>
            <span className="tlprobe" style={{ left: x(probe.t) }} />
            <span className="tlreadout" style={{ left: x(probe.t) }}>{clock(probe.t)}</span>
          </>
        )}
      </div>
    </div>
  );
}

/** One stretch of work: its steps or the files it wrote, with Fork from here and Open diff, paging and a pin. */
function StretchPop(props: {
  stretch: Stretch; index: number; count: number; caretX: number; width: number; caption: string | null;
  related: string | null; setRelated(file: string | null): void;
  pinned: boolean; pin(): void; close(): void; page(index: number): void; fork(): void; showChanges(): void; working: boolean;
}) {
  const { stretch } = props;
  const edits = stretch.steps.filter((step) => isEdit(step) && step.status !== "failed");
  const byFile = new Map<string, { path: string; added: number; removed: number }>();
  for (const step of edits) {
    for (const path of step.files) {
      const entry = byFile.get(path) ?? { path, added: 0, removed: 0 };
      entry.added += step.added ?? 0;
      entry.removed += step.removed ?? 0;
      byFile.set(path, entry);
    }
  }
  const files = [...byFile.values()];
  const others = stretch.steps.filter((step) => !isEdit(step));
  const bars = (added: number, removed: number) => {
    const sum = added + removed;
    if (!sum) return null;
    const green = Math.round((added / sum) * 5);
    return <span className="bars">{Array.from({ length: 5 }, (_, index) => <i key={index} className={index < green ? undefined : "del"} />)}</span>;
  };
  const span = `${clock(stretch.t0)} – ${stretch.live ? "now" : clock(stretch.t1)}`;
  const title = files.length ? `Edit ${plural(files.length, "file")}` : others.length === 1 ? others[0]!.label : `${plural(stretch.steps.length, "step")}`;
  return (
    <div className="tlpop" role="dialog" aria-label={`Work ${props.index + 1} of ${props.count}`} onKeyDown={(event) => { if (event.key === "Escape") props.close(); }}>
      <div className="popcard">
        <div className="pophead">
          <span className={stretch.live ? "node running" : "node done"}>{stretch.live ? <Ring /> : <Icon name="check" />}</span>
          <b className="trunc">{title}</b>
          <time>{span}</time>
          <span className="fill" />
          <button className="icon sm pin" aria-pressed={props.pinned} aria-label="Keep in place" title="Keep in place" onClick={props.pin}><Icon name="pin" /></button>
          <button className="icon sm" aria-label="Close" title="Close" onClick={props.close}><Icon name="x" /></button>
        </div>
        <ul className="poplist">
          {files.slice(0, 6).map((file) => (
            <li key={file.path} tabIndex={0} className={props.related === fileName(file.path) ? "related" : undefined}
              onPointerEnter={() => props.setRelated(fileName(file.path))} onPointerLeave={() => props.setRelated(null)}
              onFocus={() => props.setRelated(fileName(file.path))} onBlur={() => props.setRelated(null)}
              onClick={() => window.dispatchEvent(new CustomEvent(OPEN_FILE, { detail: { path: file.path, line: null } }))}>
              <Icon name="file" />
              <span className="path">{file.path.includes("/") && <span>{file.path.slice(0, file.path.lastIndexOf("/") + 1)}</span>}{fileName(file.path)}</span>
              <span className="meta">+{file.added} −{file.removed}</span>
              {bars(file.added, file.removed)}
            </li>
          ))}
          {others.slice(0, files.length ? 3 : 6).map((step) => (
            <li key={step.id}>
              {step.status === "running" && props.working ? <Ring /> : <Icon name={step.status === "done" ? "check" : "x"} />}
              <span className="path">{step.label}</span>
            </li>
          ))}
          {stretch.steps.length > (files.length ? Math.min(files.length, 6) + Math.min(others.length, 3) : Math.min(others.length, 6)) && <li className="more">and more in the conversation</li>}
        </ul>
        <div className="popacts">
          <button className="btn" onClick={props.fork} title="Start a new thread from this point in the conversation"><Icon name="branch" /> Fork from here</button>
          {files.length > 0
            ? <button className="btn" onClick={props.showChanges}><Icon name="file" /> Open changes</button>
            : <button className="btn" onClick={() => document.querySelector(`[data-step="${stretch.steps[0]!.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" })}><Icon name="chat" /> Show in chat</button>}
        </div>
      </div>
      <div className="popfoot">
        <button className="icon sm" aria-label="Previous" disabled={props.index === 0} onClick={() => props.page(props.index - 1)}><Icon name="back" /></button>
        <span className="trunc">{props.caption ?? `Work ${props.index + 1} of ${props.count}`}</span>
        <button className="icon sm flip" aria-label="Next" disabled={props.index >= props.count - 1} onClick={() => props.page(props.index + 1)}><Icon name="back" /></button>
      </div>
      <span className="popcaret" style={{ left: Math.max(14, Math.min(props.width - 20, props.caretX)) - 5.5 }} />
    </div>
  );
}
