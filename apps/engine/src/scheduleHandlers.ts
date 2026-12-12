// Schedules. With a Windows task, Windows starts the run (through this engine when it's open); without one, this
// engine runs them while it's open.
import { randomUUID, createHash } from "node:crypto";
import type { EventMessage, Project, Schedule, ScheduleEntry, Settings, Thread, ThreadState } from "@arcex/contracts";
import type { Db } from "./db.ts";
import type { Handlers } from "./handlerTypes.ts";
import { reviewRevision } from "./scheduleReview.ts";
import { errorText } from "./inputs.ts";
import { nextRun, removeTask, saveTask, taskTrigger, type Launch } from "./schedules.ts";

type ScheduleHandlers = Pick<Handlers, Extract<keyof Handlers, `schedules.${string}`>>;
type Draft = Parameters<ScheduleHandlers["schedules.save"]>[0]["schedule"];

type Deps = {
  db: Db;
  emit: (message: EventMessage) => void;
  settings: () => Settings;
  projects: Map<string, Project>;
  projectOf: (id: string | undefined) => Project;
  enabledAgent: (id: string) => boolean;
  canRun: () => boolean;
  accountId?: () => string | null;
  /** How Windows or macOS starts runs while Arcex is closed. Absent where the engine can't register one. */
  launch: Launch | undefined;
  tasks?: { saveTask: typeof saveTask; removeTask: typeof removeTask };
  /** The run's thread, if it is still working. */
  stillRunning: (threadId: string) => Thread | null;
  targetThread: (threadId: string) => Thread;
  /** Recheck the revision after asynchronous preparation, before sending the prompt. */
  startRun: (schedule: Schedule, byHand: boolean, check: () => void, bind: (thread: Thread) => void) => Promise<Thread>;
};

const MAX_SCHEDULES = 30;

/** What the schedule says: the draft's fields over the one it changes. */
function contentOf(raw: Draft, before: Schedule | undefined) {
  const name = raw.name ?? before?.name;
  const prompt = raw.prompt ?? before?.prompt;
  const when = raw.when ?? before?.when;
  if (name === undefined || prompt === undefined || when === undefined) throw new Error("name it, write its prompt and choose when it runs");
  return { name, prompt, when, on: raw.on ?? before?.on ?? true };
}

/** The model a run uses: the one picked, else the schedule's own for the same agent, else the default for the default agent. */
function modelFor(raw: Draft, before: Schedule | undefined, { provider, settings }: { provider: string; settings: Settings }) {
  if (raw.model !== undefined) return raw.model;
  if (before?.provider === provider) return before.model;
  return provider === settings.defaultProvider ? settings.defaultModel : null;
}

/** The saved schedule, with when it runs next. An hourly one counts its hours from when it was set up or last changed. */
function scheduleFrom(raw: Draft, before: Schedule | undefined, context: { project: Project; provider: string; settings: Settings }): Schedule {
  const { name, prompt, when, on } = contentOf(raw, before);
  const now = Date.now();
  const createdAt = before && JSON.stringify(before.when) === JSON.stringify(when) ? before.createdAt : now;
  return {
    followUps: raw.followUps ?? before?.followUps ?? [], ownerHash: before?.ownerHash,
    history: before?.history ?? [], lastSuccess: before?.lastSuccess,
    separate: raw.separate ?? (before ? !!before.separate : !raw.pullRequest && !raw.threadId),
    threadId: raw.threadId === undefined ? before?.threadId : raw.threadId,
    pullRequest: raw.pullRequest === undefined ? before?.pullRequest : raw.pullRequest,
    revision: randomUUID(), id: before?.id ?? randomUUID(), name, projectId: context.project.id, prompt, provider: context.provider, model: modelFor(raw, before, context),
    when, on, createdAt, nextRun: on ? nextRun(when, now, createdAt) : null, lastRun: before?.lastRun ?? null, background: "app",
  };
}

