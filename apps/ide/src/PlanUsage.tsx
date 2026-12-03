import { useCallback, useEffect, useRef, useState } from "react";
import type { Agent, PlanUsage } from "@arcex/contracts";
import { Icon } from "./shared.tsx";
import { call } from "./store.ts";
import "./plan-usage.css";

const statuses = {
  available: "Available",
  stale: "Stale",
  unavailable: "Unavailable",
  unsupported: "Unsupported",
  "signed-out": "Signed out",
} satisfies Record<PlanUsage["status"], string>;

const timestamp = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });
const claudeUsageUrl = "https://claude.ai/settings/usage";

function UsageTime({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{timestamp.format(date)}</time>;
}

function AccountUsage({ agent, usage }: { agent: Agent; usage: PlanUsage | undefined }) {
  const windows = usage?.windows ?? [];
  const showClaudeLink = (agent.providerFamily ?? agent.id) === "claude" && (usage?.status === "unavailable" || usage?.status === "stale");
  return (
    <li className="card quota-account">
      <div className="quota-account-head">
        <h2>{agent.name}</h2>
        <span className="quota-status" data-status={usage?.status}>{usage ? statuses[usage.status] : "No data"}</span>
      </div>
      {usage?.message && <p>{usage.message}</p>}
      {windows.length ? (
        <ul className="quota-windows">
          {windows.map(({ label, remainingPercent, resetsAt, detail }, index) => (
            <li className="quota-window" key={`${label}-${index}`}>
              <div className="quota-window-head">
                <span>{label}</span>
                <strong>{remainingPercent === null ? "Remaining unknown" : `${percent.format(remainingPercent / 100)} left`}</strong>
              </div>
              {remainingPercent !== null && (
                <div className="quota-meter" aria-hidden="true"><span style={{ width: `${remainingPercent}%` }} /></div>
              )}
              <p>{resetsAt === null ? "Reset time unknown" : <>Reset time <UsageTime at={resetsAt} /></>}</p>
              {detail && <p>{detail}</p>}
            </li>
          ))}
        </ul>
      ) : !usage?.message && <p>No plan usage data for this account.</p>}
      {usage && <p className="quota-checked">{usage.status === "stale" ? "Last successful check" : "Checked"} <UsageTime at={usage.checkedAt} /></p>}
      {showClaudeLink && (
        <div>
          <a className="link" href={claudeUsageUrl} target="_blank" rel="noopener noreferrer" onClick={(event) => {
            if (window.arcex?.openExternal) {
              event.preventDefault();
              window.arcex.openExternal(claudeUsageUrl);
            }
          }}>Open Claude usage in browser</a>
          <p>Shows the Claude account signed in to your browser.{agent.providerFamily === "claude" && " Check that it matches this Arcex profile."}</p>
        </div>
      )}
    </li>
  );
}

export function PlanUsageView({ agents: configuredAgents, connected, manageAccounts, openHistory }: {
  agents: Agent[];
  connected: boolean;
  manageAccounts(): void;
  openHistory(): void;
}) {
  const [usage, setUsage] = useState<PlanUsage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const view = useRef<HTMLElement>(null);
  const agents = configuredAgents.filter((agent) => !agent.disabled);
  const accountIds = JSON.stringify(agents.map(({ id }) => id));

  const load = useCallback(async (refresh = false) => {
    const id = ++request.current;
    setBusy(true);
    setFailed(false);
    try {
      const result = await call("agents.planUsage", refresh ? { refresh: true } : {});
      if (request.current === id) setUsage(result);
    } catch {
      if (request.current === id) setFailed(true);
    } finally {
      if (request.current === id) setBusy(false);
    }
  }, []);

  useEffect(() => { view.current?.focus(); }, []);
  useEffect(() => {
    if (connected) void load();
    else setBusy(false);
    return () => { request.current++; };
  }, [accountIds, connected, load]);

  const byAgent = new Map(usage?.map((entry) => [entry.agentId, entry]));
  const initialCheck = connected && usage === null && !failed;

  return (
    <section className="quota-view" aria-label="Agent plan usage" ref={view} tabIndex={-1}>
      <div className="quota-content">
        <div className="quota-actions">
          <p>Remaining usage and reset times for your agent accounts.</p>
          <button type="button" className="btn" disabled={busy || !connected} onClick={() => void load(true)}>
            <Icon name="reload" /> {busy ? "Checking…" : "Refresh"}
          </button>
        </div>
        {failed && <p role="alert">Couldn’t check plan usage. {usage ? "Showing the last results. " : ""}Try refreshing.</p>}
        <p role="status" className={initialCheck ? "quota-pending" : "sronly"}>
          {busy || initialCheck ? "Checking agent plan usage…" : usage && connected && !failed ? "Plan usage checked." : ""}
        </p>
        {!initialCheck && (agents.length ? (
          <ul className="quota-accounts" aria-label="Agent accounts" aria-busy={busy}>
            {agents.map((agent) => <AccountUsage key={agent.id} agent={agent} usage={byAgent.get(agent.id)} />)}
          </ul>
        ) : <p className="quota-pending">No agent accounts configured.</p>)}
        <div className="quota-links">
          <button type="button" className="link" onClick={manageAccounts}>Manage agent accounts</button>
          <button type="button" className="link" onClick={openHistory}>Workspace usage history</button>
        </div>
      </div>
    </section>
  );
}
