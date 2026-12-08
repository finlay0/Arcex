import { existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HookEntry, SkillEntry } from "@arcex/contracts";
import { listOf } from "./inputs.ts";
import { isRecord } from "./steps.ts";

/** Where each agent looks for skills: folders holding one folder per skill, each with a SKILL.md. */
const PLACES: { agent: string; dir: string; scope: "project" | "personal" }[] = [
  { agent: "Claude", dir: ".claude/skills", scope: "project" },
  { agent: "Codex", dir: ".agents/skills", scope: "project" },
  { agent: "Gemini", dir: ".gemini/skills", scope: "project" },
  { agent: "OpenCode", dir: ".opencode/skills", scope: "project" },
  { agent: "OpenCode", dir: ".opencode/skill", scope: "project" },
  { agent: "Claude", dir: ".claude/skills", scope: "personal" },
  { agent: "Codex", dir: ".agents/skills", scope: "personal" },
  { agent: "Codex", dir: ".codex/skills", scope: "personal" },
  { agent: "Gemini", dir: ".gemini/skills", scope: "personal" },
  { agent: "OpenCode", dir: ".config/opencode/skills", scope: "personal" },
  { agent: "OpenCode", dir: ".config/opencode/skill", scope: "personal" },
];

/** A turned-off skill keeps its folder; only its SKILL.md is renamed, so agents skip it and turning it on restores it. */
const ON = "SKILL.md";
const OFF = "SKILL.md.off";
const MAX_SKILLS = 200;

/** The `name` and `description` from a SKILL.md's front matter. */
export function frontMatter(text: string): { name?: string; description?: string } {
  const body = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (body === undefined) return {};
  const lines = body.split(/\r?\n/);
  const field = (key: string) => {
    const at = lines.findIndex((line) => line.startsWith(`${key}:`));
    const found = lines[at];
    if (found === undefined) return undefined;
    let value = found.slice(key.length + 1).trim();
    // A YAML block (">" or "|") continues on the indented lines below.
    if (/^[>|][+-]?$/.test(value)) {
      const rest: string[] = [];
      for (const line of lines.slice(at + 1)) {
        if (line.trim() && !/^\s/.test(line)) break;
        rest.push(line.trim());
      }
      value = rest.join(" ").replace(/\s+/g, " ").trim();
    } else {
      // One line: a quoted value, or a plain one that may end in a # comment.
      const quoted = /^(["'])(.*)\1\s*(?:#.*)?$/.exec(value);
      value = quoted?.[2] ?? value.replace(/\s+#.*$/, "");
    }
    return value ? value.slice(0, 400) : undefined;
  };
  return { name: field("name"), description: field("description") };
}

export async function listSkills(cwd: string): Promise<SkillEntry[]> {
  const home = os.homedir();
  const found: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const place of PLACES) {
    const root = path.join(place.scope === "project" ? cwd : home, place.dir);
    if (!existsSync(root) || seen.has(root.toLowerCase())) continue;
    seen.add(root.toLowerCase());
    let names: string[] = [];
    try {
      names = readdirSync(root).filter((name) => !name.startsWith("."));
    } catch {
      continue;
    }
    for (const folder of names) {
      if (found.length >= MAX_SKILLS) return found;
      const dir = path.join(root, folder);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const enabled = existsSync(path.join(dir, ON));
      if (!enabled && !existsSync(path.join(dir, OFF))) continue;
      const text = await readFile(path.join(dir, enabled ? ON : OFF), "utf8").catch(() => "");
      const meta = frontMatter(text.slice(0, 8000));
      found.push({
        path: dir,
        relative: place.scope === "project" ? path.relative(cwd, path.join(dir, enabled ? ON : OFF)).replaceAll("\\", "/") : null,
        name: meta.name || folder,
        description: meta.description ?? "",
        agent: place.agent,
        scope: place.scope,
        enabled,
      });
    }
  }
  return found;
}

/** Turns a listed skill on or off. Only folders `listSkills` reports can change. */
export async function toggleSkill(cwd: string, dir: string, enabled: boolean): Promise<SkillEntry[]> {
  const skills = await listSkills(cwd);
  const skill = skills.find((entry) => entry.path === dir);
  if (!skill) throw new Error("that skill is no longer there");
  if (skill.enabled !== enabled) {
    const [from, to] = enabled ? [OFF, ON] : [ON, OFF];
    if (existsSync(path.join(dir, to))) throw new Error(`${to} already exists in that skill's folder`);
    await rename(path.join(dir, from), path.join(dir, to));
  }
  return listSkills(cwd);
}

/** A hook as its settings file has it. */
type Hook = Record<string, unknown>;
/** A hook the user turned off: where it lived and the hook itself, ready to go back. */
type Parked = { id: string; file: string; event: string; matcher: string; hook: Hook };

const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);
const matcherOf = (group: Record<string, unknown>) => textOf(group.matcher) ?? "";
const isParked = (entry: unknown): entry is Parked =>
  isRecord(entry) && typeof entry.id === "string" && typeof entry.file === "string" && typeof entry.event === "string" && typeof entry.matcher === "string" && isRecord(entry.hook);

function hookFiles(cwd: string): { file: string; scope: "project" | "personal" }[] {
  return [
    { file: path.join(cwd, ".claude", "settings.json"), scope: "project" },
    { file: path.join(cwd, ".claude", "settings.local.json"), scope: "project" },
    { file: path.join(os.homedir(), ".claude", "settings.json"), scope: "personal" },
  ];
}

const hookId = (file: string, event: string, matcher: string, hook: Hook) =>
  createHash("sha256").update(JSON.stringify([path.resolve(file).toLowerCase(), event, matcher, hook])).digest("hex").slice(0, 16);

async function readSettings(file: string): Promise<Record<string, unknown> | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const parkedFile = (dataDir: string) => path.join(dataDir, "hooks-off.json");
async function readParked(dataDir: string): Promise<Parked[]> {
  const text = await readFile(parkedFile(dataDir), "utf8").catch(() => "[]");
  try {
    return listOf(JSON.parse(text)).filter(isParked);
  } catch {
    return [];
  }
}
async function writeParked(dataDir: string, list: Parked[]) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(parkedFile(dataDir), JSON.stringify(list, null, 2));
}

