import { TextPages } from "./DocumentPreview.tsx";
import { VersionDialog } from "./VersionDialog.tsx";
import { chooseFolder } from "./FolderPicker.tsx";
import { RunCard, SELECT_STEP } from "./Rail.tsx";
import { ConnectorApp } from "./ConnectorApp.tsx";
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { Agent, Attachment, Change, FileEntry, Item, Project, ProviderStatus, PublishState, PullRequestEntry, Requests, Thread, TimelinePage } from "@arcex/contracts";
import { AccountRings } from "./PlanUsage.tsx";
import { AgentChoices, ModelPicker, useAgentCommands, type Choice } from "./ModelPicker.tsx";
import { Art } from "./Art.tsx";
import { Dictation } from "./Dictation.tsx";
import { useSlashMenu } from "./SlashMenu.tsx";
import { RunOutput, Scripts } from "./Scripts.tsx";
import { FindBar } from "./Find.tsx";
import { TerminalTab } from "./TerminalTab.tsx";
import { Stash } from "./Stash.tsx";
import { Aside } from "./Aside.tsx";
import { useMentionMenu } from "./MentionMenu.tsx";
import { matches } from "./keys.ts";
import { ContextChips, MENTION_TYPE, dragMention, dropMention, fileMention, showThreadMentions } from "./ContextChips.tsx";
import { AttachmentChip, useAttachments } from "./Attachments.tsx";
import { Md } from "./md.tsx";
import { MediaPreview, RichText, richKind, useRichMode } from "./Previews.tsx";
import { highlight, languageOf } from "./highlight.ts";
import { AutoText, Icon, Loader, Menu, Resizer, STARTERS, ago, limitText, busy, dotClass, nameOf, onEnter, plural, prefs, stateLabel, type Actions, type PickedElement } from "./shared.tsx";
import { call, clearSentDraft, loadTimeline, saveDraft, useStore, type Timeline } from "./store.ts";

type Step = Extract<Item, { kind: "step" }>;
type Ask = Extract<Item, { kind: "ask" }>;
type QuestionItem = Extract<Item, { kind: "question" }>;

/* ───────── New project ───────── */

/**
 * A new project starts with its first message, just like a thread: describe it, pick the agent and model, send.
 * Arcex makes the folder (or uses the one you open) and the agent starts straight away. There is no separate setup step.
 */
export function NewProject(props: {
  ready: boolean;
  agents: Agent[];
  choice: Choice;
  setChoice(choice: Choice): void;
  manageAgents(): void;
  start(project: Project, text: string): Promise<void>;
  fail(error: unknown): void;
}) {
  const [text, setText] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const folderName = folder?.split(/[\\/]/).filter(Boolean).pop() ?? folder;

  const pick = async () => {
    try {
      const chosen = await chooseFolder();
      if (chosen) setFolder(chosen);
    } catch (error) {
      props.fail(error);
    }
  };
  const canSend = props.ready && !working && (!!folder || !!text.trim());
  const send = async () => {
    if (!canSend) return;
    setWorking(true);
    try {
      const message = text.trim();
      const project = await call("project.create", folder ? { goal: message, cwd: folder } : { goal: message });
      await props.start(project, message);
    } catch (error) {
      props.fail(error);
      setWorking(false);
    }
  };

  return (
    <div className="hero">
      <Art />
      <div className="inner">
        <img className="mark logo" src="./mark.png" alt="" />
        <h2>What are we building?</h2>
        <p className="lead">Describe it and send. Your agent starts right away.</p>
        <div className="composer">
          <AutoText
            autoFocus
            rows={2}
            value={text}
            aria-label="First message"
            maxLength={20000}
            placeholder={folder ? `What should happen in ${folderName}?` : "A fitness app where people log workouts and keep a streak"}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onEnter(send)}
          />
          <div className="tools">
            <span className="chipgroup">
              <button className="chip" onClick={pick} title={folder ?? "Work in a folder you already have"} disabled={working}>
                <Icon name="folder" /> <span className="trunc">{folder ? folderName : "Open a folder"}</span>
              </button>
              {folder && (
                <button className="icon" aria-label="Use a new folder instead" title="Use a new folder instead" onClick={() => setFolder(null)} disabled={working}>
                  <Icon name="x" />
                </button>
              )}
            </span>
            <ModelPicker agents={props.agents} nameOf={nameOf} disabled={working || !props.ready} manage={props.manageAgents} value={props.choice} onChange={props.setChoice} />
            <AgentChoices agentId={props.choice.agentId} value={props.choice.choices ?? {}} disabled={working || !props.ready}
              onChange={(id, value) => props.setChoice({ ...props.choice, choices: { ...props.choice.choices, [id]: value } })} />
            <span className="fill" />
            <button className="send" aria-label={working ? "Starting" : "Send"} title={folder && !text.trim() ? "Open this folder" : "Send"} onClick={() => void send()} disabled={!canSend}>
              <Icon name="send" />
            </button>
          </div>
        </div>
        <p className="hint">{folder ? <>Works in <span className="mono">{folder}</span> as it is.</> : <>Arcex makes a new folder for it in Arcex Projects, or open one you already have.</>}</p>
      </div>
    </div>
  );
}

/* ───────── Conversation ───────── */

/** One message from the user and everything the agent did in response, in the order it happened. */
type Plan = Extract<Item, { kind: "plan" }>;
type Turn = { id: string; user: string | null; files: Attachment[]; parts: Exclude<Item, { kind: "user" | "plan" }>[]; plan: Plan | null };

const EMPTY_ITEMS: Item[] = [];
const userMessages = (items: Item[]) => items.flatMap((item) => item.kind === "user" && item.text.trim() ? [item.text] : []).reverse();

function turns(items: Item[]): Turn[] {
  const out: Turn[] = [];
  for (const item of items) {
    if (item.kind === "user" || out.length === 0) out.push({ id: item.id, user: item.kind === "user" ? item.text : null, files: item.kind === "user" ? item.attachments ?? [] : [], parts: [], plan: null });
    const turn = out[out.length - 1]!;
    if (item.kind === "plan") turn.plan = item;
    else if (item.kind !== "user") turn.parts.push(item);
  }
  return out;
}

/** What sort of work a step was. Steps saved before tools were recorded are read from their wording. */
function toolOf(step: Step): string {
  if (step.tool) return step.tool;
  if (step.detail.includes("browser_")) return "browser";
  const label = step.label;
  if (label.startsWith("Ran")) return "execute";
  if (/^(Changed|Removed|Moved)/.test(label)) return "edit";
  if (label.startsWith("Looked at") || label.startsWith("Looked through")) return "read";
  if (label.startsWith("Searched")) return "search";
  if (label.startsWith("Looked something up")) return "fetch";
  return "other";
}

/** "Ran 2 commands, edited 3 files" for a run of steps, in the order the kinds of work first happened. */
function summarize(steps: Step[]): string {
  const order: string[] = [];
  const groups = new Map<string, Step[]>();
  for (const step of steps) {
    const tool = toolOf(step);
    if (!groups.has(tool)) {
      order.push(tool);
      groups.set(tool, []);
    }
    groups.get(tool)!.push(step);
  }
  const filesIn = (list: Step[]) => new Set(list.flatMap((step) => step.files)).size || list.length;
  const phrases = order.map((tool) => {
    const list = groups.get(tool)!;
    switch (tool) {
      case "execute": return `ran ${plural(list.length, "command")}`;
      case "edit": case "delete": case "move": {
        const files = new Set(list.flatMap((step) => step.files));
        // A refused or failed edit changed nothing, so it must not read as done.
        const verb = list.every((step) => step.status === "failed") ? "couldn't edit" : "edited";
        return files.size === 1 ? `${verb} ${[...files][0]!.split(/[\\/]/).pop()}` : `${verb} ${plural(filesIn(list), "file")}`;
      }
      case "read": return `read ${plural(filesIn(list), "file")}`;
      case "search": return list.length === 1 ? "searched the project" : `searched ${list.length} times`;
      case "fetch": return list.length === 1 ? "looked something up" : `looked up ${list.length} things`;
      case "browser": return list.length === 1 ? "used the browser" : `used the browser ${list.length} times`;
      case "think": return "thought it through";
      case "agent": return list.length === 1 ? "used a subagent" : `used ${list.length} subagents`;
      default: {
        const only = list[0]!.label;
        return list.length === 1 ? only.charAt(0).toLowerCase() + only.slice(1) : `${list.length} other steps`;
      }
    }
  });
  const text = phrases.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A spinning ring for the step that is running now. */
export const Ring = () => (
  <svg className="ring" viewBox="0 0 16 16" aria-hidden="true"><circle className="bg" cx="8" cy="8" r="6.1" /><circle className="fg" cx="8" cy="8" r="6.1" /></svg>
);

/** How long something took, from times in ms: "0.4s", "12s", "3m 5s". Null when the times aren't known. */
export function spanOf(from?: number, to?: number): string | null {
  if (from === undefined || to === undefined) return null;
  const seconds = Math.max(0, (to - from) / 1000);
  if (seconds < 10) return `${seconds.toFixed(seconds < 1 ? 1 : 0)}s`;
  return seconds < 60 ? `${Math.round(seconds)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

/** The check, cross or spinning ring at the start of a step row. */
function StepNode({ state }: { state: "done" | "failed" | "running" }) {
  return <span className={`node ${state}`}>{state === "running" ? <Ring /> : <Icon name={state === "done" ? "check" : "x"} />}</span>;
}

/** A run of tool calls between two things the agent said, folded into one quiet line that opens to show each step. */
function WorkGroup({ steps, live, children }: { steps: Step[]; live: boolean; children: Map<string, Step[]> }) {
  const failed = steps.filter((step) => step.status === "failed").length;
  const running = live && steps.some((step) => step.status === "running");
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const starts = steps.map((step) => step.at).filter((at): at is number => at !== undefined);
  const ends = steps.map((step) => step.end ?? (running ? now : step.at)).filter((at): at is number => at !== undefined);
  const span = starts.length ? spanOf(Math.min(...starts), Math.max(...ends)) : null;
  // Only edits that went through count. A refused edit's lines never reached the file.
  const landed = steps.filter((step) => step.status !== "failed");
  const added = landed.reduce((sum, step) => sum + (step.added ?? 0), 0);
  const removed = landed.reduce((sum, step) => sum + (step.removed ?? 0), 0);
  return (
    <details className={running ? "work steps running" : "work steps"} data-step={steps[0]?.id}>
      <summary onClick={() => window.dispatchEvent(new CustomEvent(SELECT_STEP, { detail: steps[0]?.id }))}>
        <StepNode state={running ? "running" : failed === steps.length ? "failed" : "done"} />
        <span className="what">{summarize(steps)}</span>
        {(added > 0 || removed > 0) && <span className="counts"><b>+{added}</b> <i>−{removed}</i></span>}
        {failed > 0 && <span className="bad">· {failed} failed</span>}
        <span className="tag sm">{plural(steps.length, "step")}<Icon name="chev" /></span>
        {span && <span className="dur">{span}</span>}
      </summary>
      <ul>
        {steps.map((step) => {
          const pending = step.status === "running" && live;
          const unconfirmed = (step.status === "running" && !live) || step.status === "interrupted";
          return (
            <li key={step.id} data-find-item={step.id} className={step.status === "failed" || unconfirmed ? "bad" : pending ? "now" : undefined}>
              <StepNode state={pending ? "running" : step.status === "done" ? "done" : "failed"} />
              <span className="what">
                {step.label}{unconfirmed ? " · Unconfirmed" : ""}
                {step.added !== undefined && step.status !== "failed" && <span className="counts"> <b>+{step.added}</b> <i>−{step.removed ?? 0}</i></span>}
              </span>
              <span className="dur">{spanOf(step.at, step.end ?? (pending ? now : undefined)) ?? ""}</span>
              {step.detail && step.detail !== step.label && step.tool !== "agent" && <code title={step.detail}>{step.detail.slice(0, 160)}</code>}
              {children.has(step.id) && <SubagentSteps steps={children.get(step.id)!} live={pending} />}
              {(step.patch || step.output) && (
                <details className="peek">
                  <summary>{step.patch ? "Show the change" : "Show the output"}</summary>
                  <pre className={step.patch ? "patch" : "out"}>
                    {step.patch
                      ? step.patch.trimEnd().split("\n").map((line, at) => <span key={at} className={line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : undefined}>{line + "\n"}</span>)
                      : step.output}
                  </pre>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** What a subagent did inside one Agent or Task call: a count and its latest step, opening to the full list. */
function SubagentSteps({ steps, live }: { steps: Step[]; live: boolean }) {
  const current = live ? steps.findLast((step) => step.status === "running") : undefined;
  const failed = steps.filter((step) => step.status === "failed").length;
  return (
    <details className="peek subagent">
      <summary>
        {live && <Loader work />}
        Subagent · {plural(steps.length, "step")}{failed ? ` · ${failed} failed` : ""}
        {current && <span className="trunc"> · {current.label}</span>}
      </summary>
      <ul>
        {steps.map((step) => (
          <li key={step.id} data-find-item={step.id} className={step.status === "failed" ? "bad" : undefined}>
            {step.status === "running" && live ? <Loader work /> : <Icon name={step.status === "done" ? "check" : step.status === "running" ? "dots" : "x"} />}
            <span className="what">{step.label}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The agent's plan as a checklist. Docked above the message box while it works, folded into the turn afterwards. */
function PlanList({ plan, docked }: { plan: Plan; docked: boolean }) {
  const done = plan.entries.filter((entry) => entry.status === "completed").length;
  const list = (
    <ol className="plan-list">
      {plan.entries.map((entry, index) => (
        <li key={index} className={entry.status}>
          {entry.status === "in_progress" ? <Loader /> : <span className="box">{entry.status === "completed" && <Icon name="check" />}</span>}
          <span>{entry.content}</span>
        </li>
      ))}
    </ol>
  );
  if (docked) {
    return (
      <div className="plan docked" data-find-item={plan.id} aria-label="The agent's plan">
        <span className="label">Plan · {done} of {plan.entries.length}</span>
        {list}
      </div>
    );
  }
  return (
    <details className="work plan" data-find-item={plan.id}>
      <summary><span>Plan · {done} of {plan.entries.length} done</span><Icon name="chev" /></summary>
      {list}
    </details>
  );
}

type Block = { kind: "work"; id: string; steps: Step[] } | { kind: "app"; id: string; step: Step } | Turn["parts"][number];

const duration = (seconds: number) => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`);

/** The agent's reasoning, folded. "Thinking" while it streams, "Thought for 12s" after. */
function ThinkRow({ item }: { item: Extract<Item, { kind: "think" }> }) {
  return (
    <details className="work think" data-find-item={item.id}>
      <summary>
        <span>{item.seconds === null ? "Thinking" : `Thought for ${duration(item.seconds)}`}</span>
        <Icon name="chev" />
      </summary>
      <div className="thought"><Md text={item.text} /></div>
    </details>
  );
}

const ENDINGS = { done: "Worked for", stopped: "Stopped after", failed: "Stopped with a problem after", interrupted: "Interrupted after" };

/** A turn reads like the agent's own account: what it said, with the work in between folded into short lines. */
function TurnView({ thread, turn, live, last, preview, actions, edit }: { thread: Thread; turn: Turn; live: boolean; last: boolean; preview: boolean; actions: Actions; edit(turn: Turn): void }) {
  const blocks: Block[] = [];
  // Steps a subagent took fold under the call that started it.
  const children = new Map<string, Step[]>();
  const ids = new Set(turn.parts.map((part) => part.id));
  for (const part of turn.parts) {
    if (part.kind !== "step" || !part.parent || !ids.has(part.parent)) continue;
    const list = children.get(part.parent) ?? [];
    list.push(part);
    children.set(part.parent, list);
  }
  for (const part of turn.parts) {
    const last = blocks[blocks.length - 1];
    if (part.kind === "step" && part.parent && ids.has(part.parent)) continue;
    if (part.kind === "step") {
      if (last?.kind === "work") last.steps.push(part);
      else blocks.push({ kind: "work", id: part.id, steps: [part] });
      // H13: a connector tool with its own app shows the app right after the step.
      if (part.app) blocks.push({ kind: "app", id: `${part.id}:app`, step: part });
    } else blocks.push(part);
  }
  const running = turn.parts.findLast((part): part is Step => part.kind === "step" && part.status === "running");
  const runningChild = turn.parts.findLast((part): part is Step => part.kind === "step" && part.status === "running" && !!part.parent);
  const runningLabel = runningChild ? `Subagent: ${runningChild.label}` : running?.label;
  const end = turn.parts.find((part) => part.kind === "end");
  const firstSay = blocks.find((block) => block.kind === "say")?.id;
  const thinking = live && blocks.at(-1)?.kind === "think";
  return (
    <>
      {turn.files.length > 0 && (
        <ul className="attached sent" aria-label="Attached files">
          {turn.files.map((attachment) => <li key={attachment.id}><AttachmentChip attachment={attachment} /></li>)}
        </ul>
      )}
      {turn.user !== null && turn.user !== "" && <YouMessage thread={thread} turn={turn} edit={edit} />}
      {blocks.map((block, index) => {
        if (block.kind === "work") return <WorkGroup key={block.id} steps={block.steps} children={children} live={live && index === blocks.length - 1} />;
        if (block.kind === "say") return <Reply key={block.id} itemId={block.id} text={block.text} lead={block.id === firstSay} />;
        if (block.kind === "app") return <ConnectorApp key={block.id} thread={thread} step={block.step} addToDraft={(text) => window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: { text, threadId: thread.id } }))} />;
        // A question waiting on the user sits above the message box. Here it shows once it's settled.
        if (block.kind === "ask") return live && thread.state === "needs_you" && !block.answer ? null : <AskCard key={block.id} thread={thread} item={block} actions={actions} active={false} />;
        if (block.kind === "error") return <p key={block.id} className="oops" data-find-item={block.id}>{block.text}</p>;
        if (block.kind === "question") return live && thread.state === "needs_you" && !block.answer ? null : <p key={block.id} className="answered" data-find-item={block.id}>{block.title} · {block.answer ?? "Request closed"}</p>;
        if (block.kind === "note") return <p key={block.id} className="note" data-find-item={block.id}>{block.text}</p>;
        if (block.kind === "suggest") return <SuggestCard key={block.id} thread={thread} item={block} fail={actions.fail} />;
        if (block.kind === "wrap") return <WrapUp key={block.id} thread={thread} item={block} last={last} />;
        if (block.kind === "think") return <ThinkRow key={block.id} item={block} />;
        if (block.kind === "end") return null;
        if (block.kind === "result" && block.changes && block.snapshots) return <TurnChanges key={block.id} thread={thread} item={block} last={last} preview={preview} fail={actions.fail} />;
        return (
          <p key={block.id} className="outcome" data-find-item={block.id}>
            <Icon name="check" /> Changed {plural(block.files.length, "file")} <span>{block.files.map((file) => file.split(/[\\/]/).pop()).join(", ")}</span>
          </p>
        );
      })}
      {!live && turn.plan && <PlanList plan={turn.plan} docked={false} />}
      {!live && end?.kind === "end" && end.seconds >= 1 && <p className="ended" data-find-item={end.id}>{ENDINGS[end.outcome]} {duration(end.seconds)}</p>}
      {live && thread.state !== "needs_you" && (
        <div className="live">
          <Loader work={!!running} />
          <span>{thread.state === "stopping" ? "Stopping…" : runningLabel ?? (thinking ? "Thinking" : stateLabel(thread)) ?? "Working"}</span>
          {builtinIn(running) && <span className="usingyours" title="Stop the thread any time to take back control">{builtinIn(running) === "browser" ? "Using your browser" : "Using your computer"}</span>}
        </div>
      )}
    </>
  );
}

