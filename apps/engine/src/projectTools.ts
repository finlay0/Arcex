// What a project works with besides its files: versions and GitHub, skills and hooks, saved commands, the terminal and memory.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { branchInfo, checkoutPullRequest, createPullRequest, createRepository, githubSetup, listIssues, listPullRequests, publishState, pullRequestDiff, push, readIssue, readPullRequest } from "./github.ts";
import * as git from "./git.ts";
import type { SavedFile } from "./git.ts";
import type { Handlers } from "./handlerTypes.ts";
import { ok } from "./inputs.ts";
import { claudeNotes, personalMemory, savePersonalMemory } from "./memory.ts";
import type { ProjectDeps } from "./projectDeps.ts";
import { listHooks, listSkills, toggleHook, toggleSkill } from "./skills.ts";

type ToolHandlers = Pick<Handlers, Extract<keyof Handlers, `terminal.${string}` | `process.${string}` | `memory.${string}`
  | "project.scripts" | "project.saveCommand" | "project.removeCommand" | "project.publishState" | "project.branch" | "project.push"
  | "project.createPr" | "project.pullRequests" | "project.pullRequest" | "project.pullRequestDiff" | "project.issues" | "project.issue"
  | "project.githubSetup" | "project.createRepository" | "project.checkoutPr" | "project.skills" | "project.toggleHook" | "project.toggleSkill"
  | "project.changes" | "project.branchChanges" | "project.branchDiff" | "project.reviewVersion" | "project.saveVersion" | "project.versions" | "project.restoreVersion"
  | "project.diff">>;

const more = (count: number, shown: number) => (count > shown ? ` and ${count - shown} more` : "");
const VERB: Record<SavedFile["how"], string> = { added: "Add", removed: "Remove", changed: "Update" };

/** A version's first line when the user gave none: the thread that did the work, or the files it changed. */
function subjectFor(threads: { title: string }[], files: SavedFile[]) {
  const names = files.map((file) => path.basename(file.path));
  const [thread] = threads;
  const [file] = files;
  if (threads.length === 1 && thread) return thread.title;
  if (files.length === 1 && file) return `${VERB[file.how]} ${names[0] ?? ""}`;
  return `Update ${names.slice(0, 3).join(", ")}${more(names.length, 3)}`;
}

/** G9: the body lists each thread's latest wrap-up recap, which its agent already wrote from the turn, and the files. */
function bodyFor(recaps: { title: string; recap: string }[], files: SavedFile[]) {
  const lines = (how: SavedFile["how"], label: string) => {
    const list = files.filter((file) => file.how === how).map((file) => file.path);
    return list.length > 0 ? [`${label}: ${list.slice(0, 25).join(", ")}${more(list.length, 25)}`] : [];
  };
  const told = recaps.map((entry) => (recaps.length > 1 ? `${entry.title}: ${entry.recap}` : entry.recap));
  return [...told, "", ...lines("added", "Added"), ...lines("changed", "Changed"), ...lines("removed", "Removed")].join("\n");
}

