import { useEffect, useMemo, useState } from "react";
import type { Requests } from "@arcex/contracts";
import { OPEN_FILE } from "./md.tsx";
import { call } from "./store.ts";

/** Opens the search for the project on screen. */
export const OPEN_FILE_SEARCH = "arcex:file-search";

type Found = Requests["project.grep"]["result"];

/** Search inside the project's files (P9). Picking a line opens the file there in the side panel. */
export function SearchFiles({ projectId, projectName, close }: { projectId: string; projectName: string; close(): void }) {
  const [query, setQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [found, setFound] = useState<Found | { error: string } | null>(null);
  const [looking, setLooking] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  useEffect(() => {
    if (query.trim().length < 2) {
      setFound(null);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      setLooking(true);
      call("project.grep", { projectId, query, matchCase })
        .then((result) => current && setFound(result))
        .catch((error: Error) => current && setFound({ error: error.message }))
        .finally(() => current && setLooking(false));
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [projectId, query, matchCase]);
  const groups = useMemo(() => {
    if (!found || "error" in found) return [];
    const byFile = new Map<string, Found["matches"]>();
    for (const match of found.matches) byFile.set(match.path, [...(byFile.get(match.path) ?? []), match]);
    return [...byFile];
  }, [found]);
  const mark = (text: string) => {
    const at = matchCase ? text.indexOf(query) : text.toLowerCase().indexOf(query.toLowerCase());
    if (at < 0) return text.trim();
    const start = Math.max(0, at - 60);
    return (
      <>
        {start > 0 ? "…" : ""}{text.slice(start, at).trimStart()}<mark>{text.slice(at, at + query.length)}</mark>{text.slice(at + query.length)}
      </>
    );
  };
  const open = (path: string, line: number) => {
    window.dispatchEvent(new CustomEvent(OPEN_FILE, { detail: { path, line } }));
    close();
  };
  const count = found && !("error" in found) ? found.matches.length : 0;
  return (
    <div className="palette-back" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <div className="palette filesearch" role="dialog" aria-label="Search in files">
        <div className="fsbar">
          <input className="textfield" autoFocus value={query} maxLength={200} placeholder={`Search in ${projectName}`} aria-label="Text to find" onChange={(event) => setQuery(event.target.value)} />
          <label className="fscase" title="Match upper and lower case">
            <input type="checkbox" checked={matchCase} onChange={(event) => setMatchCase(event.target.checked)} /> Aa
          </label>
        </div>
        <p className="muted fsnote" role="status">
          {query.trim().length < 2 ? "Type at least two characters."
            : looking && !found ? "Looking…"
            : found && "error" in found ? `Couldn't search: ${found.error}`
            : count === 0 ? "No matches."
            : `${count}${found && !("error" in found) && found.truncated ? "+" : ""} ${count === 1 ? "match" : "matches"} in ${groups.length} ${groups.length === 1 ? "file" : "files"}${found && !("error" in found) && found.truncated ? ". Showing the first ones; narrow the search to see the rest" : ""}.`}
        </p>
        <div className="fsresults">
          {groups.map(([path, matches]) => (
            <div key={path} className="fsfile">
              <div className="fspath trunc" title={path}>{path}</div>
              {matches.map((match) => (
                <button key={match.line} className="fsline" onClick={() => open(path, match.line)}>
                  <span className="ln">{match.line}</span>
                  <span className="trunc">{mark(match.text)}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
