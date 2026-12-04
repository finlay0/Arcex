// Accounts and usage. Each account's limits are drawn as stacked rings, one inside the other: the outer ring is the
// longest window (weekly), the inner one the shortest (5-hour). Hovering a ring names it. The same rings sit in the
// sidebar, under the message box and on the Usage page, which adds resets, renaming and new accounts. Accounts run side
// by side, each as its maker's own CLI with its own sign-in kept by that CLI.
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { Agent, NamedProvider, PlanUsage, PlanUsageWindow, ProviderStatus } from "@arcex/contracts";
import { Icon, contextMenu } from "./shared.tsx";
import { call } from "./store.ts";
import { LENGTHS, checkUsage, leftOf, makerOf, pace, resetsIn, tightest, usePlanUsage } from "./usage.ts";
import "./plan-usage.css";

const PLANS: Record<string, string> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", max: "Max", team: "Business", business: "Business", enterprise: "Enterprise", edu: "Edu" };
const planName = (plan: string | null) => plan ? PLANS[plan.toLowerCase()] ?? plan.charAt(0).toUpperCase() + plan.slice(1) : null;
const MAKER_RESETS: Record<string, string> = { claude: "Claude Code", antigravity: "Antigravity", gemini: "Gemini CLI" };

/** "Arcex workspace · Business", "Plus", "Max": the account's workspace and plan, as its maker reports them. */
export function workspaceLabel(workspace: PlanUsage["workspace"]): string | null {
  if (!workspace) return null;
  return [workspace.name ? `${workspace.name} workspace` : null, planName(workspace.plan)].filter(Boolean).join(" · ") || null;
}

/** What to call an account: its own name, or for the main sign-in, the workspace or plan it reports. */
export function accountTitle(agent: Agent, usage: PlanUsage | undefined): string {
  if (agent.providerFamily) return agent.name;
  const workspace = usage?.workspace;
  const extra = workspace?.name ?? planName(workspace?.plan ?? null);
  return extra ? `${agent.name} · ${extra}` : agent.name;
}

const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
};
const toneOf = (left: number | null) => left === null ? "" : left <= 10 ? "stop" : left <= 30 ? "warn" : "";
const lengthOf = (window: PlanUsageWindow) => LENGTHS[window.label] ?? Number.MAX_SAFE_INTEGER;
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function windowText(window: PlanUsageWindow, now = Date.now()) {
  const left = leftOf(window);
  const reset = resetsIn(window.resetsAt, now);
  return {
    name: `${window.label}${window.detail && window.detail !== "Codex" ? ` · ${window.detail}` : ""}`,
    left: left === null ? "not reported" : `${left}% left`,
    reset: reset ? `resets ${reset}` : null,
  };
}

/** The windows to draw as rings, outermost first. With room for fewer rings, the tightest of each length is kept. */
function ringsOf(windows: PlanUsageWindow[], max: number): PlanUsageWindow[] {
  const sorted = [...windows].sort((a, b) => lengthOf(b) - lengthOf(a));
  if (sorted.length <= max) return sorted;
  const byLength = new Map<number, PlanUsageWindow>();
  for (const window of sorted) {
    const length = lengthOf(window);
    const held = byLength.get(length);
    if (!held || (leftOf(window) ?? 101) < (leftOf(held) ?? 101)) byLength.set(length, window);
  }
  return [...byLength.values()].sort((a, b) => lengthOf(b) - lengthOf(a)).slice(0, max);
}

/**
 * An account's limits as rings inside one another. Hovering a ring shows which limit it is, what's left and when it
 * resets. `max` caps the rings for small sizes; the tightest limit of each length is kept.
 */
