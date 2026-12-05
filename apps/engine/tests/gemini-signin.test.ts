import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import type { ProviderStatus, Settings } from "@arcex/contracts";
import { openDb } from "../src/db.ts";
import { createEngine } from "../src/engine.ts";

test("Gemini uses the same account for authentication and fresh session checks", async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "arcex-gemini-")));
  const shim = path.join(dir, "fixture.cjs");
  await writeFile(shim, `
    const fs = require("node:fs");
    const path = require("node:path");
    const readline = require("node:readline");
    const home = process.env.GEMINI_CLI_HOME;
    if (!home || path.dirname(home) !== path.join(__dirname, "provider-accounts")) process.exit(2);
    const marker = path.join(home, "fixture-ready");
    readline.createInterface({input: process.stdin}).on("line", (line) => {
      const {id, method} = JSON.parse(line);
      fs.appendFileSync(path.join(__dirname, "methods"), method+"\\n");
      let result, error;
      if (method === "initialize") result = {protocolVersion:1,agentCapabilities:{},authMethods:[{id:"google",name:"Log in with Google",description:"Fixture"}]};
      else if (method === "authenticate") { fs.writeFileSync(marker,"fixture"); result = {}; }
      else if (method === "session/new" && !fs.existsSync(marker)) error = {code:-32000,message:"Sign in required"};
      else if (method === "session/new") result = {sessionId:"fixture"};
      else error = {code:-32601,message:"Unexpected request"};
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result,error})+"\\n");
    });
  `);
  const windows = process.platform === "win32";
  await writeFile(path.join(dir, windows ? "gemini.cmd" : "gemini"), windows
    ? `@"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${shim}" "$@"\n`, { mode: 0o700 });
  const before = process.env.PATH;
  process.env.PATH = dir + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
  const db = openDb(dir);
  const open = () => createEngine(db, {version:"test",dataDir:dir,projectsDir:dir}, {script:"unused",toolboxFile:"unused"}, () => {});
  let engine = open();
  try {
    await engine.handle("agents.addAccount", { provider:"gemini", name:"Work" });
    const settings = await engine.handle("agents.addAccount", { provider:"gemini", name:"Personal" }) as Settings;
    const [work, personal] = settings.providerAccounts!;
    const status = async (agentId: string) => (await engine.handle("providers.status", {agentId}) as ProviderStatus[])[0]!;
    assert.equal((await status(work!.id)).signInMethods?.[0]?.id, "google");
    await engine.handle("agents.signIn", {agentId:work!.id,methodId:"google"});
    assert.equal((await status(work!.id)).signedIn, true);
    assert.equal((await status(personal!.id)).signedIn, false);
    engine.close();
    engine = open();
    assert.equal((await status(work!.id)).signedIn, true);
    await rm(path.join(dir,"provider-accounts",work!.id,"fixture-ready"));
    assert.equal((await status(work!.id)).signedIn, false);
    assert.doesNotMatch(await readFile(path.join(dir,"methods"),"utf8"), /session\/prompt/);
  } finally {
    engine.close();
    db.close();
    await rm(dir, {recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
});
