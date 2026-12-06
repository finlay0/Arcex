import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createPluginCatalog } from "../src/pluginCatalog.ts";
import { loadPluginSkill } from "../src/pluginSkillSource.ts";

const json = (data: unknown) => Response.json(data);

test("bundle pages preserve distinct marketplace selectors and resolve against the install account", async () => {
  const calls: [string, string | undefined][] = [];
  const catalog = createPluginCatalog({
    async listNative(provider, agentId) {
      calls.push([provider, agentId]);
      if (provider === "claude") throw new Error("The provider is offline.");
      return { available: [{
        pluginId: `example@${agentId ?? "community-plugins"}`, name: "Example",
        description: "A real example bundle",
      }], installed: [] };
    },
    async fetch(input) {
      const url = new URL(String(input));
      if (url.pathname.includes("anthropics")) return new Response("", { status: 503 });
      if (url.pathname.includes("community-plugins")) {
        return json({ name: "community-plugins", plugins: [{ name: "example", source: { path: "./plugins/example" } }] });
      }
      return json({ name: "openai-curated", plugins: [{ name: "catalog-mirror" }] });
    },
  });
  const first = await catalog.search({ kind: "bundle", limit: 1 });
  assert.equal(first.entries[0]?.id, "codex:example@community-plugins");
  assert.ok(first.nextCursor);
  const second = await catalog.search({ kind: "bundle", limit: 1, cursor: first.nextCursor });
  assert.ok(second.warnings?.some((warning) => warning.includes("Claude")));
  assert.ok(second.nextCursor);
  const third = await catalog.search({ kind: "bundle", limit: 1, cursor: second.nextCursor });
  assert.equal(third.entries[0]?.id, "codex:catalog-mirror@openai-curated");
  assert.equal(third.entries[0]?.installable, false);
  assert.equal(third.nextCursor, undefined);

  const selected = await catalog.resolve("codex:example@community-plugins", "profile-two");
  assert.equal(selected?.source, "codex");
  if (selected?.source !== "codex") throw new Error("No bundle resolved.");
  assert.equal(selected.marketplaceAdd, "openai/community-plugins");
  assert.ok(calls.some(([source, agent]) => source === "codex" && agent === "profile-two"));
  assert.equal(await catalog.resolve("codex:example@profile-two", "different-profile"), undefined);
  await assert.rejects(catalog.search({ kind: "bundle", query: "changed", cursor: first.nextCursor }), /different/);
});

test("skills.sh browse follows all-time pages rather than ending at the first upstream page", async () => {
  const urls: string[] = [];
  const catalog = createPluginCatalog({
    async fetch(input) {
      const url = new URL(String(input));
      urls.push(url.pathname);
      const page = url.pathname.endsWith("/0") ? 0 : 1;
      return json({
        skills: [{ source: "publisher/skills", skillId: `skill-${page}` }],
        hasMore: page === 0,
      });
    },
  });
  const first = await catalog.search({ source: "skills", limit: 1 });
  assert.ok(first.nextCursor);
  const second = await catalog.search({ source: "skills", limit: 1, cursor: first.nextCursor });
  assert.deepEqual(urls, ["/api/skills/all-time/0", "/api/skills/all-time/1"]);
  assert.equal(second.entries[0]?.id, "skills:publisher/skills/skill-1");
  assert.equal(second.nextCursor, undefined);
  assert.ok(await catalog.resolve("skills:publisher/skills/skill-1", "codex"));
});

test("MCP resolves the current registry record without browse history and rejects unsafe install recipes", async () => {
  let version = "1.2.3";
  const lookups: string[] = [];
  const catalog = createPluginCatalog({
    async fetch(input) {
      const url = new URL(String(input));
      lookups.push(url.href);
      const name = decodeURIComponent(url.pathname.split("/")[3]!);
      return json({ server: {
        name,
        remotes: [
          { type: "streamable-http", url: "https://example.com/{account}/mcp" },
          { type: "streamable-http", url: "https://public.example.com/mcp", headers: [{ name: "Authorization" }] },
        ],
        packages: [
          { registryType: "npm", identifier: "wrong-package", version: "1.2.3", transport: { type: "stdio" },
            packageArguments: [{ value: "--setup" }] },
          { registryType: "npm", identifier: "@publisher/server", version, transport: { type: "stdio" } },
        ],
      } });
    },
  });
  const first = await catalog.resolve("mcp:io.github.publisher/server", "codex");
  if (first?.source !== "mcp" || first.transport !== "stdio") throw new Error("No installable stdio recipe.");
  assert.equal(first.packageName, "@publisher/server");
  assert.equal(first.packageVersion, "1.2.3");
  version = "2.0.0";
  const update = await catalog.resolve(first.id);
  if (update?.source !== "mcp" || update.transport !== "stdio") throw new Error("No updated stdio recipe.");
  assert.equal(update.packageVersion, "2.0.0");
  assert.equal(lookups.length, 2);
  assert.match(lookups[0]!, /io\.github\.publisher%2Fserver\/versions\/latest$/);
});

test("GitHub skill uses declared name and preserves pinned, verified adjacent files", async () => {
  const repo = "vercel-labs/agent-skills";
  const commit = "a".repeat(40);
  const skill = "---\nname: vercel-react-best-practices\n---\n# Documentation";
  const prefix = "skills/react-best-practices/";
  const contents = new Map([[prefix + "SKILL.md", skill], [prefix + "rules/reference.md", "reference"]]);
  const tree = Array.from(contents.entries(), ([path, value]) => ({
    path, type: "blob", mode: "100644", size: Buffer.byteLength(value),
    sha: createHash("sha1").update(`blob ${Buffer.byteLength(value)}\0`).update(value).digest("hex"),
  }));
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "api.github.com") return json({ sha: commit, truncated: false, tree });
    assert.equal(url.hostname, "raw.githubusercontent.com");
    const base = `/${repo}/${commit}/`;
    assert.ok(url.pathname.startsWith(base));
    return new Response(contents.get(url.pathname.slice(base.length)));
  };
  const catalog = createPluginCatalog({ fetch: fetcher });
  const result = await catalog.search({ query: `https://skills.sh/${repo}/vercel-react-best-practices` });
  assert.equal(result.entries[0]?.id, `skills:${repo}/vercel-react-best-practices`);
  const files = await loadPluginSkill(repo, "vercel-react-best-practices", fetcher);
  assert.equal(Buffer.from(files.get("SKILL.md")!).toString("utf8"), skill);
  assert.equal(Buffer.from(files.get("rules/reference.md")!).toString("utf8"), "reference");
});
