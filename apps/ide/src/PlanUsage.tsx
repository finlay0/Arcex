// Accounts and usage: every agent account you've signed in to, grouped by maker, each with all of its plan windows
// (5-hour, weekly and any others) drawn as rings of what is left, and a way to add another account. Accounts run side
// by side, each as its maker's own CLI with its own sign-in kept by that CLI.
import { useEffect, useState } from "react";
import type { Agent, NamedProvider, PlanUsage, PlanUsageWindow, ProviderStatus } from "@arcex/contracts";
import { Icon } from "./shared.tsx";
import { call } from "./store.ts";
import { leftOf, makerOf, pace, resetsIn, tightest, usePlanUsage } from "./usage.ts";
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
  openai: { provider: "codex", label: "Add a ChatGPT account", note: "One ChatGPT login with a personal and a business workspace counts as two accounts: add one and pick the other workspace when ChatGPT asks." },
  google: { provider: "gemini", label: "Add a Google account", note: "Extra Google accounts run through Gemini CLI, which keeps each sign-in in its own folder. Antigravity holds one Google sign-in." },
};

const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
};

const PLANS: Record<string, string> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", team: "Business", business: "Business", enterprise: "Enterprise", edu: "Edu" };

/** "Arcex workspace · Business", or "Personal · Plus", from what Codex reports. */
function workspaceLabel(workspace: PlanUsage["workspace"]): string | null {
  if (!workspace) return null;
  const plan = workspace.plan ? PLANS[workspace.plan.toLowerCase()] ?? workspace.plan.charAt(0).toUpperCase() + workspace.plan.slice(1) : null;
  const place = workspace.name ? `${workspace.name} workspace` : plan && /^(free|go|plus|pro)$/i.test(workspace.plan ?? "") ? "Personal" : null;
  return [place, plan].filter(Boolean).join(" · ") || null;
}

const toneOf = (left: number | null) => left === null ? "" : left <= 10 ? "stop" : left <= 30 ? "warn" : "";

/**
 * One plan window as a ring of what is left. The small dot marks how much of the window's time is left: when the ring
 * falls short of the dot, the account is using its limit faster than it refills.
 */
export function Gauge({ window, size = 76, now = Date.now() }: { window: PlanUsageWindow; size?: number; now?: number }) {
  const left = leftOf(window);
  const stroke = size >= 60 ? 6 : size >= 30 ? 4 : 3;
  const radius = (size - stroke) / 2;
  const around = 2 * Math.PI * radius;
  const time = pace(window, now);
  const dot = time === null ? null : { x: size / 2 + radius * Math.sin(time.timeLeft * 2 * Math.PI), y: size / 2 - radius * Math.cos(time.timeLeft * 2 * Math.PI) };
  const hot = time !== null && left !== null && left < time.timeLeft * 100 - 8;
  return (
    <svg className={`gauge ${toneOf(left)}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle className="gtrack" cx={size / 2} cy={size / 2} r={radius} strokeWidth={stroke} />
      {left !== null && left > 0 && (
        <circle
          className="garc"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeWidth={stroke}
          strokeDasharray={`${(around * left) / 100} ${around}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      )}
      {dot && size >= 30 && <circle className={hot ? "gpace hot" : "gpace"} cx={dot.x} cy={dot.y} r={stroke / 2 + 1.5} />}
    </svg>
  );
}

function windowTitle(window: PlanUsageWindow, now: number) {
  const left = leftOf(window);
  const time = pace(window, now);
  const parts = [`${window.label}${window.detail ? ` (${window.detail})` : ""}: ${left === null ? "not reported" : `${left}% left`}`];
  if (window.resetsAt) parts.push(`resets ${new Date(window.resetsAt).toLocaleString()}`);
  if (time && left !== null) parts.push(left < time.timeLeft * 100 - 8 ? "using it faster than it refills" : "on pace to last until it resets");
  return parts.join(" · ");
}

/** A ring with its number inside, its window below, and when it resets. */
function WindowDial({ window, now }: { window: PlanUsageWindow; now: number }) {
  const left = leftOf(window);
  const reset = resetsIn(window.resetsAt, now);
  return (
    <div className="dial" title={windowTitle(window, now)}>
      <div className="dialring">
        <Gauge window={window} now={now} />
        <span className="dialnum"><b>{left === null ? "–" : left}</b>{left !== null && <i>%</i>}<small>left</small></span>
      </div>
      <span className="diallabel trunc">{window.label}</span>
      <span className="dialdetail trunc">{window.detail ?? " "}</span>
      <span className="dialreset">{reset ? `resets ${reset}` : " "}</span>
    </div>
  );
}

/** A plan window as a meter row of what is left, for the details rail. */
export function WindowRow({ window }: { window: PlanUsageWindow }) {
  const now = Date.now();
  const left = leftOf(window);
  const reset = resetsIn(window.resetsAt, now);
  return (
    <div className="rrow qrow" title={windowTitle(window, now)}>
      <span className="qmini"><Gauge window={window} size={18} now={now} /></span>
      <span className="rlabel">{window.label}{window.detail && <span className="qdetail"> · {window.detail}</span>}</span>
      <span className="rval">{left === null ? "?" : `${left}%`} <span>left{reset ? ` · ${reset.replace(/^in /, "")}` : ""}</span></span>
    </div>
  );
}

