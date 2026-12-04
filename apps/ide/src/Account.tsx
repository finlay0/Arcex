import { useEffect, useState, type ReactNode } from "react";
import type { DesktopLink, DesktopProvider } from "@arcex/contracts";
import { call, reconnect, useStore } from "./store.ts";
import { Art } from "./Art.tsx";

const providers: { id: DesktopProvider; label: string }[] = [
  { id: "google", label: "Google" },
  { id: "github", label: "GitHub" },
  { id: "email", label: "Email" },
];

function openAccountPage(url: string) {
  if (window.arcex) window.arcex.openExternal(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

export function AccountGate({ children }: { children: ReactNode }) {
  const { account, status, settings, workspaceProblem } = useStore();
  if (account && (settings || workspaceProblem)) return children;
  return (
    <main className="auth-screen">
      <div className="auth-drag" aria-hidden="true" />
      <section className="hero" aria-labelledby="auth-title">
        <Art />
        <div className="inner">
          <img className="logo" src="/mark.png" alt="Arcex" />
          <h2 id="auth-title">{account ? "Opening your workspace" : "Sign in to Arcex"}</h2>
          {account === null ? <Account required /> : (
            <div className="arcex-account auth-wait">
              {status === "lost" ? (
                <>
                  <p role="status">Couldn't connect to the Arcex engine.</p>
                  <button className="btn" onClick={() => void reconnect()}>Try again</button>
                </>
              ) : <p role="status">Connecting…</p>}
            </div>
          )}
        </div>
      </section>
    </main>
  );
}

export function Account({ required = false }: { required?: boolean }) {
  const { account, accountProblem } = useStore();
  const [link, setLink] = useState<DesktopLink | null>(null);
  const [busy, setBusy] = useState(required);
  const [error, setError] = useState("");

  const showError = (problem: unknown) => setError(problem instanceof Error ? problem.message : String(problem));
  const refresh = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await call("account.status", {});
      setLink(result.link ?? null);
    } catch (problem) {
      showError(problem);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => { if (required) void refresh(); }, [required]);
  useEffect(() => {
    if (!link) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (Date.now() >= Date.parse(link.expiresAt)) {
        setLink(null);
        setError("This code expired. Start sign-in again.");
        return;
      }
      try {
        const result = await call("account.finish", {});
        if (cancelled) return;
        if (result.account) {
              setLink(null);
          setError("");
          return;
        }
        setError("");
      } catch (problem) {
        if (!cancelled) showError(problem);
      }
      if (!cancelled) timer = setTimeout(poll, link.interval * 1000);
    };
    timer = setTimeout(poll, link.interval * 1000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [link]);

  const start = async (provider: DesktopProvider) => {
    setBusy(true);
    setError("");
    try {
      const link = await call("account.start", { provider });
      setLink(link);
      if (window.arcex) openAccountPage(link.verificationUrl);
    } catch (problem) {
      showError(problem);
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async () => {
    setBusy(true);
    setError("");
    setLink(null);
    try {
      await call("account.disconnect", {});
    } catch (problem) {
      showError(problem);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={required ? "card arcex-account auth-card" : "card arcex-account"}>
      {!required && <b>Arcex account</b>}
      {account ? (
        <>
          <p>{account.name} · {account.pro ? "Arcex Pro" : "Free account"}</p>
          <div className="btns">
            <button className="btn" onClick={() => openAccountPage(account.devicesUrl)}>Manage devices</button>
            <button className="btn" disabled={busy} onClick={() => void refresh()}>Refresh</button>
            <button className="btn" disabled={busy} onClick={() => void disconnect()}>Sign out</button>
          </div>
        </>
      ) : link ? (
        <>
          <p>Enter this code in your browser, then return here.</p>
          <code className="account-code" aria-label={link.code.split("").join(" ")}>{link.code.slice(0, 5)}-{link.code.slice(5)}</code>
          <div className="btns">
            <button className="btn primary" onClick={() => openAccountPage(link.verificationUrl)}>Open browser</button>
            <button className="btn" disabled={busy} onClick={() => void disconnect()}>Cancel</button>
          </div>
          <p role="status">Waiting for you to approve this device…</p>
        </>
      ) : (
        <>
          <p>Create an account or sign in to open your workspace.</p>
          <div className="auth-providers">
            {providers.map(({ id, label }) => (
              <button key={id} className="btn" disabled={busy} onClick={() => void start(id)}>Continue with {label}</button>
            ))}
          </div>
          <p className="auth-note">
            {window.arcex?.remote ? "Approve this computer when opening a new remote session. " : ""}
            The first Arcex account you connect is linked to this computer's existing workspace. Your projects and threads stay here.
          </p>
          {(error || accountProblem) && <div className="btns">
            <button className="btn" disabled={busy} onClick={() => void refresh()}>Check connection</button>
            <button className="btn" disabled={busy} onClick={() => void disconnect()}>Clear saved sign-in</button>
          </div>}
        </>
      )}
      {(error || accountProblem) && <p className="oops" role="alert">{error || accountProblem}</p>}
    </div>
  );
}
