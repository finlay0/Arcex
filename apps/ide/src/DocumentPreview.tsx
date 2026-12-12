import { useEffect, useMemo, useRef, useState } from "react";
import type { OfficePreview, TextPage } from "@arcex/contracts";
import { call } from "./store.ts";

export function TextPages({ projectId, path }: { projectId: string; path: string }) {
  const [request, setRequest] = useState({ offset: 0, query: "" });
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<TextPage>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const scroller = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    call("project.textPage", { projectId, path, offset: request.offset, query: request.query || undefined })
      .then(value => {
        if (!current) return;
        setPage(value);
        scroller.current?.scrollTo(0, 0);
      })
      .catch(err => { if (current) setError(String(err)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [request, projectId, path]);
  const search = request.query === query ? page?.search : undefined;
  const offset = search && page && search.next < page.size ? search.next : 0;
  return <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10, minHeight: 0 }}>
    <form style={{ display: "flex", gap: 8 }} onSubmit={event => {
      event.preventDefault();
      if (query && !loading) setRequest({ query, offset });
    }}>
      <input type="search" aria-label="Find exact text" placeholder="Find exact text" maxLength={256}
        value={query} onChange={e => setQuery(e.target.value)} style={{ minWidth: 0, padding: 5, borderBottom: "1px solid var(--line-2)" }} />
      <button className="btn" disabled={!query || loading}>{!search ? "Find" : !offset ? "From start" : search.found ? "Find next" : "Keep looking"}</button>
    </form>
    {page && <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <button className="btn" disabled={!page.start || loading} onClick={() => setRequest({ query: "", offset: page.previous })}>Previous</button>
      <button className="btn" disabled={page.end >= page.size || loading} onClick={() => setRequest({ query: "", offset: page.end })}>Next</button>
      <span className="mono">Bytes {page.start + 1}–{page.end} of {page.size}</span>
    </div>}
    <span className="muted" role="status">{error || (loading ? "Reading…" : search && !search.found
      ? offset ? "No match through byte " + offset + ". Continue searching?" : "No further matches."
      : "Read-only · UTF-8")}</span>
    {page && <pre ref={scroller} className="mono" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", overflow: "auto" }}>
      {page.search?.found ? <><mark>{request.query}</mark>{page.text.slice(request.query.length)}</> : page.text}
    </pre>}
  </div>;
}

function nodes(root: Document | Element, name: string) {
  return Array.from(root.getElementsByTagNameNS("*", name));
}
function parse(xml: string) {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (document.doctype || nodes(document, "parsererror").length) throw new Error("Invalid document markup.");
  return document;
}

// Only text and cell values cross into React. Never mount source nodes or resolve
// relationships, images, actions, formulas, hyperlinks or embedded objects.
function extract(preview: OfficePreview) {
  const data = preview.parts.find(part => part.name === "xl/sharedStrings.xml");
  const shared = data ? nodes(parse(data.xml), "si").slice(0, 20_000).map(node => node.textContent?.slice(0, 2048) ?? "") : [];
  let left = 250_000;
  let rowsLeft = 1500;
  let limited = preview.limited;
  const take = (value: string, max = 8192) => {
    const text = value.slice(0, Math.min(left, max));
    if (text.length < value.length) limited = true;
    left -= text.length;
    return text;
  };
  const sections = [];
  for (const part of preview.parts) {
    if (part === data) continue;
    if (!left || !rowsLeft) { limited = true; break; }
    const doc = parse(part.xml);
    const table = part.name.startsWith("xl/");
    const title = part.name.startsWith("word/") ? "Document" : (table ? "Sheet " : "Slide ") + part.name.match(/\d+/)?.[0];
    const rows: string[][] = [];
    for (const row of nodes(doc, table ? "row" : "p")) {
      if (!left || !rowsLeft || (table && rows.length >= 200)) { limited = true; break; }
      if (!table) {
        const text = nodes(row, "t").map(t => t.textContent ?? "").join("");
        if (!text) continue;
        rows.push([take(text)]);
      } else {
        const cells: string[] = [];
        for (const cell of Array.from(row.children)) {
          if (cell.localName !== "c") continue;
          const ref = cell.getAttribute("r")?.match(/^[A-Z]+/)?.[0];
          const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
          if (col >= 32) { limited = true; break; }
          while (cells.length < col) cells.push("");
          const type = cell.getAttribute("t");
          const value = nodes(cell, type === "inlineStr" ? "is" : "v")[0]?.textContent ?? "";
          cells[col] = take(type === "s" ? shared[Number(value)] ?? "…" : value, 2048);
        }
        rows.push([row.getAttribute("r")?.slice(0, 10) ?? String(rows.length + 1), ...cells]);
      }
      rowsLeft--;
    }
    sections.push({ title, table, rows });
  }
  return { sections, limited };
}

export function OfficeDocument({ preview }: { preview: OfficePreview }) {
  const result = useMemo(() => {
    try { return extract(preview); } catch { return null; }
  }, [preview]);
  if (!result) return <p className="muted fvnote">This document could not be read.</p>;
  return <div className="pvtable">
    <p className="muted">Read-only · Text and stored values only. {result.limited && "Showing a limited preview."}</p>
    {result.sections.map(({ title, rows, table }) => <section key={title}>
      <h3>{title}</h3>
      {table ? <table><tbody>{rows.map((row, i) => <tr key={i}>
        {row.map((value, j) => <td key={j} title={value} className={j ? undefined : "ln"}>{value}</td>)}
      </tr>)}</tbody></table> : rows.map(([text], i) => <p key={i} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</p>)}
    </section>)}
  </div>;
}
