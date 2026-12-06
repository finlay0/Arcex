const { contextBridge, ipcRenderer, webUtils } = require("electron");

// D12: a window on another computer. Abilities that act on this computer's files or screen are left out there.
const remote = ipcRenderer.sendSync("window-remote");
const local = !remote;
const here = (abilities) => (local ? abilities : {});

// The only desktop ability the client gets directly. Everything else goes through the engine.
contextBridge.exposeInMainWorld("arcex", {
  // macOS puts its window buttons top left, so the client leaves room there instead of on the right.
  platform: process.platform,
  ...here({
    pickFolder: (title) => ipcRenderer.invoke("pick-folder", typeof title === "string" ? title.slice(0, 100) : undefined),
    // D12: the computers Arcex can open a window on, and opening one. Progress lines arrive while it connects.
    remoteTargets: () => ipcRenderer.invoke("remote-targets"),
    openRemote: (target) => ipcRenderer.invoke("remote-open", target && typeof target === "object" ? { kind: String(target.kind), name: String(target.name).slice(0, 200) } : null),
    onRemoteStatus: (callback) => {
      ipcRenderer.removeAllListeners("remote-status");
      ipcRenderer.on("remote-status", (_event, line) => callback(String(line)));
    },
  }),
  // The name of the other computer this window is on, or absent on this one.
  ...(remote ? { remote: remote.label } : {}),
  ...(remote?.kind === "ssh" ? { forwardPort: (port) => ipcRenderer.invoke("remote-forward", port) } : {}),
  ensureEngine: () => ipcRenderer.invoke("ensure-engine"),
  // Development builds run from source: check for newer code, and rebuild and restart onto it.
  ...here({
    checkForUpdate: () => ipcRenderer.invoke("update-check"),
    update: () => ipcRenderer.invoke("update-app"),
  }),
  // Installed builds: called when a new version has finished downloading.
  onUpdateReady: (callback) => {
    ipcRenderer.removeAllListeners("update-ready");
    ipcRenderer.on("update-ready", () => callback());
  },
  // Lets the user click part of the page in the Browser tab; resolves with what they picked and their note, or null.
  ...here({
    pickElement: () => ipcRenderer.invoke("pick-element"),
    findInPreview: (query, step) => ipcRenderer.invoke("preview-find", typeof query === "string" ? query.slice(0, 200) : "", step === -1 ? -1 : step === 0 ? 0 : 1),
    // Lets the user drag out part of the screen; resolves with a PNG (base64), or null if they cancel.
    snip: () => ipcRenderer.invoke("snip"),
    cancelPick: () => ipcRenderer.invoke("pick-element", true),
  }),
  // Opens a web address in the user's own browser.
  lockWorkspace: () => ipcRenderer.send("workspace-locked"),
  openExternal: (url) => ipcRenderer.send("open-external", String(url)),
  prepareAccountCallback: () => ipcRenderer.invoke("account-callback-prepare"),
  setAccountCallbackFlow: (flow) => ipcRenderer.invoke("account-callback-flow", typeof flow === "string" ? flow : null),
  closeAccountCallback: () => ipcRenderer.invoke("account-callback-close"),
  onAccountCallback: (callback) => {
    let seen;
    let listening = true;
    const deliver = (data) => {
      if (!listening || !data || seen === data.flow) return;
      seen = data.flow;
      callback(data);
    };
    const receive = (_event, data) => deliver(data);
    ipcRenderer.on("account-callback", receive);
    void ipcRenderer.invoke("account-callback-read").then(deliver, () => {});
    return () => {
      listening = false;
      ipcRenderer.off("account-callback", receive);
    };
  },
  // How many threads are working, so the app can keep the computer awake and ask before quitting (D7).
  setWorking: (count, keepAwake) => ipcRenderer.send("working", Number(count) || 0, keepAwake !== false),
  // S12: where a dropped file or folder is on disk.
  // (A file on this computer means nothing to another one, so remote windows get no paths.)
  ...here({
    pathOf: (file) => {
      try {
        return webUtils.getPathForFile(file) || null;
      } catch {
        return null;
      }
    },
    // D8: closing the window keeps Arcex running in the tray.
    setBackground: (on) => ipcRenderer.send("background", on === true),
  }),
  // Installed builds that update themselves: stable versions only, or betas as well (D2). Absent elsewhere.
  ...(local && ipcRenderer.sendSync("updates-installed") === true ? { setUpdateTrack: (track) => ipcRenderer.send("update-track", track === "beta" ? "beta" : "stable") } : {}),
  // arcex:// links (D6): the client listens, then says it is ready for one.
  onOpenLink: (callback) => {
    ipcRenderer.removeAllListeners("open-link");
    ipcRenderer.on("open-link", (_event, url) => callback(String(url)));
    ipcRenderer.send("links-ready");
  },
  // Interface size (X7). The window's Ctrl + / Ctrl − / Ctrl 0 come back to the client, which saves the size and sets it.
  setZoom: (factor) => ipcRenderer.send("set-zoom", Number(factor) || 1),
  onZoomKey: (callback) => {
    ipcRenderer.removeAllListeners("zoom-key");
    ipcRenderer.on("zoom-key", (_event, step) => callback(Number(step) || 0));
  },
  // Lets the window's own buttons match the theme the client is showing.
  setTheme: (theme) => ipcRenderer.send("set-theme", theme === "dark" ? "dark" : "light"),
});
