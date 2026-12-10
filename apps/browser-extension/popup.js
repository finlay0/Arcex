const state = document.getElementById("state");
const text = document.getElementById("text");
const toggle = document.getElementById("toggle");

async function show() {
  const status = await chrome.runtime.sendMessage({ kind: "status" });
  toggle.hidden = false;
  if (status.paused) {
    state.textContent = "Stopped";
    state.className = "state";
    text.textContent = "Arcex's agents can't use this browser until you turn it back on.";
    toggle.textContent = "Let Arcex use this browser";
  } else if (status.connected) {
    state.textContent = "Connected";
    state.className = "state on";
    text.textContent = status.tabs
      ? `Agents are working in ${status.tabs} ${status.tabs === 1 ? "tab" : "tabs"} in the Arcex group. Your own tabs are never touched.`
      : "Agents can open tabs of their own here, in the Arcex group, signed in as you. Your own tabs are never touched.";
    toggle.textContent = "Stop";
  } else {
    state.textContent = "Not connected";
    state.className = "state";
    text.textContent = "Open Arcex and turn on Your browser in Settings › Connectors. This connects by itself.";
    toggle.hidden = true;
  }
  toggle.onclick = async () => {
    await chrome.runtime.sendMessage({ kind: "pause", paused: !status.paused });
    await show();
  };
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.kind === "state") void show();
});
void show();
