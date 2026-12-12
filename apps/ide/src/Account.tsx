import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { DesktopAccountCallback, DesktopProvider, DesktopSignIn } from "@arcex/contracts";
import { call, reconnect, useStore } from "./store.ts";
import { Art } from "./Art.tsx";

const providerNames = { google: "Google", github: "GitHub", email: "email" };

function ProviderIcon({ provider }: { provider: DesktopProvider }) {
  if (provider === "google") return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#4285f4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.2h6.6c3.8-3.6 6.1-8.8 6.1-15.1Z" />
      <path fill="#34a853" d="M24 44c5.5 0 10.2-1.8 13.5-4.8L31 34.1a12 12 0 0 1-17.9-6.5H6.3v5.3A20 20 0 0 0 24 44Z" />
      <path fill="#fbbc05" d="M13.1 27.6a12 12 0 0 1 0-7.2v-5.3H6.3a20 20 0 0 0 0 17.8l6.8-5.3Z" />
      <path fill="#ea4335" d="M24 12c3 0 5.6 1 7.6 3l5.7-5.7A19.2 19.2 0 0 0 24 4a20 20 0 0 0-17.7 11.1l6.8 5.3A11.9 11.9 0 0 1 24 12Z" />
    </svg>
  );
  if (provider === "github") return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .8a11.2 11.2 0 0 0-3.54 21.83c.56.1.77-.24.77-.54v-2.08c-3.12.67-3.78-1.32-3.78-1.32-.51-1.29-1.24-1.63-1.24-1.63-1.02-.7.08-.69.08-.69 1.12.08 1.72 1.15 1.72 1.15 1 1.71 2.62 1.21 3.26.93.1-.72.39-1.21.71-1.49-2.49-.28-5.1-1.24-5.1-5.54 0-1.22.44-2.22 1.15-3.01-.11-.28-.5-1.42.11-2.96 0 0 .94-.3 3.08 1.15a10.7 10.7 0 0 1 5.61 0c2.14-1.45 3.08-1.15 3.08-1.15.61 1.54.22 2.68.11 2.96.71.79 1.15 1.79 1.15 3.01 0 4.31-2.62 5.26-5.12 5.54.4.35.76 1.03.76 2.08v3.05c0 .3.2.65.77.54A11.2 11.2 0 0 0 12 .8Z" />
    </svg>
  );
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <rect x="3.25" y="5.5" width="17.5" height="13" rx="2.25" />
      <path d="m4.5 7.25 7.5 5.85 7.5-5.85" />
    </svg>
  );
}

function message(problem: unknown) {
  return problem instanceof Error ? problem.message : String(problem);
}

export function AccountGate({ children }: { children: ReactNode }) {
  const { account, settings, workspaceProblem } = useStore();
  if (account && (settings || workspaceProblem)) return children;
  return (
    <main className="auth-screen">
      <div className="auth-drag" aria-hidden="true" />
      <section className="hero" aria-labelledby="auth-title">
        <Art />
        <div className="inner">
          <img className="mark auth-logo" src="./lockup.png" alt="Arcex" />
          {account ? (
            <div className="auth-intro">
              <h1 id="auth-title">Opening your workspace</h1>
              <p role="status">You’re signed in.</p>
            </div>
          ) : <SignIn />}
        </div>
      </section>
    </main>
  );
}

