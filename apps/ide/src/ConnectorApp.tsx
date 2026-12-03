// H13: a connector's app (MCP Apps) shown under the step that called its tool. The page runs in a sealed frame: its
// own scripts only, no same origin, and only the web origins it declared. It talks to Arcex with the MCP Apps messages
// (JSON-RPC over postMessage): Arcex hands it the tool's input and result, opens its links in the browser, puts its
// messages in the message box (never sending them), and passes its tool calls to the same connector.
import { useEffect, useRef, useState } from "react";
import type { ConnectorAppPage, Item, Thread } from "@arcex/contracts";
import { call } from "./store.ts";
import { Icon } from "./shared.tsx";

type Step = Extract<Item, { kind: "step" }>;
type Message = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

const PROTOCOL = "2026-01-26";
const MAX_HEIGHT = 720;

/** The CSP the page gets: its own inline code, plus exactly the origins it declared. */
function policy(csp: ConnectorAppPage["csp"]): string {
  const res = csp.resource.join(" ");
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' blob: ${res}`,
    `style-src 'unsafe-inline' ${res}`,
    `img-src data: blob: ${res}`,
    `font-src data: ${res}`,
    `media-src data: blob: ${res}`,
    `connect-src ${csp.connect.join(" ") || "'none'"}`,
    `frame-src ${csp.frame.join(" ") || "'none'"}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}
/** The page with Arcex's policy put first, so it applies before any of the page's own code. */
function framed(page: ConnectorAppPage): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy(page.csp).replace(/"/g, "&quot;")}">`;
  const html = page.html;
  const head = /<head[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + meta + html.slice(head.index + head[0].length);
  return `<!doctype html><head>${meta}</head>${html}`;
}

/** Arcex's colours and type as the MCP Apps style names, so an app can match the window. */
function hostStyles() {
  const css = getComputedStyle(document.documentElement);
  const value = (name: string) => css.getPropertyValue(name).trim() || undefined;
  return {
    variables: {
      "--color-background-primary": value("--page"),
      "--color-background-secondary": value("--raised"),
      "--color-background-tertiary": value("--raised-2"),
      "--color-text-primary": value("--ink"),
      "--color-text-secondary": value("--ink-2"),
      "--color-text-tertiary": value("--ink-3"),
      "--color-border-primary": value("--line-2"),
      "--color-border-secondary": value("--line"),
      "--color-text-success": value("--ok"),
      "--color-text-warning": value("--warn"),
      "--color-text-danger": value("--stop"),
      "--font-sans": css.fontFamily || undefined,
      "--font-mono": value("--mono"),
      "--border-radius-md": "10px",
      "--border-radius-lg": "14px",
    },
  };
}
const theme = () => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

/** Text of the content blocks an app sends as a message, for the message box. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? String((block as { text?: unknown }).text ?? "") : "")).filter(Boolean).join("\n").slice(0, 20_000);
}

export function ConnectorApp({ thread, step, addToDraft }: { thread: Thread; step: Step; addToDraft(text: string): void }) {
  const app = step.app!;
  const frame = useRef<HTMLIFrameElement>(null);
  const [page, setPage] = useState<ConnectorAppPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState(360);
  const [closed, setClosed] = useState(false);
  const ready = useRef(false);
  const sent = useRef<{ input?: string; result?: string }>({});
  // The latest step, for the message handler, which is set up once.
  const latest = useRef(step);
  latest.current = step;

  useEffect(() => {
    let current = true;
    call("app.page", { threadId: thread.id, itemId: step.id })
      .then((loaded) => current && setPage(loaded))
      .catch((reason: unknown) => current && setError(reason instanceof Error ? reason.message : String(reason)));
    return () => {
      current = false;
    };
  }, [thread.id, step.id]);

  const post = (message: Message) => frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", ...message }, "*");
  /** Sends the input and the result once the app is listening, and again only if they change. */
  const share = () => {
    if (!ready.current) return;
    const now = latest.current.app;
    const input = JSON.stringify(now?.input ?? {});
    if (sent.current.input !== input) {
      sent.current.input = input;
      post({ method: "ui/notifications/tool-input", params: { arguments: now?.input ?? {} } });
    }
    if (now?.result !== undefined) {
      const result = JSON.stringify(now.result);
      if (sent.current.result !== result) {
        sent.current.result = result;
        post({ method: "ui/notifications/tool-result", params: now.result as Record<string, unknown> });
      }
    } else if (latest.current.status === "failed" || latest.current.status === "interrupted") {
      if (sent.current.result !== "cancelled") {
        sent.current.result = "cancelled";
        post({ method: "ui/notifications/tool-cancelled", params: { reason: latest.current.status === "failed" ? "the tool failed" : "stopped" } });
      }
    }
  };
  useEffect(share, [step.app?.input, step.app?.result, step.status]);

  useEffect(() => {
    if (!page) return;
    const answer = (id: Message["id"], result: unknown) => post({ id, result });
    const refuse = (id: Message["id"], message: string, code = -32603) => post({ id, error: { code, message } });
    const onMessage = (event: MessageEvent) => {
      // Only this app's own frame is listened to.
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const message = event.data as Message;
      if (!message || typeof message !== "object" || typeof message.method !== "string") return;
      const { id, method, params = {} } = message;
      switch (method) {
        case "ui/initialize":
          answer(id, {
            protocolVersion: PROTOCOL,
            hostInfo: { name: "Arcex", version: "0.1.0" },
            hostCapabilities: { openLinks: {}, serverTools: {}, logging: {}, message: { text: {} } },
            hostContext: {
              toolInfo: { tool: { name: page.tool.name, description: page.tool.description, inputSchema: page.tool.inputSchema ?? { type: "object" } } },
              theme: theme(),
              styles: hostStyles(),
              displayMode: "inline",
              availableDisplayModes: ["inline"],
              containerDimensions: { maxHeight: MAX_HEIGHT, width: frame.current.clientWidth },
              locale: navigator.language,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              userAgent: "Arcex",
              platform: "desktop",
              deviceCapabilities: { touch: false, hover: true },
            },
          });
          return;
        case "ui/notifications/initialized":
          ready.current = true;
          share();
          return;
        case "ui/notifications/size-changed": {
          const wanted = Number(params.height);
          if (Number.isFinite(wanted) && wanted > 0) setHeight(Math.min(MAX_HEIGHT, Math.max(60, Math.ceil(wanted))));
          return;
        }
        case "ui/open-link": {
          const url = String(params.url ?? "");
          if (!/^https?:\/\//i.test(url)) return refuse(id, "only web links open");
          if (window.arcex?.openExternal) window.arcex.openExternal(url);
          else window.open(url, "_blank", "noopener");
          return answer(id, {});
        }
        case "ui/message": {
          // Never sent by the app itself: the words go in the message box for the person to send.
          const text = textOf(params.content);
          if (!text) return refuse(id, "only text messages are taken");
          addToDraft(text);
          return answer(id, {});
        }
        case "ui/request-display-mode":
          return answer(id, { mode: "inline" });
        case "ui/notifications/request-teardown":
          setClosed(true);
          return;
        case "tools/call":
          call("app.callTool", { threadId: thread.id, itemId: latest.current.id, name: String(params.name ?? ""), arguments: (params.arguments as Record<string, unknown>) ?? {} })
            .then((result) => answer(id, result))
            .catch((reason: unknown) => refuse(id, reason instanceof Error ? reason.message : String(reason)));
          return;
        case "ping":
          return answer(id, {});
        case "notifications/message":
          return;
        default:
          if (id !== undefined) refuse(id, `Arcex doesn't support ${method.slice(0, 80)}`, -32601);
      }
    };
    window.addEventListener("message", onMessage);
    // The app follows the window's theme.
    const observer = new MutationObserver(() => ready.current && post({ method: "ui/notifications/host-context-changed", params: { theme: theme(), styles: hostStyles() } }));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      window.removeEventListener("message", onMessage);
      observer.disconnect();
    };
  }, [page]);

  const name = app.tool.replace(/[_-]+/g, " ");
  if (closed) return null;
  if (error) {
    return (
      <p className="appnote">
        <Icon name="layers" /> This step has an app ({name}) that couldn't open: {error}
      </p>
    );
  }
  return (
    <div className={page?.prefersBorder === false ? "capp bare" : "capp"}>
      {page ? (
        <iframe
          ref={frame}
          title={`App: ${name}`}
          // Scripts and forms only: no same origin, no pop-ups, no leaving the frame.
          sandbox="allow-scripts allow-forms"
          srcDoc={framed(page)}
          style={{ height }}
          onLoad={() => {
            ready.current = false;
            sent.current = {};
          }}
        />
      ) : (
        <p className="appnote">Opening {name}…</p>
      )}
    </div>
  );
}
