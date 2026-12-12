import { officePreview, textPage } from "./documentPreview.ts";
// A project's folder as the app shows it: creating projects, browsing and editing their files, instructions and preview.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Project } from "@arcex/contracts";
import { searchContents } from "./contentSearch.ts";
import { listEditors, openIn } from "./editors.ts";
import * as git from "./git.ts";
import type { Handlers } from "./handlerTypes.ts";
import { nameFrom, ok } from "./inputs.ts";
import { searchFiles } from "./mentions.ts";
import { MAX_PREVIEW, previewKind, previewLink, zipEntries } from "./previews.ts";
import { projectFile, type ProjectDeps } from "./projectDeps.ts";

type FileHandlers = Pick<
  Handlers,
  | "project.create" | "project.probePreview" | "project.setPreview" | "project.update" | "project.files" | "project.instructions"
  | "project.saveInstructions" | "project.editors" | "project.openIn" | "project.readFile" | "project.textPage" | "project.writeFile" | "project.grep"
  | "project.search" | "project.previewSuggestions"
>;

export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;
const MAX_INSTRUCTIONS = 200_000;
const MAX_TEXT_FILE = 1024 * 1024;
/** Folders nobody browses by hand, and that can hold tens of thousands of entries. */
const UNBROWSED = new Set([".git", "node_modules", ".next", "dist", ".turbo", ".cache"]);
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/[^\s`"')\]]*)?/g;
const sha1 = (bytes: Buffer) => createHash("sha1").update(bytes).digest("hex");

/** A new project's folder: the one chosen, or a fresh one in the projects folder named for the goal. */
async function projectFolder(params: { cwd: string } | { goal: string }, projectsDir: string) {
  if ("cwd" in params) {
    const cwd = path.resolve(params.cwd);
    if (!path.isAbsolute(params.cwd) || statSync(cwd, { throwIfNoEntry: false })?.isDirectory() !== true) throw new Error("that folder doesn't exist");
    return { cwd, name: (path.basename(cwd) || cwd).slice(0, 60) };
  }
  const name = nameFrom(params.goal);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
  let cwd = path.join(projectsDir, slug);
  for (let n = 2; existsSync(cwd); n++) cwd = path.join(projectsDir, `${slug}-${n}`);
  mkdirSync(cwd, { recursive: true });
  await git.initRepo(cwd).catch(() => {});
  return { cwd, name };
}

/** Text files come back whole, with a hash to save against; previewable ones as a link; others say what they are. */
async function readProjectFile(root: string, file: string) {
  const stats = statSync(file);
  if (!stats.isFile()) throw new Error("that isn't a file");
  const relative = path.relative(root, file).split(path.sep).join("/");
  if (/\.(?:docx|xlsx|pptx)$/i.test(file)) {
    return { path: relative, size: stats.size, binary: true, preview: await officePreview(file, stats.size) };
  }
  const preview = previewKind(file);
  if (preview && stats.size <= MAX_PREVIEW) {
    if (preview.kind === "zip") return { path: relative, size: stats.size, binary: true, preview: { kind: "zip" as const, ...(await zipEntries(file, stats.size)) } };
    return { path: relative, size: stats.size, binary: true, preview: { kind: preview.kind, url: previewLink(file, preview.mime) } };
  }
  if (stats.size > MAX_TEXT_FILE) return { path: relative, size: stats.size, tooLarge: true };
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.subarray(0, 8000).includes(0)) return { path: relative, size: stats.size, binary: true };
    return { path: relative, size: stats.size, text: bytes.toString("utf8"), hash: sha1(bytes) };
  } finally {
    await handle.close();
  }
}

/** Written beside the file and moved over it, so a failure never leaves half a file. */
async function replaceFile(file: string, text: string) {
  const temp = `${file}.arcex-${randomUUID().slice(0, 8)}`;
  const bytes = Buffer.from(text, "utf8");
  await writeFile(temp, bytes);
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return { hash: sha1(bytes) };
}

/** Adds the local addresses in one message, newest first. True once four are found. */
function addLocalUrls(urls: Set<string>, text: string) {
  for (const match of [...text.matchAll(LOCAL_URL)].toReversed()) {
    urls.add(match[0].replace(/[.,]+$/, "").slice(0, 1000));
    if (urls.size === 4) return true;
  }
  return false;
}

export function projectFileHandlers({ about, db, emit, projects, threads, projectOf, withFileOperation }: ProjectDeps): FileHandlers {
  const saved = (project: Project) => {
    db.saveProject(project);
    emit({ event: "project", project });
    return project;
  };
  return {
    async "project.create"(params) {
      const { cwd, name } = await projectFolder(params, about.projectsDir);
      const project: Project = { id: randomUUID(), name, goal: params.goal, cwd, previewUrl: null, createdAt: Date.now() };
      db.insertProject(project);
      projects.set(project.id, project);
      emit({ event: "project", project });
      return project;
    },
    async "project.probePreview"(params) {
      const { previewUrl } = projectOf(params.projectId);
      if (previewUrl === null) return { reachable: false };
      // Any answer, even an error page, means a server is there; only no answer at all counts as unreachable.
      try {
        const response = await fetch(previewUrl, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(4000) });
        void response.body?.cancel();
        return { reachable: true };
      } catch {
        return { reachable: false };
      }
    },
    "project.setPreview"(params) {
      const project = projectOf(params.projectId);
      project.previewUrl = params.url === null ? null : new URL(params.url).href;
      return saved(project);
    },
    "project.update"(params) {
      const project = projectOf(params.projectId);
      project.name = params.name ?? project.name;
      project.goal = params.goal ?? project.goal;
      return saved(project);
    },
    "project.files"(params) {
      const project = projectOf(params.projectId);
      const dir = path.resolve(project.cwd, params.dir);
      // Stay inside the project folder.
      if (dir !== project.cwd && !dir.startsWith(project.cwd + path.sep)) throw new Error("that folder is outside the project");
      const entries = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => !UNBROWSED.has(entry.name) && (entry.isDirectory() || entry.isFile()))
        .map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? ("folder" as const) : ("file" as const) }));
      const folders = entries.filter((entry) => entry.kind === "folder").toSorted((a, b) => a.name.localeCompare(b.name));
      const files = entries.filter((entry) => entry.kind === "file").toSorted((a, b) => a.name.localeCompare(b.name));
      return [...folders, ...files].slice(0, 300);
    },
    async "project.instructions"(params) {
      const project = projectOf(params.projectId);
      return Promise.all(INSTRUCTION_FILES.map(async (name) => ({
        name,
        text: await readFile(path.join(project.cwd, name), "utf8").then((text) => text.slice(0, MAX_INSTRUCTIONS)).catch(() => null),
      })));
    },
    async "project.saveInstructions"({ projectId, name, text: raw }) {
      const project = projectOf(projectId);
      const text = raw.replace(/\r\n/g, "\n");
      await writeFile(path.join(project.cwd, name), text.endsWith("\n") || !text ? text : `${text}\n`, "utf8");
      // Claude reads CLAUDE.md, not AGENTS.md. A one-line import makes it follow the same rules.
      if (name !== "AGENTS.md" || existsSync(path.join(project.cwd, "CLAUDE.md"))) return { created: [] };
      const made = await writeFile(path.join(project.cwd, "CLAUDE.md"), "@AGENTS.md\n", { encoding: "utf8", flag: "wx" }).then(() => true, () => false);
      return { created: made ? ["CLAUDE.md"] : [] };
    },
    "project.editors": () => listEditors(),
    async "project.openIn"(params) {
      const project = projectOf(params.projectId);
      const target = params.path === undefined ? project.cwd : (await projectFile(project, params.path)).file;
      return ok(await openIn(params.editor, target, target !== project.cwd && statSync(target).isFile()));
    },
    async "project.textPage"(params) {
      const { file } = await projectFile(projectOf(params.projectId), params.path);
      return textPage(file, params.offset, params.query);
    },
    async "project.readFile"(params) {
      const { root, file } = await projectFile(projectOf(params.projectId), params.path);
      return readProjectFile(root, file);
    },
    async "project.writeFile"(params) {
      const project = projectOf(params.projectId);
      return withFileOperation([project.cwd], async () => {
        const { file } = await projectFile(project, params.path);
        if (params.expect !== undefined) {
          const now = await readFile(file).catch(() => null);
          if (now === null || sha1(now) !== params.expect) return { changed: true as const };
        }
        return replaceFile(file, params.text);
      }, true);
    },
    "project.grep": async (params) => searchContents(projectOf(params.projectId).cwd, params.query, params.matchCase),
    "project.search": (params) => searchFiles(projectOf(params.projectId).cwd, params.query),
    "project.previewSuggestions"(params) {
      const project = projectOf(params.projectId);
      const recent = [...threads.values()]
        .filter((thread) => thread.projectId === project.id && !thread.archived)
        .toSorted((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 8);
      const urls = new Set<string>();
      for (const thread of recent) {
        if (db.previewTexts(thread.id).some((text) => addLocalUrls(urls, text))) break;
      }
      return [...urls];
    },
  };
}