function SignIn() {
  const { account, status, accountProblem, accountRecovery } = useStore();
  const connected = account === null && status === "ready";
  const app = window.arcex;
  const [checking, setChecking] = useState(true);
  const [operation, setOperation] = useState<"starting" | "finishing" | "cancelling" | "recovering" | null>(null);
  const [emailEntry, setEmailEntry] = useState(false);
  const [email, setEmail] = useState("");
  const [signIn, setSignIn] = useState<DesktopSignIn | null>(null);
  const [callback, setCallback] = useState<DesktopAccountCallback | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const [retryFinish, setRetryFinish] = useState(false);
  const [elapsedRetryAt, setElapsedRetryAt] = useState<number>();
  const finishInFlight = useRef(false);
  const retryAt = accountRecovery?.retryAt;

  useEffect(() => app?.onAccountCallback(setCallback), [app]);
  useEffect(() => {
    if (retryAt === undefined) return;
    const timer = setTimeout(() => setElapsedRetryAt(retryAt), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);
  useEffect(() => {
    if (!connected) return;
    let current = true;
    void call("account.status", { refresh: false }).then(
      (result) => {
        if (!current) return;
        setSignIn(result.signIn ?? null);
        setChecking(false);
      },
      (problem) => {
        if (!current) return;
        setFeedback({ text: message(problem), error: true });
        setChecking(false);
      },
    );
    return () => { current = false; };
  }, [connected]);

  useEffect(() => {
    if (!signIn || !connected || checking || operation || retryFinish || callback?.flow !== signIn.flow || finishInFlight.current) return;
    finishInFlight.current = true;
    setOperation("finishing");
    setFeedback(null);
    const complete = async () => {
      try {
        await call("account.finish", callback);
      } catch (problem) {
        const error = "error" in callback ? callback.error : null;
        if (error === "use-email") setEmailEntry(true);
        setFeedback({ text: message(problem), error: error !== "cancelled" });
        if (!error) {
          const current = await call("account.status", { refresh: false }).catch(() => undefined);
          if (!current || current.signIn?.flow === signIn.flow) {
            setRetryFinish(true);
            return;
          }
        }
      }
      setSignIn(null);
      setCallback(null);
      void app?.closeAccountCallback().catch(() => {});
    };
    void complete().finally(() => {
      finishInFlight.current = false;
      setOperation(null);
    });
  }, [app, callback, checking, connected, operation, retryFinish, signIn]);

  useEffect(() => {
    if (!signIn || operation) return;
    const timer = setTimeout(() => {
      setSignIn(null);
      setCallback(null);
      setRetryFinish(false);
      setFeedback({ text: "This sign-in attempt expired. Start again.", error: true });
      void app?.closeAccountCallback().catch(() => {});
    }, Math.max(0, Date.parse(signIn.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [app, operation, signIn]);

  const start = async (provider: DesktopProvider) => {
    if (!app) return;
    setOperation("starting");
    setFeedback(null);
    setCallback(null);
    setRetryFinish(false);
    try {
      const port = await app.prepareAccountCallback();
      const next = await call("account.start", { provider, port, ...(provider === "email" ? { email: email.trim() } : {}) });
      await app.setAccountCallbackFlow(next.flow);
      setSignIn(next);
      if (next.browserUrl) app.openExternal(next.browserUrl);
    } catch (problem) {
      void app.closeAccountCallback().catch(() => {});
      setFeedback({ text: message(problem), error: true });
    } finally {
      setOperation(null);
    }
  };

  const cancel = async () => {
    setOperation("cancelling");
    try {
      await call("account.cancel", {});
      setSignIn(null);
      setCallback(null);
      setRetryFinish(false);
      setEmailEntry(false);
      setFeedback({ text: "Sign-in cancelled.", error: false });
      void app?.closeAccountCallback().catch(() => {});
    } catch (problem) {
      setFeedback({ text: message(problem), error: true });
    } finally {
      setOperation(null);
    }
  };

  const recover = async (method: "account.status" | "account.disconnect") => {
    setOperation("recovering");
    setFeedback(null);
    try {
      await call(method, {});
      if (method === "account.disconnect") setFeedback({ text: "Saved sign-in cleared.", error: false });
    } catch (problem) {
      if (method === "account.disconnect") setFeedback({ text: message(problem), error: true });
    } finally {
      setOperation(null);
    }
  };

  const canSignIn = connected && !checking && !!app;
  const recovering = connected && !checking && !!accountRecovery;
  const canChooseProvider = canSignIn && !recovering;
  const waitingToRetry = retryAt !== undefined && retryAt !== elapsedRetryAt && retryAt > Date.now();
  const busy = operation !== null;
  const waitingForEmail = signIn?.provider === "email";
  const connectingTitle = status === "connecting" ? "Connecting to your workspace" : "Reconnecting to your workspace";
  const recoveryTitle = accountRecovery?.offline ? "Reconnect to open your workspace" : "Verify your Arcex session";
  const title = !connected ? connectingTitle : recovering ? recoveryTitle : signIn
    ? (waitingForEmail ? "Check your inbox" : "Continue in your browser")
    : emailEntry ? "Continue with email" : "Sign in to Arcex";
  const submitEmail = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void start("email");
  };
  return (
    <>
      <div className="auth-intro">
        <h1 id="auth-title">{title}</h1>
        {canChooseProvider && !signIn && !emailEntry && <p>Create an account or sign in to open your workspace.</p>}
        {canChooseProvider && signIn && (waitingForEmail ? (
          <p>Open the link sent to {email ? <strong>{email.trim()}</strong> : "your inbox"} on this computer while Arcex is open. Check your spam folder if it hasn’t arrived.</p>
        ) : (
          <p>Finish signing in with {providerNames[signIn.provider]}. Arcex will open your workspace when you’re done.</p>
        ))}
        {canChooseProvider && !signIn && emailEntry && <p>We’ll send you a link to sign in or create an account.</p>}
      </div>

      <div className="auth-controls">
        {!connected || checking ? (
          <div className="auth-wait">
            <p role="status">{status === "lost" ? "The Arcex engine isn’t responding. We’ll keep trying." : "Connecting…"}</p>
            {status === "lost" && <button className="btn" onClick={() => void reconnect()}>Try again</button>}
          </div>
        ) : recovering ? (
          <div className="auth-wait">
            <p className="oops" role="alert">{accountRecovery.problem}</p>
            <p className="auth-progress" role="status">{waitingToRetry ? "Arcex will check again after the wait."
              : accountRecovery.offline ? "Your sign-in is saved. Arcex will check it automatically when the connection returns."
              : "Arcex will retry automatically. You can also check now."}</p>
            <div className="auth-actions">
              <button className="btn primary" disabled={busy || waitingToRetry} onClick={() => void recover("account.status")}>
                {busy ? "Checking…" : "Check session"}
              </button>
              <button className="btn" disabled={busy} onClick={() => void recover("account.disconnect")}>Sign out</button>
            </div>
          </div>
        ) : !app ? (
          <p role="status">Open the Arcex desktop app to sign in.</p>
        ) : signIn ? (
          <div className="auth-wait">
            <p role="status" className="auth-progress">
              {operation === "finishing" ? "Signing in…" : operation === "cancelling" ? "Cancelling…" : retryFinish ? null : "Waiting for sign-in…"}
            </p>
            <div className="auth-actions">
              {retryFinish ? <button className="btn primary" disabled={busy} onClick={() => setRetryFinish(false)}>Try again</button>
                : signIn.browserUrl && <button className="btn primary" disabled={busy}
                onClick={() => app.openExternal(signIn.browserUrl!)}>Open browser</button>}
              <button className="btn" disabled={busy} onClick={() => void cancel()}>Cancel</button>
            </div>
          </div>
        ) : emailEntry ? (
          <form className="auth-email" onSubmit={submitEmail}>
            <label htmlFor="arcex-sign-in-email">Email address</label>
            <input id="arcex-sign-in-email" autoFocus type="email" autoComplete="email" maxLength={254}
              value={email} onChange={(event) => setEmail(event.target.value)} disabled={busy} required />
            <button className="btn primary" disabled={busy}>{operation === "starting" ? "Sending link…" : "Send sign-in link"}</button>
            <button type="button" className="link" disabled={busy} onClick={() => {
              setEmailEntry(false);
              setFeedback(null);
            }}>Other sign-in options</button>
          </form>
        ) : (
          <div className="auth-providers">
            {(["google", "github", "email"] as const).map((provider) => (
              <button key={provider} className="btn" disabled={busy} onClick={() => {
                if (provider === "email") {
                  setFeedback(null);
                  setEmailEntry(true);
                } else void start(provider);
              }}>
                <ProviderIcon provider={provider} />
                Continue with {providerNames[provider]}
              </button>
            ))}
            {operation === "starting" && <p role="status" className="auth-progress">Opening your browser…</p>}
          </div>
        )}
        {feedback && feedback.text !== accountRecovery?.problem && <p className={feedback.error ? "oops" : undefined} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
        {!feedback && !recovering && accountProblem && <p className="oops" role="alert">{accountProblem}</p>}
      </div>
      {canChooseProvider && !signIn && !emailEntry && (
        <p className="auth-note">Use the same Arcex account each time you open {app.remote ? "this remote workspace" : "your workspace on this computer"}.</p>
      )}
    </>
  );
}

export function Account() {
  const { account, accountProblem } = useStore();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const update = async (method: "account.status" | "account.disconnect") => {
    setBusy(true);
    setError("");
    try {
      await call(method, {});
    } catch (problem) {
      if (method === "account.disconnect") setError(message(problem));
    } finally {
      setBusy(false);
    }
  };
  if (!account) return null;
  return (
    <div className="card arcex-account">
      <b>Arcex account</b>
      <p>{account.name} · {account.pro ? "Arcex Pro" : "Free account"}</p>
      <div className="btns">
        <button className="btn" onClick={() => window.arcex
          ? window.arcex.openExternal(account.devicesUrl) : window.open(account.devicesUrl, "_blank", "noopener,noreferrer")}>Manage devices</button>
        <button className="btn" disabled={busy} onClick={() => void update("account.status")}>{busy ? "Working…" : "Refresh account"}</button>
        <button className="btn" disabled={busy} onClick={() => void update("account.disconnect")}>Sign out</button>
      </div>
      {(error || accountProblem) && <p className="oops" role="alert">{error || accountProblem}</p>}
    </div>
  );
}
