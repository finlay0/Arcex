import { useEffect, useRef, useState, type RefObject } from "react";
import type { Item, Requests, TimelinePage } from "@arcex/contracts";
import { Icon } from "./shared.tsx";
import { call } from "./store.ts";

type Matches = Requests["thread.find"]["result"];
type Highlights = { set(name: string, value: unknown): void; delete(name: string): void };
const highlights = (globalThis as { CSS?: { highlights?: Highlights } }).CSS?.highlights;
const HighlightClass = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;

/** Locate visible hits in a rendered item, including phrases split across inline Markdown nodes. */
function rangesIn(root: HTMLElement, pattern: RegExp, limit: number): Range[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const parent = node.parentElement;
      const button = parent?.closest("button");
      const hidden = parent?.closest("details:not([open]) > :not(summary)");
      return (button && button !== root) || hidden || parent?.closest("[data-find-item]") !== root
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const chunks = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent) continue;
    chunks.push({ node, start: text.length });
    text += node.textContent;
  }
  const ranges: Range[] = [];
  let first = 0;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    while (chunks[first + 1] && chunks[first + 1]!.start <= start) first++;
    while (chunks[last + 1] && chunks[last + 1]!.start < end) last++;
    const range = document.createRange();
    range.setStart(chunks[first]!.node, start - chunks[first]!.start);
    range.setEnd(chunks[last]!.node, end - chunks[last]!.start);
    ranges.push(range);
    if (ranges.length >= limit) break;
  }
  return ranges;
}

/** Only the selected item's page is fetched. The ordinary timeline stays in place behind Find. */
export function FindBar(props: {
  root: RefObject<HTMLElement | null>;
  threadId: string;
  connected: boolean;
  recent: Item[];
  shown: Item[];
  dockedPlan?: string;
  showPage(page: TimelinePage | null): void;
  close(): void;
}) {
  const { root, threadId, connected, recent, shown, dockedPlan, showPage } = props;
  const newest = useRef(recent);
  newest.current = recent;
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const [result, setResult] = useState<{ query: string; value?: Matches } | null>(null);
  const [pageError, setPageError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const needle = query.trim();
  const value = result?.query === needle ? result.value : undefined;
  const total = value?.matches.reduce((sum, item) => sum + item.count, 0) ?? 0;
  const at = Math.min(current, Math.max(0, total - 1));
  let occurrence = at;
  const selected = value?.matches.find((item) => {
    if (occurrence < item.count) return true;
    occurrence -= item.count;
    return false;
  });
  const selectedId = selected?.itemId;
  const onRecentPage = Boolean(selectedId && (selectedId === dockedPlan || recent.some((item) => item.id === selectedId)));
  const onShownPage = Boolean(selectedId && (selectedId === dockedPlan || shown.some((item) => item.id === selectedId)));

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  useEffect(() => {
    if (!needle || !connected) return;
    let active = true;
    let inFlight = false;
    let searched: Item[] | undefined;
    const run = () => {
      if (inFlight || newest.current === searched) return;
      searched = newest.current;
      inFlight = true;
      call("thread.find", { threadId, query: needle })
        .then((value) => { if (active) setResult({ query: needle, value }); })
        .catch(() => { if (active) setResult((previous) => previous?.query === needle ? previous : { query: needle }); })
        .finally(() => { inFlight = false; });
    };
    const timer = setTimeout(run, 150);
    const refresh = setInterval(run, 500);
    return () => { active = false; clearTimeout(timer); clearInterval(refresh); };
  }, [needle, threadId, connected]);
  useEffect(() => {
    setPageError("");
    if (!selectedId || onRecentPage) {
      showPage(null);
      return;
    }
    if (onShownPage || !connected) return;
    let active = true;
    call("thread.findPage", { threadId, itemId: selectedId })
      .then((page) => { if (active) showPage(page); })
      .catch(() => { if (active) setPageError("Message unavailable"); });
    return () => { active = false; };
  }, [selectedId, onRecentPage, onShownPage, connected, threadId, showPage]);

  useEffect(() => {
    const flow = root.current?.closest(".convo");
    if (!flow || !value || !selectedId || !onShownPage) return;
    const literal = needle.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(literal, "giu");
    const counts = new Map(value.matches.map((item) => [item.itemId, item.count]));
    const anchor = flow.querySelector<HTMLElement>('[data-find-item="' + CSS.escape(selectedId) + '"]');
    const opened: HTMLDetailsElement[] = [];
    for (let parent = anchor?.closest("details"); parent; parent = parent.parentElement?.closest("details") ?? null) {
      if (parent.open) continue;
      parent.open = true;
      opened.push(parent);
    }
    const all: Range[] = [];
    let selectedRange: Range | undefined;
    let selectedElement: HTMLElement | undefined;
    for (const element of flow.querySelectorAll<HTMLElement>("[data-find-item]")) {
      const id = element.dataset.findItem!;
      const count = counts.get(id);
      if (!count) continue;
      const ranges = rangesIn(element, pattern, count);
      all.push(...ranges);
      if (id === selectedId) {
        selectedRange = ranges[occurrence];
        selectedElement = element;
      }
    }
    if (highlights && HighlightClass) {
      highlights.set("arcex-find", new HighlightClass(...all));
      if (selectedRange) highlights.set("arcex-find-current", new HighlightClass(selectedRange));
    }
    if (selectedRange) selectedRange.startContainer.parentElement?.scrollIntoView({ block: "center" });
    else if (selectedElement) {
      // Markdown punctuation and link targets may match the stored text without appearing on screen.
      selectedElement.classList.add("find-current-item");
      selectedElement.scrollIntoView({ block: "center" });
    }
    return () => {
      highlights?.delete("arcex-find");
      highlights?.delete("arcex-find-current");
      selectedElement?.classList.remove("find-current-item");
      for (const details of opened) details.open = false;
    };
  }, [root, shown, needle, value, selectedId, occurrence, onShownPage]);

  const step = (by: number) => total && setCurrent((at + by + total) % total);
  let count = "";
  if (needle) {
    if (!connected) count = "Disconnected";
    else if (result?.query !== needle) count = "Searching…";
    else if (!value) count = "Search unavailable";
    else if (pageError) count = pageError;
    else if (!total) count = "No matches";
    else count = onShownPage ? at + 1 + " of " + total + (value.limited ? "+" : "") : "Loading match…";
  }
  return (
    <div className="findbar" role="search">
      <Icon name="search" />
      <input
        ref={input}
        value={query}
        maxLength={200}
        placeholder="Find in this thread"
        aria-label="Find in this thread"
        onChange={(event) => {
          const next = event.target.value;
          if (next.trim() !== needle) {
            setCurrent(0);
            setResult(null);
          }
          setQuery(next);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") step(event.shiftKey ? -1 : 1);
          else if (event.key === "Escape") props.close();
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      />
      <span className="count" aria-live="polite">{count}</span>
      <button className="icon" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!total} onClick={() => step(-1)}>
        <Icon name="up" />
      </button>
      <button className="icon" aria-label="Next match" title="Next (Enter)" disabled={!total} onClick={() => step(1)}>
        <Icon name="down" />
      </button>
      <button className="icon" aria-label="Close find" title="Close (Esc)" onClick={props.close}>
        <Icon name="x" />
      </button>
    </div>
  );
}
