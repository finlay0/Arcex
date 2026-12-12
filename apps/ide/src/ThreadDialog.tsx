import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Results, Thread } from "@arcex/contracts";
import { call } from "./store.ts";
import { busy } from "./shared.tsx";
import "./VersionReview.css";

export type ThreadAction = { thread: Thread; kind: "delete" | "move" };

export function ThreadDialog({ action: { thread, kind }, close, archive, remove }: {
  action: ThreadAction; close(): void; archive(): void; remove(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [review, setReview] = useState<Results["thread.copyReview"]>();
  const [problem, setProblem] = useState("");
  const [moving, setMoving] = useState(false);
  const movingOut = kind === "move";
  const check = movingOut || !!thread.copy;
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    if (!check || busy(thread)) return;
    let current = true;
    call("thread.copyReview", { threadId: thread.id })
      .then(value => { if (current) setReview(value); })
      .catch(error => { if (current) setProblem(String(error)); });
    return () => { current = false; };
  }, [thread, check]);
  const move = async () => {
    if (!review) return;
    setMoving(true);
    try {
      await call("thread.moveToCopy", { threadId: thread.id, token: review.token });
      close();
    } catch (error) {
      setProblem(String(error));
      setMoving(false);
    }
  };
  return <dialog ref={ref} className="version-review" aria-label={movingOut ? "Move to separate copy" : "Keep or delete thread"}
    onCancel={event => { event.preventDefault(); if (!moving) close(); }} onKeyDown={event => event.stopPropagation()}>
    <h2>{movingOut ? "Move to a separate copy?" : "Archive this thread?"}</h2>
    <strong>{thread.title}</strong>
    {busy(thread) ? <p>Stop this thread or wait for it to finish first.</p> : <>
      {check && !review && !problem && <p>Checking for changes…</p>}
      {problem && <p role="alert">{problem}</p>}
      {movingOut ? <>
        <p>The same conversation will continue in a copy of the last saved version. The next message starts a fresh agent session with a recap. The original folder stays as it is.</p>
        {!!review?.changed && <p>Save local changes in {review.changed} {review.changed === 1 ? "file" : "files"} before moving.</p>}
      </> : <>
        <p>Archive hides this thread. Delete moves it to Recently deleted under Settings → Archived threads until you restore or permanently delete it.</p>
        {thread.copy && <p>{review ? review.changed + " changed files in this copy. " : ""}Both options keep the separate copy and its branch.</p>}
      </>}
    </>}
    <footer>
      <button className="btn" disabled={moving} onClick={close}>Cancel</button>
      {!busy(thread) && (movingOut
        ? <button className="btn primary" disabled={moving || !!problem || !review || !!review.changed} onClick={() => void move()}>{moving ? "Moving…" : "Move to separate copy"}</button>
        : <>
          <button className="btn" onClick={remove}>{thread.copy ? "Delete and keep copy" : "Delete"}</button>
          <button className="btn primary" onClick={archive}>Archive</button>
        </>)}
    </footer>
  </dialog>;
}
