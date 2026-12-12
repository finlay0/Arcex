import { useEffect, useState } from "react";
import type { Project, Schedule, ScheduleWhen, Settings } from "@arcex/contracts";
import { Icon, clock, nameOf } from "./shared.tsx";
import { call, useStore } from "./store.ts";

/** The engine broadcasts the list whenever it changes; store.ts passes it on as this window event. */
export const SCHEDULES_CHANGED = "arcex:schedules";
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function describeWhen(when: ScheduleWhen): string {
  if (when.kind === "hourly") return when.every === 1 ? "Every hour" : `Every ${when.every} hours`;
  if (when.kind !== "weekly") return when.kind === "daily" ? `Every day at ${when.time}` : `Weekdays at ${when.time}`;
  return `Every ${DAYS[when.day]} at ${when.time}`;
}

type Draft = { followUps: string[]; provider: string; model: Schedule["model"]; separate: boolean; threadId: string | null; pr: string | null; id?: string; name: string; projectId: string; prompt: string; kind: ScheduleWhen["kind"]; time: string; day: number; every: number; on: boolean };


export function SchedulesView(props: { projects: Project[]; projectId: string | null; settings: Settings; open(threadId: string): void; fail(error: unknown): void }) {
  const { agents, threads } = useStore();
  const [models, setModels] = useState<{ agent: string; options: NonNullable<Schedule["model"]>[] } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [list, setList] = useState<Schedule[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    call("schedules.list", {}).then(setList).catch(props.fail);
    const changed = (event: Event) => setList((event as CustomEvent<Schedule[]>).detail);
    window.addEventListener(SCHEDULES_CHANGED, changed);
    return () => window.removeEventListener(SCHEDULES_CHANGED, changed);
  }, []);
  const fresh = (): Draft => ({
    followUps: [], provider: props.settings.defaultProvider, model: props.settings.defaultModel, separate: true, threadId: null, pr: null, name: "", projectId: props.projectId ?? props.projects[0]?.id ?? "", prompt: "", kind: "daily", time: "09:00", day: 1, every: 4, on: true });
  const edit = (schedule: Schedule): Draft => ({
    followUps: schedule.followUps ?? [], provider: schedule.provider, model: schedule.model, separate: !!schedule.separate, threadId: schedule.threadId ?? null, pr: schedule.pullRequest ? String(schedule.pullRequest) : null,
    id: schedule.id, name: schedule.name, projectId: props.projects.some((p) => p.id === schedule.projectId) ? schedule.projectId : "", prompt: schedule.prompt, kind: schedule.when.kind, on: schedule.on,
    time: "time" in schedule.when ? schedule.when.time : "09:00", day: schedule.when.kind === "weekly" ? schedule.when.day : 1, every: schedule.when.kind === "hourly" ? schedule.when.every : 4,
  });
  const when = (d: Draft): ScheduleWhen =>
    d.kind === "hourly" ? { kind: "hourly", every: d.every } : d.kind === "weekly" ? { kind: "weekly", day: d.day, time: d.time } : { kind: d.kind, time: d.time };
  const save = () => {
    if (!draft) return;
    setBusy("save");
    call("schedules.save", { schedule: { ...(draft.id ? { id: draft.id } : {}), name: draft.name.trim(), projectId: draft.projectId, prompt: draft.pr === null ? draft.prompt.trim() : "Check pull request changes locally.",
      followUps: draft.pr === null ? draft.followUps.map((text) => text.trim()) : [], provider: draft.provider, model: draft.model, separate: draft.separate, threadId: draft.threadId, pullRequest: draft.pr === null ? null : Number(draft.pr), when: when(draft), on: draft.on } })
      .then((next) => { setList(next); setDraft(null); })
      .catch(props.fail)
      .finally(() => setBusy(null));
  };
  const act = (id: string, run: () => Promise<unknown>) => {
    setBusy(id);
    run().catch(props.fail).finally(() => setBusy(null));
  };
  const runNow = (schedule: Schedule) => {
    const pausedSequence = !schedule.on && !!schedule.followUps?.length;
    if (pausedSequence && !window.confirm(`Run all ${1 + schedule.followUps!.length} steps of “${schedule.name}” now with full access? Each step uses your plan. The schedule will stay paused.`)) return;
    act(schedule.id, () => call("schedules.runNow", { id: schedule.id, ...(pausedSequence ? { confirmedRevision: schedule.revision } : {}) }).then((thread) => thread && props.open(thread.id)));
  };
  const chatOptions = threads.filter((thread) => thread.projectId === draft?.projectId && !thread.archived && !thread.pendingHandoff);
  const accountName = (id: string) => agents.find((agent) => agent.id === id)?.name ?? nameOf(id);
  const projectName = (id: string) => props.projects.find((p) => p.id === id)?.name ?? "A removed project";
  const where = (schedule: Schedule) =>
    schedule.background === "task" ? "Runs even when Arcex is closed" : schedule.background === "failed" ? (schedule.problem ?? "Runs while Arcex is open") : "Runs while Arcex is open";
  return (
    <div className="settings schedules">
      <div className="sbody">
        <div className="scol">
          <h2>Schedules</h2>
          <p className="sdesc">
            Times are local. Agent runs use your plan and have full access. Local pull request checks use the GitHub CLI without calling an agent.
          </p>
          {!list && <p className="muted">Looking…</p>}
          {list && (list.length > 0 || !draft) && (
            <div className="card">
              {list.length === 0 && !draft && (
                <div className="srow"><div><b>No schedules yet</b><p>Such as a morning check of the project, or a weekly tidy-up.</p></div><div className="control"><span /></div></div>
              )}
              {list.map((schedule) => (
                <div key={schedule.id} className="srow cconn">
                  <div>
                    <b>{schedule.name}{schedule.followUps?.length ? ` · ${schedule.followUps.length + 1} steps` : ""}</b>
                    <p>
                      {describeWhen(schedule.when)} · {projectName(schedule.projectId)} · {schedule.pullRequest ? `Local PR #${schedule.pullRequest} checks` : `${accountName(schedule.provider)} · ${schedule.model?.name ?? "Default model"} · ${schedule.threadId ? "Existing chat" : schedule.separate ? "New copy" : "Shared folder"}`}
                    </p>
                    <p>
                      {schedule.on && schedule.nextRun ? `Next run ${clock(schedule.nextRun)}. ` : "Paused. "}
                      {schedule.lastRun ? (schedule.lastRun.skipped ? `Skipped ${clock(schedule.lastRun.at)}: ${schedule.lastRun.skipped}. ` : `Last ran ${clock(schedule.lastRun.at)}. `) : ""}
                      {schedule.lastSuccess && <>Last completed {clock(schedule.lastSuccess.at)}. </>}
                      {(schedule.on || schedule.problem) && <span className={schedule.background === "failed" ? "warnnote" : ""}>{where(schedule)}</span>}
                    </p>
                  {schedule.history?.length ? <details>
                    <summary>Run history · {schedule.history[0]?.state}</summary>
                    {schedule.history.map((entry) => (
                      <div key={entry.id}>
                        <p>{new Date(entry.at).toLocaleString()} · {entry.retryOf ? "Retry" : entry.manual ? "Manual" : "Scheduled"} · {entry.state} {entry.detail}</p>
                        {entry.steps && <p>{entry.steps.map((state, index) => `${index + 1} ${state}`).join(" · ")}</p>}
                        {entry.review && <details>
                          <summary>{entry.review.head.slice(0, 8)} · {entry.review.findings.length ? `${entry.review.findings.length} flags (up to 10 shown)` : "No rule matches in the returned diff"}</summary>
                          <p style={{ overflowWrap: "anywhere" }}>Base {entry.review.base} · Head {entry.review.head}</p>
                          {entry.review.findings.map((finding, index) => <p key={index}>{finding}</p>)}
                        </details>}
                        {entry.threadId && threads.some((thread) => thread.id === entry.threadId && !thread.deletedAt) && <button className="link" onClick={() => props.open(entry.threadId!)}>Open chat</button>}
                        {entry.revision === schedule.revision && ["failed", "interrupted", "stopped"].includes(entry.state) && !schedule.history?.some((item) => item.retryOf === entry.id) &&
                          (confirm === entry.id ? <div>
                            <p>{entry.steps ? `Run step ${entry.steps.findIndex((step) => step !== "completed") + 1} and the remaining steps in this chat with full access? Each uses your plan. Earlier actions may already have happened.` : schedule.pullRequest ? "Check the current revision again?" : "This repeats the entire prompt with full access. Earlier changes or external actions may already have happened."}</p>
                            <button className="link" onClick={() => setConfirm(null)}>Cancel</button>
                            <button className="btn" disabled={!!busy} onClick={() => {
                              setConfirm(null);
                              act(schedule.id, () => call("schedules.retry", { id: schedule.id, entryId: entry.id, confirmRepeat: true }).then((thread) => thread && props.open(thread.id)));
                            }}>Run again</button>
                          </div> : <button className="link" onClick={() => setConfirm(entry.id)}>{entry.steps ? `Retry step ${entry.steps.findIndex((step) => step !== "completed") + 1}…` : "Retry…"}</button>)}
                      </div>
                    ))}
                  </details> : null}
                  </div>
                  <div className="control">
                    {schedule.lastRun?.threadId && threads.some((thread) => thread.id === schedule.lastRun?.threadId && !thread.deletedAt) && <button className="link" onClick={() => props.open(schedule.lastRun!.threadId!)}>Last run</button>}
                    <button className="link" disabled={busy === schedule.id || !props.projects.some((project) => project.id === schedule.projectId)} onClick={() => runNow(schedule)}>Run now</button>
                    <button className="link" onClick={() => setDraft(edit(schedule))}>Edit</button>
                    <button className="link" disabled={busy === schedule.id} onClick={() => act(schedule.id, () => call("schedules.remove", { id: schedule.id }))}>Remove</button>
                    <button
                      className="switch"
                      role="switch"
                      aria-checked={schedule.on}
                      aria-label={`${schedule.name} schedule`}
                      disabled={busy === schedule.id || !props.projects.some((project) => project.id === schedule.projectId)}
                      onClick={() => act(schedule.id, () => call("schedules.save", { schedule: { id: schedule.id, on: !schedule.on } }))}
                    >
                      <span />
                    </button>
                  </div>
                </div>
              ))}
              {!draft && (
                <div className="srow"><div /><div className="control"><button className="btn primary" disabled={!props.projects.length} onClick={() => setDraft(fresh())}><Icon name="plus" /> New schedule</button></div></div>
              )}
            </div>
          )}
          {draft && (
            <>
              <h2 className="sub2">{draft.id ? `Change ${draft.name || "schedule"}` : "New schedule"}</h2>
              <div className="card">
                <div className="srow"><div><b>Name</b></div><div className="control"><input className="textfield" value={draft.name} maxLength={80} placeholder="Morning check" onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></div></div>
                <div className="srow"><div><b>Project</b></div><div className="control">
                  <select className="textfield" value={draft.projectId} onChange={(e) => setDraft({ ...draft, projectId: e.target.value, threadId: null, separate: draft.pr === null })}>
                    {!draft.projectId && <option value="">Choose a project</option>}
                    {props.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </div></div>
                <div className="srow"><div><b>Task</b></div><div className="control">
                  <select className="textfield" aria-label="Task" value={draft.pr === null ? "agent" : "review"} onChange={(e) => setDraft({ ...draft, pr: e.target.value === "review" ? "" : null, separate: e.target.value === "agent", threadId: null, prompt: "", followUps: [] })}>
                    <option value="agent">Agent prompt</option><option value="review">Local pull request checks</option>
                  </select>
                </div></div>
                {draft.pr !== null ? <div className="srow"><div><b>Pull request number</b><p>Reads changed revisions using GitHub CLI. Checks for conflict markers, focused tests, key headers, environment files and text direction controls. No checkout, agent or comments.</p></div><div className="control">
                  <input className="textfield" aria-label="Pull request number" inputMode="numeric" value={draft.pr} maxLength={9} onChange={(e) => setDraft({ ...draft, pr: e.target.value })} />
                </div></div> : <>
                <div className="srow"><div><b>Chat and folder</b><p>A new copy needs a saved version and uses the project’s usual setup. Existing chats keep their folder, account and model.</p></div><div className="control">
                  <select className="textfield" aria-label="Chat and folder" value={draft.threadId ?? (draft.separate ? "copy" : "shared")} onChange={(e) => {
                    const chat = chatOptions.find((item) => item.id === e.target.value);
                    setDraft({ ...draft, threadId: chat?.id ?? null, separate: e.target.value === "copy", ...(chat ? { provider: chat.provider, model: chat.model } : {}) });
                  }}>
                    <option value="copy">New chat · fresh copy</option>
                    <option value="shared">New chat · shared folder</option>
                    {draft.threadId && !chatOptions.some((item) => item.id === draft.threadId) && <option disabled value={draft.threadId}>Unavailable chat</option>}
                    {chatOptions.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.copy ? "Copy" : "Shared"}</option>)}
                  </select>
                </div></div>
                <div className="srow"><div><b>Agent account</b></div><div className="control">
                  <select className="textfield" aria-label="Agent account" disabled={!!draft.threadId} value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value, model: null })}>
                    {!agents.some((agent) => agent.id === draft.provider) && <option disabled value={draft.provider}>Unavailable account</option>}
                    {agents.map((agent) => <option key={agent.id} disabled={agent.disabled} value={agent.id}>{agent.name}</option>)}
                  </select>
                </div></div>
                <div className="srow"><div><b>Model</b><p>Loading choices briefly starts the selected agent without sending a message.</p></div><div className="control">
                  <select className="textfield" aria-label="Model" disabled={!!draft.threadId} value={draft.model?.value ?? ""} onChange={(e) => {
                    const model = models?.options.find((option) => option.value === e.target.value);
                    setDraft({ ...draft, model: model ? { name: model.name, value: model.value } : null });
                  }}>
                    <option value="">Agent default</option>
                    {draft.model && <option value={draft.model.value}>{draft.model.name}</option>}
                    {models?.agent === draft.provider && models.options.filter((item) => item.value !== draft.model?.value).map((item) => <option key={item.value} value={item.value}>{item.name}</option>)}
                  </select>
                  {!draft.threadId && <button className="link" disabled={!!busy} onClick={() => act("models", () => call("agents.models", { agentId: draft.provider }).then(({ options }) => setModels({ agent: draft.provider, options })))}>Load models</button>}
                </div></div>
                <div className="srow"><div><b>{draft.followUps.length ? "Step 1" : "Prompt"}</b><p>What the agent is asked each time.</p></div><div className="control">
                  <textarea className="textfield cpairs schedprompt" value={draft.prompt} rows={4} maxLength={20000} placeholder="Check the project still builds and list anything that looks broken." onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
                </div></div>
                {draft.followUps.map((text, index) => (
                  <div className="srow" key={index}>
                    <div><b>Step {index + 2}</b><p><button className="link" onClick={() => setDraft({ ...draft, followUps: draft.followUps.filter((_, i) => i !== index) })}>Remove step {index + 2}</button></p></div>
                    <div className="control"><textarea className="textfield cpairs schedprompt" aria-label={`Step ${index + 2}`} rows={3} maxLength={20000} value={text} onChange={(e) => setDraft({ ...draft, followUps: draft.followUps.map((old, i) => i === index ? e.target.value : old) })} /></div>
                  </div>
                ))}
                <div className="srow">
                  <div><b>{draft.followUps.length + 1} of 5 steps</b><p>Each step uses your plan with full access in the same chat and folder. A sequence stops on failure, interruption or a queued message. A normal agent reply advances it even if the task is unfinished. Use one prompt per step, without /goal.</p></div>
                  <div className="control"><button className="link" disabled={draft.followUps.length >= 4} onClick={() => setDraft({ ...draft, followUps: [...draft.followUps, ""] })}>Add step</button></div>
                </div>
                </>}
                <div className="srow"><div><b>When</b></div><div className="control schedwhen">
                  <select className="textfield" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as Draft["kind"] })}>
                    <option value="daily">Every day</option>
                    <option value="weekdays">Weekdays</option>
                    <option value="weekly">Every week</option>
                    <option value="hourly">Every few hours</option>
                  </select>
                  {draft.kind === "weekly" && (
                    <select className="textfield" value={draft.day} onChange={(e) => setDraft({ ...draft, day: Number(e.target.value) })}>
                      {DAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
                    </select>
                  )}
                  {draft.kind === "hourly" ? (
                    <select className="textfield" value={draft.every} onChange={(e) => setDraft({ ...draft, every: Number(e.target.value) })}>
                      {[1, 2, 3, 4, 6, 8, 12].map((n) => <option key={n} value={n}>{n === 1 ? "Every hour" : `Every ${n} hours`}</option>)}
                    </select>
                  ) : (
                    <input className="textfield" type="time" value={draft.time} aria-label="Time" onChange={(e) => setDraft({ ...draft, time: e.target.value })} />
                  )}
                </div></div>
                <div className="srow"><div /><div className="control">
                  <button className="btn" onClick={() => setDraft(null)}>Cancel</button>
                  <button className="btn primary" disabled={busy === "save" || !draft.name.trim() || (draft.pr === null ? !draft.prompt.trim() || draft.followUps.some((text) => !text.trim()) : !/^[1-9]\d{0,8}$/.test(draft.pr)) || !draft.projectId} onClick={save}>{busy === "save" ? "Saving…" : draft.id ? "Save" : "Add schedule"}</button>
                </div></div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
