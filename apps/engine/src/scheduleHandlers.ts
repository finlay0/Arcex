// Schedules. With a Windows task, Windows starts the run (through this engine when it's open); without one, this
// engine runs them while it's open.
import { randomUUID } from "node:crypto";
import type { EventMessage, Project, Schedule, Settings, Thread } from "@arcex/contracts";
import type { Db } from "./db.ts";
import type { Handlers } from "./handlerTypes.ts";
import { errorText } from "./inputs.ts";
import { nextRun, removeTask, saveTask, type Launch } from "./schedules.ts";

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
  /** How Windows or macOS starts runs while Arcex is closed. Absent where the engine can't register one. */
  launch: Launch | undefined;
  /** The run's thread, if it is still working. */
  stillRunning: (threadId: string) => Thread | null;
  /** Starts the prompt as a new thread named for the schedule, and says how it started. */
  startRun: (schedule: Schedule, byHand: boolean) => Promise<Thread>;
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
    id: before?.id ?? randomUUID(), name, projectId: context.project.id, prompt, provider: context.provider, model: modelFor(raw, before, context),
    when, on, createdAt, nextRun: on ? nextRun(when, now, createdAt) : null, lastRun: before?.lastRun ?? null, background: "app",
  };
}

export function createScheduleRunner({ db, emit, settings, projects, projectOf, enabledAgent, canRun, launch, stillRunning, startRun }: Deps) {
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

  /** Starts a schedule's prompt as a new thread. Skipped while its last run is still going. */
  async function run(id: string, byHand = false): Promise<Thread> {
    if (!canRun()) throw new Error("Sign in to Arcex to run this schedule.");
    const schedule = schedules.get(id);
    if (!schedule) throw new Error("that schedule is gone");
    projectOf(schedule.projectId);
    const now = Date.now();
    schedule.nextRun = schedule.on ? nextRun(schedule.when, now, schedule.createdAt) : null;
    const lastThread = schedule.lastRun?.threadId;
    const previous = lastThread ? stillRunning(lastThread) : null;
    if (previous) {
      schedule.lastRun = { at: now, threadId: previous.id, skipped: "the last run was still going" };
      saved(schedule);
      if (byHand) throw new Error("its last run is still going");
      return previous;
    }
    const thread = await startRun(schedule, byHand);
    schedule.lastRun = { at: now, threadId: thread.id };
    saved(schedule);
    return thread;
  }

  /** Background registration: a task the system starts, or this engine's own clock when that fails. */
  async function register(schedule: Schedule) {
    if (!launch) return;
    try {
      await saveTask(schedule, launch);
      schedule.background = "task";
    } catch (error) {
      schedule.background = "failed";
      schedule.problem = `${process.platform === "darwin" ? "macOS" : "Windows"} couldn't set it to run while Arcex is closed (${errorText(error)}). It runs while Arcex is open.`;
    }
  }

  // Schedules without a system task are due by this clock.
  const clock = setInterval(() => {
    const now = Date.now();
    for (const schedule of schedules.values()) {
      const due = schedule.on && schedule.background !== "task" && schedule.nextRun !== null && schedule.nextRun <= now;
      if (due && projects.has(schedule.projectId)) void run(schedule.id).catch(() => {});
    }
  }, 30_000);
  clock.unref();

  const handlers: ScheduleHandlers = {
    "schedules.list": () => list(),
    async "schedules.save"({ schedule: raw }) {
      const before = raw.id === undefined ? undefined : schedules.get(raw.id);
      if (!before && schedules.size >= MAX_SCHEDULES) throw new Error(`that is the most schedules Arcex keeps (${MAX_SCHEDULES})`);
      const project = projectOf(raw.projectId ?? before?.projectId);
      const provider = raw.provider ?? before?.provider ?? settings().defaultProvider;
      if (!enabledAgent(provider) && before?.provider !== provider) throw new Error("unknown or disabled agent");
      const schedule = scheduleFrom(raw, before, { project, provider, settings: settings() });
      await register(schedule);
      schedules.set(schedule.id, schedule);
      return saved(schedule);
    },
    async "schedules.remove"(params) {
      const schedule = schedules.get(params.id);
      if (schedule) {
        if (launch) await removeTask(schedule.id);
        schedules.delete(schedule.id);
        db.removeSchedule(schedule.id);
      }
      return announce();
    },
    "schedules.runNow": (params) => run(params.id, true),
  };
  return { handlers, run, stop: () => { clearInterval(clock); } };
}
