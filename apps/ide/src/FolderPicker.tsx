// D12: choosing a folder on the engine's computer. The desktop's own folder dialog only sees this computer, so windows
// on another computer (and the client opened in a plain browser) choose here instead, from the engine's own folders.
import { useEffect, useState } from "react";
import type { FolderList } from "@arcex/contracts";
import { Icon } from "./shared.tsx";
import { call } from "./store.ts";

type Ask = { title: string; resolve(path: string | null): void };
let ask: ((request: Ask) => void) | null = null;

/** A folder from the desktop's dialog where it can see the engine's files, else from Arcex's own chooser. */
export function chooseFolder(title = "Choose your project folder"): Promise<string | null> {
  if (window.arcex?.pickFolder) return window.arcex.pickFolder(title);
  return new Promise((resolve) => (ask ? ask({ title, resolve }) : resolve(null)));
}

/** Mounted once in the app; shows the chooser when asked. */
export function FolderPickerHost() {
  const [request, setRequest] = useState<Ask | null>(null);
  useEffect(() => {
    ask = (next) => setRequest((current) => {
      current?.resolve(null);
      return next;
    });
    return () => {
      ask = null;
    };
  }, []);
  if (!request) return null;
  const finish = (path: string | null) => {
    request.resolve(path);
    setRequest(null);
  };
  return <FolderPicker title={request.title} finish={finish} />;
}

function FolderPicker({ title, finish }: { title: string; finish(path: string | null): void }) {
  const [list, setList] = useState<FolderList | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const open = (path?: string) =>
    call("machine.folders", path ? { path } : {})
      .then((next) => {
        setList(next);
        setTyped(next.path);
        setError(null);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  useEffect(() => {
    void open();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && finish(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="palette-back" onMouseDown={(event) => event.target === event.currentTarget && finish(null)}>
      <div className="palette folderpick" role="dialog" aria-label={title}>
        <h2>{title}</h2>
        {window.arcex?.remote && <p className="muted">Folders on {window.arcex.remote}.</p>}
        <form
          className="fprow"
          onSubmit={(event) => {
            event.preventDefault();
            void open(typed.trim());
          }}
        >
          <button type="button" className="icon" aria-label="Up one folder" title="Up one folder" disabled={!list?.parent} onClick={() => list?.parent && void open(list.parent)}>
            <Icon name="back" />
          </button>
          <input className="textfield mono" aria-label="Folder" value={typed} spellCheck={false} onChange={(event) => setTyped(event.target.value)} />
          <button type="button" className="btn" onClick={() => list && void open(list.home)}>Home</button>
        </form>
        {error && <p className="fperror">{error}</p>}
        <div className="fplist" role="list">
          {list?.folders.length === 0 && <p className="muted">No folders in here.</p>}
          {list?.folders.map((folder) => (
            <button key={folder.path} role="listitem" className="fpitem" onDoubleClick={() => finish(folder.path)} onClick={() => void open(folder.path)}>
              <Icon name="folder" /> {folder.name}
            </button>
          ))}
          {list?.more && <p className="muted">Only the first 500 folders are shown. Type a path to go further.</p>}
        </div>
        <div className="changeacts">
          <button className="btn" onClick={() => finish(null)}>Cancel</button>
          <button className="btn primary" disabled={!list} onClick={() => list && finish(list.path)}>Choose this folder</button>
        </div>
      </div>
    </div>
  );
}
