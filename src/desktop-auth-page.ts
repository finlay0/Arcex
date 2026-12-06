const blade = "M26 11 L38 1 L67 12 L51 20 L44 45 L37 43 Z";
const pinwheel = [0, 90, 180, 270].map((angle) =>
  `<path d="${blade}" transform="rotate(${angle} 50 50)"/>`,
).join("");

export function desktopEmailPage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Arcex sign-in</title>
  <style nonce="${nonce}">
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
    <h1 id="title">Sign-in link unavailable</h1>
    <p id="status" role="status">Start a new sign-in in Arcex and open the email link on the same computer.</p>
  </main>
  <script nonce="${nonce}">
    const params = new URLSearchParams(location.hash.slice(1));
    if (location.hash) history.replaceState(null, "", location.pathname);
    const flow = params.get("flow") || "";
    const code = params.get("code") || "";
    const port = params.get("port") || "";
    const token = /^[0-9a-f]{64}$/;
    if (params.size === 3 && token.test(flow) && token.test(code) && /^\\d{4,5}$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535) {
      const target = new URL("http://127.0.0.1:" + Number(port) + "/arcex/account/callback");
      target.search = new URLSearchParams({ flow, code });
      document.getElementById("title").textContent = "Return to Arcex";
      document.getElementById("status").textContent = "Returning to the Arcex window…";
      location.replace(target.href);
    }
  </script>
</body>
</html>`;
}
