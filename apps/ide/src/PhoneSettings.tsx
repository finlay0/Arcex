import { useEffect, useState } from "react";
import type { PhoneStatus, Project, Thread } from "@arcex/contracts";
import { call } from "./store.ts";

export function PhoneSettings({ threads, projects, fail }: { threads: Thread[]; projects: Project[]; fail(error: unknown): void }) {
  const [status, setStatus] = useState<PhoneStatus | null>();
  const [host, setHost] = useState("");
  const [threadId, setThreadId] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (busy) return;
    let live = true;
    const refresh = () => call("phone.status", {}).then((next) => {
      if (!live) return;
      setStatus(next);
      if (!next || next.paired) setCode("");
    }).catch((error) => { if (live) fail(error); });
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { live = false; clearInterval(timer); };
  }, [busy]);
  const name = (thread: Thread) => [projects.find((item) => item.id === thread.projectId)?.name, thread.title].join(" · ");
  const selected = threads.find((thread) => thread.id === status?.threadId);
  const toggle = async () => {
    setBusy(true);
    try {
      if (status) {
        await call("phone.revoke", {});
        setCode("");
        setStatus(null);
      } else {
        const paired = await call("phone.start", { threadId, host: host.trim().toLowerCase() });
        setCode(paired.code);
        setStatus(paired);
      }
    } catch (error) { fail(error); }
    finally { setBusy(false); }
  };
  return <>
    <h2 className="sub2">Phone companion</h2>
    <div className="card"><div className="srow cconn">
      <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        <b>{status?.paired ? "One phone connected" : status ? "Waiting for a phone" : "Private connection"}</b>
        <p>Share one chat’s status, recent file names and eligible permission requests. A paired phone can stop the turn, answer one-time requests and queue full-access messages that use your plan. Keep this computer awake and Arcex running.</p>
        <details>
          <summary>Set up private HTTPS</summary>
          <p>Use a trusted computer and phone on the same private Tailscale network. Use a dedicated host name with no other web apps or public Funnel. Enable HTTPS in Tailscale. Use an untagged phone signed in to Tailscale.</p>
          <p>On the computer run <code>tailscale serve http://127.0.0.1:4519</code> and keep it running. Use only this companion port. Enter the full DNS name it displays, without https:// or a path. Stop the proxy with Ctrl+C when finished.</p>
          <p>Choose a chat and create a code. On your phone visit the HTTPS address and enter the code within two minutes. Access expires after eight hours or when Arcex quits or loses account access.</p>
        </details>
        {status ? <>
          <p>{selected ? name(selected) : "Chat unavailable"}</p>
          <p>https://{status.host} · Expires {new Date(status.expiresAt).toLocaleTimeString()}</p>
          {!status.paired && (code ? <p>One-time code <b className="mono">{code}</b></p> : <p>Cancel and start again to get a new code.</p>)}
        </> : <div style={{ display: "grid", gap: 8, marginTop: 12 }}>
          <input className="textfield" aria-label="Tailscale DNS name" placeholder="computer.network.ts.net" value={host} maxLength={150} onChange={(event) => setHost(event.target.value)} />
          <select className="textfield" aria-label="Chat to share" value={threadId} onChange={(event) => setThreadId(event.target.value)}>
            <option value="">Choose a chat</option>
            {threads.filter((thread) => !thread.archived).map((thread) => <option key={thread.id} value={thread.id}>{name(thread)}</option>)}
          </select>
        </div>}
      </div>
      <div className="control"><button className="btn" disabled={busy || status === undefined || (!status && (!host.trim() || !threadId))} onClick={() => void toggle()}>
        {status?.paired ? "Revoke access" : status ? "Cancel pairing" : "Create code"}
      </button></div>
    </div></div>
  </>;
}
