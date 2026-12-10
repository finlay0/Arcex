// The Arcex extension. It connects to the Arcex app on this computer and lets its agents work in tabs of their own,
// gathered in an "Arcex" tab group, with the browser's sign-ins. It is a thin relay: Arcex sends the browser commands
// (Chrome's own debugging commands for a tab) and the extension passes back their results and events. Tabs the user
// opened are never touched; only tabs Arcex asked for can be controlled, and Stop in the popup ends it at once.

const PORT = 47391;
const ADDRESS = `ws://127.0.0.1:${PORT}/extension`;
const VERSION = 2;

let socket = null;
let connecting = false;
/** Tabs Arcex opened and may control. Kept in session storage so a restarted service worker still knows them. */
let ours = new Set();
let groupId = null;
const ready = chrome.storage.session.get(["ours", "groupId", "paused"]).then((saved) => {
  ours = new Set(saved.ours ?? []);
  groupId = saved.groupId ?? null;
  return saved.paused === true;
});

const save = () => chrome.storage.session.set({ ours: [...ours], groupId });

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

async function connect() {
  if (connecting || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return;
  if (await ready.then(() => chrome.storage.session.get("paused")).then((saved) => saved.paused === true)) return;
  connecting = true;
  try {
    const ws = new WebSocket(ADDRESS);
    socket = ws;
    ws.onopen = () => {
      send({ method: "extension.initialized", params: { version: VERSION, extension: chrome.runtime.getManifest().version } });
      void setBadge(true);
    };
    ws.onmessage = (event) => void handle(event.data);
    ws.onclose = () => {
      if (socket === ws) socket = null;
      void setBadge(false);
    };
    ws.onerror = () => {};
  } finally {
    connecting = false;
  }
}

async function setBadge(connected) {
  await chrome.action.setTitle({ title: connected ? "Arcex: connected" : "Arcex: not connected (is Arcex open?)" });
  chrome.runtime.sendMessage({ kind: "state" }).catch(() => {});
}

/** Puts a tab Arcex opened in the "Arcex" group, making the group if it isn't there. */
async function group(tabId) {
  try {
    if (groupId !== null) {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
      return;
    }
  } catch {
    groupId = null;
  }
  groupId = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(groupId, { title: "Arcex", color: "blue", collapsed: false });
  await save();
}

const allowed = (target) => target && typeof target.tabId === "number" && ours.has(target.tabId);

const handlers = {
  // Arcex checks in every 20 seconds, which also keeps this service worker awake while it is connected.
  async ping() {},
  async "chrome.tabs.create"([options]) {
    const tab = await chrome.tabs.create({ url: typeof options?.url === "string" ? options.url : "about:blank", active: options?.active !== false });
    ours.add(tab.id);
    await save();
    await group(tab.id).catch(() => {});
    return tab;
  },
  async "chrome.tabs.remove"([tabId]) {
    if (!ours.has(tabId)) throw new Error("Arcex can only close the tabs it opened");
    await chrome.tabs.remove(tabId);
  },
  async "chrome.debugger.attach"([target, version]) {
    if (!allowed(target)) throw new Error("Arcex can only use the tabs it opened");
    await chrome.debugger.attach({ tabId: target.tabId }, version ?? "1.3");
  },
  async "chrome.debugger.detach"([target]) {
    if (!allowed(target)) return;
    await chrome.debugger.detach({ tabId: target.tabId });
  },
  async "chrome.debugger.sendCommand"([target, method, params]) {
    if (!allowed(target)) throw new Error("Arcex can only use the tabs it opened");
    const debuggee = target.sessionId ? { tabId: target.tabId, sessionId: target.sessionId } : { tabId: target.tabId };
    return await chrome.debugger.sendCommand(debuggee, method, params);
  },
};

async function handle(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  const handler = handlers[message.method];
  if (!handler) return send({ id: message.id, error: `Unknown command ${message.method}` });
  try {
    const result = await handler(message.params ?? []);
    send({ id: message.id, result: result ?? {} });
  } catch (error) {
    send({ id: message.id, error: error?.message ?? String(error) });
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (ours.has(source.tabId)) send({ method: "chrome.debugger.onEvent", params: [source, method, params] });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (ours.has(source.tabId)) send({ method: "chrome.debugger.onDetach", params: [source, reason] });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  if (!ours.delete(tabId)) return;
  void save();
  send({ method: "chrome.tabs.onRemoved", params: [tabId] });
});

/** Stop: lets go of every tab and stays disconnected until the user turns it back on. */
async function pause(paused) {
  await chrome.storage.session.set({ paused });
  if (paused) {
    for (const tabId of ours) await chrome.debugger.detach({ tabId }).catch(() => {});
    socket?.close(1000, "Stopped in the browser");
    socket = null;
  } else void connect();
  void setBadge(socket?.readyState === WebSocket.OPEN);
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.kind === "status") {
    void chrome.storage.session.get("paused").then((saved) => reply({ connected: socket?.readyState === WebSocket.OPEN, paused: saved.paused === true, tabs: ours.size }));
    return true;
  }
  if (message?.kind === "pause") void pause(message.paused === true).then(() => reply({}));
  return message?.kind === "pause";
});

// Arcex may start after the browser: look for it now, and again every half minute while it isn't there.
chrome.alarms.create("arcex-connect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "arcex-connect") void connect();
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void connect();
