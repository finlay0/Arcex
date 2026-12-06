const blade = "M26 11 L38 1 L67 12 L51 20 L44 45 L37 43 Z";
const pinwheel = [0, 90, 180, 270].map((angle) =>
  `<path d="${blade}" transform="rotate(${angle} 50 50)"/>`,
).join("");
const escapes = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const escapeText = (text) => text.replace(/[&<>]/g, (character) => escapes[character]);

function renderAccountCallbackPage({ title, message }) {
  const heading = escapeText(title);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${heading} · Arcex</title>
  <style>
    :root { color-scheme: dark; font: 16px/1.5 system-ui, sans-serif; background: #0c0c0e; color: #f5f5f6; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; padding: 24px; }
    main { width: min(100%, 460px); padding: clamp(24px, 7vw, 48px); text-align: center; background: #151518; border: 1px solid #2a2b30; border-radius: 18px; }
    .brand { display: inline-flex; align-items: center; gap: 9px; font-size: 22px; font-weight: 650; letter-spacing: -.04em; margin-bottom: 28px; }
    .brand svg { width: 32px; height: 32px; fill: currentColor; }
    h1 { margin: 0; font-size: clamp(24px, 6vw, 30px); line-height: 1.18; letter-spacing: -.04em; }
    p { margin: 12px 0 0; color: #b5b6bb; text-wrap: pretty; }
  </style>
</head>
<body>
  <main>
    <div class="brand"><svg viewBox="0 0 100 100" aria-hidden="true">${pinwheel}</svg>Arcex</div>
    <h1>${heading}</h1>
    <p>${escapeText(message)}</p>
  </main>
</body>
</html>`;
}

module.exports = { renderAccountCallbackPage };
