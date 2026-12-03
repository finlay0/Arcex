import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { Requests, Settings } from "@arcex/contracts";
import { openDb } from "../src/db.ts";
import { createEngine } from "../src/engine.ts";
import { providerFamily, scopedProviderEnv } from "../src/providerAccounts.ts";

const spawnFixture = promisify(execFile);

test("named provider accounts persist and give concurrent processes separate vendor homes", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "arcex-accounts-"));
  const dataDir = await realpath(folder);
  const cwd = path.join(dataDir, "work");
  await mkdir(cwd);
  const db = openDb(dataDir);
  const about = { version: "test", dataDir, projectsDir: dataDir };
  const connector = { script: "unused", toolboxFile: "unused" };
  const engine = createEngine(db, about, connector, () => {});
  let restarted: ReturnType<typeof createEngine> | undefined;
  try {
    const call = engine.handle;
    const initial = (await call("state.get", {})) as Requests["state.get"]["result"];
    assert.deepEqual(initial.agents.slice(0, 2).map((agent) => agent.id), ["claude", "codex"]);
    const first = (await call("agents.addAccount", { provider: "codex", name: "Work" })) as Settings;
    const second = (await call("agents.addAccount", { provider: "codex", name: "Personal" })) as Settings;
    const settings = (await call("agents.addAccount", { provider: "claude", name: "Work" })) as Settings;
    const work = first.providerAccounts![0]!;
    const personal = second.providerAccounts![1]!;
    const claude = settings.providerAccounts![2]!;
    await assert.rejects(call("agents.addAccount", { provider: "codex", name: " work " }), /already uses this name/);
    assert.equal(providerFamily(work.id, settings), "codex");
    const suppliedEnv = {
      SystemRoot: process.env.SystemRoot,
      CODEX_HOME: path.join(dataDir, "shared"),
      CODEX_SQLITE_HOME: path.join(dataDir, "shared"),
      CODEX_API_KEY: "fixture-only",
      openai_access_token: "fixture-only",
      Default_Auth_Request: "fixture-only",
      MODEL_PROVIDER: "fixture-only",
      PRESERVED: "present",
    };
    const fixture = `process.stdout.write(JSON.stringify({
      cwd: process.cwd(), home: process.env.CODEX_HOME, sqlite: process.env.CODEX_SQLITE_HOME,
      clean: !Object.keys(process.env).some(k => /^(CODEX_API_KEY|OPENAI_ACCESS_TOKEN|DEFAULT_AUTH_REQUEST|MODEL_PROVIDER)$/i.test(k)),
      preserved: process.env.PRESERVED
    }))`;
    const profiles = await Promise.all([work, personal].map(async (account) => {
      const env = scopedProviderEnv(account.id, settings, dataDir, suppliedEnv);
      const output = await spawnFixture(process.execPath, ["-e", fixture], { env, cwd, windowsHide: true });
      const actual = JSON.parse(output.stdout);
      assert.deepEqual(actual, { cwd, home: env.CODEX_HOME, sqlite: env.CODEX_HOME, clean: true, preserved: "present" });
      assert.deepEqual(await readdir(actual.home), []);
      return actual.home;
    }));
    assert.notEqual(profiles[0], profiles[1]);
    assert.equal(scopedProviderEnv("codex", settings, dataDir, suppliedEnv), suppliedEnv);
    const claudeEnv = scopedProviderEnv(claude.id, settings, dataDir, { ANTHROPIC_CONFIG_DIR: "shared", CLAUDE_CONFIG_DIR: "shared", Anthropic_Api_Key: "fixture-only", CLAUDE_CODE_OAUTH_TOKEN: "fixture-only", CLAUDE_CODE_USE_BEDROCK: "1" });
    assert.equal(claudeEnv.ANTHROPIC_CONFIG_DIR, path.join(claudeEnv.CLAUDE_CONFIG_DIR!, "anthropic"));
    assert.equal(claudeEnv.Anthropic_Api_Key, undefined);
    assert.equal(claudeEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(claudeEnv.CLAUDE_CODE_USE_BEDROCK, undefined);

    await call("settings.set", { defaultProvider: work.id, defaultModel: { value: "fixture", name: "Fixture" } });
    await call("agents.setAccountEnabled", { agentId: work.id, enabled: false });
    engine.close();
    restarted = createEngine(db, about, connector, () => {});
    const restored = (await restarted.handle("state.get", {})) as Requests["state.get"]["result"];
    assert.equal(restored.settings.defaultProvider, "codex");
    assert.equal(restored.settings.defaultModel, null);
    assert.equal(restored.agents.find((agent) => agent.id === work.id)?.disabled, true);
    assert.equal(restored.agents.find((agent) => agent.id === personal.id)?.name, "Codex · Personal");
    assert.equal(scopedProviderEnv(work.id, restored.settings, dataDir, suppliedEnv).CODEX_HOME, profiles[0]);
    const project = await restarted.handle("project.create", { cwd, goal: "" }) as { id: string };
    await assert.rejects(restarted.handle("thread.create", { projectId: project.id, provider: work.id, model: null, text: "fixture" }), /disabled agent/);
  } finally {
    restarted?.close();
    engine.close();
    db.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
