import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Connector, Project } from "@arcex/contracts";
import { openDb } from "../src/db.ts";
import { connectorServers } from "../src/connectors.ts";
import type { CatalogPlugin } from "../src/pluginCatalog.ts";
import { createPlugins } from "../src/plugins.ts";

const skill: CatalogPlugin = {
  id: "skills:demo/source/fixture", source: "skills", repository: "demo/source", slug: "fixture",
  name: "Fixture", description: "Example skill", installable: true,
};

async function fixture(t: TestContext, entry: CatalogPlugin) {
  const temp = await realpath(os.tmpdir());
  const dataDir = await mkdtemp(path.join(temp, "arcex-plugin-test-"));
  const db = openDb(dataDir);
  const cwd = path.join(dataDir, "project");
  await mkdir(cwd);
  const project: Project = { id: "project", name: "Test", goal: "", cwd, previewUrl: null, createdAt: 1 };
  db.insertProject(project);
  t.after(async () => {
    db.close();
    assert.equal(path.dirname(await realpath(dataDir)), temp);
    await rm(dataDir, { recursive: true });
  });
  let current = entry;
  let contents = "initial";
  let connectors: Connector[] = [];
  const make = (overrides: Pick<Parameters<typeof createPlugins>[0], "native" | "lookupAddresses"> = {}) => createPlugins({
    dataDir, db, ...overrides,
    settings: () => ({ ...db.settings(), connectors }),
    projectOf(id) {
      if (id !== project.id) throw new Error("Project not found");
      return project;
    },
    withProject: (_project, action) => action(),
    saveConnector(connector) {
      connectors = [...connectors.filter(({ id }) => id !== connector.id), connector];
    },
    removeConnector(id) {
      connectors = connectors.filter((entry) => entry.id !== id);
    },
    catalog: { search: async () => ({ entries: [current] }), resolve: async (id) => current.id === id ? current : undefined },
    download: async () => new Map([["SKILL.md", Buffer.from(contents)], ["references/example.md", Buffer.from("Reference")]]),
  });
  return {
    dataDir, cwd, db, make,
    connectors: () => connectors,
    setPlugin: (value: CatalogPlugin) => { current = value; },
    setContents: (value: string) => { contents = value; },
  };
}

test("project skill lifecycle persists multiple targets and preserves disabled skills and local edits", async (t) => {
  const setup = await fixture(t, skill);
  let plugins = setup.make();
  const root = (agent: string) => path.join(setup.cwd, agent, "skills", "fixture");
  const install = await plugins.install({ pluginId: skill.id, projectId: "project", targets: ["agents", "claude"] });
  assert.deepEqual(install.targets, ["agents", "claude"]);
  assert.equal(await readFile(path.join(root(".claude"), "references", "example.md"), "utf8"), "Reference");
  const same = await plugins.install({ pluginId: skill.id, projectId: "project", targets: ["gemini"] });
  assert.equal(same.id, install.id);
  assert.deepEqual(same.targets, ["agents", "claude", "gemini"]);
  await rename(path.join(root(".claude"), "SKILL.md"), path.join(root(".claude"), "SKILL.md.off"));

  plugins = setup.make();
  assert.equal((await plugins.installed({ projectId: "project" }))[0]?.status, "disabled");
  setup.setContents("updated");
  assert.equal((await plugins.update(install.id)).status, "disabled");
  assert.equal(await readFile(path.join(root(".agents"), "SKILL.md"), "utf8"), "updated");
  assert.equal(await readFile(path.join(root(".claude"), "SKILL.md.off"), "utf8"), "updated");

  const local = path.join(root(".gemini"), "user-notes.md");
  await writeFile(local, "keep");
  await assert.rejects(() => plugins.update(install.id), /edited locally/);
  await assert.rejects(() => plugins.remove(install.id), /edited locally/);
  assert.equal(await readFile(local, "utf8"), "keep");
  await rm(local);
  assert.equal(await plugins.remove(install.id), true);
  assert.deepEqual(await plugins.installed({ projectId: "project" }), []);
});

test("skill placement rejects unauthorized projects and linked agent directories", async (t) => {
  const { cwd, dataDir, make, db } = await fixture(t, skill);
  const outside = path.join(dataDir, "outside-project");
  await mkdir(outside);
  await symlink(outside, path.join(cwd, ".claude"), "junction");
  const plugins = make();
  await assert.rejects(() => plugins.install({ pluginId: skill.id, projectId: "wrong", targets: ["claude"] }), /Project not found/);
  await assert.rejects(() => plugins.install({ pluginId: skill.id, projectId: "project", targets: ["claude"] }), /linked/);
  await assert.rejects(() => lstat(path.join(outside, "skills")), { code: "ENOENT" });
  assert.deepEqual(db.managedPlugins(), []);
});

