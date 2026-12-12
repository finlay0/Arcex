const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { setImmediate: tick } = require("node:timers/promises");

// Exercise the actual shell handlers without starting Electron, a build, an agent or an SSH connection.
test("an update checks work again after building, and relaunch recreates a destroyed main window", async () => {
  const address = "http://localhost:1234/";
  const app = Object.assign(new EventEmitter(), {
    getVersion: () => "test", setAppUserModelId() {}, getPath: () => __dirname,
    requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    relaunch: () => assert.fail("relaunch during work"), exit: () => assert.fail("exit during work"),
  });
  const ipcMain = Object.assign(new EventEmitter(), { handle(name, handler) {
    assert.equal(this.listenerCount(name), 0);
    this.on(name, handler);
  } });
  const windows = [];
  const delivered = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      assert.equal(options.show, false);
      windows.push(this);
      this.webContents = Object.assign(new EventEmitter(), {
        id: windows.length, setWindowOpenHandler() {}, send: (...args) => delivered.push(args),
      });
    }
    setAppDetails() {}
    setMenuBarVisibility() {}
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    async loadURL(url) { assert.equal(url, address); }
  }
  let onBuild;
  const spawn = (_, args, options) => {
    const child = Object.assign(new EventEmitter(), { connected: true, stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      if (options.stdio?.includes("ipc")) {
        child.stdout.emit("data", "ARCEX_ENGINE_READY " + address);
        child.emit("message", { channel: "workspace-lease", until: Date.now() + 60000 });
      } else {
        if (args.includes("build")) onBuild?.();
        child.emit("close", 0);
      }
    });
    return child;
  };
  const mocks = {
    electron: { app, ipcMain, BrowserWindow },
    "node:child_process": { spawn },
    "node:fs": { readFileSync: () => "" },
    "./sandbox.cjs": { sandboxOf: () => false },
    "./browser.cjs": { createAgentBrowser: () => ({ watch() {} }) },
  };
  const process = { env: { ARCEX_HIDDEN: "1", ARCEX_DATA_DIR: __dirname }, platform: "win32", execPath: "fixture", argv: [], stdout: { write() {} } };
  const source = readFileSync(require.resolve("../src/main.cjs"), "utf8");
  const remote = new Function("require", "process", "__dirname", source + "\nreturn remoteWindows;")(
    (id) => mocks[id] ?? (id.startsWith("node:") ? require(id) : {}), process, __dirname,
  );
  await tick();
  const event = () => ({ sender: windows.at(-1).webContents, senderFrame: { parent: null, url: address } });
  const update = ipcMain.listeners("update-app")[0];
  const entry = { working: 0 };
  remote.set(42, entry);
  onBuild = () => { entry.working = 1; };
  assert.match((await update(event())).error, /still working/);
  entry.working = 0;
  onBuild = () => ipcMain.emit("working", event(), 1, false);
  assert.match((await update(event())).error, /still working/);
  ipcMain.emit("working", event(), 0, false);
  windows[0].destroy();
  app.emit("second-instance", {}, ["arcex://new"]);
  assert.equal(windows.length, 2);
  assert.deepEqual(delivered, []);
  ipcMain.emit("links-ready", event());
  ipcMain.emit("links-ready", event());
  assert.deepEqual(delivered, [["open-link", "arcex://new"]]);
});
