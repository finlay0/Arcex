import { createHash } from "node:crypto";
import { frontMatter } from "./skills.ts";

type TreeItem = { path: string; mode: string; type: string; sha: string; size?: number };
type SkillTree = { commit: string; tree: TreeItem[] };
const SHA = /^[a-f0-9]{40}$/;
const OWNER = /^[a-z\d][a-z\d-]{0,38}$/i;
const REPO_NAME = /^[a-z\d_.-]{1,100}$/i;
export const PLUGIN_SKILL_SLUG = /^[a-z\d][a-z\d_.-]{0,127}$/i;
const MAX_TREE = 10 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const MAX_FILE = 2 * 1024 * 1024;
const MAX_FILES = 128;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function pluginSkillRepository(value: string): string | undefined {
  const [owner, repo, extra] = value.split("/");
  return owner && repo && extra === undefined && OWNER.test(owner) && REPO_NAME.test(repo) &&
    repo !== "." && repo !== ".." && !repo.endsWith(".git") ? value : undefined;
}

function safePath(path: string): boolean {
  return path.length <= 250 && path.split("/").every((piece) => piece && !/^[.]\.?$|[. ]$|[\x00-\x1f\x7f<>:"\\|?*]|^\.git$/i.test(piece) && !WINDOWS_RESERVED.test(piece));
}

/** A public download of at most `limit` bytes, without cookies or redirects. `what` names it in errors. */
export async function fetchCapped(fetcher: typeof fetch, url: string | URL, limit: number, { accept, timeout = 12_000, what = "The skill source" }: { accept?: string; timeout?: number; what?: string } = {}): Promise<Buffer> {
  const response = await fetcher(url, {
    headers: accept ? { Accept: accept } : undefined, redirect: "error", credentials: "omit",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok || !response.body) throw new Error(`${what} could not be downloaded.`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error(`${what} exceeds the download limit.`);
    }
    chunks.push(value);
  }
}

async function readTree(repository: string, fetcher: typeof fetch, ref = "HEAD"): Promise<SkillTree> {
  if (!pluginSkillRepository(repository)) throw new Error("Invalid GitHub repository name.");
  const url = `https://api.github.com/repos/${repository}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
  const body = await fetchCapped(fetcher, url, MAX_TREE, { accept: "application/vnd.github+json" });
  const data = JSON.parse(body.toString("utf8"));
  if (data.truncated !== false || typeof data.sha !== "string" || !SHA.test(data.sha) || !Array.isArray(data.tree)) {
    throw new Error("GitHub did not return the complete public skill source.");
  }
  return { commit: data.sha, tree: data.tree };
}

const normalFile = (item: TreeItem) => item.type === "blob" && (item.mode === "100644" || item.mode === "100755");

function skillCandidates(repository: string, tree: TreeItem[]) {
  const candidates: { file: TreeItem; folder: string; basename: string }[] = [];
  for (const file of tree) {
    if (!normalFile(file) || !safePath(file.path) || !/(?:^|\/)SKILL\.md$/.test(file.path)) continue;
    const folder = file.path.slice(0, -"SKILL.md".length).replace(/\/$/, "");
    const basename = folder.split("/").at(-1) || (repository.split("/")[1] ?? "");
    if (folder.split("/").some((part) => part.startsWith(".") &&
          ![".agent", ".agents", ".claude", ".codex", ".gemini", ".opencode", ".github", ".cursor"].includes(part)) ||
        !PLUGIN_SKILL_SLUG.test(basename)) continue;
    candidates.push({ file, folder, basename });
  }
  return candidates;
}

function canonicalSkillName(text: string): string | undefined {
  const { name } = frontMatter(text);
  return name !== undefined && PLUGIN_SKILL_SLUG.test(name) ? name : undefined;
}

async function readAsset(repository: string, commit: string, file: TreeItem, fetcher: typeof fetch) {
  const path = file.path.split("/").map(encodeURIComponent).join("/");
  if (typeof file.size !== "number" || file.size < 0 || !Number.isInteger(file.size) || !SHA.test(file.sha)) {
    throw new Error("GitHub did not provide a verifiable skill file.");
  }
  const data = await fetchCapped(fetcher, `https://raw.githubusercontent.com/${repository}/${commit}/${path}`, file.size);
  const sha = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
  if (data.length !== file.size || sha !== file.sha) throw new Error("The skill source changed during download.");
  return data;
}

async function readSkillNames(repository: string, snapshot: SkillTree, fetcher: typeof fetch) {
  const candidates = skillCandidates(repository, snapshot.tree);
  if (candidates.length > MAX_FILES) throw new Error("This repository has too many skill folders for automatic matching.");
  const named: { slug: string; path: string; commit: string }[] = [];
  for (let start = 0; start < candidates.length; start += 8) {
    const batch = await Promise.all(candidates.slice(start, start + 8).map(async ({ file, folder, basename }) => {
      const data = typeof file.size === "number" && file.size <= 64 * 1024
        ? await readAsset(repository, snapshot.commit, file, fetcher) : undefined;
      return { slug: canonicalSkillName(data?.toString("utf8") ?? "") ?? basename, path: folder, commit: snapshot.commit };
    }));
    named.push(...batch);
  }
  return named;
}

export async function listPluginSkillFolders(repository: string, fetcher: typeof fetch = fetch, ref?: string, path?: string) {
  const snapshot = await readTree(repository, fetcher);
  if (ref && ref !== "HEAD" && (await readTree(repository, fetcher, ref)).commit !== snapshot.commit) {
    throw new Error("Open the skill on the repository's default branch to install it from Arcex.");
  }
  const named = await readSkillNames(repository, snapshot, fetcher);
  return named.filter((item) => (path === undefined || item.path === path) && named.filter((candidate) => candidate.slug === item.slug).length === 1);
}

export async function loadPluginSkill(repository: string, slug: string, fetcher: typeof fetch = fetch): Promise<Map<string, Uint8Array>> {
  if (!PLUGIN_SKILL_SLUG.test(slug)) throw new Error("Invalid skill name.");
  const snapshot = await readTree(repository, fetcher);
  const { commit, tree } = snapshot;
  const match = (await readSkillNames(repository, snapshot, fetcher)).filter((item) => item.slug === slug);
  const [only] = match;
  if (match.length !== 1 || !only) throw new Error("The public repository does not contain a unique folder for this skill.");
  const folder = only.path;
  const prefix = folder ? `${folder}/` : "";
  const assets = tree.filter((file) => file.path.startsWith(prefix) && file.type !== "tree");
  if (assets.length > MAX_FILES) throw new Error("The skill contains too many files to install.");

  let totalBytes = 0;
  const paths = new Map<string, string>();
  const files = assets.map((file) => {
    const relative = file.path.slice(prefix.length);
    const size = file.size;
    if (!normalFile(file) || !safePath(relative) || !SHA.test(file.sha) || typeof size !== "number" ||
        !Number.isInteger(size) || size < 0 || size > MAX_FILE) {
      throw new Error("The skill contains an unsupported file, link, or path.");
    }
    const segments = relative.split("/");
    for (let index = 1; index <= segments.length; index++) {
      const subpath = segments.slice(0, index).join("/");
      const lower = subpath.toLowerCase();
      const existing = paths.get(lower);
      if (existing && existing !== subpath) throw new Error("The skill includes paths that conflict on this system.");
      paths.set(lower, subpath);
    }
    totalBytes += size;
    return { relative, file };
  });
  if (totalBytes > MAX_TOTAL) throw new Error("The skill exceeds the download limit.");

  const result = new Map<string, Uint8Array>();
  for (let start = 0; start < files.length; start += 6) {
    await Promise.all(files.slice(start, start + 6).map(async ({ relative, file }) => {
      result.set(relative, await readAsset(repository, commit, file, fetcher));
    }));
  }
  return result;
}