export function projectToolHandlers({ about, db, settings, threads, projectOf, idleProject, withFileOperation, processes, terminals, snapshotsDir }: ProjectDeps): ToolHandlers {
  const cwdOf = (projectId: string) => projectOf(projectId).cwd;
  return {
    "terminal.open"(params) {
      if (!settings().terminal) throw new Error("turn on the terminal in Settings first");
      const project = projectOf(params.projectId);
      return terminals.start(project.id, project.cwd, params.cols, params.rows);
    },
    "terminal.write": (params) => ok(terminals.write(params.id, params.data)),
    "terminal.resize": (params) => ok(terminals.resize(params.id, params.cols, params.rows)),
    "terminal.close": (params) => ok(terminals.close(params.id)),

    async "project.scripts"(params) {
      const project = projectOf(params.projectId);
      return { ...(await processes.scripts(project.cwd)), commands: db.projectCommands(project.id) };
    },
    "project.saveCommand"({ projectId, commandId, name, command }) {
      const project = projectOf(projectId);
      if (/[\0\r\n]/.test(name + command)) throw new Error("Enter a name and a shell command on one line.");
      const saved = { id: commandId ?? randomUUID(), name, command };
      if (commandId !== undefined) db.updateProjectCommand(project.id, saved);
      else if (db.projectCommands(project.id).length >= 60) throw new Error("Remove a saved command before adding another.");
      else db.insertProjectCommand(project.id, saved);
      return saved;
    },
    "project.removeCommand"({ projectId, commandId }) {
      const project = projectOf(projectId);
      if (processes.list(project.id).some((run) => run.commandId === commandId && run.state === "running")) throw new Error("Stop this command before removing it.");
      db.removeProjectCommand(project.id, commandId);
      return { ok: true as const };
    },
    "process.run"(params) {
      const project = projectOf(params.projectId);
      return processes.run(project.id, project.cwd, params.script);
    },
    "process.runCommand"(params) {
      const project = projectOf(params.projectId);
      const command = db.projectCommands(project.id).find((entry) => entry.id === params.commandId);
      if (!command) throw new Error("That command has gone.");
      return processes.runCommand(project.id, project.cwd, command);
    },
    "process.stop": (params) => ok(processes.stop(params.processId)),
    "process.list": () => processes.list(),
    "process.output": (params) => ({ text: processes.output(params.processId) }),

    "memory.personal": () => personalMemory(),
    "memory.savePersonal": async (params) => ok(await savePersonalMemory(params.agent, params.text)),
    "memory.notes": (params) => claudeNotes(cwdOf(params.projectId)),

    async "project.skills"(params) {
      const cwd = cwdOf(params.projectId);
      const [skills, hooks] = await Promise.all([listSkills(cwd), listHooks(cwd, about.dataDir)]);
      return { skills, hooks };
    },
    "project.toggleHook": async (params) => ({ hooks: await toggleHook(cwdOf(params.projectId), about.dataDir, params.id, params.enabled) }),
    "project.toggleSkill": async (params) => ({ skills: await toggleSkill(cwdOf(params.projectId), params.path, params.enabled) }),

    "project.publishState": (params) => publishState(cwdOf(params.projectId)),
    "project.branch": (params) => branchInfo(cwdOf(params.projectId)),
    // Pushing, opening a pull request and switching branches wait until no agent is working in the project.
    "project.push": async (params) => push(idleProject(params.projectId).cwd),
    "project.createPr": async (params) => createPullRequest(idleProject(params.projectId).cwd),
    "project.createRepository": async (params) => createRepository(idleProject(params.projectId).cwd, params.name, params.visibility),
    "project.checkoutPr": async (params) => checkoutPullRequest(idleProject(params.projectId).cwd, params.number),
    "project.pullRequests": (params) => listPullRequests(cwdOf(params.projectId)),
    "project.pullRequest": (params) => readPullRequest(cwdOf(params.projectId), params.number),
    "project.pullRequestDiff": (params) => pullRequestDiff(cwdOf(params.projectId), params.number),
    "project.issues": (params) => listIssues(cwdOf(params.projectId)),
    "project.issue": (params) => readIssue(cwdOf(params.projectId), params.number),
    "project.githubSetup": (params) => githubSetup(cwdOf(params.projectId)),

    "project.changes": (params) => git.changes(cwdOf(params.projectId)),
    "project.diff": async (params) => ({ text: await git.diff(cwdOf(params.projectId), params.path) }),
    async "project.branchChanges"(params) {
      const cwd = cwdOf(params.projectId);
      const { base } = await branchInfo(cwd);
      return base ? git.branchChanges(cwd, base) : [];
    },
    async "project.branchDiff"(params) {
      const cwd = cwdOf(params.projectId);
      const { base } = await branchInfo(cwd);
      if (!base) throw new Error("this branch has nothing to compare with");
      return { text: await git.branchDiff(cwd, base, params.path) };
    },
    async "project.reviewVersion"({ projectId, turn }) {
      const project = idleProject(projectId);
      const thread = turn && threads.get(turn.threadId);
      const result = thread && thread.projectId === project.id && !thread.worktree
        ? db.items(thread.id).find(item => item.id === turn?.itemId) : undefined;
      const snapshots = result?.kind === "result" && !result.snapshots?.copyPath ? result.snapshots : undefined;
      return git.reviewVersion(project.cwd, snapshots);
    },
    async "project.saveVersion"(params) {
      // A turn still writing could leave half its work in the version.
      const project = idleProject(params.projectId);
      const given = params.message.replace(/\s+/g, " ");
      if (!params.selection) throw new Error("Review the changes before saving.");
      let subject = given;
      return withFileOperation([project.cwd], () => git.saveVersion(project.cwd, () => subject, (files) => {
        if (!subject || /^Save \d+ changed files?$/.test(subject)) subject = subjectFor([], files);
        return bodyFor([], files);
      }, params.selection));
    },
    "project.versions": (params) => git.versions(cwdOf(params.projectId)),
    async "project.restoreVersion"(params) {
      const project = projectOf(params.projectId);
      return withFileOperation([project.cwd], () => git.restoreVersion(project.cwd, params.id, path.join(snapshotsDir, `${project.id}.restore.index`)));
    },
  };
}
