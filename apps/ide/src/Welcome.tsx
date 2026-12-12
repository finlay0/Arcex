import { authenticateProvider, checkProvider, openProviderLogin, useProviderStatus } from "./providerStatus.ts";
import { useState } from "react";
import type { Agent } from "@arcex/contracts";
import { Art } from "./Art.tsx";
import { setupGuides } from "./Settings.tsx";
import { Icon } from "./shared.tsx";
import { usePlanUsage, tightest, leftOf } from "./usage.ts";
import { call, useStore } from "./store.ts";

/**
 * The first screen a new user sees: which agents are already on this computer, a sign-in for any that need one, and
 * then on to the first project. Continue marks it seen.
 */
export function Welcome({ agents, defaultAgent, done, fail }: { agents: Agent[]; defaultAgent: string; done(): void; fail(error: unknown): void }) {
  const status = useProviderStatus();
  const { account } = useStore();
  const { usage } = usePlanUsage();
  const [more, setMore] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<{ agentId: string; message: string } | null>(null);
  const [checkingAgain, setCheckingAgain] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const builtins = agents.filter((agent) => agent.builtin && !agent.disabled);
  const check = async () => {
    setCheckingAgain(true);
    setCheckFailed(false);
    const results = await Promise.allSettled(builtins.map((agent) => checkProvider(agent.id)));
    setCheckFailed(results.some((result) => result.status === "rejected" || !result.value));
    setCheckingAgain(false);
  };
  const ready = (id: string) => {
    const state = status?.find((entry) => entry.id === id);
    return !!state?.installed && state.signedIn === true;
  };
  const checking = checkingAgain || (!checkFailed && builtins.some((agent) => !status?.some((entry) => entry.id === agent.id)));
  const anyReady = builtins.some((agent) => ready(agent.id));

  const finish = () => {
    // Start new threads with an agent that works: keep the current default if it's ready, otherwise the first one that is.
    const first = builtins.find((agent) => ready(agent.id));
    const keepsDefault = agents.some((agent) => agent.id === defaultAgent && agent.providerFamily) || !status?.some((entry) => entry.id === defaultAgent) || ready(defaultAgent);
    const update = { welcomed: true, ...(first && !keepsDefault ? { defaultProvider: first.id, defaultModel: null } : {}) };
    setContinuing(true);
    void call("settings.set", update).then(done).catch(fail).finally(() => setContinuing(false));
  };
  const openGuide = (url: string) => (window.arcex ? window.arcex.openExternal(url) : void window.open(url, "_blank", "noopener"));

  return (
    <div className="hero welcome">
      <Art />
      <div className="inner">
        <img className="mark logo" src="./mark.png" alt="" />
        <h2>Welcome to Arcex</h2>
        <p className="lead">Signed in to Arcex{account?.handle ? ` as ${account.handle}` : ""}. Each agent uses its own sign-in.</p>
        <div className="wagents" aria-busy={checking}>
          {builtins.map((agent) => {
            const state = status?.find((entry) => entry.id === agent.id);
            const guide = Object.hasOwn(setupGuides, agent.id) ? setupGuides[agent.id] : undefined;
            const entry = usage?.find((item) => item.agentId === agent.id);
            const window = entry?.status === "available" ? tightest(entry.windows) : null;
            const left = window && leftOf(window);
            const label = !state ? checkFailed ? "Status unknown" : "Checking…" : !state.installed ? "Not installed" : state.signedIn === false ? "Installed · Sign-in required" : state.signedIn === true ? `Ready · Signed in · ${left === null ? "Allowance unknown" : `${window?.label} · ${left}% left`}` : "Installed · Sign-in status unknown";
            return (
              <div key={agent.id} className="wagent">
                <div className="wname">
                  <strong>{agent.name}</strong>
                  <span className={`pillstate ${ready(agent.id) ? "ok" : state ? "warn" : ""}`}>{label}</span>
                </div>
                <div className="wact">
                  {state && !state.installed && guide && (
                    <button className="btn" onClick={() => openGuide(guide)}>
                      How to install <Icon name="out" />
                    </button>
                  )}
                  {state?.installed && state.signedIn === false &&
                    ((state.signInMethods?.length ?? 0) > 0 ? (
                      state.signInMethods!.slice(0, more === agent.id ? undefined : 1).map((method, index) => (
                        <button
                          key={method.id}
                          className={index === 0 ? "btn primary" : "btn"}
                          disabled={signingIn !== null}
                          onClick={() => {
                            setSigningIn(agent.id);
                            setSignInError(null);
                            authenticateProvider(agent.id, method.id)
                              .catch((error: Error) => setSignInError({ agentId: agent.id, message: error.message }))
                              .finally(() => setSigningIn(null));
                          }}
                        >
                          {signingIn === agent.id ? "Waiting for sign-in…" : method.name}
                        </button>
                      ))
                    ) : (
                      <button className="btn" disabled={signingIn !== null} onClick={() => void openProviderLogin(agent.id).catch(fail)}>
                        Sign in using terminal
                      </button>
                    ))}
                  {state?.installed && state.signedIn === false && (state.signInMethods?.length ?? 0) > 1 &&
                    <button className="link" aria-expanded={more === agent.id} onClick={() => setMore(more === agent.id ? null : agent.id)}>
                      {more === agent.id ? "Show fewer options" : "Other ways to sign in"}
                    </button>}
                </div>
                {signInError?.agentId === agent.id && !ready(agent.id) && <p role="alert">{signInError.message}</p>}
              </div>
            );
          })}
        </div>
        {checkFailed && <p className="wnote" role="alert">Arcex couldn’t check every agent. You can check again or finish setup.</p>}
        {!anyReady && <p className="wnote">You can also set up an agent later in Settings › Agents.</p>}
        <div className="wbuttons">
          <button className="btn" disabled={checkingAgain || continuing || !builtins.length} onClick={() => void check()}>
            <Icon name="reload" /> {checkingAgain ? "Checking agents…" : "Check again"}
          </button>
          <button className="btn primary" onClick={finish} disabled={continuing}>
            {continuing ? "Opening workspace…" : "Continue"}
          </button>
        </div>
      </div>
    </div>
  );
}