function AccountCard({ agent, usage, status, best, refresh, fail }: { agent: Agent; usage: PlanUsage | undefined; status: ProviderStatus | undefined; best: boolean; refresh(): void; fail(error: unknown): void }) {
  const now = Date.now();
  const windows = usage?.windows ?? [];
  const named = !!agent.providerFamily;
  const reported = windows.length > 0;
  const signedOut = !reported && (status?.signedIn === false || usage?.status === "signed-out");
  return (
    <li className={best ? "qcard best" : "qcard"}>
      <div className="qhead">
        <b className="trunc">{agent.name.replace(/^.* · /, "")}</b>
        <span className="qsub trunc">{named ? agent.name.split(" · ")[0] : "Main sign-in"}</span>
        <span className="fill" />
        {best && <span className="qstate best" title="The account in this group with the most room left">Most room</span>}
        <span className={`qstate ${signedOut ? "warn" : usage?.status === "available" ? "ok" : ""}`}>{signedOut ? "Sign in needed" : status && !status.installed ? "Not installed" : usage ? statuses[usage.status] : "Checking…"}</span>
      </div>
      {workspaceLabel(usage?.workspace) && <span className="qspace trunc" title="The ChatGPT workspace and plan this account is signed in to">{workspaceLabel(usage?.workspace)}</span>}
      {reported ? (
        <div className={`dials n${Math.min(windows.length, 4)}`}>
          {windows.map((window, index) => <WindowDial key={`${window.label}-${window.detail ?? ""}-${index}`} window={window} now={now} />)}
        </div>
      ) : usage?.message ? <p className="qnote">{usage.message}</p> : <div className="dials empty"><span className="qnote">{usage ? "No limits reported." : "Checking limits…"}</span></div>}
      <div className="qfoot">
        {usage && <span>{usage.status === "stale" ? "Last reported" : "Checked"} {ago(usage.checkedAt)}</span>}
        <span className="fill" />
        {named && signedOut && (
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
        <button className="qadd" onClick={() => setOpen(true)}><span className="qaddring"><Icon name="plus" /></span>{addable.label}</button>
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

/** The sidebar's glance: each enabled account as a small ring of its closest limit. Opens the full page. */
export function SideUsage({ agents, open }: { agents: Agent[]; open(): void }) {
  const { usage } = usePlanUsage();
  const now = Date.now();
  const rows = (usage ?? []).flatMap((entry) => {
    const agent = agents.find((candidate) => candidate.id === entry.agentId && !candidate.disabled);
    const window = tightest(entry.windows);
    return agent && window ? [{ agent, window }] : [];
  });
  if (!rows.length) return null;
  return (
    <div className="sideusage" aria-label="Usage">
      <button className="sidehead" onClick={open}><span>Usage</span><span className="sidelink">See all</span></button>
      {rows.map(({ agent, window }) => {
        const left = leftOf(window);
        return (
          <button key={agent.id} className={`siderow ${toneOf(left)}`} onClick={open} title={`${agent.name} · ${windowTitle(window, now)}`}>
            <Gauge window={window} size={18} now={now} />
            <span className="trunc">{agent.name}</span>
            <span className="sideval">{left === null ? "?" : `${left}%`}<span> {window.label === "Weekly" ? "wk" : window.label === "5-hour" ? "5h" : window.label}</span></span>
          </button>
        );
      })}
    </div>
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
  /** In a group of several reporting accounts, the one whose closest limit has the most left. */
  const roomiest = (group: Agent[]) => {
    const scored = group.flatMap((agent) => {
      const window = tightest(byAgent.get(agent.id)?.windows ?? []);
      const left = window ? leftOf(window) : null;
      return left === null ? [] : [{ id: agent.id, left }];
    });
    if (scored.length < 2) return null;
    const top = scored.reduce((best, entry) => (entry.left > best.left ? entry : best));
    return scored.filter((entry) => entry.left === top.left).length === 1 ? top.id : null;
  };

  return (
    <section className="quota-view" aria-label="Accounts and usage">
      <div className="quota-content">
        <header className="qtop">
          <div>
            <h2>Accounts and usage</h2>
            <p>What each account has left before its limits reset. The dot on a ring marks how much of that window's time is left: a ring that falls short of its dot is running out faster than it refills.</p>
          </div>
          <button type="button" className="btn" disabled={checking || !connected} onClick={refresh}>
            <Icon name="reload" /> {checking ? "Checking…" : "Refresh"}
          </button>
        </header>
        {failed && <p role="alert" className="qnote">Couldn't check usage just now. {usage ? "Showing the last results." : ""}</p>}
        {[...groups.entries()].map(([id, group]) => {
          const best = roomiest(group.agents);
          return (
            <section key={id} className="qgroup" aria-label={group.name}>
              <h3>{group.name} <span>{group.agents.length} {group.agents.length === 1 ? "account" : "accounts"}</span></h3>
              <ul className="qgrid">
                {group.agents.map((agent) => (
                  <AccountCard key={agent.id} agent={agent} usage={byAgent.get(agent.id)} status={status?.find((entry) => entry.id === agent.id)} best={agent.id === best} refresh={refresh} fail={fail} />
                ))}
                <AddAccount maker={id} fail={fail} />
              </ul>
            </section>
          );
        })}
        <div className="quota-links">
          <button type="button" className="link" onClick={manageAccounts}>Agent settings</button>
          <button type="button" className="link" onClick={openHistory}>Usage history</button>
        </div>
      </div>
    </section>
  );
}
