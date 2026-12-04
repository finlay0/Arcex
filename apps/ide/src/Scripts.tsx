import { useEffect, useRef, useState } from "react";
import type { ProcessInfo, Project, ProjectCommand, Requests } from "@arcex/contracts";
import { Icon, Loader, Menu } from "./shared.tsx";
import { call, useStore } from "./store.ts";

const SHOWN = 4;

function elapsed(run: ProcessInfo, now: number): string {
  const seconds = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const describe = (run: ProcessInfo, now: number) =>
  run.state === "running" ? (run.url ? `Running at ${run.url.replace(/^https?:\/\//, "")}` : `Running for ${elapsed(run, now)}`)
    : run.state === "stopped" ? "Stopped"
    : run.state === "exited" ? `Finished in ${elapsed(run, now)}`
    : `Failed${run.exitCode !== null ? ` (exit ${run.exitCode})` : ""}`;

/** Run the project's saved commands and package scripts in the same panel. */
export function Scripts(props: { project: Project; refresh: string; fail(error: unknown): void; show(runId: string): void; preview(): void }) {
  const { project, fail } = props;
  const processes = useStore().processes;
  const [catalog, setCatalog] = useState<Requests["project.scripts"]["result"] | null>(null);
  const [revision, setRevision] = useState(0);
  const [all, setAll] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [editor, setEditor] = useState<{ id?: string; name: string; command: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    call("project.scripts", { projectId: project.id })
      .then((result) => { if (current) setCatalog(result); })
      .catch((error) => { if (current) fail(error); });
    return () => { current = false; };
  }, [project.id, props.refresh, revision]);

  const runs = Object.values(processes).filter((run) => run.projectId === project.id);
  const runningCount = runs.filter((run) => run.state === "running").length;
  useEffect(() => {
    if (!runningCount) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runningCount]);

  const save = async () => {
    if (!editor || saving) return;
    setSaving(true);
    try {
      const command = await call("project.saveCommand", { projectId: project.id, commandId: editor.id, name: editor.name, command: editor.command });
      setCatalog((previous) => previous && {
        ...previous,
        commands: editor.id ? previous.commands.map((entry) => entry.id === command.id ? command : entry) : [...previous.commands, command],
      });
      if (!editor.id) setAll(true);
      setEditor(null);
      setRevision((value) => value + 1);
    } catch (error) { fail(error); }
    finally { setSaving(false); }
  };

  const remove = async (command: ProjectCommand) => {
    try {
      await call("project.removeCommand", { projectId: project.id, commandId: command.id });
      setCatalog((previous) => previous && { ...previous, commands: previous.commands.filter((entry) => entry.id !== command.id) });
      if (editor?.id === command.id) setEditor(null);
      setRevision((value) => value + 1);
    } catch (error) { fail(error); }
  };

  const entries = [
    ...(catalog?.commands ?? []).map((script) => ({ script, commandId: script.id })),
    ...(catalog?.scripts ?? []).map((script) => ({ script, commandId: undefined })),
  ];
  const shown = all ? entries : entries.slice(0, SHOWN);
  return (
    <section className="sec scripts">
      <header>
        <b>Run</b>
        <span className="run-tools">
          {runningCount > 0 && <span className="muted">{runningCount} running</span>}
          {!editor && <button className="link" onClick={() => setEditor({ name: "", command: "" })}>Add command</button>}
        </span>
      </header>
      {editor && (
        <form className="run-command-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label>Name
            <input autoFocus required maxLength={80} value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} placeholder="Run tests" />
          </label>
          <label>Shell command
            <input required maxLength={4000} value={editor.command} onChange={(event) => setEditor({ ...editor, command: event.target.value })} placeholder="python -m pytest" />
          </label>
          <div className="run-tools">
            <button type="button" className="btn small" disabled={saving} onClick={() => setEditor(null)}>Cancel</button>
            <button type="submit" className="btn small primary" disabled={saving || !editor.name.trim() || !editor.command.trim()}>{saving ? "Saving…" : "Save command"}</button>
          </div>
        </form>
      )}
      {shown.map(({ script, commandId }) => {
        const run = runs.filter((run) => commandId ? run.commandId === commandId : !run.commandId && run.name === script.name)
          .sort((a, b) => b.startedAt - a.startedAt)[0];
        const running = run?.state === "running";
        const manageOptions = commandId ? [
          { label: "Edit command", run: () => setEditor({ ...script, id: commandId }) },
          ...(running ? [] : [{ label: "Delete command", danger: true, run: () => void remove({ ...script, id: commandId }) }]),
        ] : [];
        return (
          <div key={commandId ? "command:" + commandId : "script:" + script.name} className="script">
            <button
              className="icon"
              aria-label={running ? `Stop ${script.name}` : `Run ${script.name}`}
              title={running ? "Stop" : `Run ${script.command}`}
              onClick={() => {
                if (running) void call("process.stop", { processId: run.id }).catch(fail);
                else if (commandId) void call("process.runCommand", { projectId: project.id, commandId }).catch(fail);
                else void call("process.run", { projectId: project.id, script: script.name }).catch(fail);
              }}
            >
              <Icon name={running ? "stop" : "play"} />
            </button>
            <span className="sname" title={script.command}>
              <b className="trunc">{script.name}</b>
              <span className={run?.state === "failed" ? "muted bad" : "muted"}>{run ? describe(run, now) : script.command}</span>
            </span>
            {running && !run.url && <Loader />}
            {run?.url && running && <button className="link" onClick={props.preview}>Preview</button>}
            {run && <button className="link" onClick={() => props.show(run.id)}>Output</button>}
            {commandId && !saving && <Menu label={`Manage ${script.name}`} items={manageOptions} />}
          </div>
        );
      })}
      {entries.length > SHOWN && (
        <button className="link more" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${entries.length}`}</button>
      )}
    </section>
  );
}

/** What a script printed, kept current while it runs. */
export function RunOutput(props: { runId: string; back(): void; fail(error: unknown): void }) {
  const run = useStore().processes[props.runId];
  const [text, setText] = useState("");
  const box = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    let current = true;
    const read = () =>
      call("process.output", { processId: props.runId })
        .then((result) => current && setText(result.text))
        .catch(() => {});
    void read();
    if (run?.state !== "running") return () => { current = false; };
    const timer = setInterval(read, 1000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [props.runId, run?.state]);
  useEffect(() => {
    if (pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);

  return (
    <div className="fileview">
      <div className="fvtop">
        <button className="icon" aria-label="Back to project details" title="Back" onClick={props.back}><Icon name="back" /></button>
        <span className="fvname trunc"><b>{run?.name ?? "Output"}</b>{run && <span className="muted"> {run.command}</span>}</span>
        {run?.state === "running" && (
          <button className="btn small" onClick={() => void call("process.stop", { processId: run.id }).catch(props.fail)}>Stop</button>
        )}
      </div>
      <pre
        className="runout"
        ref={box}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {text || (run?.state === "running" ? "Waiting for output…" : "Nothing was printed.")}
      </pre>
    </div>
  );
}