/** Claude Code hooks from the project's and the user's settings files, with the ones turned off in Arcex. */
export async function listHooks(cwd: string, dataDir: string): Promise<HookEntry[]> {
  const parked = await readParked(dataDir);
  const hooks: HookEntry[] = [];
  for (const { file, scope } of hookFiles(cwd)) {
    const parsed = await readSettings(file);
    const shown = scope === "project" ? path.relative(cwd, file).replaceAll("\\", "/") : file;
    const entry = (event: string, matcher: string, hook: Hook, enabled: boolean, id: string): HookEntry => ({
      id,
      event,
      matcher: matcher.slice(0, 200),
      run: (textOf(hook.command) ?? textOf(hook.prompt) ?? textOf(hook.type) ?? "").slice(0, 400),
      agent: "Claude",
      scope,
      file: shown,
      off: parsed?.disableAllHooks === true,
      enabled,
    });
    const byEvent = parsed && isRecord(parsed.hooks) ? parsed.hooks : {};
    for (const [event, groups] of Object.entries(byEvent)) {
      for (const group of listOf(groups).filter(isRecord)) {
        const matcher = matcherOf(group);
        for (const hook of listOf(group.hooks).filter(isRecord)) {
          if (hooks.length >= 100) return hooks;
          hooks.push(entry(event, matcher, hook, true, hookId(file, event, matcher, hook)));
        }
      }
    }
    for (const kept of parked) {
      if (hooks.length < 100 && path.resolve(kept.file).toLowerCase() === path.resolve(file).toLowerCase()) hooks.push(entry(kept.event, kept.matcher, kept.hook, false, kept.id));
    }
  }
  return hooks;
}

/** Puts a turned-off hook back under its event and matcher. */
async function restoreHook(kept: Parked) {
  const parsed = (await readSettings(kept.file)) ?? {};
  const byEvent = isRecord(parsed.hooks) ? parsed.hooks : {};
  const groups = listOf(byEvent[kept.event]);
  const group = groups.filter(isRecord).find((entry) => matcherOf(entry) === kept.matcher);
  if (group) group.hooks = [...listOf(group.hooks), kept.hook];
  else groups.push({ ...(kept.matcher ? { matcher: kept.matcher } : {}), hooks: [kept.hook] });
  byEvent[kept.event] = groups;
  parsed.hooks = byEvent;
  await mkdir(path.dirname(kept.file), { recursive: true });
  await writeFile(kept.file, `${JSON.stringify(parsed, null, 2)}\n`);
}

/** Takes the hook out of its settings file, parked in Arcex's data folder first. False when no file has it. */
async function parkHook(file: string, dataDir: string, parked: Parked[], id: string): Promise<boolean> {
  const parsed = await readSettings(file);
  if (!parsed || !isRecord(parsed.hooks)) return false;
  const byEvent = parsed.hooks;
  for (const [event, value] of Object.entries(byEvent)) {
    const groups = listOf(value);
    for (const group of groups.filter(isRecord)) {
      const matcher = matcherOf(group);
      const list = listOf(group.hooks);
      const at = list.findIndex((hook) => isRecord(hook) && hookId(file, event, matcher, hook) === id);
      const hook = list[at];
      if (!isRecord(hook)) continue;
      list.splice(at, 1);
      // Park it first, so a failed write to the settings file can't lose it.
      await writeParked(dataDir, [...parked, { id, file: path.resolve(file), event, matcher, hook }]);
      const remaining = groups.filter((entry) => !isRecord(entry) || !Array.isArray(entry.hooks) || entry.hooks.length > 0);
      if (remaining.length > 0) byEvent[event] = remaining;
      else delete byEvent[event];
      if (Object.keys(byEvent).length === 0) delete parsed.hooks;
      await writeFile(file, `${JSON.stringify(parsed, null, 2)}\n`);
      return true;
    }
  }
  return false;
}

/**
 * Turns one hook off by taking it out of its settings file (kept aside in Arcex's data folder), or back on by putting it
 * back under its event and matcher. Claude Code has no switch for a single hook, so this is how one stays off.
 */
export async function toggleHook(cwd: string, dataDir: string, id: string, enabled: boolean): Promise<HookEntry[]> {
  const parked = await readParked(dataDir);
  const files = hookFiles(cwd).map((entry) => entry.file);
  if (enabled) {
    const kept = parked.find((entry) => entry.id === id && files.some((file) => path.resolve(file).toLowerCase() === path.resolve(entry.file).toLowerCase()));
    if (kept) {
      await restoreHook(kept);
      await writeParked(dataDir, parked.filter((entry) => entry !== kept));
    }
    return listHooks(cwd, dataDir);
  }
  for (const file of files) {
    if (await parkHook(file, dataDir, parked, id)) return listHooks(cwd, dataDir);
  }
  throw new Error("that hook changed in its settings file. Look again and retry");
}