export function StackRings({ windows, size = 22, max, signedOut = false }: { windows: PlanUsageWindow[]; size?: number; max?: number; signedOut?: boolean }) {
  const [tip, setTip] = useState<{ index: number; x: number; y: number } | null>(null);
  const rings = ringsOf(windows, max ?? (size >= 48 ? 4 : 2));
  const stroke = size >= 48 ? 5 : size >= 30 ? 3.2 : 2.4;
  const gap = size >= 48 ? 2.5 : 1.4;
  const outer = size / 2 - stroke / 2;
  const now = Date.now();
  const hover = (index: number) => (event: ReactMouseEvent) => {
    const box = (event.currentTarget as SVGElement).ownerSVGElement!.getBoundingClientRect();
    setTip({ index, x: Math.max(8, box.left - 4), y: box.top - 6 });
  };
  const shown = tip ? rings[tip.index] : undefined;
  const text = shown ? windowText(shown, now) : null;
  return (
    <span className={signedOut ? "stack out" : "stack"} onMouseLeave={() => setTip(null)}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        {(rings.length ? rings : [null]).map((window, index) => {
          const radius = outer - index * (stroke + gap);
          if (radius <= stroke / 2) return null;
          const left = window ? leftOf(window) : null;
          const around = 2 * Math.PI * radius;
          return (
            <g key={index} className={`sring ${toneOf(left)}${tip?.index === index ? " on" : ""}`}>
              <circle className="rtrack" cx={size / 2} cy={size / 2} r={radius} strokeWidth={stroke} />
              {left !== null && left > 0 && (
                <circle className="rarc" cx={size / 2} cy={size / 2} r={radius} strokeWidth={stroke} strokeDasharray={`${(around * left) / 100} ${around}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
              )}
              {window && <circle className="rhit" cx={size / 2} cy={size / 2} r={radius} strokeWidth={stroke + gap} onMouseEnter={hover(index)} onMouseMove={hover(index)} />}
            </g>
          );
        })}
      </svg>
      {text && tip && (
        <span className="ringtip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
          <b>{text.name}</b> · {text.left}{text.reset && <span> · {text.reset}</span>}
        </span>
      )}
    </span>
  );
}

/** One plan window as a row: its name, what's left and when it resets. */
export function WindowRow({ window }: { window: PlanUsageWindow }) {
  const now = Date.now();
  const text = windowText(window, now);
  const left = leftOf(window);
  const time = pace(window, now);
  const hot = time !== null && left !== null && left < time.timeLeft * 100 - 8;
  return (
    <div className={`wrow ${toneOf(left)}`} title={hot ? "Running out faster than it refills" : undefined}>
      <span className="wbar"><span style={{ width: `${left ?? 0}%` }} /></span>
      <span className="wname trunc">{text.name}</span>
      <span className="wleft">{left === null ? "?" : `${left}%`}{hot && <i className="hot" aria-label="running out faster than it refills" />}</span>
      <span className="wreset">{text.reset ?? ""}</span>
    </div>
  );
}

/** Spends one earned reset after the user confirms, and says what happened. */
export async function applyReset(agent: Agent, fail: (error: unknown) => void): Promise<string | null> {
  try {
    const { outcome } = await call("agents.applyReset", { agentId: agent.id });
    return outcome === "reset" ? `Reset applied to ${agent.name}.` : outcome === "nothingToReset" ? `${agent.name} has nothing to reset right now, so no reset was used.` : outcome === "noCredit" ? `${agent.name} has no resets left.` : "That reset was already applied.";
  } catch (error) {
    fail(error);
    return null;
  }
}

/** What an account has in resets, and the button to use one where the maker allows it. */
function ResetsLine({ agent, usage, fail, notify }: { agent: Agent; usage: PlanUsage | undefined; fail(error: unknown): void; notify(text: string): void }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const family = agent.providerFamily ?? agent.id;
  const resets = usage?.resets;
  if (!resets) {
    if (usage?.status !== "available") return null;
    return <p className="qresets muted">Resets: {MAKER_RESETS[family] ?? agent.name} doesn't report them to Arcex yet.</p>;
  }
  const next = resets.credits.map((credit) => credit.expiresAt).filter((at): at is number => at !== null).sort((a, b) => a - b)[0];
  return (
    <div className="qresets">
      <span>{resets.available ? `${resets.available} ${resets.available === 1 ? "reset" : "resets"} available${next ? ` · next expires ${day(next)}` : ""}` : "No resets available"}</span>
      {resets.available > 0 && family === "codex" && (
        <button className={armed ? "btn primary" : "btn"} disabled={busy} onBlur={() => setArmed(false)} onClick={() => {
          if (!armed) return setArmed(true);
          setArmed(false);
          setBusy(true);
          void applyReset(agent, fail).then((text) => { if (text) notify(text); }).finally(() => setBusy(false));
        }}>{busy ? "Resetting…" : armed ? "Click again to use one" : "Use a reset"}</button>
      )}
    </div>
  );
}

function AccountCard({ agent, usage, status, best, fail, notify }: { agent: Agent; usage: PlanUsage | undefined; status: ProviderStatus | undefined; best: boolean; fail(error: unknown): void; notify(text: string): void }) {
  const windows = usage?.windows ?? [];
  const named = !!agent.providerFamily;
  const reported = windows.length > 0;
  const signedOut = !reported && (status?.signedIn === false || usage?.status === "signed-out");
  const [renaming, setRenaming] = useState(false);
  const space = workspaceLabel(usage?.workspace);
  return (
    <li className={best ? "qcard best" : "qcard"}>
      <div className="qtopline">
        <StackRings windows={windows} size={56} signedOut={signedOut} />
        <div className="qtitle">
          {renaming ? (
            <input className="textfield" autoFocus aria-label="Account name" defaultValue={agent.name.replace(/^.* · /, "")} maxLength={40}
              onBlur={(event) => {
                const name = event.currentTarget.value.trim();
                if (name && name !== agent.name.replace(/^.* · /, "")) void call("agents.renameAccount", { agentId: agent.id, name }).catch(fail);
                setRenaming(false);
              }}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") setRenaming(false); }} />
          ) : <b className="trunc" title={accountTitle(agent, usage)}>{accountTitle(agent, usage)}</b>}
          <span className="qsub trunc">{(named ? [space ?? "Its own sign-in"] : [usage?.workspace?.name ? planName(usage.workspace.plan) : null, "Main sign-in"]).filter(Boolean).join(" · ")}</span>
        </div>
        <span className="qbadges">
          {best && <span className="qstate best" title="The account in this group with the most room left">Most room</span>}
          <span className={`qstate ${signedOut ? "warn" : usage?.status === "available" ? "ok" : ""}`}>{signedOut ? "Sign in needed" : status && !status.installed ? "Not installed" : usage?.status === "available" ? "Live" : usage?.status === "stale" ? "Last known" : usage ? "Not reported" : "Checking…"}</span>
        </span>
      </div>
      {reported ? (
        <div className="wrows">{[...windows].sort((a, b) => lengthOf(a) - lengthOf(b)).map((window, index) => <WindowRow key={`${window.label}-${window.detail ?? ""}-${index}`} window={window} />)}</div>
      ) : usage?.message ? <p className="qnote">{usage.message}</p> : null}
      <ResetsLine agent={agent} usage={usage} fail={fail} notify={notify} />
      <div className="qfoot">
        {usage && <span>{usage.status === "stale" ? "Last reported" : "Checked"} {ago(usage.checkedAt)}</span>}
        <span className="fill" />
        {named && signedOut && <button className="btn" onClick={() => void call("agents.openTerminal", { agentId: agent.id, purpose: "signIn" }).catch(fail)}>Sign in</button>}
        {named && <button className="link" onClick={() => setRenaming(true)}>Rename</button>}
        {named && <button className="link" onClick={() => void call("agents.setAccountEnabled", { agentId: agent.id, enabled: false }).catch(fail)}>Hide</button>}
      </div>
    </li>
  );
}

const ADDABLE: Record<string, { provider: NamedProvider; label: string; note?: string }> = {
  anthropic: { provider: "claude", label: "Add a Claude account" },
  openai: { provider: "codex", label: "Add a ChatGPT account", note: "A personal and a business workspace count as two accounts: pick the other one when ChatGPT asks." },
  google: { provider: "gemini", label: "Add another Google account", note: "Antigravity holds one Google sign-in. Another Google account runs through Gemini CLI, which doesn't report its limits." },
};

/** One click: the account is added, named from its workspace or plan once signed in, and its maker's sign-in opens. */
function AddAccount({ maker, fail }: { maker: string; fail(error: unknown): void }) {
  const addable = ADDABLE[maker];
  const [busy, setBusy] = useState(false);
  if (!addable) return null;
  return (
    <li>
      <button className="qadd" disabled={busy} onClick={() => {
        setBusy(true);
        void call("agents.addAccount", { provider: addable.provider })
          .then((settings) => {
            const added = settings.providerAccounts?.findLast((account) => account.provider === addable.provider);
            if (added) return call("agents.openTerminal", { agentId: added.id, purpose: "signIn" });
          })
          .catch(fail)
          .finally(() => setBusy(false));
      }}>
        <span className="qaddring"><Icon name="plus" /></span>
        <span>{busy ? "Opening sign-in…" : addable.label}</span>
        {addable.note && <small>{addable.note}</small>}
      </button>
    </li>
  );
}

/** Accounts with limits to show: everything enabled except agents that never report any. */
function accountsOf(agents: Agent[], usage: PlanUsage[] | null) {
  const byAgent = new Map(usage?.map((entry) => [entry.agentId, entry]));
  return agents.filter((agent) => !agent.disabled && byAgent.get(agent.id)?.status !== "unsupported").map((agent) => ({ agent, usage: byAgent.get(agent.id) }));
}

const SIDE_ROWS = 5;

/**
 * The sidebar's usage: one row per account with its rings and what's left of its closest limit. Hovering a row shows
 * every limit and its resets; right-click for actions. Past five accounts, the rest fold under "more".
 */
export function SideUsage({ agents, open, fail }: { agents: Agent[]; open(): void; fail(error: unknown): void }) {
  const { usage, notice, notify } = usePlanUsage();
  const [all, setAll] = useState(false);
  const [peek, setPeek] = useState<{ agentId: string; x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const rows = accountsOf(agents, usage).filter(({ usage: entry }) => entry);
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, SIDE_ROWS);
  const peeked = peek ? rows.find((row) => row.agent.id === peek.agentId) : undefined;
  return (
    <div className="sideusage" aria-label="Usage">
      <button className="sidehead" onClick={open}><span>Usage</span><span className="sidelink">See all</span></button>
      {notice && <p className="sidenotice" role="status">{notice}</p>}
      {shown.map(({ agent, usage: entry }) => {
        const windows = entry?.windows ?? [];
        const close = tightest(windows);
        const left = close ? leftOf(close) : null;
        const signedOut = entry?.status === "signed-out";
        const menu = [
          { label: "Open usage", run: open },
          { label: "Check again now", run: () => void checkUsage(true) },
          ...(entry?.resets?.available && (agent.providerFamily ?? agent.id) === "codex"
            ? [{ label: `Use a reset (${entry.resets.available} left)`, danger: true, run: () => void applyReset(agent, fail).then((text) => { if (text) notify(text); }) }]
            : []),
          ...(agent.providerFamily ? [{ label: signedOut ? "Sign in" : "Sign in again", run: () => void call("agents.openTerminal", { agentId: agent.id, purpose: "signIn" }).catch(fail) }] : []),
        ];
        return (
          <button
            key={agent.id}
            className={`siderow ${toneOf(left)}${signedOut ? " out" : ""}`}
            onClick={open}
            onContextMenu={(event) => { clearTimeout(timer.current); setPeek(null); contextMenu(menu)(event); }}
            onMouseEnter={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              clearTimeout(timer.current);
              timer.current = setTimeout(() => setPeek({ agentId: agent.id, x: box.right + 8, y: box.top }), 350);
            }}
            onMouseLeave={() => { clearTimeout(timer.current); setPeek(null); }}
          >
            <StackRings windows={windows} size={20} signedOut={signedOut} />
            <span className="trunc">{accountTitle(agent, entry)}</span>
            <span className="sideval">{signedOut ? "Sign in" : left === null ? "–" : `${left}%`}</span>
          </button>
        );
      })}
      {rows.length > SIDE_ROWS && (
        <button className="sidemore" onClick={() => setAll(!all)}>{all ? "Show fewer" : `${rows.length - SIDE_ROWS} more`}</button>
      )}
      {peeked && peek && (
        <div className="peek" style={{ left: peek.x, top: Math.min(peek.y, window.innerHeight - 260) }} role="tooltip">
          <b>{accountTitle(peeked.agent, peeked.usage)}</b>
          {workspaceLabel(peeked.usage?.workspace) && <span className="peeksub">{workspaceLabel(peeked.usage?.workspace)}</span>}
          {peeked.usage?.windows.length
            ? <div className="wrows">{[...peeked.usage.windows].sort((a, b) => lengthOf(a) - lengthOf(b)).map((window, index) => <WindowRow key={index} window={window} />)}</div>
            : <span className="peeksub">{peeked.usage?.message ?? "Checking…"}</span>}
          {peeked.usage?.resets && <span className="peeksub">{peeked.usage.resets.available ? `${peeked.usage.resets.available} resets available` : "No resets available"}</span>}
          <span className="peekfoot">{peeked.usage ? `Checked ${ago(peeked.usage.checkedAt)} · ` : ""}right-click for more</span>
        </div>
      )}
    </div>
  );
}

/** The rings for the account a message will go to, beside the model menu under the message box. */
export function AccountRings({ agentId }: { agentId: string }) {
  const { usage } = usePlanUsage();
  const entry = usage?.find((candidate) => candidate.agentId === agentId);
  if (!entry?.windows.length) return null;
  return <span className="composerrings"><StackRings windows={entry.windows} size={20} /></span>;
}

export function PlanUsageView({ agents: configuredAgents, connected, manageAccounts, openHistory, fail = () => {} }: {
  agents: Agent[];
  connected: boolean;
  manageAccounts(): void;
  openHistory(): void;
  fail?(error: unknown): void;
}) {
  const { usage, checking, failed, refresh, notice, notify } = usePlanUsage();
  const [status, setStatus] = useState<ProviderStatus[] | null>(null);
  const agents = configuredAgents.filter((agent) => !agent.disabled);
  const ids = agents.map((agent) => agent.id).join();
  useEffect(() => {
    if (!connected) return;
    let current = true;
    void call("providers.status", {}).then((result) => { if (current) setStatus(result); }).catch(() => {});
    return () => { current = false; };
  }, [connected, ids]);
  const shown = accountsOf(agents, usage);
  const quiet = agents.filter((agent) => usage?.find((entry) => entry.agentId === agent.id)?.status === "unsupported");
  const groups = new Map<string, { name: string; rows: typeof shown }>();
  for (const maker of ["anthropic", "openai", "google"]) groups.set(maker, { name: { anthropic: "Anthropic", openai: "OpenAI", google: "Google" }[maker]!, rows: [] });
  for (const row of shown) {
    const maker = makerOf(row.agent.providerFamily ?? row.agent.id);
    if (!groups.has(maker.id)) groups.set(maker.id, { name: maker.name, rows: [] });
    groups.get(maker.id)!.rows.push(row);
  }
  /** In a group of several reporting accounts, the one whose closest limit has the most left. */
  const roomiest = (rows: typeof shown) => {
    const scored = rows.flatMap(({ agent, usage: entry }) => {
      const window = tightest(entry?.windows ?? []);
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
            <p>Each ring is a limit, the outer one the longest. Hover a ring to see which. Usage updates after every turn.</p>
          </div>
          <button type="button" className="btn" disabled={checking || !connected} onClick={refresh}>
            <Icon name="reload" /> {checking ? "Checking…" : "Refresh"}
          </button>
        </header>
        {notice && <p role="status" className="qnotice">{notice}</p>}
        {failed && <p role="alert" className="qnote">Couldn't check usage just now. {usage ? "Showing the last results." : ""}</p>}
        {[...groups.entries()].map(([id, group]) => {
          const best = roomiest(group.rows);
          return (
            <section key={id} className="qgroup" aria-label={group.name}>
              <h3>{group.name} <span>{group.rows.length} {group.rows.length === 1 ? "account" : "accounts"}</span></h3>
              <ul className="qgrid">
                {group.rows.map(({ agent, usage: entry }) => (
                  <AccountCard key={agent.id} agent={agent} usage={entry} status={status?.find((candidate) => candidate.id === agent.id)} best={agent.id === best} fail={fail} notify={notify} />
                ))}
                <AddAccount maker={id} fail={fail} />
              </ul>
            </section>
          );
        })}
        {quiet.length > 0 && <p className="qnote">{quiet.map((agent) => agent.name).join(", ")} {quiet.length === 1 ? "doesn't" : "don't"} report plan limits, so {quiet.length === 1 ? "it isn't" : "they aren't"} listed here.</p>}
        <div className="quota-links">
          <button type="button" className="link" onClick={manageAccounts}>Agent settings</button>
          <button type="button" className="link" onClick={openHistory}>Usage history</button>
        </div>
      </div>
    </section>
  );
}

/** Every account's resets in one list, for Settings › Usage. */
export function ResetsPanel({ agents, fail }: { agents: Agent[]; fail(error: unknown): void }) {
  const { usage, notice, notify } = usePlanUsage();
  const rows = accountsOf(agents, usage).filter(({ usage: entry }) => entry?.status === "available");
  if (!rows.length) return null;
  return (
    <div className="resetspanel">
      {notice && <p role="status" className="qnotice">{notice}</p>}
      {rows.map(({ agent, usage: entry }) => (
        <div key={agent.id} className="resetrow">
          <StackRings windows={entry!.windows} size={22} />
          <b className="trunc">{accountTitle(agent, entry)}</b>
          <ResetsLine agent={agent} usage={entry} fail={fail} notify={notify} />
        </div>
      ))}
    </div>
  );
}
