import { useLayoutEffect, useRef, useState } from "react";
import type { VersionFile, VersionReview } from "@arcex/contracts";
import { call } from "./store.ts";
import "./VersionReview.css";

type Choice = { path: string; staged: boolean; hunks?: number[] };

export function VersionDialog({ projectId, message, review, close, saved, refresh }: {
  projectId: string;
  message: string;
  review: VersionReview;
  close(): void;
  saved(): void;
  refresh(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [title, setTitle] = useState(message);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [version, setVersion] = useState("");
  const [remaining, setRemaining] = useState<string[] | null>(null);
  const finish = version ? saved : close;
  async function refreshRemaining() {
    setError("");
    setRemaining(null);
    try {
      const latest = await call("project.reviewVersion", { projectId });
      setRemaining([...new Set(latest.files.map(file => file.path))]);
    } catch (err) {
      setError("Your version was saved. Couldn’t refresh the remaining changes. " + (err instanceof Error ? err.message : String(err)));
    }
  }
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  function choose(file: VersionFile, selected: boolean, hunks?: number[]) {
    setChoices(previous => {
      const others = previous.filter(choice => choice.path !== file.path);
      return selected ? [...others, { path: file.path, staged: file.staged, hunks }] : others;
    });
  }

  function row(file: VersionFile) {
    const selected = choices.find(choice => choice.path === file.path && choice.staged === file.staged);
    const parts = selected ? selected.hunks ?? file.hunks.map((_, i) => i) : [];
    const partial = parts.length > 0 && parts.length < file.hunks.length;
    return <article key={file.path}>
      <label>
        <input type="checkbox" checked={!!selected} ref={el => { if (el) el.indeterminate = partial; }}
          onChange={event => choose(file, event.target.checked)} />
        <strong>{file.path}</strong>
        <span>{partial ? parts.length + " of " + file.hunks.length + " sections" : file.how}</span>
      </label>
      {file.mixed && <p>{file.staged
        ? "Only the staged version. Later edits stay in the folder."
        : "Entire current file. This replaces its staged version, including any overlapping edits."}</p>}
      <details>
        <summary>{file.hunks.length ? "Choose sections" : "View change"}</summary>
        <pre>{file.header}</pre>
        {file.hunks.map((hunk, i) => <label key={i}>
          <input type="checkbox" aria-label={"Section " + (i + 1) + " of " + file.path} checked={parts.includes(i)} onChange={event => {
            const next = event.target.checked ? [...parts, i] : parts.filter(n => n !== i);
            choose(file, next.length > 0, next.length === file.hunks.length ? undefined : next);
          }} />
          <pre>{hunk}</pre>
        </label>)}
      </details>
    </article>;
  }

  function group(name: string, files: VersionFile[]) {
    if (!files.length) return null;
    return <section>
      <h3>{name} · {files.length}</h3>
      {name === "From this turn" && <p>These changes match the turn snapshots. They may include edits from other people or tools.</p>}
      {files.map(row)}
    </section>;
  }
  async function save() {
    setSaving(true);
    try {
      const { id } = await call("project.saveVersion", { projectId, message: title, selection: { token: review.token, picks: choices } });
      setVersion(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
      return;
    }
    setSaving(false);
    void refreshRemaining();
  }
  return <dialog className="version-review" ref={dialog} aria-labelledby="review-title"
    onCancel={event => { event.preventDefault(); if (!saving) finish(); }} onKeyDown={event => event.stopPropagation()}>
    {version ? <>
      <h2 id="review-title" role="status">Saved version <code>{version}</code></h2>
      <div className="version-receipt">
        <h3>Saved · {choices.length} {choices.length === 1 ? "file" : "files"}</h3>
        <ul>{choices.map(choice => <li key={choice.path}>{choice.path}
          {choice.hunks && <span> · {choice.hunks.length} selected {choice.hunks.length === 1 ? "section" : "sections"}</span>}
          {choice.staged && <span> · staged</span>}
        </li>)}</ul>
        <h3>Still unsaved{remaining && " · " + remaining.length}</h3>
        {error ? <p role="alert">{error}</p> : !remaining ? <p role="status">Checking the project…</p>
          : remaining.length ? <ul>{remaining.map(path => <li key={path}>{path}</li>)}</ul>
          : <p>No changes left in this project.</p>}
        <h3>Checks</h3>
        <p>Arcex verified the selected changes before saving. It didn’t run project tests or collect test results from Git hooks.</p>
      </div>
      <footer>
        {!!error && <button className="btn" onClick={() => void refreshRemaining()}>Refresh changes</button>}
        <button className="btn primary" onClick={finish}>Done</button>
      </footer>
    </> : <>
    <h2 id="review-title">Save a version</h2>
    <input type="text" placeholder="Version name (optional)" aria-label="Version name" maxLength={500} value={title} disabled={saving} onChange={e => setTitle(e.target.value)} />
    <fieldset disabled={saving}>
      {!review.files.length && <p>There are no changes to save.</p>}
      {group("From this turn", review.files.filter(file => !file.staged && file.fromTurn))}
      {group("Other changes", review.files.filter(file => !file.staged && !file.fromTurn))}
      {group("Already staged", review.files.filter(file => file.staged))}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <footer>
      <button className="btn ghost" disabled={saving} onClick={close}>Cancel</button>
      <button className="btn" disabled={saving} onClick={refresh}>Refresh review</button>
      <button className="btn primary" disabled={!choices.length || saving || !!error} onClick={() => void save()}>
        {saving ? "Saving…" : "Save " + choices.length + (choices.length === 1 ? " file" : " files")}
      </button>
    </footer>
    </>}
  </dialog>;
}
