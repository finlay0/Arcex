import { OfficeDocument } from "./DocumentPreview.tsx";
import { useEffect, useMemo, useState } from "react";
import type { FilePreview } from "@arcex/contracts";
import { Md } from "./md.tsx";

/** Rich file previews (P8): media and ZIPs from the engine, and CSV, Markdown and notebooks drawn from their text. */

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`);

export function MediaPreview({ preview, name }: { preview: FilePreview; name: string }) {
  if (preview.kind === "office") return <OfficeDocument preview={preview} />;
  if (preview.kind === "image") return <div className="pvmedia pvimage"><img src={preview.url} alt={name} /></div>;
  if (preview.kind === "pdf") return <iframe className="pvpdf" src={preview.url} title={name} />;
  if (preview.kind === "audio") return <div className="pvmedia"><audio controls src={preview.url} aria-label={name} /></div>;
  if (preview.kind === "video") return <div className="pvmedia"><video controls src={preview.url} aria-label={name} /></div>;
  if (preview.kind !== "zip") return <FontPreview url={preview.url} name={name} />;
  return (
    <div className="pvzip">
      <p className="muted">{preview.total === 1 ? "1 entry" : `${preview.total} entries`}{preview.entries.length < preview.total ? `, the first ${preview.entries.length} shown` : ""}. Nothing is unpacked to show this.</p>
      <table>
        <tbody>
          {preview.entries.map((entry) => (
            <tr key={entry.name}>
              <td className="trunc" title={entry.name}>{entry.name}</td>
              <td className="muted">{entry.folder ? "folder" : size(entry.size)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FontPreview({ url, name }: { url: string; name: string }) {
  const family = useMemo(() => `arcex-preview-${Math.random().toString(36).slice(2)}`, [url]);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const face = new FontFace(family, `url(${url})`);
    face.load().then(() => {
      document.fonts.add(face);
      setState("ready");
    }, () => setState("failed"));
    return () => void document.fonts.delete(face);
  }, [family, url]);
  if (state === "failed") return <p className="muted fvnote">This font couldn't be loaded.</p>;
  return (
    <div className="pvfont" style={{ fontFamily: state === "ready" ? family : undefined }}>
      <p style={{ fontSize: 34 }}>{name.replace(/\.\w+$/, "")}</p>
      <p style={{ fontSize: 22 }}>The quick brown fox jumps over the lazy dog.</p>
      <p style={{ fontSize: 16 }}>ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 !?&amp;@</p>
    </div>
  );
}

/** Which text files have a drawn view as well as their source. */
export function richKind(path: string): "csv" | "tsv" | "md" | "ipynb" | null {
  const ext = path.toLowerCase().split(".").pop() ?? "";
  return ext === "csv" ? "csv" : ext === "tsv" ? "tsv" : ext === "md" || ext === "markdown" || ext === "mdx" ? "md" : ext === "ipynb" ? "ipynb" : null;
}

/** Whether the drawn view or the source shows, per kind, remembered (Codex keeps the Markdown choice too). */
export function useRichMode(kind: string | null): [boolean, (on: boolean) => void] {
  const key = `arcex:rich:${kind ?? "none"}`;
  const [on, setOn] = useState(() => localStorage.getItem(key) !== "source");
  useEffect(() => setOn(localStorage.getItem(key) !== "source"), [key]);
  return [on, (next) => {
    localStorage.setItem(key, next ? "rich" : "source");
    setOn(next);
  }];
}

function parseTable(text: string, separator: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let at = 0; at < text.length && rows.length < 2000; at++) {
    const char = text[at]!;
    if (quoted) {
      if (char === '"' && text[at + 1] === '"') { cell += '"'; at++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === "") quoted = true;
    else if (char === separator) { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at + 1] === "\n") at++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += char;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

type Cell = { cell_type: string; source: string | string[]; outputs?: { output_type: string; text?: string | string[]; data?: Record<string, string | string[]>; ename?: string; evalue?: string }[] };
const joined = (value: string | string[] | undefined) => (Array.isArray(value) ? value.join("") : value ?? "");

export function RichText({ kind, text }: { kind: "csv" | "tsv" | "md" | "ipynb"; text: string }) {
  const table = useMemo(() => (kind === "csv" || kind === "tsv" ? parseTable(text, kind === "csv" ? "," : "\t") : null), [kind, text]);
  const notebook = useMemo(() => {
    if (kind !== "ipynb") return null;
    try {
      return (JSON.parse(text) as { cells?: Cell[] }).cells ?? [];
    } catch {
      return "broken" as const;
    }
  }, [kind, text]);
  if (kind === "md") return <div className="pvmd"><Md text={text} /></div>;
  if (table) {
    const [head, ...body] = table;
    return (
      <div className="pvtable">
        <table>
          {head && <thead><tr><th className="ln" />{head.map((cell, index) => <th key={index}>{cell}</th>)}</tr></thead>}
          <tbody>
            {body.map((row, index) => <tr key={index}><td className="ln">{index + 1}</td>{row.map((cell, at) => <td key={at}>{cell}</td>)}</tr>)}
          </tbody>
        </table>
        {table.length >= 2000 && <p className="muted fvnote">The first 2,000 rows are shown. Switch to Source for the rest.</p>}
      </div>
    );
  }
  if (notebook === "broken") return <p className="muted fvnote">This notebook isn't valid JSON. Switch to Source to see it.</p>;
  return (
    <div className="pvnotebook">
      {(notebook ?? []).map((cell, index) => (
        <div key={index} className={`nbcell ${cell.cell_type}`}>
          {cell.cell_type === "markdown" ? <Md text={joined(cell.source)} /> : <pre className="nbcode">{joined(cell.source)}</pre>}
          {cell.outputs?.map((output, at) => {
            const image = output.data?.["image/png"] ?? output.data?.["image/jpeg"];
            if (image) return <img key={at} className="nbimage" alt="Cell output" src={`data:${output.data?.["image/png"] ? "image/png" : "image/jpeg"};base64,${joined(image).replace(/\s/g, "")}`} />;
            if (output.output_type === "error") return <pre key={at} className="nbout error">{`${output.ename ?? "Error"}: ${output.evalue ?? ""}`}</pre>;
            const plain = joined(output.text) || joined(output.data?.["text/plain"]);
            if (plain) return <pre key={at} className="nbout">{plain.slice(0, 20_000)}</pre>;
            if (output.data?.["text/html"]) return <p key={at} className="muted nbout">HTML output isn't shown here.</p>;
            return null;
          })}
        </div>
      ))}
    </div>
  );
}
