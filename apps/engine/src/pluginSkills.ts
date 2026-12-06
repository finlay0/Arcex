import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginSkillTarget } from "@arcex/contracts";

export const SKILL_PLACES: Record<PluginSkillTarget, string> = {
  agents: ".agents",
  claude: ".claude",
  gemini: ".gemini",
  opencode: ".opencode",
};

const SKILL = /^[a-z\d][a-z\d_-]{0,79}$/i;
const ITEM = /^[a-z\d._-][a-z\d ._-]{0,159}$/i;
const SYSTEM = /^(?:\.git|\.svn|\.hg|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const MAX_FILES = 200;
const MAX_BYTES = 8 * 1024 * 1024;

type Folder = { hash: string; disabled: boolean };
export type SkillVersion = { target: PluginSkillTarget; hash: string; prior?: string };

export async function statIfPresent(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

function samePath(left: string, right: string) {
  return path.relative(left, right) === "";
}

async function checkDirectory(file: string, create: boolean) {
  if (create) await mkdir(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  const state = await statIfPresent(file);
  if (!state) return false;
  if (!state.isDirectory() || !samePath(file, await realpath(file))) throw new Error("A skill folder is linked to another location.");
  return true;
}

export async function skillFolder(projectRoot: string, target: PluginSkillTarget, slug: string, create = false): Promise<string> {
  if (!Object.hasOwn(SKILL_PLACES, target) || !SKILL.test(slug) || SYSTEM.test(slug)) throw new Error("Invalid skill placement.");
  if (!samePath(projectRoot, await realpath(projectRoot))) throw new Error("The project folder has moved or changed.");
  const agent = path.join(projectRoot, SKILL_PLACES[target]);
  const skills = path.join(agent, "skills");
  if (await checkDirectory(agent, create)) await checkDirectory(skills, create);
  return path.join(skills, slug);
}

function inspectFiles(files: Map<string, Uint8Array>) {
  if (!files.has("SKILL.md") || files.has("SKILL.md.off") || files.size > MAX_FILES) throw new Error("The skill source has an invalid SKILL.md or too many files.");
  const seen = new Set<string>();
  const names = [...files.keys()].sort();
  let size = 0;
  for (const name of names) {
    const parts = name.split("/");
    if (parts.length > 12 || parts.some((part) => !ITEM.test(part) || SYSTEM.test(part) || /[. ]$/.test(part))) {
      throw new Error("The skill includes a path that cannot be installed safely.");
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error("The skill has conflicting file names.");
    seen.add(key);
    size += files.get(name)!.byteLength;
  }
  if (size > MAX_BYTES) throw new Error("The skill exceeds Arcex’s installation size limit.");
  const hash = createHash("sha256");
  for (const name of names) {
    const bytes = files.get(name)!;
    hash.update(JSON.stringify([name, bytes.byteLength])).update(bytes);
  }
  return hash.digest("hex");
}

export const skillHash = inspectFiles;

export async function readSkill(folder: string): Promise<Folder | null> {
  if (!await checkDirectory(folder, false)) return null;
  const files = new Map<string, Uint8Array>();
  let total = 0;
  let entries = 0;
  let disabled = false;
  async function visit(dir: string, prefix = "", depth = 0) {
    if (depth > 12) throw new Error("The skill folder is too deeply nested.");
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (++entries > MAX_FILES * 2) throw new Error("The skill folder is too large to check.");
      const file = path.join(dir, item.name);
      const relative = prefix + item.name;
      if (item.isDirectory()) {
        await checkDirectory(file, false);
        if (!(await readdir(file)).length) throw new Error("The installed skill contains a folder that was added locally.");
        await visit(file, relative + "/", depth + 1);
      } else {
        const info = await lstat(file);
        if (!info.isFile() || (total += info.size) > MAX_BYTES || files.size >= MAX_FILES) throw new Error("The installed skill contains an unsupported or oversized file.");
        const key = relative === "SKILL.md.off" ? "SKILL.md" : relative;
        if (files.has(key)) throw new Error("The installed skill contains conflicting entry files.");
        if (relative === "SKILL.md.off") disabled = true;
        files.set(key, await readFile(file));
      }
    }
  }
  await visit(folder);
  return { hash: inspectFiles(files), disabled };
}

function recoveryPath(folder: string, id: string) {
  return path.join(path.dirname(folder), ".arcex-plugin-" + id);
}

export async function recoverSkill(folder: string, id: string, version: SkillVersion) {
  const backup = recoveryPath(folder, id);
  if (!await statIfPresent(backup)) return;
  const saved = await readSkill(backup);
  if (!saved || (saved.hash !== version.prior && saved.hash !== version.hash)) throw new Error("A locally changed skill backup needs attention before continuing.");
  const current = await readSkill(folder);
  if (current?.hash === version.hash) await rm(backup, { recursive: true });
  else if (!current) await rename(backup, folder);
  else throw new Error("A local skill folder has replaced the managed installation.");
}

export async function placeSkill(folder: string, id: string, files: Map<string, Uint8Array>, current: Folder | null) {
  const stage = await mkdtemp(path.join(path.dirname(folder), ".arcex-skill-" + randomUUID() + "-"));
  const backup = recoveryPath(folder, id);
  try {
    for (const [name, content] of files) {
      const file = path.join(stage, name === "SKILL.md" && current?.disabled ? "SKILL.md.off" : name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, { flag: "wx" });
    }
    const before = await readSkill(folder);
    if (before?.hash !== current?.hash || before?.disabled !== current?.disabled) throw new Error("The skill folder changed during installation.");
    if (current) await rename(folder, backup);
    try {
      await rename(stage, folder);
    } catch (error) {
      if (current && !await statIfPresent(folder)) await rename(backup, folder);
      throw error;
    }
    if (current) await rm(backup, { recursive: true });
  } finally {
    if (await checkDirectory(stage, false)) await rm(stage, { recursive: true });
  }
}

export async function deleteSkill(folder: string, id: string, version: SkillVersion) {
  await recoverSkill(folder, id, version);
  const current = await readSkill(folder);
  if (!current) return;
  if (current.hash !== version.hash && current.hash !== version.prior) throw new Error("The installed skill was edited locally. Remove the folder manually to keep control of those changes.");
  const removed = recoveryPath(folder, id);
  await rename(folder, removed);
  if ((await readSkill(removed))?.hash !== current.hash) {
    await rename(removed, folder);
    throw new Error("The skill changed while it was being removed.");
  }
  await rm(removed, { recursive: true });
}
