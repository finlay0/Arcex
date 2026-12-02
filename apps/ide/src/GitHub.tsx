// G11: a project's pull requests and issues on GitHub, read through the GitHub CLI's own sign-in. Arcex only reads
// here. Reviewing, fixing and replying are handed to an agent as a ready message the person sends themself.
import { useEffect, useMemo, useState } from "react";
import type { IssueDetail, IssueEntry, Project, PullRequestDetail, PullRequestEntry, ThreadNote } from "@arcex/contracts";
import { Icon, ago, plural } from "./shared.tsx";
import { call } from "./store.ts";

const since = (at: number) => (ago(at) === "now" ? "just now" : `${ago(at)} ago`);
import { Md } from "./md.tsx";
import { diffRows } from "./views.tsx";

type Kind = "prs" | "issues";
type Picked = { kind: "pr"; number: number } | { kind: "issue"; number: number } | null;

const openOut = (url: string) => {
  if (!url) return;
  if (window.arcex) window.arcex.openExternal(url);
  else window.open(url, "_blank", "noopener");
};

export function GitHubView(props: { project: Project; startDraft(text: string): void; workOn(number: number): Promise<void>; fail(error: unknown): void }) {
  const { project, fail } = props;
  const [kind, setKind] = useState<Kind>(() => (localStorage.getItem("arcex:gh-kind") === "issues" ? "issues" : "prs"));
  const [prs, setPrs] = useState<PullRequestEntry[] | null>(null);
  const [issues, setIssues] = useState<IssueEntry[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<Picked>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => localStorage.setItem("arcex:gh-kind", kind), [kind]);
  useEffect(() => {
    let current = true;
    setProblem(null);
    const failed = (error: unknown) => current && setProblem(error instanceof Error ? error.message : String(error));
    if (kind === "prs") {
      setPrs(null);
      call("project.pullRequests", { projectId: project.id }).then((list) => current && setPrs(list)).catch(failed);
    } else {
      setIssues(null);
      call("project.issues", { projectId: project.id }).then((list) => current && setIssues(list)).catch(failed);
    }
    return () => {
      current = false;
    };
  }, [project.id, kind, nonce]);
  useEffect(() => setPicked(null), [project.id]);

  const list = kind === "prs" ? prs : issues;
  return (
    <div className="ghview">
      <aside className="ghlist" aria-label={kind === "prs" ? "Open pull requests" : "Open issues"}>
        <div className="ghtabs" role="tablist">
          <button role="tab" aria-selected={kind === "prs"} onClick={() => setKind("prs")}>Pull requests</button>
          <button role="tab" aria-selected={kind === "issues"} onClick={() => setKind("issues")}>Issues</button>
          <button className="icon" aria-label="Refresh" title="Refresh" onClick={() => setNonce((n) => n + 1)}>
            <Icon name="reload" />
          </button>
        </div>
        {problem ? (
          <p className="ghnote">{problem.charAt(0).toUpperCase() + problem.slice(1)}</p>
        ) : !list ? (
          <p className="ghnote">Loading…</p>
        ) : list.length === 0 ? (
          <p className="ghnote">{kind === "prs" ? "No open pull requests." : "No open issues."}</p>
        ) : kind === "prs" ? (
          prs!.map((entry) => (
            <button key={entry.number} className="ghrow" aria-current={picked?.kind === "pr" && picked.number === entry.number} onClick={() => setPicked({ kind: "pr", number: entry.number })}>
              <b>{entry.title}</b>
              <span>#{entry.number} · {entry.author}{entry.draft ? " · draft" : ""} · {ago(entry.updatedAt)}</span>
            </button>
          ))
        ) : (
          issues!.map((entry) => (
            <button key={entry.number} className="ghrow" aria-current={picked?.kind === "issue" && picked.number === entry.number} onClick={() => setPicked({ kind: "issue", number: entry.number })}>
              <b>{entry.title}</b>
              <span>
                #{entry.number} · {entry.author} · {ago(entry.updatedAt)}
                {entry.comments ? ` · ${plural(entry.comments, "comment")}` : ""}
              </span>
              {entry.labels.length > 0 && <span className="ghlabels">{entry.labels.map((label) => <i key={label}>{label}</i>)}</span>}
            </button>
          ))
        )}
      </aside>
      <section className="ghmain">
        {picked?.kind === "pr" ? (
          <PullRequestPage key={`pr${picked.number}${nonce}`} project={project} number={picked.number} startDraft={props.startDraft} workOn={props.workOn} fail={fail} />
        ) : picked?.kind === "issue" ? (
          <IssuePage key={`is${picked.number}${nonce}`} project={project} number={picked.number} startDraft={props.startDraft} />
        ) : (
          <div className="ghempty">
            <b>{kind === "prs" ? "Pick a pull request" : "Pick an issue"}</b>
            <p>{kind === "prs" ? "Read what it changes, its comments and its checks, then have an agent review it or work on it." : "Read it and its comments, then start a thread to fix it."}</p>
          </div>
        )}
      </section>
    </div>
  );
}

