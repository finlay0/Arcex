// The snip overlay (snip.cjs): it may ask for the screenshot and say which part was chosen, nothing else.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("arcexSnip", {
  image: () => ipcRenderer.invoke("snip-image"),
  done: (rect) => ipcRenderer.send("snip-done", rect && typeof rect === "object" ? { x: +rect.x, y: +rect.y, width: +rect.width, height: +rect.height } : null),
});