/** Whether a step is the agent working in the user's own browser or apps, through Arcex's built-in connectors. */
const builtinIn = (step: Step | undefined) => (/^mcp(?:__|\.)arcex-(browser|computer)\b/.exec(step?.detail ?? "")?.[1] as "browser" | "computer" | undefined);

function AskButtons({ thread, item, actions }: { thread: Thread; item: Ask; actions: Actions }) {
  return (
    <div className="btns">
      {item.options.map((option) => (
        <button
          key={option.id}
          className={option.kind.startsWith("allow") ? "btn primary" : "btn"}
          onClick={(event) => {
            event.stopPropagation();
            void actions.answer(thread.id, item.id, option.id);
          }}
        >
          {option.name}
        </button>
      ))}
    </div>
  );
}

function AskCard({ thread, item, actions, active }: { thread: Thread; item: Ask; actions: Actions; active: boolean }) {
  if (item.answer || !active) return <p className="answered" data-find-item={item.id}>{item.title} · {item.answer ?? "Request closed"}</p>;
  return (
    <div className="ask">
      <span className="label">Needs your OK</span>
      <b>{item.title.endsWith("?") ? item.title : `${nameOf(thread.provider)} wants to ${item.title.toLowerCase()}`}</b>
      {item.body ? (
        <div className="askbody"><Md text={item.body} /></div>
      ) : (
        item.detail && item.detail !== item.title && <p title={item.detail}>{item.detail.slice(0, 160)}</p>
      )}
      <AskButtons thread={thread} item={item} actions={actions} />
    </div>
  );
}