function Notes({ notes }: { notes: ThreadNote[] }) {
  if (!notes.length) return null;
  return (
    <ol className="ghnotes">
      {notes.map((note, index) => (
        <li key={index}>
          <p className="ghby">
            <b>{note.author || "Someone"}</b>
            {note.review === "approved" ? " approved" : note.review === "changes" ? " asked for changes" : note.review === "commented" ? " reviewed" : " commented"}
            {note.at ? ` · ${since(note.at)}` : ""}
          </p>
          {note.body.trim() && <div className="md"><Md text={note.body} /></div>}
        </li>
      ))}
    </ol>
  );
}

function Header(props: { title: string; number: number; meta: string; url: string; children?: React.ReactNode }) {
  return (
    <header className="ghhead">
      <h2>{props.title} <span className="muted">#{props.number}</span></h2>
      <p className="ghmeta">{props.meta}</p>
      <div className="btns">
        {props.children}
        {props.url && <button className="btn" onClick={() => openOut(props.url)}><Icon name="out" /> Open on GitHub</button>}
      </div>
    </header>
  );
}

const CHECK_WORDS = { passing: "Passed", failing: "Failed", running: "Running", skipped: "Skipped" } as const;

function PullRequestPage(props: { project: Project; number: number; startDraft(text: string): void; workOn(number: number): Promise<void>; fail(error: unknown): void }) {
  const [pr, setPr] = useState<PullRequestDetail | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [tab, setTab] = useState<"talk" | "files" | "checks">("talk");
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    call("project.pullRequest", { projectId: props.project.id, number: props.number }).then(setPr).catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)));
  }, []);
  if (problem) return <p className="ghnote">{problem.charAt(0).toUpperCase() + problem.slice(1)}</p>;
  if (!pr) return <p className="ghnote">Loading…</p>;
  const failing = pr.checks.filter((check) => check.state === "failing").length;
  const running = pr.checks.filter((check) => check.state === "running").length;
  const review = () =>
    props.startDraft(
      `Review pull request #${pr.number}, "${pr.title}"${pr.author ? ` by ${pr.author}` : ""} (${pr.branch} into ${pr.base}). Read it with \`gh pr view ${pr.number} --comments\` and \`gh pr diff ${pr.number}\`. ` +
        `Tell me about bugs, risks and anything unclear, most serious first, with the file and line for each. Don't change any files or post anything to GitHub.\n\n`,
    );
  const state = pr.state === "merged" ? "Merged" : pr.state === "closed" ? "Closed" : pr.draft ? "Draft" : "Open";
  return (
    <div className="ghpage">
      <Header title={pr.title} number={pr.number} url={pr.url} meta={`${state} · ${pr.author || "Someone"} wants to bring ${pr.branch} into ${pr.base} · ${plural(pr.files.length, "file")}, +${pr.additions} −${pr.deletions}${pr.conflicts ? " · has conflicts" : ""}`}>
        <button className="btn primary" onClick={review}>Ask an agent to review</button>
        {pr.state === "open" && (
          <button
            className="btn"
            disabled={switching}
            title="Switches the project to this pull request's branch and starts a thread on it"
            onClick={() => {
              setSwitching(true);
              props.workOn(pr.number).catch(props.fail).finally(() => setSwitching(false));
            }}
          >
            {switching ? "Switching…" : "Work on it here"}
          </button>
        )}
      </Header>
      <div className="ghtabs inline" role="tablist">
        <button role="tab" aria-selected={tab === "talk"} onClick={() => setTab("talk")}>Conversation{pr.notes.length ? ` · ${pr.notes.length}` : ""}</button>
        <button role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>Files · {pr.files.length}</button>
        <button role="tab" aria-selected={tab === "checks"} onClick={() => setTab("checks")}>
          Checks{pr.checks.length ? ` · ${failing ? `${failing} failed` : running ? `${running} running` : "passed"}` : ""}
        </button>
      </div>
      {tab === "talk" && (
        <>
          <div className="ghbody md">{pr.body.trim() ? <Md text={pr.body} /> : <p className="muted">No description.</p>}</div>
          <Notes notes={pr.notes} />
        </>
      )}
      {tab === "files" && <Files project={props.project} pr={pr} />}
      {tab === "checks" && (
        pr.checks.length === 0 ? <p className="muted">No checks ran on this pull request.</p> : (
          <ul className="ghchecks">
            {pr.checks.map((check, index) => (
              <li key={index} className={check.state}>
                <span className="dot" aria-hidden />
                <span className="trunc">{check.name}</span>
                <span className="muted">{CHECK_WORDS[check.state]}</span>
                {check.url && <button className="link" onClick={() => openOut(check.url)}>Details</button>}
              </li>
            ))}
          </ul>
        )
      )}
    </div>
  );
}