export function createScheduleRunner({ db, emit, settings, projects, projectOf, enabledAgent, canRun, accountId, launch, tasks = { saveTask, removeTask }, stillRunning, targetThread, startRun }: Deps) {
  const schedules = new Map(db.schedules().map((schedule) => [schedule.id, schedule]));
  const list = () => [...schedules.values()].toSorted((a, b) => a.createdAt - b.createdAt);
  const announce = () => {
    const all = list();
    emit({ event: "schedules", schedules: all });
    return all;
  };
  const saved = (schedule: Schedule) => {
    db.saveSchedule(schedule);
    return announce();
  };

  const owner = () => {
    const id = accountId?.();
    return id ? createHash("sha256").update(id).digest("hex") : undefined;
  };
  let closed = false;
  function checkCurrent(schedule: Schedule, entry: ScheduleEntry) {
    if (closed || schedules.get(schedule.id) !== schedule || schedule.revision !== entry.revision ||
        !canRun() || !projects.has(schedule.projectId) || (entry.steps && (!schedule.ownerHash || schedule.ownerHash !== owner()))) {
      throw new Error("This scheduled launch was cancelled because its setup changed.");
    }
    if (!schedule.pullRequest && !enabledAgent(schedule.provider)) throw new Error("Choose an enabled agent account.");
  }

  // A process exit leaves the outcome unknown. Never silently replay the turn.
  for (const schedule of schedules.values()) {
    const active = schedule.history?.filter((item) => item.state === "running") ?? [];
    for (const item of active) {
      item.state = "interrupted";
      item.steps = item.steps?.map((state) => state === "running" ? "interrupted" : state);
    }
    if (active.length) db.saveSchedule(schedule);
  }
  function override(threadId: string) {
    for (const schedule of schedules.values()) {
      const entry = schedule.history?.find((item) => item.steps && item.threadId === threadId && item.state === "running");
      if (entry) {
        entry.overridden = true;
        saved(schedule);
      }
    }
  }

  async function dispatch(schedule: Schedule, entry: ScheduleEntry, index: number) {
    const check = () => {
      checkCurrent(schedule, entry);
      if (index > 0 && entry.overridden) throw new Error("A user message superseded the next step.");
    };
    check();
    if (index > 0 && !entry.threadId) throw new Error("The original chat is unavailable.");
    const prompt = index === 0 ? schedule.prompt : schedule.followUps?.[index - 1];
    if (!prompt) throw new Error("The scheduled step is unavailable.");
    const target = entry.threadId
      ? { ...schedule, prompt, threadId: entry.threadId, copyPath: entry.copyPath, separate: false }
      : schedule;
    if (entry.steps && target.threadId) {
      const thread = targetThread(target.threadId);
      if (thread.queued.length || thread.archived || thread.pendingHandoff || thread.projectId !== schedule.projectId ||
          thread.provider !== schedule.provider || thread.model?.value !== schedule.model?.value ||
          (thread.copy?.path ?? null) !== target.copyPath || stillRunning(thread.id)) throw new Error("The chat changed or has waiting work.");
    }
    const thread = await startRun(target, entry.manual, check, (bound) => {
      check();
      entry.threadId = bound.id;
      entry.copyPath = bound.copy?.path ?? null;
      saved(schedule);
    });
    entry.threadId = thread.id;
    entry.copyPath = thread.copy?.path ?? null;
    return thread;
  }

  function finish(threadId: string, state: ThreadState, clean = true): boolean {
    if (state !== "idle" && state !== "failed" && state !== "stopped" && state !== "interrupted") return false;
    for (const schedule of schedules.values()) {
      const entry = schedule.history?.find((item) => item.threadId === threadId && item.state === "running");
      if (!entry) continue;
      entry.state = state === "idle" ? "completed" : state;
      const steps = entry.steps;
      if (steps) {
        const index = steps.indexOf("running");
        if (index < 0) return false;
        if (entry.state === "completed" && (!clean || entry.overridden)) {
          entry.state = "stopped";
          entry.detail = "The turn changed or did not finish cleanly. Check the chat.";
        }
        steps[index] = entry.state;
        if (entry.state === "completed" && index + 1 < steps.length) {
          try {
            checkCurrent(schedule, entry);
            if (targetThread(threadId).queued.length) throw new Error("A queued message takes priority.");
          } catch (error) {
            entry.state = "stopped";
            entry.detail = errorText(error).slice(0, 300);
            saved(schedule);
            return false;
          }
          const next = index + 1;
          steps[next] = "running";
          entry.state = "running";
          saved(schedule);
          starting.add(schedule.id);
          void dispatch(schedule, entry, next).catch((error: unknown) => {
            entry.state = steps[next] = "failed";
            entry.detail = errorText(error).slice(0, 300);
            const current = schedules.get(schedule.id);
            if (current) saved(current);
          }).finally(() => starting.delete(schedule.id));
          return true;
        }
      }
      if (entry.state === "completed") schedule.lastSuccess = entry;
      saved(schedule);
    }
    return false;
  }
  const starting = new Set<string>();
  async function run(trigger: string, byHand = false, fromClock = false, retryOf?: string): Promise<Thread | null> {
    const id = byHand ? trigger : trigger.split(".")[0]!;
    if (!canRun()) throw new Error("Sign in to Arcex to run this schedule.");
    const schedule = schedules.get(id);
    if (!schedule) throw new Error("that schedule is gone");
    projectOf(schedule.projectId);
    const now = Date.now();
    if (!byHand) {
      if (!schedule.on || schedule.nextRun === null) throw new Error("that schedule is paused");
      if (trigger !== taskTrigger(schedule) || fromClock !== (schedule.background !== "task")) throw new Error("that trigger is out of date");
      // Windows truncates the hourly anchor to whole minutes.
      const tolerance = !fromClock && schedule.when.kind === "hourly" ? 59_999 : 0;
      if (schedule.nextRun > now + tolerance) throw new Error("that run isn't due");
      // Claim before asynchronous work. A crash must not replay side effects.
      schedule.nextRun = nextRun(schedule.when, Math.max(now, schedule.nextRun), schedule.createdAt);
      db.saveSchedule(schedule);
    }
    if (starting.has(id)) throw new Error("its last run is still starting");
    const lastThread = schedule.lastRun?.threadId;
    const previous = lastThread ? stillRunning(lastThread) : null;
    const entry: ScheduleEntry = { id: randomUUID(), at: now, revision: schedule.revision, threadId: null, state: "running", manual: byHand, retryOf };
    const prior = schedule.history ?? [];
    // Keep an active entry even after 25 skipped occurrences, without reordering history.
    const history = [entry, ...prior];
    if (history.length > 25) history.splice(history.findLastIndex((item) => item.state !== "running"), 1);
    schedule.history = history;
    if (previous) {
      entry.state = "skipped";
      entry.detail = "the last run was still going";
      entry.threadId = previous.id;
      schedule.lastRun = { at: now, threadId: previous.id, skipped: entry.detail };
      saved(schedule);
      if (byHand) throw new Error("its last run is still going");
      return previous;
    }
    starting.add(id);
    const check = () => checkCurrent(schedule, entry);
    const retry = prior.find((item) => item.id === retryOf);
    let index = 0;
    if (schedule.followUps?.length) {
      entry.steps = retry?.steps?.slice() ?? Array.from({ length: schedule.followUps.length + 1 }, () => "pending" as const);
      index = entry.steps.findIndex((step) => step !== "completed");
      entry.steps[index] = "running";
      entry.threadId = retry?.threadId ?? null;
      entry.copyPath = retry?.copyPath;
    }
    try {
      saved(schedule);
      check();
      if (schedule.pullRequest) {
        const result = await reviewRevision(projectOf(schedule.projectId).cwd, schedule.pullRequest, byHand ? undefined : schedule.lastSuccess?.review);
        check();
        if (typeof result === "string") {
          entry.state = "skipped";
          entry.detail = result;
        } else {
          entry.state = "completed";
          entry.review = result;
          schedule.lastSuccess = entry;
        }
        return null;
      }
      return await dispatch(schedule, entry, index);
    } catch (error) {
      entry.state = "failed";
      if (entry.steps) entry.steps[index] = "failed";
      entry.detail = errorText(error).slice(0, 300);
      throw error;
    } finally {
      starting.delete(id);
      const current = schedules.get(id);
      if (current) {
        current.lastRun = { at: now, threadId: entry.threadId };
        saved(current);
      }
    }
  }

  // Invalidate the old trigger on disk before contacting the OS. Serialize replacements
  // so a slow registration cannot overwrite a newer task or recreate a removed one.
  const pending = new Map<string, Promise<void>>();
  function persist(schedule: Schedule) {
    const { id } = schedule;
    schedules.set(id, schedule);
    saved(schedule);
    if (!launch) return Promise.resolve();
    const job = (pending.get(id) ?? Promise.resolve()).then(async () => {
      if (schedules.get(id) !== schedule) return;
      try {
        if (schedule.on) {
          await tasks.saveTask(schedule, launch);
          schedule.background = "task";
        } else await tasks.removeTask(id);
      } catch (error) {
        schedule.background = "failed";
        schedule.problem = schedule.on
          ? `Runs only while Arcex is open. Background registration failed (${errorText(error)}).`
          : `Paused. Couldn't remove the background task (${errorText(error)}).`;
      }
      if (schedules.get(id) === schedule) saved(schedule);
    }).finally(() => { if (pending.get(id) === job) pending.delete(id); });
    pending.set(id, job);
    return job;
  }

  function paused(schedule: Schedule): Schedule {
    const { problem: _problem, ...rest } = schedule;
    return { ...rest, revision: randomUUID(), on: false, nextRun: null, background: "app" };
  }
  function pauseProject(projectId: string) {
    for (const schedule of schedules.values()) {
      if (schedule.projectId === projectId) void persist(paused(schedule));
    }
  }

  // Schedules without a system task are due by this clock.
  const clock = setInterval(() => {
    const now = Date.now();
    for (const schedule of schedules.values()) {
      const due = schedule.on && schedule.background !== "task" && schedule.nextRun !== null && schedule.nextRun <= now;
      if (due && projects.has(schedule.projectId)) void run(taskTrigger(schedule), false, true).catch(() => {});
    }
  }, 30_000);
  clock.unref();

  const handlers: ScheduleHandlers = {
    "schedules.list": () => list(),
    async "schedules.save"({ schedule: raw }) {
      const before = raw.id === undefined ? undefined : schedules.get(raw.id);
      if (raw.id !== undefined && !before) throw new Error("that schedule is gone");
      if (!before && schedules.size >= MAX_SCHEDULES) throw new Error(`that is the most schedules Arcex keeps (${MAX_SCHEDULES})`);
      if (before && raw.on === false && Object.keys(raw).every((key) => key === "id" || key === "on")) {
        await persist(paused(before));
        return list();
      }
      const project = projectOf(raw.projectId ?? before?.projectId);
      const provider = raw.provider ?? before?.provider ?? settings().defaultProvider;
      const schedule = scheduleFrom(raw, before, { project, provider, settings: settings() });
      if (before?.ownerHash && before.ownerHash !== owner()) throw new Error("This sequence needs its original Arcex account.");
      if (schedule.followUps?.length) {
        if (schedule.pullRequest || [schedule.prompt, ...schedule.followUps].some((text) => /^\/goal(?:\s|$)/i.test(text))) {
          throw new Error("Use single-turn prompts for a sequence. Goals and PR checks run separately.");
        }
        const currentOwner = owner();
        if (!currentOwner) throw new Error("This sequence needs its original Arcex account.");
        schedule.ownerHash = currentOwner;
      } else schedule.ownerHash = undefined;
      if (!schedule.pullRequest && !enabledAgent(provider)) throw new Error("unknown or disabled agent");
      if (schedule.pullRequest && (schedule.threadId || schedule.separate)) throw new Error("Local reviews don't use a chat or a separate copy.");
      if ((schedule.pullRequest ?? null) !== (before?.pullRequest ?? null) || schedule.projectId !== before?.projectId) schedule.lastSuccess = undefined;
      if (schedule.threadId) {
        const thread = targetThread(schedule.threadId);
        if (schedule.separate || thread.projectId !== project.id || thread.archived || thread.pendingHandoff || thread.provider !== schedule.provider || thread.model?.value !== schedule.model?.value) {
          throw new Error("Choose an active chat with this project, account and model.");
        }
        schedule.copyPath = thread.copy?.path ?? null;
      }
      await persist(schedule);
      return list();
    },
    async "schedules.remove"(params) {
      const schedule = schedules.get(params.id);
      if (schedule) {
        const off = paused(schedule);
        await persist(off);
        if (schedules.get(schedule.id) !== off) throw new Error("that schedule changed");
        if (off.problem) throw new Error(off.problem);
        schedules.delete(schedule.id);
        db.removeSchedule(schedule.id);
      }
      return announce();
    },
    "schedules.retry": ({ id, entryId }) => {
      const schedule = schedules.get(id);
      const entry = schedule?.history?.find((item) => item.id === entryId);
      if (!schedule || !entry || entry.revision !== schedule.revision || !["failed", "stopped", "interrupted"].includes(entry.state)
        || schedule.history?.some((item) => item.retryOf === entryId)) {
        throw new Error("The schedule changed or this attempt has already been retried.");
      }
      if (entry.steps && (!schedule.ownerHash || schedule.ownerHash !== owner())) throw new Error("This sequence needs its original Arcex account.");
      if (entry.steps && entry.threadId && (targetThread(entry.threadId).queued.length || stillRunning(entry.threadId))) {
        throw new Error("Finish waiting work before retrying this step.");
      }
      return run(id, true, false, entryId);
    },
    "schedules.runNow": ({ id, confirmedRevision }) => {
      const schedule = schedules.get(id);
      if (schedule?.followUps?.length && !schedule.on && (!confirmedRevision || confirmedRevision !== schedule.revision)) {
        throw new Error("Confirm the paused sequence before starting it.");
      }
      return run(id, true);
    },
  };
  return { handlers, run, pauseProject, finish, override, busy: () => starting.size > 0, stop: () => { closed = true; clearInterval(clock); } };
}