test("registry packages use normal scoped connectors with pinned commands and reject shell syntax", async (t) => {
  const entry: CatalogPlugin = {
    id: "mcp:io.test/pinned", source: "mcp", name: "Pinned", description: "A registry package", installable: true,
    transport: "stdio", packageType: "npm", packageName: "@example/sample", packageVersion: "1.0.0",
  };
  const setup = await fixture(t, entry);
  const plugins = setup.make();
  const install = await plugins.install({ pluginId: entry.id, projectId: "project" });
  assert.equal(install.status, "installed");
  assert.equal(setup.connectors()[0]?.command, "npx --yes @example/sample@1.0.0");
  assert.equal(connectorServers(setup.connectors(), "project").length, 1);
  assert.equal(connectorServers(setup.connectors(), "other").length, 0);

  setup.setPlugin({ ...entry, packageVersion: "1.2.3&calc" });
  await assert.rejects(() => plugins.update(install.id), /fixed version/);
  assert.equal(setup.connectors()[0]?.command, "npx --yes @example/sample@1.0.0");
  setup.setPlugin({ ...entry, packageVersion: "1.2.3" });
  await plugins.update(install.id);
  assert.equal(setup.connectors()[0]?.command, "npx --yes @example/sample@1.2.3");
  assert.equal(await plugins.remove(install.id), true);
  assert.deepEqual(setup.connectors(), []);
});

test("native install recovery keeps profile scope and does not adopt a pre-existing plugin", async (t) => {
  const entry: CatalogPlugin = {
    id: "codex:fixture@fixture-market", source: "codex", name: "Fixture", description: "A provider plugin",
    installable: true, nativeId: "fixture@fixture-market", marketplace: "fixture-market",
  };
  const setup = await fixture(t, entry);
  const rows = new Map<string, Map<string, "installed">>();
  const before = new Map([[entry.nativeId, "installed" as const]]);
  rows.set("codex", before);
  let fail = true;
  const make = () => setup.make({ native: {
    account: (_provider, selected) => ({ id: selected ?? "codex", current: setup.db.settings() }),
    listAvailable: async () => ({}),
    installed: async (_provider, id) => rows.get(id) ?? new Map(),
    change: async (_plugin, id, action) => {
      if (fail) {
        fail = false;
        throw new Error("fixture CLI failure");
      }
      if (action === "remove") rows.delete(id);
      else rows.set(id, new Map([[entry.nativeId, "installed"]]));
    },
  } });

  let plugins = make();
  await assert.rejects(() => plugins.install({ pluginId: entry.id, agentId: "codex" }), /already installed by the provider/);
  await assert.rejects(() => plugins.install({ pluginId: entry.id, agentId: "account-fixture" }), /fixture CLI failure/);
  const [pending] = await plugins.installed({ agentId: "account-fixture" });
  assert.equal(pending?.status, "missing");
  assert.equal(pending?.agentId, "account-fixture");

  plugins = make();
  assert.equal((await plugins.update(pending!.id)).status, "installed");
  assert.equal(await plugins.remove(pending!.id), true);
  assert.equal(rows.get("codex"), before);
});

test("an MCP endpoint can use public IPv4 and IPv6 together, but cannot resolve to a private address", async (t) => {
  const entry: CatalogPlugin = {
    id: "mcp:io.test/dual-stack", source: "mcp", name: "Dual Stack", description: "", installable: true,
    transport: "http", remoteUrl: "https://docs.example.com/mcp",
  };
  const setup = await fixture(t, entry);
  const addresses = [{ address: "23.192.53.218", family: 4 }, { address: "2600:141b:1c00:c9a::3544", family: 6 }];
  const plugins = setup.make({ lookupAddresses: async () => addresses });
  const installed = await plugins.install({ pluginId: entry.id });
  assert.equal(installed.status, "installed");
  assert.equal(setup.connectors()[0]?.url, entry.remoteUrl);

  for (const address of [{ address: "127.0.0.1", family: 4 }, { address: "::ffff:127.0.0.1", family: 6 }]) {
    addresses.push(address);
    await assert.rejects(() => plugins.update(installed.id), /does not resolve to a public endpoint/);
    addresses.pop();
  }
  assert.equal(setup.connectors()[0]?.url, entry.remoteUrl);
});