/** Each changed file with its part of the diff, opened one at a time. */
function Files({ project, pr }: { project: Project; pr: PullRequestDetail }) {
  const [diff, setDiff] = useState<{ text: string; cut: boolean } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(() => new Set(pr.files.length <= 3 ? pr.files.map((file) => file.path) : []));
  useEffect(() => {
    call("project.pullRequestDiff", { projectId: project.id, number: pr.number }).then(setDiff).catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)));
  }, []);
  // The diff split per file, by its "diff --git a/… b/…" lines.
  const byFile = useMemo(() => {
    const parts = new Map<string, string>();
    if (!diff) return parts;
    for (const chunk of diff.text.split(/^(?=diff --git )/m)) {
      const head = chunk.match(/^diff --git a\/(.+?) b\/(.+)$/m);
      if (head) parts.set(head[2]!, chunk);
    }
    return parts;
  }, [diff]);
  return (
    <div className="ghfiles">
      {problem && <p className="ghnote">{problem}</p>}
      {diff?.cut && <p className="muted">These changes are too big to show in full; some files are left out.</p>}
      {pr.files.map((file) => {
        const shown = open.has(file.path);
        const text = byFile.get(file.path);
        return (
          <div key={file.path} className="ghfile">
            <button
              className="ghfilehead"
              aria-expanded={shown}
              onClick={() => setOpen((current) => {
                const next = new Set(current);
                if (shown) next.delete(file.path);
                else next.add(file.path);
                return next;
              })}
            >
              <Icon name="chev" />
              <span className="mono trunc">{file.path}</span>
              <span className="ghcount"><i className="add">+{file.additions}</i> <i className="del">−{file.deletions}</i></span>
            </button>
            {shown && (
              <div className="diff">
                {!diff && !problem ? <div className="l ctx">Loading…</div> : !text ? <div className="l ctx">No text changes to show.</div> : diffRows(text).map((row, index) =>
                  row.kind === "gap" ? <div key={index} className="l gap" aria-label="Unchanged lines skipped">⋯</div> : (
                    <div key={index} className={`l ${row.kind}`}>
                      <span className="ln" aria-hidden>{row.kind === "add" ? "" : row.old}</span>
                      <span className="ln" aria-hidden>{row.kind === "del" ? "" : row.new}</span>
                      <span className="lt">{row.text || " "}</span>
                    </div>
                  ),
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function IssuePage(props: { project: Project; number: number; startDraft(text: string): void }) {
  const [issue, setIssue] = useState<IssueDetail | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    call("project.issue", { projectId: props.project.id, number: props.number }).then(setIssue).catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)));
  }, []);
  if (problem) return <p className="ghnote">{problem.charAt(0).toUpperCase() + problem.slice(1)}</p>;
  if (!issue) return <p className="ghnote">Loading…</p>;
  const start = () => {
    const body = issue.body.trim();
    props.startDraft(
      `Work on issue #${issue.number}, "${issue.title}"${issue.author ? ` reported by ${issue.author}` : ""}.` +
        (body ? `\n\nWhat it says:\n${body.length > 6000 ? `${body.slice(0, 6000)}…` : body}` : "") +
        `\n\nRead its comments with \`gh issue view ${issue.number} --comments\`. Don't post anything to GitHub.\n\n`,
    );
  };
  return (
    <div className="ghpage">
      <Header
        title={issue.title}
        number={issue.number}
        url={issue.url}
        meta={`${issue.state === "closed" ? "Closed" : "Open"} · opened by ${issue.author || "someone"}${issue.createdAt ? ` ${since(issue.createdAt)}` : ""}${issue.labels.length ? ` · ${issue.labels.join(", ")}` : ""}`}
      >
        <button className="btn primary" onClick={start}>Start a thread on this</button>
      </Header>
      <div className="ghbody md">{issue.body.trim() ? <Md text={issue.body} /> : <p className="muted">No description.</p>}</div>
      <Notes notes={issue.notes} />
    </div>
  );
}
