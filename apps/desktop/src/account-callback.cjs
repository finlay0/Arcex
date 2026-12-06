const { createServer } = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { renderAccountCallbackPage } = require("./account-browser-page.cjs");

const ADDRESS = "127.0.0.1";
const CALLBACK_PATH = "/arcex/account/callback";
const PROOF = /^[0-9a-f]{64}$/;
const ERRORS = new Set(["cancelled", "use-email", "provider-error"]);
const LISTEN_FOR = 11 * 60_000;

function parseCallback(request, host) {
  if (request.method !== "GET" || request.headers.host !== host || !request.url?.startsWith(CALLBACK_PATH + "?") || request.url.length > 512) return null;
  const url = new URL(request.url, `http://${host}`);
  if (url.host !== host || url.pathname !== CALLBACK_PATH || url.hash || url.searchParams.size !== 2) return null;
  const flow = url.searchParams.get("flow");
  if (!flow || !PROOF.test(flow)) return null;
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  if (code && PROOF.test(code)) return { flow, code };
  if (error && ERRORS.has(error)) return { flow, error };
  return null;
}

function reply(response, status, title, message) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  response.end(renderAccountCallbackPage({ title, message }));
}

async function listenForAccountCallback(onCallback) {
  let setFlow;
  const flowReady = new Promise((resolve) => { setFlow = resolve; });
  let flow;
  let callback = null;
  let timer;
  let closed = false;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, async (request, response) => {
    const parsed = parseCallback(request, `${ADDRESS}:${server.address()?.port}`);
    // The email can be clicked before the app receives the response that identifies its attempt.
    if (parsed && !flow) await Promise.race([flowReady, delay(3000)]);
    if (closed || !parsed || parsed.flow !== flow) {
      return reply(response, 404, "Sign-in unavailable", "Start a new sign-in in Arcex and try again.");
    }
    if (!callback) {
      callback = parsed;
      onCallback(callback);
    }
    reply(response, 200, "Return to Arcex", callback.error
      ? "Return to the Arcex window to try again. You can close this tab."
      : "Open the Arcex window to finish signing in. You can close this tab.");
  });
  server.maxConnections = 8;
  const close = () => {
    closed = true;
    clearTimeout(timer);
    setFlow();
    server.close();
  };
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, ADDRESS, resolve);
  });
  server.unref();
  timer = setTimeout(close, LISTEN_FOR).unref();
  return {
    port: server.address().port,
    setFlow(value) {
      if (closed || !PROOF.test(value) || (flow && flow !== value)) throw new Error("The Arcex sign-in has expired.");
      flow = value;
      setFlow();
    },
    read: () => closed ? null : callback,
    close,
  };
}

module.exports = { listenForAccountCallback };
