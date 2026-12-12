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
      await call("project.saveVersion", { projectId, message: title, selection: { token: review.token, picks: choices } });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
      return;
    }
    saved();
  }
  return <dialog className="version-review" ref={dialog} aria-labelledby="review-title"
    onCancel={event => { event.preventDefault(); if (!saving) close(); }} onKeyDown={event => event.stopPropagation()}>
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
      <button className="btn" disabled={saving} onClick={refresh}>Refresh</button>
      <button className="btn primary" disabled={!choices.length || saving || !!error} onClick={() => void save()}>
        {saving ? "Saving…" : "Save " + choices.length + (choices.length === 1 ? " file" : " files")}
      </button>
    </footer>
  </dialog>;
}
