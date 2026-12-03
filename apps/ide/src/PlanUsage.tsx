// Accounts and usage: every agent account you've signed in to, grouped by maker, each with all of its plan windows
// (5-hour, weekly and any others) and a way to add another account. Accounts run side by side, each as its maker's
// own CLI with its own sign-in kept by that CLI.
import { useEffect, useState } from "react";
import type { Agent, NamedProvider, PlanUsage, PlanUsageWindow, ProviderStatus } from "@arcex/contracts";
import { Icon } from "./shared.tsx";
import { call } from "./store.ts";
import { makerOf, resetsIn, tightest, usePlanUsage, usedOf } from "./usage.ts";
import "./plan-usage.css";

const statuses = {
  available: "Live",
  stale: "Last known",
  unavailable: "Not reported",
  unsupported: "Not reported",
  "signed-out": "Signed out",
} satisfies Record<PlanUsage["status"], string>;

const ADDABLE: Record<string, { provider: NamedProvider; label: string; note?: string }> = {
  anthropic: { provider: "claude", label: "Add a Claude account" },
  openai: { provider: "codex", label: "Add a ChatGPT account" },
  google: { provider: "gemini", label: "Add a Google account", note: "Extra Google accounts run through Gemini CLI, which keeps each sign-in in its own folder. Antigravity holds one Google sign-in." },
};

const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
};

/** One plan window as a meter row: how much is used, and when it resets. */
export function WindowRow({ window, compact = false }: { window: PlanUsageWindow; compact?: boolean }) {
  const used = usedOf(window);
  const tone = used === null ? "" : used >= 90 ? " stop" : used >= 70 ? " warn" : "";
  const reset = resetsIn(window.resetsAt);
  return (
    <div className={`rrow qrow${tone}`} title={window.resetsAt ? `Resets ${new Date(window.resetsAt).toLocaleString()}` : "Reset time not reported"}>
      {used !== null && <span className="rfill" style={{ width: `${Math.max(3, used)}%` }} />}
      <span className="rlabel">{window.label}{window.detail && !compact && <span className="qdetail"> · {window.detail}</span>}</span>
      <span className="rval">{used === null ? "?" : `${used}%`} <span>used{reset && !compact ? ` · resets ${reset}` : ""}</span></span>
    </div>
  );
}

/** The sidebar's glance: each enabled account's closest limit. Opens the full page. */
export function SideUsage({ agents, open }: { agents: Agent[]; open(): void }) {
  const { usage } = usePlanUsage();
  const rows = (usage ?? []).flatMap((entry) => {
    const agent = agents.find((candidate) => candidate.id === entry.agentId && !candidate.disabled);
    const window = tightest(entry.windows);
    return agent && window ? [{ agent, window }] : [];
  });
  if (!rows.length) return null;
  return (
    <div className="sideusage" aria-label="Usage">
      <button className="sidehead link" onClick={open}><span>Usage</span><span>See all</span></button>
      {rows.map(({ agent, window }) => {
        const used = usedOf(window) ?? 0;
        return (
          <div key={agent.id} className={`rrow${used >= 90 ? " stop" : used >= 70 ? " warn" : ""}`} role="button" tabIndex={0} onClick={open}
            onKeyDown={(event) => { if (event.key === "Enter") open(); }}
            title={`${agent.name}: ${window.label}${window.detail ? ` (${window.detail})` : ""} ${used}% used${window.resetsAt ? `, resets ${resetsIn(window.resetsAt)}` : ""}`}>
            <span className="rfill" style={{ width: `${Math.max(3, used)}%` }} />
            <span className="rlabel trunc">{agent.name}</span>
            <span className="rval">{used}% <span>{window.label}</span></span>
          </div>
        );
      })}
    </div>
  );
}

function AccountCard({ agent, usage, status, refresh, fail }: { agent: Agent; usage: PlanUsage | undefined; status: ProviderStatus | undefined; refresh(): void; fail(error: unknown): void }) {
  const windows = usage?.windows ?? [];
  const named = !!agent.providerFamily;
  const signedOut = status?.signedIn === false || usage?.status === "signed-out";
  return (
    <li className="qcard">
      <div className="qhead">
        <b className="trunc">{agent.name.replace(/^.* · /, "")}</b>
        <span className="qsub trunc">{named ? agent.name.split(" · ")[0] : "Main sign-in"}</span>
        <span className="fill" />
        <span className={`qstate ${signedOut ? "warn" : usage?.status === "available" ? "ok" : ""}`}>{signedOut ? "Sign in needed" : status && !status.installed ? "Not installed" : usage ? statuses[usage.status] : "Checking…"}</span>
      </div>
      {windows.length > 0 ? (
        <div className="rows">{windows.map((window, index) => <WindowRow key={`${window.label}-${window.detail ?? ""}-${index}`} window={window} />)}</div>
      ) : usage?.message ? <p className="qnote">{usage.message}</p> : null}
      <div className="qfoot">
        {usage && <span>{usage.status === "stale" ? "Last reported" : "Checked"} {ago(usage.checkedAt)}</span>}
        <span className="fill" />
        {signedOut && named && (
          <button className="btn" onClick={() => void call("agents.openTerminal", { agentId: agent.id, purpose: "signIn" }).then(refresh).catch(fail)}>Sign in</button>
        )}
        {named && <button className="link" onClick={() => void call("agents.setAccountEnabled", { agentId: agent.id, enabled: false }).catch(fail)}>Hide</button>}
      </div>
    </li>
  );
}

