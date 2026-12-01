// K17: a screenshot straight into the message box. Arcex steps aside, the screen under the pointer is captured, and a
// full-screen overlay shows it so the user can drag out the part that matters (Enter takes all of it, Esc cancels).
// The picture never leaves this computer; it goes to the message box like a pasted image.
const { BrowserWindow, desktopCapturer, ipcMain, screen, systemPreferences } = require("electron");
const path = require("node:path");

const OVERLAY = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;cursor:crosshair;user-select:none;background:#000;font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}
#shot{position:fixed;inset:0;width:100%;height:100%}
#dim{position:fixed;inset:0;background:rgba(0,0,0,.45)}
#box{position:fixed;display:none;outline:1px solid #f4f4f5;box-shadow:0 0 0 100vmax rgba(0,0,0,.45);background:transparent}
#size{position:fixed;display:none;padding:3px 7px;border-radius:6px;background:#17171a;color:#f4f4f5;font-variant-numeric:tabular-nums}
#hint{position:fixed;left:50%;top:22px;transform:translateX(-50%);padding:8px 14px;border-radius:10px;background:#17171a;color:#a6a6ad;border:1px solid rgba(255,255,255,.13)}
#hint b{color:#f4f4f5;font-weight:500}
</style></head><body>
<img id="shot" alt=""><div id="dim"></div><div id="box"></div><div id="size"></div>
<div id="hint"><b>Drag</b> over what to send · <b>Enter</b> for the whole screen · <b>Esc</b> to cancel</div>
<script>
const shot = document.getElementById("shot"), dim = document.getElementById("dim"), box = document.getElementById("box"), size = document.getElementById("size");
let start = null, rect = null;
window.arcexSnip.image().then((src) => (shot.src = src));
const place = (a, b) => {
  rect = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  Object.assign(box.style, { display: "block", left: rect.x + "px", top: rect.y + "px", width: rect.width + "px", height: rect.height + "px" });
  dim.style.display = "none";
  size.textContent = Math.round(rect.width) + " × " + Math.round(rect.height);
  Object.assign(size.style, { display: "block", left: rect.x + "px", top: Math.max(4, rect.y - 28) + "px" });
};
addEventListener("mousedown", (e) => { if (e.button === 0) start = { x: e.clientX, y: e.clientY }; });
addEventListener("mousemove", (e) => { if (start) place(start, { x: e.clientX, y: e.clientY }); });
addEventListener("mouseup", () => {
  if (!start) return;
  start = null;
  if (rect && rect.width >= 4 && rect.height >= 4) window.arcexSnip.done(rect);
  else { rect = null; box.style.display = size.style.display = "none"; dim.style.display = "block"; }
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape") window.arcexSnip.done(null);
  if (e.key === "Enter") window.arcexSnip.done(rect ?? { x: 0, y: 0, width: innerWidth, height: innerHeight });
});
addEventListener("contextmenu", (e) => { e.preventDefault(); window.arcexSnip.done(null); });
</script></body></html>`;

/**
 * Captures part of the screen. Resolves with a PNG as base64, or null when the user cancels. `rect` skips the overlay
 * (build checks, which can't drag), in the display's own points.
 */
let snipping = false;
async function snip(mainWindow, rect) {
  if (snipping) return null;
  snipping = true;
  try {
    return await capture(mainWindow, rect);
  } finally {
    snipping = false;
  }
}

async function capture(mainWindow, rect) {
  if (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("screen") === "denied") {
    throw new Error("Arcex isn't allowed to see the screen. Allow it under Privacy & Security › Screen Recording in System Settings, then try again.");
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const scale = display.scaleFactor;
  const wasVisible = mainWindow.isVisible() && !mainWindow.isMinimized();
  // Arcex steps aside so the screenshot shows what's behind it.
  if (wasVisible && !rect) {
    mainWindow.hide();
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  let overlay = null;
  try {
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: Math.round(display.bounds.width * scale), height: Math.round(display.bounds.height * scale) },
    });
    const source = sources.find((item) => item.display_id === String(display.id)) ?? sources[0];
    if (!source || source.thumbnail.isEmpty()) throw new Error("Arcex couldn't capture the screen.");
    const image = source.thumbnail;

    let chosen = rect ?? null;
    if (!rect) {
      overlay = new BrowserWindow({
        ...display.bounds,
        frame: false,
        resizable: false,
        movable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        enableLargerThanScreen: true,
        hasShadow: false,
        show: false,
        backgroundColor: "#000000",
        webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, "snip-preload.cjs") },
      });
      overlay.setAlwaysOnTop(true, "screen-saver");
      const view = overlay.webContents;
      chosen = await new Promise((resolve) => {
        const onDone = (event, value) => {
          if (event.sender === view) finish(value && typeof value === "object" ? value : null);
        };
        const finish = (value) => {
          ipcMain.removeHandler("snip-image");
          ipcMain.removeListener("snip-done", onDone);
          resolve(value);
        };
        ipcMain.handle("snip-image", (event) => (event.sender === view ? image.toDataURL() : null));
        ipcMain.on("snip-done", onDone);
        overlay.on("closed", () => finish(null));
        overlay.webContents.on("did-finish-load", () => {
          overlay.show();
          overlay.focus();
        });
        void overlay.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY)}`);
      });
    }
    if (!chosen) return null;
    const crop = {
      x: Math.max(0, Math.round(Number(chosen.x) * scale)),
      y: Math.max(0, Math.round(Number(chosen.y) * scale)),
      width: Math.round(Number(chosen.width) * scale),
      height: Math.round(Number(chosen.height) * scale),
    };
    const full = image.getSize();
    crop.width = Math.max(1, Math.min(crop.width, full.width - crop.x));
    crop.height = Math.max(1, Math.min(crop.height, full.height - crop.y));
    return image.crop(crop).toPNG().toString("base64");
  } finally {
    if (overlay && !overlay.isDestroyed()) overlay.destroy();
    if (wasVisible && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }
}

module.exports = { snip };