/** The user's message, with copy and edit on hover. Edit puts it back in the message box to change and send again. */
function YouMessage({ thread, turn, edit }: { thread: Thread; turn: Turn; edit(turn: Turn): void }) {
  const text = turn.user ?? "";
  const allThreads = useStore().threads;
  const [copied, setCopied] = useState(false);
  type RewindReview = { step: "review"; files: string[]; selected: string[]; changed: string[]; revision: string };
  const [rewind, setRewind] = useState<RewindReview | { step: "working" } | { step: "error"; text: string } | null>(null);
  const [reviewFile, setReviewFile] = useState<string | null>(null);
  const [reviewDiff, setReviewDiff] = useState<{ text: string; error?: boolean } | null>(null);
  const reviewRevision = rewind?.step === "review" ? rewind.revision : undefined;
  useEffect(() => {
    setReviewDiff(null);
    if (!reviewFile || !reviewRevision) return;
    let current = true;
    call("thread.rewind", { threadId: thread.id, itemId: turn.id, preview: true, path: reviewFile })
      .then((result) => { if (current) setReviewDiff(result.revision === reviewRevision ? { text: result.diff ?? "" } : { text: "", error: true }); })
      .catch(() => { if (current) setReviewDiff({ text: "", error: true }); });
    return () => { current = false; };
  }, [thread.id, turn.id, reviewFile, reviewRevision]);
  const preview = () => {
    setReviewFile(null);
    setRewind({ step: "working" });
    call("thread.rewind", { threadId: thread.id, itemId: turn.id, preview: true })
      .then((result) => setRewind({ step: "review", files: result.candidates ?? [], selected: [], changed: [], revision: result.revision! }))
      .catch((error: Error) => setRewind({ step: "error", text: error.message }));
  };
  const go = (review: RewindReview, paths: string[]) => {
    setRewind({ step: "working" });
    call("thread.rewind", { threadId: thread.id, itemId: turn.id, paths, revision: review.revision })
      .then((result) => {
        if (result.text === undefined) {
          return setRewind({ ...review, selected: review.selected.filter((file) => !result.changedSince.includes(file)), changed: [...new Set([...review.changed, ...result.changedSince])] });
        }
        setRewind(null);
        if (result.restored.length) window.dispatchEvent(new Event(FILES_CHANGED));
        edit({ ...turn, user: result.text, files: result.attachments ?? [] });
      })
      .catch((error: Error) => {
        if (paths.length) window.dispatchEvent(new Event(FILES_CHANGED));
        setRewind({ step: "error", text: error.message });
      });
  };
  return (
    <>
      <div className="you" data-find-item={turn.id}>
        <Md text={text.includes("@thread/") ? showThreadMentions(text, allThreads) : text} />
        <div className="youacts">
          <button className="icon" aria-label={copied ? "Copied" : "Copy message"} title="Copy" onClick={() => {
            void navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}>
            <Icon name={copied ? "check" : "copy"} />
          </button>
          <button className="icon" aria-label="Edit and send again" title="Edit and send again" onClick={() => edit(turn)}>
            <Icon name="edit" />
          </button>
          <button className="icon" aria-label="Fork from here" title="Fork from here: a new thread with the conversation up to this message and its answer" onClick={() => void forkThread(thread.id, turn.id).catch((error: Error) => setRewind({ step: "error", text: `Couldn't fork: ${error.message}` }))}>
            <Icon name="branch" />
          </button>
          {!busy(thread) && (
            <button className="icon" aria-label="Rewind to before this message" title="Rewind to here" onClick={preview}>
              <Icon name="reload" />
            </button>
          )}
        </div>
      </div>
      {rewind && rewind.step !== "working" && (
        <div className="undoask rewindask">
          {rewind.step === "review" ? (
            <>
              <p>Remove this message and everything after it? The message returns to the box.</p>
              {rewind.files.length > 0 && (
                <>
                  <p>Snapshots can include edits made by you or other writers. Review each file you want to restore.</p>
                  <div className="files rewindfiles">
                    {rewind.files.map((file) => (
                      <div key={file}>
                        <button className="file" aria-expanded={reviewFile === file} onClick={() => { setReviewDiff(null); setReviewFile(reviewFile === file ? null : file); }}>
                          <Icon name="file" /><span className="trunc">{file}</span>
                          {rewind.selected.includes(file) && <Icon name="check" />}
                        </button>
                        {reviewFile === file && (
                          <>
                            {reviewDiff?.error ? <p className="oops">Open the rewind preview again to review this file.</p> : <SnapshotDiff diff={reviewDiff} path={file} retry={preview} />}
                            {reviewDiff && !reviewDiff.error && !canReviewSnapshot(reviewDiff.text) && <p className="muted">A complete text diff is unavailable for this file.</p>}
                            {reviewDiff && !reviewDiff.error && canReviewSnapshot(reviewDiff.text) && !rewind.changed.includes(file) && (
                              <label>
                                <input type="checkbox" checked={rewind.selected.includes(file)} onChange={(event) => setRewind({ ...rewind, selected: event.target.checked ? [...rewind.selected, file] : rewind.selected.filter((selected) => selected !== file) })} />
                                Restore this file
                              </label>
                            )}
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
              {rewind.changed.length > 0 && <p className="oops">Kept later edits to {rewind.changed.join(", ")}.</p>}
              <div className="btns">
                <button className="btn primary" disabled={busy(thread)} onClick={() => go(rewind, [])}>Rewind conversation</button>
                {rewind.selected.length > 0 && <button className="btn" disabled={busy(thread)} onClick={() => go(rewind, rewind.selected)}>Rewind and restore {plural(rewind.selected.length, "file")}</button>}
                <button className="btn" onClick={() => setRewind(null)}>Cancel</button>
              </div>
            </>
          ) : (
            <>
              <p>{rewind.text.startsWith("Couldn") ? rewind.text : "Couldn't rewind. " + rewind.text}</p>
              <button className="btn" onClick={() => setRewind(null)}>Close</button>
            </>
          )}
        </div>
      )}
      {rewind?.step === "working" && <p className="note rewinding">Rewinding…</p>}
    </>
  );
}

/**
 * The agent's questions above the message box. Pick an option (or press its number), type your own answer, or skip.
 * A single one-pick question sends as soon as an option is chosen.
 */
function QuestionCard({ thread, item, fail }: { thread: Thread; item: QuestionItem; fail(error: unknown): void }) {
  const [picks, setPicks] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const quick = item.questions.length === 1 && item.questions[0]!.kind === "one";

  const send = (answers: Record<string, string | string[]> | null) => {
    if (sending) return;
    setSending(true);
    call("question.answer", { threadId: thread.id, itemId: item.id, answers }).catch((error) => {
      setSending(false);
      fail(error);
    });
  };
  const collect = (extra?: { id: string; value: string }) => {
    const answers: Record<string, string | string[]> = {};
    for (const question of item.questions) {
      const picked = extra?.id === question.id ? [extra.value] : picks[question.id] ?? [];
      if (question.kind === "many" && picked.length) answers[question.id] = picked;
      if (question.kind === "one" && picked[0]) answers[question.id] = picked[0];
      if (question.kind === "text" && typed[question.id]?.trim()) answers[question.id] = typed[question.id]!.trim();
      if (question.otherId && typed[question.otherId]?.trim()) answers[question.otherId] = typed[question.otherId]!.trim();
    }
    return answers;
  };
  const pick = (questionId: string, value: string) => {
    const question = item.questions.find((entry) => entry.id === questionId)!;
    if (quick && !typed[question.otherId ?? ""]?.trim()) return send(collect({ id: questionId, value }));
    setPicks((current) => {
      const now = current[questionId] ?? [];
      const next = question.kind === "many" ? (now.includes(value) ? now.filter((entry) => entry !== value) : [...now, value]) : [value];
      return { ...current, [questionId]: next };
    });
  };
  const answered = Object.keys(collect()).length > 0;
  const card = useRef<HTMLDivElement>(null);
  // The card takes focus when it appears, so its number keys work straight away.
  useEffect(() => {
    if (card.current?.closest(".pane.active") && !card.current.closest("[inert]")) card.current.focus({ preventScroll: true });
  }, []);

  // Number keys pick from the first question, as in the other apps, unless the user is typing.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (!card.current?.closest(".pane.active") || card.current.closest("[inert]") || document.querySelector(".palette")) return;
      if (event.ctrlKey || event.metaKey || event.altKey || target?.closest("input, textarea, [contenteditable]")) return;
      const index = Number(event.key) - 1;
      const first = item.questions[0];
      if (!first || first.kind === "text" || !Number.isInteger(index) || index < 0 || index >= first.options.length) return;
      event.preventDefault();
      pick(first.id, first.options[index]!.value);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="ask question" ref={card} tabIndex={-1} role="group" aria-label={`${nameOf(thread.provider)} has a question`}>
      <span className="label">{nameOf(thread.provider)} has a question</span>
      {item.title && <b>{item.title}</b>}
      {item.questions.map((question, number) => (
        <fieldset key={question.id} className="qfield" disabled={sending}>
          {(question.header || question.text) && (
            <legend>
              {question.header && <span className="qhead">{question.header}</span>}
              {question.text && <span>{question.text}</span>}
            </legend>
          )}
          {question.options.length > 0 && (
            <div className="qopts" role={question.kind === "many" ? "group" : "radiogroup"}>
              {question.options.map((option, index) => {
                const on = (picks[question.id] ?? []).includes(option.value);
                return (
                  <button key={option.value} className="qopt" role={question.kind === "many" ? "checkbox" : "radio"} aria-checked={on} onClick={() => pick(question.id, option.value)}>
                    {number === 0 && index < 9 ? <kbd>{index + 1}</kbd> : <span className="qmark" aria-hidden>{question.kind === "many" ? (on ? "☑" : "☐") : on ? "●" : "○"}</span>}
                    <span className="qtext">
                      <b>{option.label}</b>
                      {option.description && <span>{option.description}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {(question.kind === "text" || question.otherId) && (
            <input
              className="textfield"
              maxLength={4000}
              placeholder={question.kind === "text" ? "Type your answer" : "Or type your own answer"}
              aria-label={question.kind === "text" ? question.header ?? question.text ?? "Answer" : "Your own answer"}
              value={typed[question.otherId ?? question.id] ?? ""}
              onChange={(event) => setTyped({ ...typed, [question.otherId ?? question.id]: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter" && answered) send(collect());
              }}
            />
          )}
        </fieldset>
      ))}
      <div className="btns">
        {(!quick || Object.values(typed).some((value) => value.trim())) && (
          <button className="btn primary" disabled={!answered || sending} onClick={() => send(collect())}>Send answer</button>
        )}
        <button className="btn" disabled={sending} onClick={() => send(null)}>Skip</button>
      </div>
    </div>
  );
}

/** An agent reply, with a copy button that appears on hover. */
function Reply({ text, itemId, lead = false }: { text: string; itemId: string; lead?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={lead ? "reply lead" : "reply"} data-find-item={itemId}>
      {lead && <span className="agentmark" aria-hidden="true"><img src="./mark.png" alt="" /></span>}
      <Md text={text} />
      <button
        className="icon copy"
        aria-label={copied ? "Copied" : "Copy reply"}
        title="Copy reply"
        onClick={() => {
          void navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        <Icon name={copied ? "check" : "copy"} />
      </button>
    </div>
  );
}

/** A small dropdown for choosing which project a new thread belongs to. */
function ProjectPicker({ projects, project, pick, create }: { projects: Project[]; project: Project | null; pick(id: string): void; create(): void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  return (
    <span className="mpick" ref={root}>
      <button className={project ? "mbtn" : "mbtn unset"} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="folder" />
        <b>{project ? project.name : "Choose a project"}</b>
        <Icon name="down" />
      </button>
      {open && (
        <div className="mpop narrow" role="menu">
          <div className="mmodels">
            <div className="mhead"><span className="label">Work in</span></div>
            <div className="mlist">
              {projects.map((p) => (
                <button
                  key={p.id}
                  className="mrow"
                  role="menuitem"
                  aria-current={p.id === project?.id}
                  onClick={() => {
                    pick(p.id);
                    setOpen(false);
                  }}
                >
                  <b>{p.name}</b>
                  <span className="trunc">{p.goal}</span>
                </button>
              ))}
              <button className="mrow" role="menuitem" onClick={create}>
                <b>New project…</b>
              </button>
            </div>
          </div>
        </div>
      )}
    </span>
  );
}

function MessageQueue({ thread, fail }: { thread: Thread; fail(error: unknown): void }) {
  const [edit, setEdit] = useState<{ id: string; original: string; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const current = thread.queued.find((entry) => entry.id === edit?.id);
  if (!thread.queued.length && !edit) return null;
  const swap = (index: number) => {
    const first = thread.queued[index];
    const second = thread.queued[index + 1];
    if (first && second) void call("thread.swapQueued", { threadId: thread.id, firstId: first.id, secondId: second.id }).catch(fail);
  };
  return (
    <div className="message-queue">
      {thread.queued.length > 0 && <p role="status">{thread.queued.length} queued for {nameOf(thread.provider)} · {busy(thread) && thread.state !== "stopping" ? "After this turn" : "Paused until a turn finishes"}</p>}
      <ol className="queue" aria-label="Queued messages">
        {thread.queued.map(({ id, text, attachments }, index) => (
          <li key={id}>
            <span>{index + 1}</span>
            <span className="qtext" title={text}>{text || attachments.map((attachment) => attachment.name).join(", ")}</span>
            {attachments.length > 0 && <span className="qfiles" title={`${attachments.length} attached`}><Icon name="clip" />{attachments.length}</span>}
            {thread.queued.length > 1 && <>
              <button className="qbtn" title="Move earlier" aria-label={`Move message ${index + 1} earlier`} disabled={index === 0} onClick={() => swap(index - 1)}><Icon name="up" /></button>
              <button className="qbtn" title="Move later" aria-label={`Move message ${index + 1} later`} disabled={index === thread.queued.length - 1} onClick={() => swap(index)}><Icon name="down" /></button>
            </>}
            <button
              className="qbtn"
              title="Edit"
              aria-label="Edit queued message"
              disabled={!!edit}
              onClick={() => setEdit({ id, original: text, text })}
            >
              <Icon name="edit" />
            </button>
            <button className="qbtn" title="Remove" disabled={edit?.id === id} aria-label="Remove queued message" onClick={() => call("thread.unqueue", { threadId: thread.id, messageId: id }).catch(fail)}>
              <Icon name="x" />
            </button>
          </li>
        ))}
      </ol>
      {edit && (
        <form onSubmit={(event) => {
          event.preventDefault();
          if (saving || current?.text !== edit.original) return;
          setSaving(true);
          void call("thread.editQueued", { threadId: thread.id, messageId: edit.id, expectedText: edit.original, text: edit.text })
            .then(() => setEdit(null)).catch(fail).finally(() => setSaving(false));
        }}>
          <textarea autoFocus aria-label="Queued message" value={edit.text} maxLength={20000} readOnly={saving}
            onChange={(event) => setEdit({ ...edit, text: event.target.value })} />
          {!saving && current?.text !== edit.original && <span role="status">This message changed or left the queue. Copy any edits you want to keep.</span>}
          <button className="btn" type="button" disabled={saving} onClick={() => setEdit(null)}>Cancel</button>
          <button className="btn primary" disabled={saving || current?.text !== edit.original || (!edit.text.trim() && !current?.attachments.length)}>Save</button>
        </form>
      )}
    </div>
  );
}

export function Conversation(props: {
  projects: Project[];
  project: Project | null;
  thread: Thread | null;
  timeline?: Timeline;
  agents: Agent[];
  status: ProviderStatus[] | null;
  choice: Choice;
  setChoice(choice: Choice): void;
  pickProject(id: string): void;
  newProject(): void;
  manageAgents(): void;
  actions: Actions;
  start(text: string, attachments: string[]): Promise<void>;
  /** A second agent or model a new thread's first message also goes to (main pane only). */
  compare?: Choice | null;
  setCompare?(choice: Choice | null): void;
  /** The new thread works in a separate copy of the project (main pane only). */
  separate?: boolean;
  setSeparate?(on: boolean): void;
  name: string;
  seed: string;
  consumeSeed(): void;
  drafts: Record<string, string>;
  unassignedDraft: string;
  setUnassignedDraft(value: string): void;
  connected: boolean;
}) {
  const { project, thread, actions, timeline } = props;
  const allThreads = useStore().threads;
  const pageItems = timeline?.items ?? EMPTY_ITEMS;
  const leadingUser = timeline?.leadingUser;
  const items = useMemo(() => leadingUser ? [leadingUser, ...pageItems] : pageItems, [leadingUser, pageItems]);
  const list = useMemo(() => turns(items), [items]);
  const target = project ? { projectId: project.id, threadId: thread?.id } : null;
  const draftKey = thread?.id ?? project?.id;
  const draft = draftKey ? props.drafts[draftKey] ?? "" : props.unassignedDraft;
  const setDraft = (value: string) => target ? saveDraft(target, value) : props.setUnassignedDraft(value);
  // Dictation finishes after a pause, so it adds to whatever the box holds by then.
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const addSpoken = (text: string) => setDraft(latestDraft.current.trim() ? `${latestDraft.current.trimEnd()} ${text}` : text);
  const addFiles = useRef((_files: File[]) => {});
  const focusBox = useRef(() => {});
  focusBox.current = () => (flow.current?.closest(".pane") ?? document).querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
  // Review comments from a diff each go on their own line.
  const addLine = useRef((_text: string) => {});
  addLine.current = (text: string) => {
    const next = latestDraft.current.trim() ? `${latestDraft.current.trimEnd()}\n${text}` : text;
    if (next.length > 20_000) return actions.fail("That comment doesn't fit in the message. Send what's there first.");
    setDraft(next);
    latestDraft.current = next;
  };
  useEffect(() => {
    // Untargeted additions belong in the active pane, including after a compact tab switch.
    const onAdd = (event: Event) => {
      const detail = (event as CustomEvent<string | { text: string; threadId?: string; files?: File[] }>).detail;
      const active = !flow.current?.closest(".pane:not(.active)");
      if (typeof detail === "string") {
        if (active) addLine.current(detail);
      } else if (detail && (detail.threadId === undefined ? active : detail.threadId === threadIdRef.current)) {
        if (detail.text) addLine.current(detail.text);
        if (detail.files?.length) addFiles.current(detail.files);
        focusBox.current();
      }
    };
    window.addEventListener(ADD_TO_DRAFT, onAdd);
    return () => window.removeEventListener(ADD_TO_DRAFT, onAdd);
  }, []);
  const threadIdRef = useRef(thread?.id);
  threadIdRef.current = thread?.id;
  useEffect(() => {
    if (target && props.seed) {
      const seeded = [draft, props.seed].filter(Boolean).join("\n\n");
      if (seeded.length <= 20_000) saveDraft(target, seeded);
      else actions.fail("The tool request didn't fit in this draft. Shorten the draft and try again.");
      props.consumeSeed();
    }
  }, [draftKey, props.seed]);
  const [away, setAway] = useState(false);
  const [sending, setSending] = useState(false);
  const pendingSend = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const [finding, setFinding] = useState(false);
  const [findPage, setFindPage] = useState<TimelinePage | null>(null);
  const restoreScroll = useRef<number | null>(null);
  const shown = useMemo(() => !findPage ? items : findPage.leadingUser ? [findPage.leadingUser, ...findPage.items] : findPage.items, [items, findPage]);
  const shownTurns = useMemo(() => findPage ? turns(shown) : list, [findPage, shown, list]);
  const closeFind = () => {
    setFinding(false);
    setFindPage(null);
  };
  useLayoutEffect(() => {
    if (!finding && restoreScroll.current !== null) {
      if (scroller.current) scroller.current.scrollTop = restoreScroll.current;
      restoreScroll.current = null;
    }
  }, [finding]);
  const before = timeline?.before;
  const hasEarlier = before != null;
  const canLoadEarlier = Boolean(thread && props.connected && hasEarlier && !timeline?.loading);
  const keepPlace = useRef<{ height: number; top: number } | null>(null);
  const showEarlier = () => {
    if (!thread || !canLoadEarlier) return;
    const el = scroller.current;
    if (el) keepPlace.current = { height: el.scrollHeight, top: el.scrollTop };
    void loadTimeline(thread.id, true);
  };
  useLayoutEffect(() => {
    if (timeline?.loading) return;
    const el = scroller.current;
    const place = keepPlace.current;
    keepPlace.current = null;
    if (el && place && timeline?.loaded && !timeline.problem) el.scrollTop = place.top + (el.scrollHeight - place.height);
  }, [before, timeline?.loading, timeline?.loaded, timeline?.problem]);
  const earlier = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = earlier.current;
    if (!button || !scroller.current || finding || !away || !canLoadEarlier || timeline?.problem) return;
    const watch = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && showEarlier(), { root: scroller.current, rootMargin: "450px 0px 0px 0px" });
    watch.observe(button);
    return () => watch.disconnect();
  }, [finding, away, canLoadEarlier, before, thread?.id, timeline?.problem]);
  useEffect(() => {
    if (!thread) return;
    const onKey = (event: KeyboardEvent) => {
      if (matches(event, "find") && !document.querySelector(".palette, .keyrecord")) {
        // In split view only the pane the user is in answers.
        const pane = flow.current?.closest(".pane");
        if (pane?.closest("[inert]") || !pane?.classList.contains("active")) return;
        event.preventDefault();
        if (restoreScroll.current === null) restoreScroll.current = scroller.current?.scrollTop ?? 0;
        setFinding(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [thread?.id]);
  // Up arrow in an empty box brings back earlier messages from this thread, newest first; Down goes forward again.
  const sent = useMemo(() => userMessages(items), [items]);
  const recalled = useRef(-1);
  const recall = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return false;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || (!sent.length && !hasEarlier)) return false;
    const box = event.currentTarget;
    const browsing = recalled.current >= 0 && draft === sent[recalled.current];
    if (event.key === "ArrowUp") {
      // Only from an empty box, or while already stepping back, and not from inside a long recalled message.
      if (!(draft === "" || browsing) || (browsing && box.value.slice(0, box.selectionStart).includes("\n"))) return false;
      const next = browsing ? recalled.current + 1 : 0;
      if (next >= sent.length) {
        if (!thread || !hasEarlier) return browsing;
        event.preventDefault();
        if (!canLoadEarlier) return true;
        const id = thread.id;
        void loadTimeline(id, true).then((page) => {
          if (!page || threadIdRef.current !== id || latestDraft.current !== draft) return;
          const history = userMessages(page.leadingUser ? [page.leadingUser, ...page.items] : page.items);
          if (history[next] === undefined) return;
          recalled.current = next;
          setDraft(history[next]);
        });
        return true;
      }
      recalled.current = next;
    } else {
      if (!browsing) return false;
      recalled.current -= 1;
    }
    event.preventDefault();
    setDraft(recalled.current >= 0 ? sent[recalled.current]! : "");
    return true;
  };
  const working = !!thread && busy(thread);

  // Reconnection and rewind replace the visible window with the newest page.
  useEffect(() => { if (!timeline?.loaded) setAway(false); }, [timeline?.loaded]);
  // Follow new output unless the user has scrolled up to read something.
  useEffect(() => {
    const el = scroller.current;
    if (!el || away || finding) return;
    const follow = () => el.scrollTo({ top: el.scrollHeight });
    follow();
    const resize = new ResizeObserver(follow);
    resize.observe(el);
    return () => resize.disconnect();
  }, [items, away, finding, thread?.state]);

  const [continuation, setContinuation] = useState<{ threadId: string; source: string; target: string } | null>(null);
  const sourceFamily = props.agents.find((agent) => agent.id === thread?.provider)?.providerFamily ?? thread?.provider;
  const targetFamily = sourceFamily === "claude" ? "codex" : sourceFamily === "codex" ? "claude" : null;
  const handoffTargets = targetFamily ? props.agents.filter((agent) => !agent.disabled && (agent.providerFamily ?? agent.id) === targetFamily) : [];
  const continuing = continuation && continuation.threadId === thread?.id && continuation.source === thread.provider;
  const handoffPending = continuing || thread?.pendingHandoff;
  const agentId = continuing ? continuation.target : thread?.provider ?? props.choice.agentId;
  const health = props.status?.find((entry) => entry.id === agentId);
  const notReady = health && (!health.installed || health.signedIn === false);
  const queueFull = working && (thread?.queued?.length ?? 0) >= 10;
  const slash = useSlashMenu(agentId, handoffPending ? "" : draft, setDraft);
  const mention = useMentionMenu(project?.id ?? null, draft, setDraft);
  const files = useAttachments(draftKey ?? "", actions.fail);
  addFiles.current = (list) => void files.add(list);
  const enter = onEnter(() => void send());
  const steerable = working && !handoffPending && thread?.steering === true && thread.state !== "stopping";
  const canSend = Boolean(target && props.connected && !notReady && (!queueFull || steerable) && !sending && !files.uploading && (draft.trim() || files.list.length) && (!working || (!handoffPending && thread?.state !== "stopping")));

  const send = async (mode?: "queue") => {
    if (!canSend || !target || pendingSend.current) return;
    pendingSend.current = true;
    setSending(true);
    const attachments = files.list.map((attachment) => attachment.id);
    try {
      if (thread && continuing) {
        await call("thread.continue", { threadId: thread.id, source: continuation.source, target: continuation.target, text: draft, attachments });
        setContinuation(null);
      } else if (thread) await call("thread.prompt", {
        threadId: thread.id, expectedProvider: thread.provider, text: draft, attachments,
        ...(working ? (steerable && mode !== "queue" ? { steer: true } : { queue: true }) : {}),
      });
      else await props.start(draft, attachments);
      clearSentDraft(target, draft);
      files.set((current) => current.filter((item) => !attachments.includes(item.id)));
      if (thread && threadIdRef.current === thread.id) focusBox.current();
      setAway(false);
    } catch (error) {
      actions.fail(error);
    } finally {
      pendingSend.current = false;
      setSending(false);
    }
  };

  const composer = (
    <div
      className={files.dragging ? "composer dropping" : "composer"}
      {...files.dropProps}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes(MENTION_TYPE)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        } else files.dropProps.onDragOver(event);
      }}
      onDrop={(event) => {
        if (!dropMention(event, draft, setDraft)) files.dropProps.onDrop(event);
      }}
    >
      {thread?.goal && ["working", "paused", "limit"].includes(thread.goal.state) && <GoalBar thread={thread} fail={actions.fail} />}
      {continuing && <div className="continuation">
        <div role="status">
          <strong>Continue with {nameOf(agentId)}</strong>
          <p className="folderhint">Sending shares the original request, recent messages, project file paths and tool outcomes with this agent.</p>
        </div>
        <button className="icon" aria-label="Cancel agent switch" title="Cancel agent switch" disabled={sending} onClick={() => setContinuation(null)}><Icon name="x" /></button>
      </div>}
      {slash.menu}
      {mention.menu}
      {files.chips}
      <ContextChips draft={draft} setDraft={setDraft} threads={allThreads} />
      <AutoText
        autoFocus
        rows={thread ? 1 : 2}
        value={draft}
        aria-label={continuing ? `What’s left for ${nameOf(agentId)}?` : thread ? `Reply to ${nameOf(agentId)}` : "First message"}
        maxLength={20000}
        placeholder={handoffPending && !working ? "Describe what’s left to do…" : thread ? (steerable ? "Steer this thread…" : `Reply to ${nameOf(agentId)}`) : "Describe what you want done"}
        onChange={(event) => {
          mention.onSelect(event);
          setDraft(event.target.value);
        }}
        onKeyDown={(event) => slash.onKeyDown(event) || mention.onKeyDown(event) || recall(event) || enter(event)}
        onSelect={mention.onSelect}
        onKeyUp={mention.onSelect}
        onClick={mention.onSelect}
        onPaste={files.onPaste}
      />
      <div className="tools">
        {files.button(!props.connected)}
        <Stash draft={draft} setDraft={setDraft} />
        {thread && !handoffPending && <Aside thread={thread} fail={actions.fail} />}
        {!thread && <ProjectPicker projects={props.projects} project={project} pick={props.pickProject} create={props.newProject} />}
        {!continuing && <ModelPicker
          agents={props.agents}
          nameOf={nameOf}
          lockAgent={!!thread}
          disabled={working || sending || !props.connected}
          manage={props.manageAgents}
          value={thread ? { agentId: thread.provider, model: thread.model } : props.choice}
          onChange={(choice) => {
            if (thread) call("thread.update", { threadId: thread.id, model: choice.model }).catch(actions.fail);
            else props.setChoice(choice);
          }}
        />}
        {!continuing && <AccountRings agentId={agentId} />}
        {thread && !thread.archived && !working && !sending && props.connected && !continuing && !thread.queued.length
          && !["working", "paused", "limit"].includes(thread.goal?.state ?? "") && !thread.tasks?.some((task) => task.state === "running") && handoffTargets.length > 0 && (
          <Menu label="Continue with another agent" text="Continue with…" icon="switch-agent" items={handoffTargets.map((agent) => ({
            label: agent.providerFamily ? agent.name : `${agent.name} · Default account`,
            run: () => {
              setContinuation({ threadId: thread.id, source: thread.provider, target: agent.id });
              focusBox.current();
            },
          }))} />
        )}
        {!thread && props.setSeparate && (
          <button
            className={props.separate ? "icon on" : "icon"}
            aria-pressed={!!props.separate}
            aria-label="Work in a separate copy"
            title={props.separate ? "This thread will work in a separate copy of the project, so it can't collide with other threads. Click to work in the project folder instead." : "Work in a separate copy of the project, so this thread can't collide with others working at the same time"}
            onClick={() => props.setSeparate!(!props.separate)}
          >
            <Icon name="branch" />
          </button>
        )}
        {!thread && props.setCompare && (props.compare ? (
          <span className="compare">
            <span className="vs">and</span>
            <ModelPicker
              agents={props.agents}
              nameOf={nameOf}
              lockAgent={false}
              disabled={sending || !props.connected}
              manage={props.manageAgents}
              value={props.compare}
              onChange={(choice) => props.setCompare!(choice)}
            />
            <button className="icon" aria-label="Don't compare" title="Send to one model only" onClick={() => props.setCompare!(null)}>
              <Icon name="x" />
            </button>
          </span>
        ) : (
          <button className="icon" aria-label="Compare with another model" title="Compare: send this to a second agent or model too, side by side" onClick={() => props.setCompare!({ agentId: props.choice.agentId, model: null })}>
            <Icon name="layers" />
          </button>
        ))}
        {!continuing && <AgentChoices
          agentId={agentId}
          value={thread ? thread.choices ?? {} : props.choice.choices ?? {}}
          disabled={sending || !props.connected}
          onChange={(id, value) => {
            if (thread) call("thread.update", { threadId: thread.id, choices: { [id]: value } }).catch(actions.fail);
            else props.setChoice({ ...props.choice, choices: { ...props.choice.choices, [id]: value } });
          }}
        />}
        <span className="fill" />
        <span className="ends">
        {thread?.context && !handoffPending && <ContextMeter thread={thread} compact={() => void actions.prompt(thread.id, "/compact").catch(actions.fail)} />}
        <Dictation onText={addSpoken} fail={actions.fail} disabled={!props.connected} />
        {!working && (
          <button className="send" aria-label={sending ? "Sending" : continuing ? `Send to ${nameOf(agentId)}` : "Send"} title={continuing ? `Send to ${nameOf(agentId)}` : "Send"} onClick={() => void send()} disabled={!canSend}>
            <Icon name="send" />
          </button>
        )}
        </span>
      </div>
      {working && (
        <div className="turn-actions">
          <button className="btn stop-turn" disabled={!props.connected || thread.state === "stopping"} onClick={() => void actions.cancel(thread.id)}>
            <Icon name="stop" />{thread.state === "stopping" ? "Stopping…" : "Stop"}
          </button>
          <button className={steerable ? "btn" : "btn primary"} disabled={!canSend || queueFull} onClick={() => void send("queue")}
            title={queueFull ? "Queue full" : "Send after this turn"}>Queue</button>
          {steerable && <button className="btn primary" disabled={!canSend} onClick={() => void send()}>Send now</button>}
        </div>
      )}
    </div>
  );
  const limit = limitText(nameOf(agentId), useStore().limits[agentId]);
  const notice = notReady ? (
    <p className="notice">
      {nameOf(agentId)} {health.installed ? "isn't signed in" : "isn't installed"} on this computer.{" "}
      <button className="link" onClick={props.manageAgents}>Set it up</button>
    </p>
  ) : limit ? (
    <p className="notice limit" role="status">{limit}</p>
  ) : null;

  if (!thread) {
    return (
      <div className="hero">
        <Art />
        <div className="inner">
          <img className="mark logo" src="./mark.png" alt="" />
          <h2>What should happen next{props.name ? `, ${props.name.split(" ")[0]}` : ""}?</h2>
          <p className="lead">
            {project ? `Start a thread to work on one piece of ${project.name}. Run several at once.` : "Pick the project this thread belongs to, then say what you want done."}
          </p>
          {composer}
          {notice}
          <div className="starters">
            {STARTERS.map((starter) => (
              <button key={starter.text} className="starter" onClick={() => setDraft(starter.text)}>
                <Icon name={starter.icon} /> {starter.text}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }
  const lastTurn = list.at(-1);
  const editTurn = (turn: Turn) => {
    const merged = [...turn.files, ...files.list.filter((file) => !turn.files.some((sent) => sent.id === file.id))];
    const text = [draft, turn.user ?? ""].filter(Boolean).join("\n\n");
    if (files.uploading || merged.length > 10 || text.length > 20_000) {
      actions.fail("This message won’t fit in the current draft. Finish attaching files or make room first.");
      return;
    }
    files.set(merged);
    setDraft(text);
    focusBox.current();
  };
  const retry = () => {
    if (!lastTurn || sending) return;
    setSending(true);
    call("thread.prompt", { threadId: thread.id, expectedProvider: thread.provider, text: lastTurn.user ?? "", attachments: lastTurn.files.map((file) => file.id) }).catch(actions.fail).finally(() => setSending(false));
  };
  // The question the agent is waiting on sits just above the message box, like the plan while it works.
  const active = [...(timeline?.active ?? []), ...(lastTurn?.parts ?? [])];
  const pendingAsk = working && thread.state === "needs_you"
    ? active.findLast((part): part is Ask => part.kind === "ask" && !part.answer)
    : undefined;
  const pendingQuestion = working && thread.state === "needs_you"
    ? active.findLast((part): part is QuestionItem => part.kind === "question" && !part.answer)
    : undefined;
  const plan = lastTurn?.plan ?? timeline?.active?.find((item): item is Plan => item.kind === "plan");
  return (
    <div className="convo">
      {finding && <FindBar root={flow} threadId={thread.id} connected={props.connected}
        recent={items} shown={shown} dockedPlan={!findPage && working && thread.state !== "needs_you" ? plan?.id : undefined}
        showPage={setFindPage} close={closeFind} />}
      <QuoteSelection root={flow} threadId={thread.id} />
      {!findPage && <Minimap scroller={scroller} watch={items} />}
      <div
        className="scroll"
        ref={scroller}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (keepPlace.current) keepPlace.current.top = el.scrollTop;
          setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 160);
        }}
      >
        <div className="flow" ref={flow}>
          {!timeline?.loaded && props.connected && !timeline?.problem && <p className="muted">Loading messages…</p>}
          {timeline?.problem && <p className="oops" role="alert">{timeline.problem}</p>}
          {!timeline?.loaded && timeline?.problem && (
            <button className="link earlier" disabled={!props.connected} onClick={() => void loadTimeline(thread.id)}>Retry loading messages</button>
          )}
          {!findPage && hasEarlier && (
            <button ref={earlier} className="link earlier" disabled={!canLoadEarlier} onClick={showEarlier}>
              {timeline?.loading ? "Loading earlier messages…" : timeline?.problem ? "Retry loading earlier messages" : "Show earlier messages"}
            </button>
          )}
          {shownTurns.map((turn, index) => {
            const last = !findPage && index === shownTurns.length - 1;
            return <TurnView key={turn.id} thread={thread} turn={turn} live={working && last} last={last} preview={!!project?.previewUrl} actions={actions} edit={editTurn} />;
          })}
          {!findPage && thread.state === "interrupted" && <p className="oops">This turn was interrupted. Check the project for partial changes before you retry.</p>}
          {!findPage && thread.state === "stopped" && <p className="muted">Turn stopped. Any changes already made may still be in the project.</p>}
          {!findPage && ["failed", "interrupted", "stopped"].includes(thread.state) && lastTurn && (lastTurn.user || lastTurn.files.length > 0) && (
            <div className="retry">
              <button className="btn" disabled={sending || continuing || !props.connected || !!notReady} onClick={retry}><Icon name="reload" /> Try again</button>
              <button className="btn" onClick={() => editTurn(lastTurn)}><Icon name="edit" /> Edit message</button>
            </div>
          )}
        </div>
      </div>
      <div className="dockbar">
        {away && !finding && (
          <button
            className="latest"
            onClick={() => {
              setAway(false);
              scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
            }}
          >
            <Icon name="down" /> Latest
          </button>
        )}
        {working && thread.state !== "needs_you" && plan && <PlanList plan={plan} docked />}
        {pendingAsk && <AskCard thread={thread} item={pendingAsk} actions={actions} active />}
        {!pendingAsk && pendingQuestion && <QuestionCard key={pendingQuestion.id} thread={thread} item={pendingQuestion} fail={actions.fail} />}
        <MessageQueue key={thread.id} thread={thread} fail={actions.fail} />
        {composer}
        {notice || (
          <p className="hint">
            {working
              ? steerable
                ? `${prefs.sendWith === "ctrl-enter" ? "Ctrl + Enter" : "Enter"} to send now${queueFull ? " · Queue full" : ""}`
                : queueFull ? "The queue is full. It sends as this turn finishes." : `${prefs.sendWith === "ctrl-enter" ? "Ctrl + Enter" : "Enter"} to queue · it sends when this turn finishes`
              : prefs.sendWith === "ctrl-enter" ? "Ctrl + Enter to send" : "Enter to send · Shift + Enter for a new line"}
          </p>
        )}
      </div>
    </div>
  );
}

/* ───────── Right panel ───────── */

// Editors installed on this computer, read once.
let editorList: Promise<{ id: string; name: string }[]> | null = null;

/** "Open in VS Code / Cursor / File Explorer" for the project or one of its files. */
function OpenIn(props: { project: Project; path?: string; fail(error: unknown): void; compact?: boolean }) {
  const [editors, setEditors] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    let stale = false;
    editorList ??= call("project.editors", {}).catch(() => {
      editorList = null;
      return [];
    });
    void editorList.then((list) => !stale && setEditors(list));
    return () => {
      stale = true;
    };
  }, []);
  if (!editors.length) return null;
  const what = props.path ? "this file" : "this project";
  return (
    <Menu
      label={`Open ${what} in another app`}
      icon="out"
      text={props.compact ? undefined : "Open in"}
      items={editors.map((editor) => ({
        label: editor.name,
        run: () => void call("project.openIn", { projectId: props.project.id, editor: editor.id, ...(props.path ? { path: props.path } : {}) }).catch(props.fail),
      }))}
    />
  );
}

/** What the sheet shows for the open project. */
export type SheetTab = "chat" | "changes" | "files";

/** Reloads when files may have changed: a thread settled, the user undid something, or came back to the window. */
function useSettled(watch: string, connected = true) {
  const [nudged, setNudged] = useState(0);
  useEffect(() => {
    const nudge = () => setNudged((count) => count + 1);
    window.addEventListener(FILES_CHANGED, nudge);
    window.addEventListener("focus", nudge);
    return () => {
      window.removeEventListener(FILES_CHANGED, nudge);
      window.removeEventListener("focus", nudge);
    };
  }, []);
  return `${connected}:${nudged}:${watch}`;
}

/** The sheet's segmented control: the conversation, the project's unsaved changes, and its files. */
export function SheetTabs({ project, tab, setTab, watch }: { project: Project; tab: SheetTab; setTab(tab: SheetTab): void; watch: string }) {
  const settled = useSettled(watch);
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    call("project.changes", { projectId: project.id }).then((list) => { if (current) setCount(list.length); }).catch(() => { if (current) setCount(null); });
    return () => { current = false; };
  }, [project.id, settled]);
  const tabs: { id: SheetTab; label: string; count?: number | null }[] = [
    { id: "chat", label: "Chat" },
    { id: "changes", label: "Changes", count },
    { id: "files", label: "Files" },
  ];
  return (
    <div className="segmented" role="tablist" aria-label="Show" onKeyDown={(event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const at = tabs.findIndex((entry) => entry.id === tab);
      const next = (at + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
      setTab(tabs[next]!.id);
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    }}>
      {tabs.map((entry) => (
        <button key={entry.id} role="tab" aria-selected={tab === entry.id} tabIndex={tab === entry.id ? 0 : -1} onClick={() => setTab(entry.id)}>
          {entry.label}
          {!!entry.count && <span className="segcount">{entry.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** The project's changes or files, full size on the sheet. */
export function ProjectPage({ kind, project, threads, connected, review, fail }: { kind: SheetTab; project: Project; threads: Thread[]; connected: boolean; review(prompt?: string): void; fail(error: unknown): void }) {
  const settled = useSettled(threads.map((t) => `${t.id}:${t.state}`).join(), connected);
  const [viewing, setViewing] = useState<string | null>(null);
  if (kind === "files" && viewing) {
    return <div className="sheetpage file"><FileView project={project} path={viewing} refresh={settled} back={() => setViewing(null)} fail={fail} /></div>;
  }
  return (
    <div className="sheetpage">
      <div className="sheetcol">
        {kind === "changes" ? (
          <>
            <Changes project={project} refresh={settled} fail={fail} review={review} />
            <Versions project={project} refresh={settled} fail={fail} />
          </>
        ) : (
          <Files project={project} refresh={settled} view={setViewing} />
        )}
      </div>
    </div>
  );
}

export type PanelTab = "details" | "browser" | "terminal";

/** P12: the order of the side panel's tabs, as the user dragged them. */
const ORDER_KEY = "arcex:panel-order";
function tabOrder(): PanelTab[] {
  try {
    const saved = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "[]") as string[];
    const known: PanelTab[] = ["details", "browser", "terminal"];
    return [...saved.filter((id): id is PanelTab => known.includes(id as PanelTab)), ...known.filter((id) => !saved.includes(id))];
  } catch {
    return ["details", "browser", "terminal"];
  }
}

/** Opens a tab of the side panel in its own window (P12). */
export function popOutPanel(tab: PanelTab, projectId: string): boolean {
  const url = `${location.origin}${location.pathname}#panel=${tab}&project=${encodeURIComponent(projectId)}`;
  return !!window.open(url, `arcex-panel-${tab}-${projectId}`, "popup,width=560,height=780");
}

export function Panel(props: {
  project: Project;
  threads: Thread[];
  connected: boolean;
  tab: PanelTab;
  setTab(tab: PanelTab): void;
  open(thread: Thread): void;
  /** Starts a thread that reviews the project's unsaved changes. */
  /** Starts a review thread: of the unsaved changes, or with the given prompt (a branch review). */
  review(prompt?: string): void;
  /** A file a reply asked to show, with a changing `nonce` so the same file can be asked for again. */
  openFile: { path: string; line: number | null; nonce: number } | null;
  /** The user turned on the opt-in terminal. */
  terminal: boolean;
  /** The thread on screen, if one is. */
  thread: Thread | null;
  /** Goes to a new thread in this project with `text` in its message box. */
  startDraft(text: string): void;
  fail(error: unknown): void;
  close(): void;
  /** Shown in its own window (P12): it fills the window and can't be popped out again. */
  popped?: boolean;
  /** Shows the project's unsaved changes on the sheet. */
  showChanges?(): void;
}) {
  const { project, threads, fail } = props;
  const [order, setOrder] = useState<PanelTab[]>(tabOrder);
  const [dragging, setDragging] = useState<PanelTab | null>(null);
  const move = (id: PanelTab, to: number) => {
    const next = order.filter((other) => other !== id);
    next.splice(Math.max(0, Math.min(to, next.length)), 0, id);
    setOrder(next);
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(next));
    } catch {
      // Kept for this window only.
    }
  };
  const recent = [...threads].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5);
  // Files also change outside a turn, when the user undoes one.
  const [nudged, setNudged] = useState(0);
  useEffect(() => {
    const nudge = () => setNudged((count) => count + 1);
    window.addEventListener(FILES_CHANGED, nudge);
    // Coming back to the window: the user may have changed files in another app.
    window.addEventListener("focus", nudge);
    return () => {
      window.removeEventListener(FILES_CHANGED, nudge);
      window.removeEventListener("focus", nudge);
    };
  }, []);
  const settled = `${props.connected}:${nudged}:${threads.map((t) => `${t.id}:${t.state}`).join()}`;
  const [wide, setWide] = useState(false);
  // A file opened from the Files list replaces the details until Back.
  const [viewing, setViewing] = useState<string | null>(null);
  const [viewLine, setViewLine] = useState<number | null>(null);
  // A script's output also replaces the details until Back.
  const [watching, setWatching] = useState<string | null>(null);
  useEffect(() => {
    setViewing(null);
    setWatching(null);
  }, [project.id]);
  useEffect(() => {
    if (!props.openFile) return;
    setWatching(null);
    setViewing(props.openFile.path);
    setViewLine(props.openFile.line);
  }, [props.openFile?.nonce]);
  const tabsId = useId();
  const [found, setFound] = useState<string[]>([]);
  useEffect(() => {
    if (!props.connected || props.tab === "terminal") return;
    let current = true;
    void call("project.previewSuggestions", { projectId: project.id }).then((urls) => {
      if (current) setFound(urls);
    }).catch(() => {});
    return () => { current = false; };
  }, [project.id, props.tab, settled]);

  const tabs: PanelTab[] = order.filter((id) => id !== "terminal" || props.terminal);
  const isWide = !!(wide || props.tab === "browser" || props.tab === "terminal" || ((viewing || watching) && props.tab === "details"));
  return (
    <aside className={props.popped ? "panel popped" : isWide ? "panel wide" : "panel"}>
      {!props.popped && <Resizer
        name={isWide ? "panel-wide-w" : "panel-w"}
        edge="left"
        min={280}
        max={() => window.innerWidth - (document.querySelector(".sidebar:not(.shut)")?.getBoundingClientRect().width ?? 0) - 440}
        label="Resize the side panel"
      />}
      <div className="ptop">
        <div className="tabs" role="tablist" aria-label="Project panel" title="Drag a tab to move it. Alt+Shift+Left or Right moves the open one." onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          if (event.altKey && event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
            move(props.tab, order.indexOf(props.tab) + (event.key === "ArrowRight" ? 1 : -1));
            requestAnimationFrame(() => document.getElementById(`${tabsId}-${props.tab}`)?.focus());
            return;
          }
          const at = tabs.indexOf(props.tab);
          const next = event.key === "Home" ? tabs[0]! : event.key === "End" ? tabs[tabs.length - 1]! : tabs[(at + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
          props.setTab(next);
          document.getElementById(`${tabsId}-${next}`)?.focus();
        }}>
          {tabs.map((id) => (
            <button
              key={id}
              id={`${tabsId}-${id}`}
              role="tab"
              aria-controls={`${tabsId}-panel`}
              aria-selected={props.tab === id}
              tabIndex={props.tab === id ? 0 : -1}
              className={dragging === id ? "dragging" : undefined}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData("application/x-arcex-tab", id);
                event.dataTransfer.effectAllowed = "move";
                setDragging(id);
              }}
              onDragEnd={() => setDragging(null)}
              onDragOver={(event) => {
                if (!dragging || dragging === id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (!dragging || dragging === id) return;
                const box = event.currentTarget.getBoundingClientRect();
                const after = event.clientX > box.left + box.width / 2;
                const others = order.filter((other) => other !== dragging);
                move(dragging, others.indexOf(id) + (after ? 1 : 0));
                setDragging(null);
              }}
              onClick={() => props.setTab(id)}
            >
              {id === "details" ? "Details" : id === "browser" ? "Browser" : "Terminal"}
            </button>
          ))}
        </div>
        <span className="fill" />
        {props.tab === "details" && !viewing && !props.popped && (
          <button className="icon" aria-pressed={wide} aria-label={wide ? "Make panel narrower" : "Make panel wider"} title={wide ? "Narrower" : "Wider"} onClick={() => setWide(!wide)}>
            <Icon name="grow" />
          </button>
        )}
        {!props.popped && !window.arcex?.remote && (
          <button
            className="icon"
            aria-label="Open in its own window"
            title="Open in its own window"
            onClick={() => {
              if (popOutPanel(props.tab, project.id)) props.close();
            }}
          >
            <Icon name="popout" />
          </button>
        )}
        <button className="icon" aria-label={props.popped ? "Close window" : "Hide panel"} title={props.popped ? "Close window" : "Hide panel (Ctrl J)"} onClick={props.close}>
          <Icon name="x" />
        </button>
      </div>
      <div className="panel-content" id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${props.tab}`}>
      {props.tab === "terminal" && props.terminal ? (
        <TerminalTab project={project} fail={fail} />
      ) : props.tab === "browser" ? (
        <Browser project={project} found={found} fail={fail} />
      ) : (
        <>
        {viewing && <FileView project={project} path={viewing} line={viewLine} refresh={settled} back={() => { setViewing(null); setViewLine(null); }} fail={fail} />}
        {!viewing && watching && <RunOutput runId={watching} back={() => setWatching(null)} fail={fail} />}
        <div className="pbody" hidden={!!viewing || !!watching}>
          {props.thread && <RunCard thread={props.thread} threads={threads} project={project} open={props.open} showChanges={() => props.showChanges?.()} showPreview={() => props.setTab("browser")} />}
          <div className="phero" title={project.cwd}>
            <Icon name="folder" />
            <b className="trunc">{project.name}</b>
            <OpenIn project={project} fail={fail} />
            <span>
              <span className={threads.some((t) => t.state === "needs_you") ? "dot needs" : threads.some(busy) ? "dot working" : "dot ok"} />
              {threads.some((t) => t.state === "needs_you") ? "Needs you" : threads.some(busy) ? `${plural(threads.filter(busy).length, "agent")} working` : "Project active"}
            </span>
          </div>
          <div className="goalcard">
            <span className="label">Building</span>
            <p>{project.goal || "Add a project goal in Settings."}</p>
          </div>
          <Scripts key={project.id} project={project} refresh={settled} fail={fail} show={setWatching} preview={() => props.setTab("browser")} />
          <Publish project={project} refresh={settled} fail={fail} startDraft={props.startDraft} />
          <AgentTasks threads={threads} open={props.open} fail={fail} />
          {props.thread?.copy && <CopySection thread={props.thread} refresh={settled} fail={fail} />}
          {props.thread && <SideThreads thread={props.thread} threads={threads} fail={fail} />}
          {props.thread && <Folders thread={props.thread} fail={fail} />}
          {recent.length > 0 && (
            <section className="sec">
              <header><b>Recent activity</b></header>
              {recent.map((t) => (
                <button key={t.id} className="act" onClick={() => props.open(t)}>
                  {busy(t) && t.state !== "needs_you" ? <Loader /> : <Icon name={t.state === "idle" ? "circlecheck" : "x"} />}
                  <span className="trunc">{t.title}</span>
                  <span className="when">{stateLabel(t) || ago(t.updatedAt)}</span>
                </button>
              ))}
            </section>
          )}
          {!project.previewUrl && found.length > 0 && (
            <section className="sec">
              <header><b>Running app</b></header>
              <button
                className="btn"
                onClick={() => {
                  call("project.setPreview", { projectId: project.id, url: found[0]! }).catch(fail);
                  props.setTab("browser");
                }}
              >
                Open {found[0]!.replace(/^https?:\/\//, "")} in the browser tab
              </button>
            </section>
          )}
        </div>
        </>
      )}
      </div>
    </aside>
  );
}

/** The project's folders and files. Folders open in place; nothing here edits anything. */
function Files({ project, refresh, view }: { project: Project; refresh: string; view(path: string): void }) {
  const [entries, setEntries] = useState<Record<string, FileEntry[] | string>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const load = (dir: string) =>
    call("project.files", { projectId: project.id, dir })
      .then((list) => setEntries((current) => ({ ...current, [dir]: list })))
      .catch(() => setEntries((current) => ({ ...current, [dir]: "Couldn't read this folder." })));

  // Reload what is showing whenever a thread finishes a turn, since agents add and remove files.
  useEffect(() => {
    void load("");
    for (const dir of open) void load(dir);
  }, [project.id, refresh]);

  const toggle = (dir: string) => {
    const next = new Set(open);
    if (next.has(dir)) next.delete(dir);
    else {
      next.add(dir);
      void load(dir);
    }
    setOpen(next);
  };
  const list = (dir: string): React.ReactNode => {
    const result = entries[dir];
    if (result === undefined) return <p className="muted">Loading…</p>;
    if (typeof result === "string") return <p className="muted">{result} <button className="link" onClick={() => void load(dir)}>Retry</button></p>;
    if (!result.length) return <p className="muted">This folder is empty.</p>;
    return result.map((entry) => {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.kind === "file") {
        return (
          <button key={path} className="file" title={path} draggable onDragStart={(event) => dragMention(event, fileMention(path))} onClick={() => view(path)}>
            <Icon name="file" /> <span className="trunc">{entry.name}</span>
          </button>
        );
      }
      return (
        <div key={path}>
          <button className="file" aria-expanded={open.has(path)} draggable onDragStart={(event) => dragMention(event, fileMention(path, true))} onClick={() => toggle(path)}>
            <svg className="i chev" aria-hidden="true"><use href="#chev" /></svg>
            <Icon name="folder" /> <span className="trunc">{entry.name}</span>
          </button>
          {open.has(path) && <div className="nest">{list(path)}</div>}
        </div>
      );
    });
  };

  return (
    <section className="sec">
      <header><b>Files</b></header>
      <div className="files">{list("")}</div>
    </section>
  );
}

/** One file, with line numbers and grey syntax tones, and Edit to change it by hand (P7). Esc or Back returns to the details. */
function FileView({ project, path, line: focus, refresh, back, fail }: { project: Project; path: string; line?: number | null; refresh: string; back(): void; fail(error: unknown): void }) {
  type Loaded = Requests["project.readFile"]["result"];
  const [file, setFile] = useState<Loaded | { error: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // Editing: the draft, and whether the file changed underneath it (such as the agent editing it meanwhile).
  const [edit, setEdit] = useState<{ draft: string; state: "editing" | "saving" | "changed" } | null>(null);
  const editing = useRef(false);
  editing.current = edit !== null;
  const code = useRef<HTMLDivElement>(null);
  useEffect(() => setEdit(null), [project.id, path]);
  useEffect(() => {
    let current = true;
    // While editing, a refresh doesn't replace the text; the save checks for changes instead.
    if (editing.current) return;
    call("project.readFile", { projectId: project.id, path })
      .then((result) => { if (current) setFile(result); })
      .catch((error: Error) => { if (current) setFile({ error: error.message }); });
    return () => { current = false; };
  }, [project.id, path, refresh]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Only when focus is in the panel (or nowhere), so Esc in a menu or the message box stays theirs.
      const target = event.target as Element | null;
      if (event.key === "Escape" && !event.defaultPrevented && !editing.current && (target === document.body || target?.closest?.(".panel"))) back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [back]);
  const lines = useMemo(() => (file && "text" in file && file.text !== undefined ? highlight(file.text, languageOf(path)) : null), [file, path]);
  const name = path.split(/[\\/]/).pop() ?? path;
  const loaded = file && "text" in file && file.text !== undefined ? file : null;
  const rich = richKind(path);
  const [richOn, setRichOn] = useRichMode(rich);
  // Opened at a line, the source shows so the line can be found.
  const showRich = !!rich && richOn && !focus;
  const save = (force: boolean) => {
    if (!edit || !loaded) return;
    setEdit({ ...edit, state: "saving" });
    call("project.writeFile", { projectId: project.id, path, text: edit.draft, ...(force ? {} : { expect: loaded.hash }) })
      .then((result) => {
        if (result.changed) return setEdit({ ...edit, state: "changed" });
        setFile({ ...loaded, text: edit.draft, size: new Blob([edit.draft]).size, hash: result.hash });
        setEdit(null);
        window.dispatchEvent(new Event(FILES_CHANGED));
      })
      .catch((error) => {
        setEdit({ ...edit, state: "editing" });
        fail(error);
      });
  };
  const reload = () => {
    setEdit(null);
    call("project.readFile", { projectId: project.id, path }).then(setFile).catch((error: Error) => setFile({ error: error.message }));
  };
  // Opened from a reply that named a line: bring that line into view.
  useEffect(() => {
    if (focus && lines) code.current?.querySelector(`tr:nth-child(${focus})`)?.scrollIntoView({ block: "center" });
  }, [focus, lines]);
  return (
    <div className="fileview">
      <div className="fvtop">
        <button className="icon" aria-label="Back to project details" title="Back" onClick={back}><Icon name="back" /></button>
        <span className="fvname trunc" title={path}><b>{name}</b>{path !== name && <span className="muted"> {path.slice(0, -name.length - 1)}</span>}</span>
        <OpenIn project={project} path={path} fail={fail} compact />
        {lines && rich && !edit && (
          <button className="link fvmode" onClick={() => setRichOn(!showRich)} title={showRich ? "Show the source" : "Show it drawn"}>{showRich ? "Source" : "Preview"}</button>
        )}
        {lines && !edit && (
          <button className="icon" aria-label="Edit this file" title="Edit" onClick={() => setEdit({ draft: loaded?.text ?? "", state: "editing" })}>
            <Icon name="edit" />
          </button>
        )}
        {edit && (
          <>
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button>
            <button className="btn primary" disabled={edit.state !== "editing" || edit.draft === loaded?.text} onClick={() => save(false)}>{edit.state === "saving" ? "Saving…" : "Save"}</button>
          </>
        )}
        {lines && !edit && (
          <button className="icon" aria-label={copied ? "Copied" : "Copy file contents"} title="Copy" onClick={() => {
            if (file && "text" in file && file.text !== undefined) void navigator.clipboard.writeText(file.text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}>
            <Icon name={copied ? "check" : "copy"} />
          </button>
        )}
      </div>
      {!file ? <p className="muted fvnote">Loading…</p>
        : "error" in file ? <p className="muted fvnote">Couldn't open this file: {file.error}</p>
        : file.tooLarge ? <TextPages key={project.id + path + refresh} projectId={project.id} path={path} />
        : file.preview ? <MediaPreview preview={file.preview} name={name} />
        : file.binary ? <p className="muted fvnote">This file isn't text, so it can't be shown here.</p>
        : edit ? (
          <div className="fvedit">
            {edit.state === "changed" && (
              <div className="undoask">
                <p>{name} changed since you opened it, maybe by an agent. Saving now replaces those changes with yours.</p>
                <div className="btns">
                  <button className="btn primary" onClick={() => save(true)}>Save mine anyway</button>
                  <button className="btn" onClick={reload}>Discard mine and reload</button>
                </div>
              </div>
            )}
            <textarea
              className="fvtext"
              aria-label={`Edit ${name}`}
              spellCheck={false}
              autoFocus
              wrap="off"
              value={edit.draft}
              onChange={(event) => setEdit({ draft: event.target.value, state: edit.state === "changed" ? "changed" : "editing" })}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                  event.preventDefault();
                  if (edit.state === "editing" && edit.draft !== loaded?.text) save(false);
                } else if (event.key === "Escape" && edit.draft === loaded?.text) setEdit(null);
                else if (event.key === "Tab" && !event.shiftKey) {
                  event.preventDefault();
                  const area = event.currentTarget;
                  const at = area.selectionStart;
                  const next = `${edit.draft.slice(0, at)}  ${edit.draft.slice(area.selectionEnd)}`;
                  setEdit({ ...edit, draft: next });
                  requestAnimationFrame(() => area.setSelectionRange(at + 2, at + 2));
                }
              }}
            />
          </div>
        )
        : lines && showRich && loaded?.text !== undefined ? <RichText kind={rich!} text={loaded.text} />
        : lines && (
          <div className="fvcode" role="region" aria-label={`Contents of ${name}`} tabIndex={0} ref={code}>
            <table>
              <tbody>
                {lines.map((line, index) => (
                  <tr key={index} className={focus === index + 1 ? "at" : undefined}>
                    <td className="ln">{index + 1}</td>
                    <td className="lt">{line.map((token, at) => token.kind === "plain" ? token.text : <span key={at} className={`tk-${token.kind}`}>{token.text}</span>)}{"\n"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </div>
  );
}

/** How full the agent's context window is: a small ring by the message box, with the numbers on hover. */
function ContextMeter({ thread, compact }: { thread: Thread; compact(): void }) {
  const context = thread.context!;
  const share = Math.min(1, context.used / context.size);
  const percent = Math.round(share * 100);
  const tokens = (count: number) => (count >= 1_000_000 ? `${Math.round(count / 100_000) / 10}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count));
  // Agents with a "compact" command can summarise on request; the meter offers it.
  const canCompact = useAgentCommands(thread.provider).some((command) => command.name === "compact") && !busy(thread);
  const [asking, setAsking] = useState(false);
  const label = `${percent}% of the agent's memory for this thread used (${tokens(context.used)} of ${tokens(context.size)} tokens).${percent >= 80 ? " It will start summarising older messages soon; a new thread starts clean." : ""}${canCompact ? " Click to summarise older messages now." : ""}`;
  const r = 7;
  const length = 2 * Math.PI * r;
  const ring = (
    <>
      <svg viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r={r} className="track" />
        <circle cx="9" cy="9" r={r} className="fillring" strokeDasharray={`${share * length} ${length}`} transform="rotate(-90 9 9)" />
      </svg>
      {percent >= 50 && <span className="ctxpct">{percent}%</span>}
    </>
  );
  const className = percent >= 80 ? "ctxmeter high" : "ctxmeter";
  if (!canCompact) return <span className={className} role="img" aria-label={label} title={label}>{ring}</span>;
  return (
    <span className="ctxwrap">
      <button className={className} aria-label={label} title={label} aria-expanded={asking} onClick={() => setAsking(!asking)}>{ring}</button>
      {asking && (
        <div className="ctxpop" role="dialog" aria-label="Summarise older messages">
          <p>Summarise older messages now? The agent keeps a short summary and frees up memory, so early details may need repeating.</p>
          <div className="btns">
            <button className="btn primary" autoFocus onClick={() => { setAsking(false); compact(); }}>Summarise</button>
            <button className="btn" onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </div>
      )}
    </span>
  );
}

/** Sent when the project's files change outside a turn, so the side panel looks again. */
export const FILES_CHANGED = "arcex:files-changed";
/** Asks the app to open the side panel on the Browser tab, showing the project's running app. */
export const OPEN_PREVIEW = "arcex:open-preview";
/** Opens the project's pull requests and issues (G11). */
export const OPEN_GITHUB = "arcex:open-github";

/** The message a thread on a pull request starts with, once the project is on its branch (G8). */
export function prDraft(pr: { number: number; title: string; body: string; branch: string; base: string; author: string }): string {
  const parts = [
    `This project is now on pull request #${pr.number}, "${pr.title}"${pr.author ? ` by ${pr.author}` : ""} (branch ${pr.branch}, into ${pr.base}).`,
    pr.body.trim() ? `Its description:\n${pr.body.trim()}` : "",
    `Run \`gh pr diff ${pr.number}\` to see its changes.`,
  ];
  return `${parts.filter(Boolean).join("\n\n")}\n\n`;
}

function SaveVersion({ projectId, message, turn, fail, className = "btn" }: {
  projectId: string; message: string; turn?: { threadId: string; itemId: string }; fail(error: unknown): void; className?: string;
}) {
  const [state, setState] = useState<"idle" | "loading" | "saved">("idle");
  const [review, setReview] = useState<import("@arcex/contracts").VersionReview | null>(null);
  function open() {
    setReview(null);
    setState("loading");
    call("project.reviewVersion", { projectId, turn }).then(setReview).catch(fail).finally(() => setState("idle"));
  }
  return <>
    <button className={className} disabled={state !== "idle"} title="Choose files and sections to save" onClick={open}>
      {state === "loading" ? "Reviewing…" : state === "saved" ? "Saved" : "Save a version"}
    </button>
    {review && <VersionDialog projectId={projectId} message={turn ? message : ""} review={review} close={() => setReview(null)} refresh={open}
      // Refresh the parent list after dismissal so a clean folder cannot unmount its receipt.
      saved={() => {
        setReview(null);
        setState("saved");
        window.dispatchEvent(new Event(FILES_CHANGED));
        setTimeout(() => setState("idle"), 2000);
      }} />}
  </>;
}

/**
 * Push and pull requests, shown only when the project already has a remote (people who use GitHub). Git and the
 * GitHub CLI use the user's own sign-in.
 */
function Publish({ project, refresh, fail, startDraft }: { project: Project; refresh: string; fail(error: unknown): void; startDraft(text: string): void }) {
  const [state, setState] = useState<PublishState | null>(null);
  const [doing, setDoing] = useState<"push" | "pr" | null>(null);
  const [picking, setPicking] = useState<PullRequestEntry[] | "loading" | null>(null);
  const [switching, setSwitching] = useState<number | null>(null);
  const pickPr = () => {
    if (picking) return setPicking(null);
    setPicking("loading");
    call("project.pullRequests", { projectId: project.id })
      .then(setPicking)
      .catch((error) => { setPicking(null); fail(error); });
  };
  const startOn = (number: number) => {
    setSwitching(number);
    call("project.checkoutPr", { projectId: project.id, number })
      .then((pr) => {
        setPicking(null);
        window.dispatchEvent(new Event(FILES_CHANGED));
        // The user writes what they want below; nothing goes to an agent until they send it.
        startDraft(prDraft(pr));
      })
      .catch(fail)
      .finally(() => setSwitching(null));
  };
  useEffect(() => {
    let current = true;
    call("project.publishState", { projectId: project.id })
      .then((result) => { if (current) setState(result); })
      .catch(() => { if (current) setState(null); });
    return () => { current = false; };
  }, [project.id, refresh]);
  if (state && !state.remote) return <PutOnGitHub project={project} refresh={refresh} done={setState} fail={fail} />;
  if (!state?.remote || !state.branch) return null;
  const act = (kind: "push" | "pr") => {
    setDoing(kind);
    call(kind === "push" ? "project.push" : "project.createPr", { projectId: project.id })
      .then(setState)
      .catch(fail)
      .finally(() => setDoing(null));
  };
  const pr = state.pr;
  const checks = pr && pr.state === "open" && pr.checks !== "none" ? ` · checks ${pr.checks}` : "";
  // After a merge or close, offer a new one only once there is new work on the branch.
  const canPr = state.gh && state.github && state.branch !== state.main && (!pr || (pr.state !== "open" && state.ahead > 0));
  return (
    <section className="sec publish">
      <header><b>{state.github ? "GitHub" : `Remote · ${state.remote}`}</b></header>
      <div className="vrow">
        <span className="trunc">
          <span className="mono">{state.branch}</span>
          {state.ahead > 0 ? ` · ${plural(state.ahead, "saved version")} not pushed` : state.upstream ? " · up to date" : " · not pushed yet"}
        </span>
        {(state.ahead > 0 || !state.upstream) && (
          <button className="btn small" disabled={doing !== null} onClick={() => act("push")}>{doing === "push" ? "Pushing…" : "Push"}</button>
        )}
      </div>
      {pr && (
        <div className="vrow">
          <span className={pr.checks === "failing" && pr.state === "open" ? "trunc bad" : "trunc"} title={pr.title}>
            Pull request #{pr.number} · {pr.state}{checks}
          </span>
          {pr.url && <button className="link" onClick={() => window.arcex?.openExternal(pr.url)}>Open</button>}
        </div>
      )}
      {canPr && (
        <div className="vrow">
          <span className="trunc muted">No open pull request for this branch</span>
          <button className="btn small" disabled={doing !== null} onClick={() => act("pr")}>{doing === "pr" ? "Opening…" : "Create pull request"}</button>
        </div>
      )}
      {state.gh && state.github && (
        <div className="vrow">
          <span className="trunc muted">Pull requests and issues</span>
          <button className="link" onClick={() => window.dispatchEvent(new Event(OPEN_GITHUB))}>Open</button>
        </div>
      )}
      {state.gh && state.github && (
        <div className="vrow">
          <span className="trunc muted">Start from a pull request</span>
          <button className="link" aria-expanded={!!picking} onClick={pickPr}>{picking ? "Close" : "Choose"}</button>
        </div>
      )}
      {picking === "loading" && <p className="folderhint">Loading pull requests…</p>}
      {Array.isArray(picking) && picking.length === 0 && <p className="folderhint">No open pull requests.</p>}
      {Array.isArray(picking) &&
        picking.map((entry) => (
          <button key={entry.number} className="act" disabled={switching !== null} title={`${entry.title} · ${entry.branch}`} onClick={() => startOn(entry.number)}>
            <span className="mono">#{entry.number}</span>
            <span className="trunc">{entry.title}{entry.draft ? " (draft)" : ""}</span>
            <span className="when">{switching === entry.number ? "Switching…" : entry.author}</span>
          </button>
        ))}
    </section>
  );
}

/**
 * G10: a project with no remote can be put on GitHub with the GitHub CLI's own sign-in. Shown only when the CLI is
 * installed, so people who don't use GitHub never see it.
 */
function PutOnGitHub({ project, refresh, done, fail }: { project: Project; refresh: string; done(state: PublishState): void; fail(error: unknown): void }) {
  type Setup = Requests["project.githubSetup"]["result"];
  const [setup, setSetup] = useState<Setup | null>(null);
  const [form, setForm] = useState<{ name: string; visibility: "private" | "public" } | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    let current = true;
    call("project.githubSetup", { projectId: project.id }).then((result) => current && setSetup(result)).catch(() => current && setSetup(null));
    return () => { current = false; };
  }, [project.id, refresh]);
  if (!setup?.gh || setup.remote) return null;
  const suggested = (project.cwd.split(/[\\/]/).filter(Boolean).pop() ?? project.name).replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100) || "my-project";
  const create = () => {
    if (!form) return;
    setCreating(true);
    call("project.createRepository", { projectId: project.id, name: form.name.trim(), visibility: form.visibility })
      .then((state) => {
        setForm(null);
        done(state);
      })
      .catch(fail)
      .finally(() => setCreating(false));
  };
  return (
    <section className="sec publish">
      <header><b>GitHub</b></header>
      {!setup.signedIn ? <p className="folderhint">To put this project on GitHub, sign in to the GitHub CLI first (gh auth login).</p>
        : !setup.saved ? <p className="folderhint">Save a version of this project, then it can go on GitHub.</p>
        : !form ? (
          <div className="vrow">
            <span className="trunc muted">Not on GitHub yet</span>
            <button className="btn small" onClick={() => setForm({ name: suggested, visibility: "private" })}>Put on GitHub</button>
          </div>
        ) : (
          <div className="ghform">
            <label className="ghname">
              <span className="muted">{setup.account ? `github.com/${setup.account}/` : "Name"}</span>
              <input className="textfield" value={form.name} maxLength={100} aria-label="Repository name" autoFocus onChange={(event) => setForm({ ...form, name: event.target.value })} />
            </label>
            <label className="fbattach">
              <input type="checkbox" checked={form.visibility === "private"} onChange={(event) => setForm({ ...form, visibility: event.target.checked ? "private" : "public" })} />
              <span>Private <span className="muted">{form.visibility === "private" ? "(only you can see it)" : "(anyone can see it)"}</span></span>
            </label>
            <div className="btns">
              <button className="btn primary small" disabled={creating || !/^[\w.-]{1,100}$/.test(form.name.trim())} onClick={create}>{creating ? "Creating…" : "Create and push"}</button>
              <button className="btn small" disabled={creating} onClick={() => setForm(null)}>Cancel</button>
            </div>
          </div>
        )}
    </section>
  );
}

/** How long something has run, as "45s", "3m 10s" or "1h 4m". */
function took(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** Work agents left running in the background (a dev server, a long build), across the project's threads. */
function AgentTasks({ threads, open, fail }: { threads: Thread[]; open(thread: Thread): void; fail(error: unknown): void }) {
  const [now, setNow] = useState(Date.now());
  const [all, setAll] = useState(false);
  const entries = threads
    .flatMap((thread) => (thread.tasks ?? []).map((task) => ({ thread, task })))
    .sort((a, b) => Number(b.task.state === "running") - Number(a.task.state === "running") || b.task.startedAt - a.task.startedAt);
  const running = entries.some((entry) => entry.task.state === "running");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (!entries.length) return null;
  const shown = all ? entries : entries.slice(0, 5);
  return (
    <section className="sec">
      <header><b>Background work</b></header>
      {shown.map(({ thread, task }) => (
        <div key={task.id} className="taskrow" title={[task.description, task.summary].filter(Boolean).join("\n")}>
          {task.state === "running" ? <Loader work /> : <Icon name={task.state === "completed" ? "check" : "x"} />}
          <button className="tasktext" onClick={() => open(thread)}>
            <span className="trunc">{task.name || task.description || "Background task"}</span>
            <span className="when">
              {task.state === "running" ? `Running for ${took(now - task.startedAt)}` : task.state === "completed" ? `Finished in ${took((task.endedAt ?? now) - task.startedAt)}` : task.state === "failed" ? "Failed" : "Stopped"}
              {" · "}{thread.title}
            </span>
          </button>
          {task.state === "running" && task.canStop && (
            <button className="link" onClick={() => void call("thread.stopTask", { threadId: thread.id, taskId: task.id }).catch(fail)}>Stop</button>
          )}
        </div>
      ))}
      {entries.length > 5 && <button className="link" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${entries.length}`}</button>}
    </section>
  );
}

/** The agent's wrap-up of a turn: a recap, and on the last turn, messages to pick for the message box. */
function WrapUp({ thread, item, last }: { thread: Thread; item: Extract<Item, { kind: "wrap" }>; last: boolean }) {
  const pick = last && thread.state === "idle" && item.next.length > 0;
  return (
    <div className="wrapup" data-find-item={item.id}>
      {item.recap && <p className="wraprecap">{item.recap}</p>}
      {pick && (
        <div className="nextsteps" role="group" aria-label="Suggested next messages">
          {item.next.map((next) => (
            <button key={next} className="nextstep" title="Put this in the message box" onClick={() => window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: { text: next, threadId: thread.id } }))}>
              {next}
            </button>
          ))}
        </div>
      )}
      <span className="wrapby" title="Written by the thread's agent in a short follow-up after the turn, which uses a little of your plan. Turn wrap-ups off in Settings › General.">
        Wrap-up by {item.by}
      </span>
    </div>
  );
}

/** Opens a thread beside the one on screen. App.tsx listens. */
export const OPEN_BESIDE = "arcex:open-beside";
/** Opens a thread full screen: `detail` is its id. */
export const OPEN_THREAD = "arcex:open-thread";
/** Copies a thread into a new one and opens it. */
export function forkThread(threadId: string, itemId?: string, separate = false): Promise<void> {
  return call("thread.fork", { threadId, ...(itemId ? { itemId } : {}), separate }).then((created) => {
    window.dispatchEvent(new CustomEvent(OPEN_THREAD, { detail: created.id }));
  });
}
const openBeside = (id: string) => window.dispatchEvent(new CustomEvent(OPEN_BESIDE, { detail: id }));

/** Separate work the agent suggested. Starting it opens a side thread; until then nothing runs. */
function SuggestCard({ thread, item, fail }: { thread: Thread; item: Extract<Item, { kind: "suggest" }>; fail(error: unknown): void }) {
  const started = useStore().threads.find((t) => t.id === item.started) ?? null;
  const [busyNow, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  if (item.dismissed) return <p className="note" data-find-item={item.id}>Dismissed a suggested side thread: {item.title}</p>;
  const start = () => {
    setBusy(true);
    call("thread.side", { threadId: thread.id, itemId: item.id })
      .then((child) => openBeside(child.id))
      .catch(fail)
      .finally(() => setBusy(false));
  };
  return (
    <div className="suggest">
      <div className="suggesthead">
        <Icon name="branch" />
        <b className="trunc" data-find-item={item.id}>{item.title}</b>
        {started && <span className="sidestate">{started.state === "idle" ? "Finished" : stateLabel(started) || "Working"}</span>}
      </div>
      <p className={more ? "suggestprompt open" : "suggestprompt"}>{item.prompt}</p>
      {item.prompt.length > 180 && <button className="link" onClick={() => setMore(!more)}>{more ? "Show less" : "Show all"}</button>}
      <div className="changeacts">
        {item.started ? (
          started ? <button className="btn" onClick={() => openBeside(started.id)}>Open side thread</button> : <span className="folderhint">The side thread was removed.</span>
        ) : (
          <>
            <button className="btn savever" disabled={busyNow} title="Start this as a side thread beside this one, in its own copy of the project" onClick={start}>{busyNow ? "Starting…" : "Start side thread"}</button>
            <button className="btn" disabled={busyNow} onClick={() => void call("thread.dismissSuggestion", { threadId: thread.id, itemId: item.id }).catch(fail)}>Dismiss</button>
          </>
        )}
      </div>
    </div>
  );
}

/** Side threads started from this thread, with their live state, and a box to start one. On a side thread, its parent. */
function SideThreads({ thread, threads, fail }: { thread: Thread; threads: Thread[]; fail(error: unknown): void }) {
  const children = threads.filter((t) => t.parentId === thread.id && !t.archived).sort((a, b) => b.createdAt - a.createdAt);
  const parent = thread.parentId ? threads.find((t) => t.id === thread.parentId) ?? null : null;
  const [writing, setWriting] = useState(false);
  const [words, setWords] = useState("");
  const [starting, setStarting] = useState(false);
  const start = () => {
    if (!words.trim()) return;
    setStarting(true);
    call("thread.side", { threadId: thread.id, text: words.trim() })
      .then((child) => { setWords(""); setWriting(false); openBeside(child.id); })
      .catch(fail)
      .finally(() => setStarting(false));
  };
  return (
    <section className="sec">
      <header>
        <b>Side threads</b>
        {!writing && <button className="link" onClick={() => setWriting(true)}>Start one</button>}
      </header>
      {parent && (
        <button className="act" onClick={() => openBeside(parent.id)}>
          <Icon name="chat" />
          <span className="trunc">Side thread of {parent.title}</span>
        </button>
      )}
      {!children.length && !writing && !parent && <p className="folderhint">Separate work can run beside this thread, in its own copy of the project. The agent may suggest some, or start one yourself.</p>}
      {children.map((child) => {
        const dot = dotClass(child);
        return (
          <button key={child.id} className="act sidethread" title={stateLabel(child) || child.title} onClick={() => openBeside(child.id)}>
            {dot ? <span className={dot} /> : <Icon name={child.state === "idle" ? "circlecheck" : "x"} />}
            <span className="trunc">{child.title}</span>
            <span className="when">{child.state === "idle" ? "Finished" : stateLabel(child)}</span>
          </button>
        );
      })}
      {writing && (
        <div className="sidebox">
          <textarea
            value={words}
            autoFocus
            rows={3}
            placeholder="What should the side thread do?"
            aria-label="What should the side thread do?"
            onChange={(event) => setWords(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); start(); }
              if (event.key === "Escape") setWriting(false);
            }}
          />
          <div className="changeacts">
            <button className="btn savever" disabled={starting || !words.trim()} onClick={start}>{starting ? "Starting…" : "Start"}</button>
            <button className="btn" onClick={() => { setWriting(false); setWords(""); }}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Asks for a folder and lets the thread's agent work in it too. */
export async function addThreadFolder(thread: Thread, fail: (error: unknown) => void) {
  const chosen = await chooseFolder("Choose a folder this thread can also use");
  if (!chosen?.trim()) return;
  await call("thread.update", { threadId: thread.id, folders: [...thread.folders, chosen.trim()] }).catch(fail);
}

/** Folders outside the project that this thread's agent may also read and write. */
function Folders({ thread, fail }: { thread: Thread; fail(error: unknown): void }) {
  const remove = (folder: string) => void call("thread.update", { threadId: thread.id, folders: thread.folders.filter((entry) => entry !== folder) }).catch(fail);
  return (
    <section className="sec">
      <header>
        <b>Other folders</b>
        {thread.folders.length < 5 && <button className="link" onClick={() => void addThreadFolder(thread, fail)}>Add a folder</button>}
      </header>
      {thread.folders.length === 0 ? (
        <p className="folderhint">{thread.copy ? "Add a folder outside the project to let the agent use it too." : "This thread works in the project folder. Add another folder to let the agent use it too."}</p>
      ) : (
        thread.folders.map((folder) => (
          <div key={folder} className="vrow" title={folder}>
            <Icon name="folder" />
            <span className="trunc">
              {folder.split(/[\\/]/).filter(Boolean).pop() ?? folder}
              <span className="when"> {folder.replace(/[\\/][^\\/]+[\\/]?$/, "")}</span>
            </span>
            <button className="icon" aria-label={`Stop using ${folder}`} title="Remove" onClick={() => remove(folder)}>
              <Icon name="x" />
            </button>
          </div>
        ))
      )}
      {thread.foldersSupported === false && <p className="folderhint">{"This agent can't use extra folders, so it only sees the project folder."}</p>}
    </section>
  );
}

/** Saved versions, newest first, each with "Go back" after a confirm. Hidden until there is one. */
function Versions({ project, refresh, fail }: { project: Project; refresh: string; fail(error: unknown): void }) {
  const [list, setList] = useState<{ id: string; message: string; time: number }[]>([]);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let current = true;
    call("project.versions", { projectId: project.id })
      .then((result) => { if (current) setList(result); })
      .catch(() => { if (current) setList([]); });
    return () => { current = false; };
  }, [project.id, refresh]);
  if (!list.length) return null;
  const shown = all ? list : list.slice(0, 5);
  return (
    <section className="sec">
      <header><b>Saved versions</b></header>
      <div className="versions">
        {shown.map((version, index) => (
          <div key={version.id} className="version">
            <div className="vrow">
              <span className="trunc" title={version.message}>{version.message}</span>
              <span className="when">{index === 0 ? "latest" : ago(version.time)}</span>
              {index > 0 && confirm !== version.id && <button className="link" onClick={() => setConfirm(version.id)}>Go back</button>}
            </div>
            {confirm === version.id && (
              <div className="undoask">
                <p>Put the project back the way it was in this version? Anything not saved as a version is replaced. Your saved versions stay.</p>
                <div className="btns">
                  <button className="btn primary" disabled={busyId !== null} onClick={() => {
                    setBusyId(version.id);
                    call("project.restoreVersion", { projectId: project.id, id: version.id })
                      .then(() => {
                        setConfirm(null);
                        window.dispatchEvent(new Event(FILES_CHANGED));
                      })
                      .catch(fail)
                      .finally(() => setBusyId(null));
                  }}>{busyId === version.id ? "Going back…" : "Go back"}</button>
                  <button className="btn" onClick={() => setConfirm(null)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        ))}
        {list.length > 5 && !all && <button className="link" onClick={() => setAll(true)}>Show all {list.length}</button>}
      </div>
    </section>
  );
}

export type DiffRow = { kind: "add" | "del" | "ctx"; old: number; new: number; text: string } | { kind: "gap" };

/** A unified diff as numbered rows. Headers are dropped; a gap marks unchanged lines left out between sections. */
export function diffRows(text: string): DiffRow[] {
  const rows: DiffRow[] = [];
  const unified = text.startsWith("diff --git ") || text.startsWith("--- ");
  let oldLine = 1;
  let newLine = 1;
  let inHunk = !unified;
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      if (rows.length || Number(hunk[2]) > 1) rows.push({ kind: "gap" });
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("+")) rows.push({ kind: "add", old: 0, new: newLine++, text: line.slice(1) });
    else if (line.startsWith("-")) rows.push({ kind: "del", old: oldLine++, new: 0, text: line.slice(1) });
    else rows.push({ kind: "ctx", old: oldLine++, new: newLine++, text: line.slice(1) });
  }
  return rows;
}

/**
 * Adds text to a message box, such as a review comment on a diff line. `detail` is the text (for the main pane) or
 * { text, threadId } for a given thread's pane.
 */
export const ADD_TO_DRAFT = "arcex:add-to-draft";

/** A strip beside a long thread with a mark for each of your messages; a mark jumps there. */
function Minimap({ scroller, watch }: { scroller: RefObject<HTMLDivElement | null>; watch: unknown }) {
  const [marks, setMarks] = useState<{ at: number; label: string; el: HTMLElement }[]>([]);
  const [view, setView] = useState({ top: 0, size: 1 });
  const [frame, setFrame] = useState({ top: 0, height: 0 });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => {
      const height = el.scrollHeight;
      const origin = el.getBoundingClientRect().top - el.scrollTop;
      setMarks(
        height > el.clientHeight * 1.5
          ? [...el.querySelectorAll<HTMLElement>(".you")].map((you) => ({
              at: (you.getBoundingClientRect().top - origin) / height,
              label: (you.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
              el: you,
            }))
          : [],
      );
      setView({ top: el.scrollTop / height, size: el.clientHeight / height });
      setFrame({ top: el.offsetTop, height: el.clientHeight });
    };
    measure();
    const onScroll = () => setView({ top: el.scrollTop / el.scrollHeight, size: el.clientHeight / el.scrollHeight });
    el.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [watch]);
  if (marks.length < 3) return null;
  return (
    <nav className="minimap" aria-label="Jump to one of your messages" style={{ top: frame.top + 8, height: Math.max(0, frame.height - 16) }}>
      <span className="mview" style={{ top: `${view.top * 100}%`, height: `${Math.max(view.size * 100, 3)}%` }} aria-hidden />
      {marks.map((mark, index) => (
        <button
          key={index}
          className="mmark"
          style={{ top: `${mark.at * 100}%` }}
          title={mark.label}
          aria-label={`Jump to your message: ${mark.label}`}
          onClick={() => {
            const el = scroller.current;
            if (el) el.scrollTo({ top: Math.max(0, mark.el.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 24), behavior: "smooth" });
          }}
        />
      ))}
    </nav>
  );
}

/** Selecting text in the agent's replies shows a Quote button that puts it in the message box as a quote. */
function QuoteSelection({ root, threadId }: { root: RefObject<HTMLElement | null>; threadId: string }) {
  const [at, setAt] = useState<{ x: number; y: number; text: string } | null>(null);
  useEffect(() => {
    const update = () => {
      const selection = document.getSelection();
      const text = selection?.toString().trim() ?? "";
      const range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
      const inReply = (node: Node | null | undefined) => !!node && !!root.current?.contains(node) && !!(node instanceof Element ? node : node.parentElement)?.closest(".reply");
      if (!text || !range || !inReply(selection?.anchorNode) || !inReply(selection?.focusNode)) return setAt(null);
      const box = range.getBoundingClientRect();
      // Kept inside the conversation, so a selection at its edge doesn't push the button under the sidebar.
      const area = root.current?.getBoundingClientRect();
      const x = area ? Math.min(Math.max(box.left + box.width / 2, area.left + 50), area.right - 50) : box.left + box.width / 2;
      setAt({ x, y: box.top, text: text.slice(0, 4000) });
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, []);
  if (!at) return null;
  return (
    <button
      className="btn small quotebtn"
      style={{ left: at.x, top: Math.max(8, at.y - 38) }}
      // Keeps the selection while pressing.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        const quoted = at.text.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
        window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: { text: `${quoted}\n`, threadId } }));
        document.getSelection()?.removeAllRanges();
        setAt(null);
      }}
    >
      <Icon name="chat" /> Quote
    </button>
  );
}

/**
 * A diff as numbered rows, or why there's nothing to show. Clicking a line (or Enter on it) opens a comment box; the
 * comment goes into the message box as "`file:line` comment", so several can go to the agent in one message.
 */
function canReviewSnapshot(text: string) {
  return !text.endsWith("\n[Diff truncated]") && !/^Binary files /m.test(text) && (text.includes("\n@@ ") || /^((new|deleted) file|old|new) mode 100(644|755)$/m.test(text));
}

function SnapshotDiff({ diff, retry, path }: Parameters<typeof DiffLines>[0]) {
  if (diff && !diff.error && canReviewSnapshot(diff.text) && !diff.text.includes("\n@@ ")) {
    return <pre className="diff">{diff.text}</pre>;
  }
  return <DiffLines diff={diff} path={path} retry={retry} />;
}

function DiffLines({ diff, retry, path }: { diff: { text: string; error?: boolean } | null; retry(): void; path: string }) {
  const rows = diff && !diff.error ? diffRows(diff.text) : [];
  const [commenting, setCommenting] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [added, setAdded] = useState<Set<number>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  const lineOf = (row: Exclude<DiffRow, { kind: "gap" }>) => (row.kind === "del" ? `${path}:${row.old} (removed line)` : `${path}:${row.new}`);
  const add = (index: number) => {
    const row = rows[index];
    if (!row || row.kind === "gap" || !note.trim()) return;
    window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: `\`${lineOf(row)}\` ${note.trim()}` }));
    setAdded((current) => new Set(current).add(index));
    setCommenting(null);
    setNote("");
  };
  // Up and Down move between lines, so the keyboard reaches any line without a tab stop on each.
  const move = (event: ReactKeyboardEvent<HTMLDivElement>, index: number) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setCommenting(index);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const lines = [...(box.current?.querySelectorAll<HTMLElement>(".l.pick") ?? [])];
      const at = lines.indexOf(event.currentTarget);
      lines[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
  };
  const firstLine = rows.findIndex((row) => row.kind !== "gap");
  return (
    <div className="diff" ref={box}>
      {diff === null ? <div className="l ctx">Loading…</div> : diff.error ? <p className="muted">{diff.text} <button className="link" onClick={retry}>Retry</button></p>
        : rows.length === 0 ? <div className="l ctx">No text diff available.</div> : rows.map((row, index) =>
        row.kind === "gap" ? <div key={index} className="l gap" aria-label="Unchanged lines skipped">⋯</div> : (
          <Fragment key={index}>
            <div
              className={`l pick ${row.kind}${added.has(index) ? " noted" : ""}`}
              role="button"
              tabIndex={index === firstLine ? 0 : -1}
              aria-label={`Comment on ${lineOf(row)}`}
              title="Comment on this line"
              onClick={() => setCommenting(commenting === index ? null : index)}
              onKeyDown={(event) => move(event, index)}
            >
              <span className="ln" aria-hidden>{row.kind === "add" ? "" : row.old}</span>
              <span className="ln" aria-hidden>{row.kind === "del" ? "" : row.new}</span>
              <span className="lt">{row.text || " "}</span>
            </div>
            {commenting === index && (
              <div className="linecomment">
                <AutoText
                  autoFocus
                  rows={2}
                  value={note}
                  maxLength={2000}
                  aria-label={`Comment on ${lineOf(row)}`}
                  placeholder="What should change here?"
                  onChange={(event) => setNote(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      add(index);
                    } else if (event.key === "Escape") {
                      event.stopPropagation();
                      setCommenting(null);
                    }
                  }}
                />
                <div className="btns">
                  <button className="btn small primary" disabled={!note.trim()} onClick={() => add(index)}>Add to message</button>
                  <button className="btn small" onClick={() => setCommenting(null)}>Cancel</button>
                </div>
              </div>
            )}
          </Fragment>
        ))}
    </div>
  );
}

function ChangeStat({ change }: { change: Change }) {
  return (
    <span className="stat">
      {change.status === "added" ? <>{change.added > 0 && `+${change.added} `}new</> : change.status === "removed" ? <><span className="rm">removed</span> {change.removed > 0 && <i>−{change.removed}</i>}</> : <>+{change.added} <i>−{change.removed}</i></>}
    </span>
  );
}

/** What one turn changed, from snapshots taken before and after it. Opens to each file's diff for that turn alone. */
function TurnChanges({ thread, item, last, preview, fail }: { thread: Thread; item: Extract<Item, { kind: "result" }>; last: boolean; preview: boolean; fail(error: unknown): void }) {
  const changes = item.changes ?? [];
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ text: string; error?: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setDiff(null);
    if (!file) return;
    let current = true;
    call("thread.turnDiff", { threadId: thread.id, itemId: item.id, path: file })
      .then((result) => { if (current) setDiff(result); })
      .catch(() => { if (current) setDiff({ text: "Couldn't load this diff.", error: true }); });
    return () => { current = false; };
  }, [thread.id, item.id, file, attempt]);
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);
  const undoneFiles = new Set(item.undone === true ? item.files : Array.isArray(item.undone) ? item.undone : []);
  const allUndone = changes.length > 0 && changes.every((change) => undoneFiles.has(change.path));
  type Target = { redo: boolean; path: string };
  const [ask, setAsk] = useState<(Target & { step: "confirm" | "working" }) | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const run = (target: Target) => {
    setAsk({ ...target, step: "working" });
    setUndoError(null);
    call("thread.undoTurn", { threadId: thread.id, itemId: item.id, confirmSnapshot: true, redo: target.redo, path: target.path })
      .then((result) => {
        setAsk(null);
        if (result.changedSince.length) setUndoError(target.path + " changed since this snapshot. Its current version was kept.");
        if (result.undone.length) window.dispatchEvent(new Event(FILES_CHANGED));
      })
      .catch((error: Error) => {
        setAsk(null);
        setUndoError(error.message);
      });
  };
  const idle = !busy(thread) && !ask;
  return (
    <div className="turnchanges">
      <div className="tcrow">
        <button className={allUndone ? "outcome undone" : "outcome"} data-find-item={item.id} aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={allUndone ? "reload" : "check"} /> {allUndone ? "Restored" : "Changes in"} {plural(changes.length, "file")}
          <span className="stat">+{added} <i>−{removed}</i></span>
          <Icon name="chev" />
        </button>
        {idle && last && !allUndone && !thread.copy && <SaveVersion key={item.id} turn={{ threadId: thread.id, itemId: item.id }} className="link" projectId={thread.projectId} message={thread.title} fail={fail} />}
        {last && preview && !busy(thread) && <button className="link" onClick={() => window.dispatchEvent(new Event(OPEN_PREVIEW))}>Open preview</button>}
      </div>
      {ask?.step === "working" && <p className="note">Restoring file...</p>}
      {undoError && <p className="oops">{undoError}</p>}
      {open && (
        <div className="files">
          {changes.map((change) => {
            const undone = undoneFiles.has(change.path);
            return (
              <div key={change.path}>
                <div className="tcfile">
                  <button className={undone ? "file undone" : "file"} aria-expanded={file === change.path} title={change.path} onClick={() => { if (ask?.step === "working") return; setAsk(null); setDiff(null); setFile(file === change.path ? null : change.path); }}>
                    <Icon name="file" />
                    <span className="trunc">{change.path}</span>
                    {undone ? <span className="stat muted">undone</span> : <ChangeStat change={change} />}
                  </button>
                </div>
                {file === change.path && (
                  <>
                    <SnapshotDiff diff={diff} path={change.path} retry={() => setAttempt(attempt + 1)} />
                    {diff && !diff.error && !canReviewSnapshot(diff.text) && <p className="muted">A complete text diff is unavailable for this file.</p>}
                    {idle && diff && !diff.error && canReviewSnapshot(diff.text) && <button className="link" onClick={() => { setUndoError(null); setAsk({ step: "confirm", redo: undone, path: change.path }); }}>Restore {undone ? "after" : "before"} turn</button>}
                    {ask?.step === "confirm" && ask.path === change.path && (
                      <div className="undoask">
                        <p>Restore {change.path} to the version {ask.redo ? "after" : "before"} this turn? The snapshot can include edits made by you or other writers.</p>
                        <div className="btns">
                          <button className="btn primary" disabled={busy(thread)} onClick={() => run(ask)}>Restore file</button>
                          <button className="btn" onClick={() => setAsk(null)}>Cancel</button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** What a review thread asks for. The agent only reads; findings come back as a list the user can act on. */
/** Asks for a review of everything a branch changed since it left its base branch. */
export const branchReviewPrompt = (branch: string, base: string) =>
  [
    `Review the branch ${branch}: every change since it left ${base} (use git diff ${base}...HEAD), plus any unsaved changes.`,
    "List what's wrong, most serious first. For each finding give the file and line, what goes wrong and when, and how to fix it.",
    "Cover bugs, security problems, broken behaviour and anything likely to confuse a user. Skip style nitpicks.",
    "Don't change any files. If nothing is wrong, say so in one line.",
  ].join(" ");

export const REVIEW_PROMPT = [
  "Review the unsaved changes in this project: everything that differs from the last commit, including new files Git doesn't track yet.",
  "List what's wrong, most serious first. For each finding give the file and line, what goes wrong and when, and how to fix it.",
  "Cover bugs, security problems, broken behaviour and anything likely to confuse a user. Skip style nitpicks.",
  "Don't change any files. If nothing is wrong, say so in one line.",
].join(" ");

function Changes({ project, refresh, fail, review }: { project: Project; refresh: string; fail(error: unknown): void; review(prompt?: string): void }) {
  const [branch, setBranch] = useState<{ branch: string | null; base: string | null; ahead: number } | null>(null);
  useEffect(() => {
    let current = true;
    call("project.branch", { projectId: project.id })
      .then((result) => { if (current) setBranch(result); })
      .catch(() => { if (current) setBranch(null); });
    return () => { current = false; };
  }, [project.id, refresh]);
  const [showBranch, setShowBranch] = useState(false);
  const [changes, setChanges] = useState<Change[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ text: string; error?: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setProblem(null);
    call("project.changes", { projectId: project.id })
      .then((result) => { if (current) setChanges(result); })
      .catch((error: Error) => {
        if (current) {
          setChanges(null);
          setProblem(error.message);
        }
      });
    return () => { current = false; };
  }, [project.id, refresh, attempt]);
  useEffect(() => {
    setDiff(null);
    if (!open) return;
    let current = true;
    call("project.diff", { projectId: project.id, path: open })
      .then((result) => { if (current) setDiff(result); })
      .catch(() => { if (current) setDiff({ text: "Couldn't load this diff.", error: true }); });
    return () => { current = false; };
  }, [project.id, open, refresh, attempt]);

  const added = changes?.reduce((sum, change) => sum + change.added, 0) ?? 0;
  const removed = changes?.reduce((sum, change) => sum + change.removed, 0) ?? 0;
  return (
    <section className="sec">
      <header>
        <b>Unsaved changes</b>
        {changes && changes.length > 0 && <span className="stat">+{added} <i>−{removed}</i></span>}
      </header>
      {changes && changes.length > 0 && (
        <div className="changeacts">
          <SaveVersion key={project.id} projectId={project.id} message={`Save ${plural(changes.length, "changed file")}`} fail={fail} className="btn savever" />
          <button className="btn" title="Start a thread where the agent checks these changes for problems, without changing anything" onClick={() => review()}>Review changes</button>
        </div>
      )}
      {branch?.branch && branch.base && branch.ahead > 0 && (
        <div className="vrow branchrow">
          <span className="trunc" title={`On ${branch.branch}, ${plural(branch.ahead, "saved version")} beyond ${branch.base}`}>
            On <span className="mono">{branch.branch}</span> · {plural(branch.ahead, "saved version")} beyond {branch.base}
          </span>
          <button className="link" aria-expanded={showBranch} onClick={() => setShowBranch(!showBranch)}>{showBranch ? "Hide changes" : "Show changes"}</button>
          <button className="link" title={`Start a thread where the agent checks everything on ${branch.branch} since ${branch.base}, without changing anything`} onClick={() => review(branchReviewPrompt(branch.branch!, branch.base!))}>
            Review branch
          </button>
        </div>
      )}
      {showBranch && branch?.base && <BranchChanges project={project} base={branch.base} refresh={refresh} />}
      {problem ? <p className="muted">{problem} <button className="link" onClick={() => setAttempt(attempt + 1)}>Retry</button></p>
        : !changes ? <p className="muted">Looking…</p> : changes.length === 0 ? <p className="muted">No changes since the last saved version.</p> : (
        <div className="files">
          {changes.map((change) => (
            <div key={change.path}>
              <button className="file" aria-expanded={open === change.path} title={change.path} onClick={() => setOpen(open === change.path ? null : change.path)}>
                <Icon name="file" />
                <span className="trunc">{change.path.split("/").pop()}</span>
                <ChangeStat change={change} />
              </button>
              {open === change.path && <DiffLines diff={diff} path={change.path} retry={() => setAttempt(attempt + 1)} />}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** A thread's separate copy: what it changed, and buttons to bring that into the project folder or discard it. */
function CopySection({ thread, refresh, fail }: { thread: Thread; refresh: string; fail(error: unknown): void }) {
  const [changes, setChanges] = useState<Change[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ text: string; error?: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [doing, setDoing] = useState<"bring" | "discard" | null>(null);
  const [confirm, setConfirm] = useState<Requests["thread.copyReview"]["result"] | null>(null);
  const [transfer, setTransfer] = useState<Requests["thread.bringIn"]["result"] | null>(null);
  const [changesError, setChangesError] = useState<string | null>(null);
  const busyNow = thread.state === "working" || thread.state === "starting" || thread.state === "needs_you" || thread.state === "stopping";
  useEffect(() => {
    let current = true;
    call("thread.copyChanges", { threadId: thread.id })
      .then((result) => { if (current) { setChangesError(null); setChanges(result); } })
      .catch((error: Error) => { if (current) setChangesError(error.message); });
    return () => { current = false; };
  }, [thread.id, thread.state, refresh, attempt]);
  useEffect(() => {
    setDiff(null);
    if (!open) return;
    let current = true;
    call("thread.copyDiff", { threadId: thread.id, path: open })
      .then((result) => { if (current) setDiff(result); })
      .catch(() => { if (current) setDiff({ text: "Couldn't load this diff.", error: true }); });
    return () => { current = false; };
  }, [thread.id, open, refresh, attempt]);
  const act = (kind: "bring" | "discard") => {
    setDoing(kind);
    setConfirm(null);
    setTransfer(null);
    const action = kind === "bring"
      ? call("thread.bringIn", { threadId: thread.id }).then((result) => { if (result.blocked.length) setTransfer(result); })
      : call("thread.discardCopy", { threadId: thread.id, token: confirm?.token ?? "" });
    action.then(() => window.dispatchEvent(new Event(FILES_CHANGED)))
      .catch(fail)
      .finally(() => setDoing(null));
  };
  const added = changes?.reduce((sum, change) => sum + change.added, 0) ?? 0;
  const removed = changes?.reduce((sum, change) => sum + change.removed, 0) ?? 0;
  return (
    <section className="sec copysec">
      <header>
        <b>Separate copy</b>
        {changes && changes.length > 0 && <span className="stat">+{added} <i>−{removed}</i></span>}
      </header>
      <p className="folderhint" title={thread.copy?.path}>Returning brings changes into the project. Returning or discarding starts a fresh agent session with a recap on your next message.</p>
      {changesError ? <p className="oops">{changesError}</p> : !changes ? <p className="muted">Looking…</p> : changes.length === 0 ? <p className="folderhint">No changes in the copy yet.</p> : (
        <div className="files">
          {changes.map((change) => (
            <div key={change.path}>
              <button className="file" aria-expanded={open === change.path} title={change.path} onClick={() => setOpen(open === change.path ? null : change.path)}>
                <Icon name="file" />
                <span className="trunc">{change.path.split("/").pop()}</span>
                <ChangeStat change={change} />
              </button>
              {open === change.path && <DiffLines diff={diff} path={change.path} retry={() => setAttempt(attempt + 1)} />}
            </div>
          ))}
        </div>
      )}
      {transfer && (
        <div className="undoask" role="status">
          <p>The separate copy was kept. {transfer.files.length ? plural(transfer.files.length, "file") + " already applied." : "The project files were kept as they are."}</p>
          <ul>{transfer.blocked.map(({ path, reason }) => <li key={path}>{path && <strong>{path} </strong>}{reason}</li>)}</ul>
        </div>
      )}
      {confirm ? (
        <div className="changeacts">
          <span className="folderhint">Delete the folder, ignored files, branch{confirm.commits ? " and its commits" : ""} and {confirm.changed} changed files? This cannot be undone.</span>
          <button className="btn danger" disabled={doing !== null} onClick={() => act("discard")}>Discard</button>
          <button className="btn" onClick={() => setConfirm(null)}>Keep</button>
        </div>
      ) : (
        <div className="changeacts">
          <button className="btn savever" disabled={busyNow || doing !== null || !changes} title="Apply these changes to the project folder as unsaved changes, then remove the copy" onClick={() => act("bring")}>
            {doing === "bring" ? "Bringing in…" : changes?.length ? "Bring changes in" : "Return to project"}
          </button>
          <button className="btn" disabled={busyNow || doing !== null} onClick={() => void call("thread.copyReview", { threadId: thread.id }).then(setConfirm).catch(fail)}>{doing === "discard" ? "Discarding…" : "Discard copy"}</button>
        </div>
      )}
    </section>
  );
}

/** Everything the branch changed since it grew from its base, file by file, each opening to its diff. */
function BranchChanges({ project, base, refresh }: { project: Project; base: string; refresh: string }) {
  const [changes, setChanges] = useState<Change[] | null>(null);
  const [problem, setProblem] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ text: string; error?: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setProblem(false);
    call("project.branchChanges", { projectId: project.id })
      .then((result) => { if (current) setChanges(result); })
      .catch(() => { if (current) setProblem(true); });
    return () => { current = false; };
  }, [project.id, base, refresh, attempt]);
  useEffect(() => {
    setDiff(null);
    if (!open) return;
    let current = true;
    call("project.branchDiff", { projectId: project.id, path: open })
      .then((result) => { if (current) setDiff(result); })
      .catch(() => { if (current) setDiff({ text: "Couldn't load this diff.", error: true }); });
    return () => { current = false; };
  }, [project.id, open, refresh, attempt]);
  if (problem) return <p className="muted">{"Couldn't read the branch's changes."} <button className="link" onClick={() => setAttempt(attempt + 1)}>Retry</button></p>;
  if (!changes) return <p className="muted">Looking…</p>;
  if (!changes.length) return <p className="muted">No file differs from {base}.</p>;
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);
  return (
    <div className="files branchfiles" aria-label={`Changes since ${base}`}>
      <p className="branchsum">Since {base}: {plural(changes.length, "file")} <span className="stat">+{added} <i>−{removed}</i></span></p>
      {changes.map((change) => (
        <div key={change.path}>
          <button className="file" aria-expanded={open === change.path} title={change.path} onClick={() => setOpen(open === change.path ? null : change.path)}>
            <Icon name="file" />
            <span className="trunc">{change.path.split("/").pop()}</span>
            <ChangeStat change={change} />
          </button>
          {open === change.path && <DiffLines diff={diff} path={change.path} retry={() => setAttempt(attempt + 1)} />}
        </div>
      ))}
    </div>
  );
}

/**
 * How a picked element reads in the message: where it is, what it is, enough of its look and its selector for the agent
 * to find it in the code, then the user's note. The screenshot goes along as an attachment.
 */
export function pickedText(picked: PickedElement) {
  const what = picked.text ? `the ${picked.tag} "${picked.text.length > 80 ? `${picked.text.slice(0, 80)}…` : picked.text}"` : `this ${picked.tag}`;
  const page = (() => {
    try {
      const url = new URL(picked.url);
      return url.pathname === "/" ? "the home page" : `the page ${url.pathname}`;
    } catch {
      return "the page";
    }
  })();
  const look = `${picked.styles.size}, text ${picked.styles.font} ${picked.styles.color}, background ${picked.styles.background}`;
  const detail = `(on ${picked.url}; selector \`${picked.selector}\`; ${look}; \`${picked.html}\`)`;
  return [`On ${page} in the Browser tab, ${what} (screenshot attached):`, picked.note || "…", detail].join("\n");
}

/** Shows the user's running app next to the conversation. */
/** C22: the goal a thread is working toward, how far along it is, and the controls for it. */
function GoalBar({ thread, fail }: { thread: Thread; fail(error: unknown): void }) {
  const goal = thread.goal!;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (goal.state !== "working") return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [goal.state]);
  const act = (action: "pause" | "resume" | "stop") => void call("thread.goal", { threadId: thread.id, action }).catch(fail);
  const minutes = Math.max(1, Math.round((now - goal.startedAt) / 60_000));
  const status = goal.state === "working" ? `Turn ${goal.turns} of ${goal.maxTurns}` : goal.state === "paused" ? "Paused" : `Used all ${goal.maxTurns} turns`;
  return (
    <div className="goalbar" role="status">
      <Icon name="target" />
      <span className="trunc" title={goal.text}><b>Goal</b> {goal.text}</span>
      <span className="goalmeta" title="Each turn uses your plan, like a message you send">{status} · {minutes} min · uses your plan</span>
      {goal.state === "working" ? <button className="btn ghost" onClick={() => act("pause")}>Pause</button> : <button className="btn ghost" onClick={() => act("resume")}>{goal.state === "limit" ? "Allow more turns" : "Resume"}</button>}
      <button className="icon" aria-label="Stop working toward this goal" title="Stop the goal" onClick={() => act("stop")}><Icon name="x" /></button>
    </div>
  );
}

type DeviceSize = "full" | "phone" | "tablet" | "laptop";
/** P13: common screen sizes in CSS pixels (an iPhone 15, an iPad Air, a 13-inch laptop). */
const DEVICES: Record<DeviceSize, { name: string; width: number; height: number }> = {
  full: { name: "Fill the panel", width: 0, height: 0 },
  phone: { name: "Phone, 390 × 844", width: 390, height: 844 },
  tablet: { name: "Tablet, 820 × 1180", width: 820, height: 1180 },
  laptop: { name: "Laptop, 1280 × 800", width: 1280, height: 800 },
};

/**
 * Shows the page at a device's real size, scaled down to fit the panel when it is bigger, and at the page zoom picked
 * (P11): at 50% the page lays out as if the screen were twice as wide.
 */
function DeviceStage({ size, turned, zoom, children }: { size: DeviceSize; turned: boolean; zoom: number; children: React.ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const pad = size === "full" ? 0 : 32;
  useLayoutEffect(() => {
    const node = stage.current;
    if (!node) return;
    const measure = () => setRoom({ width: node.clientWidth - pad, height: node.clientHeight - pad });
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(node);
    return () => watcher.disconnect();
  }, [size, pad]);
  const base = DEVICES[size];
  const width = size === "full" ? room.width : turned ? base.height : base.width;
  const height = size === "full" ? room.height : turned ? base.width : base.height;
  const fit = size === "full" || !(room.width > 0 && room.height > 0) ? 1 : Math.min(1, room.width / width, room.height / height);
  const page = (
    <div style={{ width: width / zoom, height: height / zoom, transform: `scale(${fit * zoom})`, transformOrigin: "0 0" }}>{children}</div>
  );
  if (size === "full") return <div className={zoom === 1 ? "bstage" : "bstage zoomed"} ref={stage}>{zoom === 1 ? children : room.width > 0 && page}</div>;
  return (
    <div className="bstage device" ref={stage}>
      <div className="bdevice" style={{ width: width * fit, height: height * fit }}>{page}</div>
      <span className="bsize">{width} × {height}{fit < 1 ? ` · shown at ${Math.round(fit * 100)}%` : ""}{zoom !== 1 ? ` · page zoom ${Math.round(zoom * 100)}%` : ""}</span>
    </div>
  );
}

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5];
const recentKey = (projectId: string) => `arcex:recent-addresses:${projectId}`;

/** P11: find in the page shown in the Browser tab. Arcex runs the search inside the page, which is another site. */
function PreviewFind(props: { close(): void }) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ at: number; total: number } | null>(null);
  const latest = useRef(0);
  const search = (text: string, step: -1 | 0 | 1) => {
    const ask = ++latest.current;
    void window.arcex!.findInPreview!(text, step)
      .then((found) => ask === latest.current && setResult(found))
      .catch(() => ask === latest.current && setResult(null));
  };
  useEffect(() => {
    const timer = setTimeout(() => search(query.trim(), 0), 150);
    return () => clearTimeout(timer);
  }, [query]);
  // Clears the marks from the page when the bar closes.
  useEffect(() => () => void window.arcex?.findInPreview?.("", 0).catch(() => {}), []);
  const total = result?.total ?? 0;
  return (
    <div className="findbar" role="search">
      <Icon name="search" />
      <input
        autoFocus
        value={query}
        placeholder="Find in the page"
        aria-label="Find in the page"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") search(query.trim(), event.shiftKey ? -1 : 1);
          else if (event.key === "Escape") props.close();
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      />
      <span className="count" aria-live="polite">{query.trim() ? (total ? `${result!.at} of ${total}${total >= 1000 ? "+" : ""}` : "No matches") : ""}</span>
      <button className="icon" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!total} onClick={() => search(query.trim(), -1)}>
        <Icon name="up" />
      </button>
      <button className="icon" aria-label="Next match" title="Next (Enter)" disabled={!total} onClick={() => search(query.trim(), 1)}>
        <Icon name="down" />
      </button>
      <button className="icon" aria-label="Close find" title="Close (Esc)" onClick={props.close}>
        <Icon name="x" />
      </button>
    </div>
  );
}

function Browser({ project, found, fail }: { project: Project; found: string[]; fail(error: unknown): void }) {
  const [address, setAddress] = useState(project.previewUrl ?? "");
  const [nonce, setNonce] = useState(0);
  const [device, setDevice] = useState<DeviceSize>(() => (localStorage.getItem("arcex:device") as DeviceSize | null) ?? "full");
  const [turned, setTurned] = useState(false);
  const [zoom, setZoom] = useState(1);
  useEffect(() => localStorage.setItem("arcex:device", device), [device]);
  // Addresses used before in this project, offered as you type (P11).
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    let list: string[] = [];
    try {
      list = JSON.parse(localStorage.getItem(recentKey(project.id)) ?? "[]") as string[];
    } catch {
      list = [];
    }
    if (project.previewUrl) list = [project.previewUrl, ...list.filter((url) => url !== project.previewUrl)].slice(0, 8);
    localStorage.setItem(recentKey(project.id), JSON.stringify(list));
    setRecent(list);
  }, [project.id, project.previewUrl]);
  // Whether anything answers there, so a stopped app shows a way to start it instead of a blank page (P11).
  const [reach, setReach] = useState<"checking" | "yes" | "no" | "forward-failed">("checking");
  const [forwarded, setForwarded] = useState<{ source: string; nonce: number; url: string } | null>(null);
  const preview = project.previewUrl ? new URL(project.previewUrl) : null;
  const needsForward = !!(window.arcex?.forwardPort && preview && (preview.hostname === "localhost" || preview.hostname === "127.0.0.1"));
  const previewUrl = needsForward
    ? forwarded?.source === project.previewUrl && forwarded.nonce === nonce ? forwarded.url : null
    : project.previewUrl;
  const [waking, setWaking] = useState(false);
  const processes = useStore().processes;
  const [devScript, setDevScript] = useState<string | null>(null);
  useEffect(() => {
    const source = project.previewUrl;
    if (!source) return;
    let current = true;
    setReach("checking");
    call("project.probePreview", { projectId: project.id })
      .then(async (result) => {
        if (result.reachable && needsForward) {
          const url = new URL(source);
          const port = await window.arcex!.forwardPort!(Number(url.port || (url.protocol === "https:" ? 443 : 80)));
          if (!current) return;
          if (!port) return setReach("forward-failed");
          url.hostname = "127.0.0.1";
          url.port = String(port);
          setForwarded({ source, nonce, url: url.href });
        }
        if (current) setReach(result.reachable ? "yes" : "no");
      })
      .catch(() => current && setReach(needsForward ? "forward-failed" : "yes"));
    return () => {
      current = false;
    };
  }, [project.id, project.previewUrl, nonce, needsForward]);
  useEffect(() => {
    if (reach !== "no") return;
    let current = true;
    call("project.scripts", { projectId: project.id })
      .then((result) => current && setDevScript(["dev", "start", "serve", "preview"].find((name) => result.scripts.some((script) => script.name === name)) ?? null))
      .catch(() => current && setDevScript(null));
    return () => {
      current = false;
    };
  }, [reach, project.id]);
  // After starting the app, keep checking until it answers (up to a minute).
  useEffect(() => {
    if (!waking) return;
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      void call("project.probePreview", { projectId: project.id }).then((result) => {
        if (result.reachable) {
          setWaking(false);
          setReach("yes");
          setNonce((n) => n + 1);
        } else if (tries >= 30) setWaking(false);
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [waking, project.id]);
  const devRunning = Object.values(processes).some((run) => run.projectId === project.id && run.name === devScript && run.state === "running");
  const startApp = () => {
    if (!devScript) return;
    setWaking(true);
    call("process.run", { projectId: project.id, script: devScript }).catch((error) => {
      setWaking(false);
      fail(error);
    });
  };
  const [finding, setFinding] = useState(false);
  const [picking, setPicking] = useState(false);
  useEffect(() => setAddress(project.previewUrl ?? ""), [project.previewUrl]);
  // Ends a pick left open when the tab closes or the project changes.
  useEffect(() => () => void window.arcex?.cancelPick?.(), [project.id]);

  const point = async () => {
    if (picking) return void window.arcex?.cancelPick?.();
    setPicking(true);
    try {
      const picked = await window.arcex!.pickElement!();
      if (!picked) return;
      const bytes = Uint8Array.from(atob(picked.image), (c) => c.charCodeAt(0));
      const file = new File([bytes], "picked from the page.png", { type: "image/png" });
      window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: { text: pickedText(picked), files: [file] } }));
    } catch (error) {
      fail(error);
    } finally {
      setPicking(false);
    }
  };

  const go = (value: string) => {
    const trimmed = value.trim();
    const url = trimmed === "" ? null : /^https?:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
    if (url !== project.previewUrl) call("project.setPreview", { projectId: project.id, url }).catch(fail);
    else setNonce((n) => n + 1);
  };
  const outside = () => {
    if (!previewUrl) return;
    if (window.arcex) window.arcex.openExternal(previewUrl);
    else window.open(previewUrl, "_blank", "noopener");
  };

  return (
    <div className="browser">
      <div className="btools">
        <button className="icon" aria-label="Reload" disabled={!project.previewUrl} onClick={() => setNonce(nonce + 1)}>
          <Icon name="reload" />
        </button>
        <label className="field">
          <input
            value={address}
            list={`recent-${project.id}`}
            placeholder="Address of your running app, like localhost:3000"
            aria-label="Address of your running app"
            onChange={(event) => setAddress(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && go(address)}
          />
          <datalist id={`recent-${project.id}`}>
            {recent.map((url) => <option key={url} value={url} />)}
          </datalist>
        </label>
        {window.arcex?.pickElement && (
          <button
            className="icon"
            aria-pressed={picking}
            aria-label={picking ? "Stop pointing" : "Point at something on the page"}
            title={picking ? "Stop pointing (Esc)" : "Point at something on the page and say what should change"}
            disabled={!project.previewUrl}
            onClick={() => void point()}
          >
            <Icon name="target" />
          </button>
        )}
        {window.arcex?.findInPreview && (
          <button className="icon" aria-pressed={finding} aria-label="Find in the page" title="Find in the page" disabled={!project.previewUrl || reach === "no"} onClick={() => setFinding(!finding)}>
            <Icon name="search" />
          </button>
        )}
        <Menu
          label="Screen size"
          icon="phone"
          items={[
            ...(Object.keys(DEVICES) as DeviceSize[]).map((size) => ({ label: DEVICES[size].name, checked: device === size, run: () => setDevice(size) })),
            ...(device !== "full" ? [{ label: "Turn sideways", checked: turned, run: () => setTurned(!turned) }] : []),
            ...ZOOMS.map((value) => ({ label: `Page zoom ${Math.round(value * 100)}%`, checked: zoom === value, run: () => setZoom(value) })),
          ]}
        />
        <button className="icon" aria-label="Open in your own browser" disabled={!previewUrl} onClick={outside}>
          <Icon name="out" />
        </button>
      </div>
      {previewUrl && (
        <p className="preview-help">If the preview is blank, check that the app is running or <button className="link" onClick={outside}>open it in your browser</button>.</p>
      )}
      {project.previewUrl ? (
        reach === "no" ? (
          <div className="bempty">
            <b>Nothing is answering at {project.previewUrl.replace(/^https?:\/\/|\/$/g, "")}</b>
            <p>{waking ? "Starting your app. The page opens here as soon as it answers." : devRunning ? "Your app is starting or uses another address. Its output is under Details." : "Your app isn't running yet, or it uses another address."}</p>
            <div className="btns">
              {devScript && !devRunning && <button className="btn primary" disabled={waking} onClick={startApp}>{waking ? "Starting…" : "Start the app"}</button>}
              <button className="btn" onClick={() => setNonce((n) => n + 1)}>Try again</button>
            </div>
          </div>
        ) : reach === "forward-failed" ? (
          <div className="bempty">
            <b>Couldn't connect the SSH preview</b>
            <button className="btn" onClick={() => setNonce((n) => n + 1)}>Try again</button>
          </div>
        ) : previewUrl ? (
          <>
          {finding && <PreviewFind key={nonce} close={() => setFinding(false)} />}
          <DeviceStage size={device} turned={turned} zoom={zoom}>
            <iframe key={nonce} name="arcex-preview" src={previewUrl} title="Your running app" />
          </DeviceStage>
          </>
        ) : <div className="bempty">Connecting the SSH preview…</div>
      ) : (
        <div className="bempty">
          <b>See your app while you build it</b>
          <p>When an agent starts your app, its address shows up here. You can also type one above.</p>
        </div>
      )}
      {found.some((url) => url !== project.previewUrl) && <div className="preview-links" aria-label="Suggested preview addresses">
        {found.filter((url) => url !== project.previewUrl).map((url) => (
          <button key={url} className="btn" onClick={() => go(url)}>Open {url.replace(/^https?:\/\//, "")}</button>
        ))}
      </div>}
    </div>
  );
}