function AddAccount({ maker, fail }: { maker: string; fail(error: unknown): void }) {
  const addable = ADDABLE[maker];
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  if (!addable) return null;
  if (!open) {
    return (
      <li>
        <button className="qadd" onClick={() => setOpen(true)}><Icon name="plus" /> {addable.label}</button>
      </li>
    );
  }
  return (
    <li className="qcard">
      <form className="qform" onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        void call("agents.addAccount", { provider: addable.provider, name })
          .then((settings) => {
            const added = settings.providerAccounts?.findLast((account) => account.provider === addable.provider);
            setName("");
            setOpen(false);
            // The new account signs in with its maker's own sign-in, in its own folder.
            if (added) return call("agents.openTerminal", { agentId: added.id, purpose: "signIn" });
          })
          .catch(fail)
          .finally(() => setBusy(false));
      }}>
        <b>{addable.label}</b>
        <input className="textfield" autoFocus aria-label="Account name" value={name} maxLength={40} placeholder="Name it, like Work or Personal" onChange={(event) => setName(event.target.value)} />
        {addable.note && <p className="qnote">{addable.note}</p>}
        <p className="qnote">After you add it, its maker's own sign-in opens. Arcex never sees the password.</p>
        <div className="btns">
          <button type="submit" className="btn primary" disabled={busy || !name.trim()}>{busy ? "Adding…" : "Add and sign in"}</button>
          <button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button>
        </div>
      </form>
    </li>
  );
}

export function PlanUsageView({ agents: configuredAgents, connected, manageAccounts, openHistory, fail = () => {} }: {
  agents: Agent[];
  connected: boolean;
  manageAccounts(): void;
  openHistory(): void;
  fail?(error: unknown): void;
}) {
  const { usage, checking, failed, refresh } = usePlanUsage();
  const [status, setStatus] = useState<ProviderStatus[] | null>(null);
  const agents = configuredAgents.filter((agent) => !agent.disabled);
  const ids = agents.map((agent) => agent.id).join();
  useEffect(() => {
    if (!connected) return;
    let current = true;
    void call("providers.status", {}).then((result) => { if (current) setStatus(result); }).catch(() => {});
    return () => { current = false; };
  }, [connected, ids]);
  const byAgent = new Map(usage?.map((entry) => [entry.agentId, entry]));
  const groups = new Map<string, { name: string; agents: Agent[] }>();
  for (const maker of ["anthropic", "openai", "google"]) groups.set(maker, { name: { anthropic: "Anthropic", openai: "OpenAI", google: "Google" }[maker]!, agents: [] });
  for (const agent of agents) {
    const maker = makerOf(agent.providerFamily ?? agent.id);
    if (!groups.has(maker.id)) groups.set(maker.id, { name: maker.name, agents: [] });
    groups.get(maker.id)!.agents.push(agent);
  }

  return (
    <section className="quota-view" aria-label="Accounts and usage">
      <div className="quota-content">
        <header className="qtop">
          <div>
            <h2>Accounts and usage</h2>
            <p>Every account you've signed in to, with all of its limits. Pick an account from the model menu under any message box, and run as many as you like at once.</p>
          </div>
          <button type="button" className="btn" disabled={checking || !connected} onClick={refresh}>
            <Icon name="reload" /> {checking ? "Checking…" : "Refresh"}
          </button>
        </header>
        {failed && <p role="alert" className="qnote">Couldn't check usage just now. {usage ? "Showing the last results." : ""}</p>}
        {[...groups.entries()].map(([id, group]) => (
          <section key={id} className="qgroup" aria-label={group.name}>
            <h3>{group.name} <span>{group.agents.length} {group.agents.length === 1 ? "account" : "accounts"}</span></h3>
            <ul className="qgrid">
              {group.agents.map((agent) => (
                <AccountCard key={agent.id} agent={agent} usage={byAgent.get(agent.id)} status={status?.find((entry) => entry.id === agent.id)} refresh={refresh} fail={fail} />
              ))}
              <AddAccount maker={id} fail={fail} />
            </ul>
          </section>
        ))}
        <div className="quota-links">
          <button type="button" className="link" onClick={manageAccounts}>Agent settings</button>
          <button type="button" className="link" onClick={openHistory}>Usage history</button>
        </div>
      </div>
    </section>
  );
}
