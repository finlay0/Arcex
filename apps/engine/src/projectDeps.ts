import { realpath } from "node:fs/promises";
import path from "node:path";
import type { About, EventMessage, Project, Settings } from "@arcex/contracts";
import type { Db, ThreadRow } from "./db.ts";
import type { createProcesses } from "./processes.ts";
import type { createTerminals } from "./terminals.ts";

/** What the project handlers share with the engine. */
export type ProjectDeps = {
  about: About;
  db: Db;
  emit: (message: EventMessage) => void;
  settings: () => Settings;
  projects: Map<string, Project>;
  threads: Map<string, ThreadRow>;
  projectOf: (id: string) => Project;
  /** The project, once no agent in it is working. */
  idleProject: (id: string) => Project;
  /** Runs one change to files at a time per folder, and only while no agent works there (unless allowed). */
  withFileOperation: <T>(folders: string[], perform: () => Promise<T>, allowBusy?: boolean) => Promise<T>;
  processes: ReturnType<typeof createProcesses>;
  terminals: ReturnType<typeof createTerminals>;
  /** Arcex's own Git indexes, for snapshots and restores. */
  snapshotsDir: string;
};

/** A file inside the project, also through links. */
export async function projectFile(project: Project, file: string) {
  const root = await realpath(project.cwd);
  const found = await realpath(path.resolve(project.cwd, file)).catch(() => null);
  if (found === null || (found !== root && !found.startsWith(root + path.sep))) throw new Error("that file is outside the project or gone");
  return { root, file: found };
}
