import path from "node:path";
import { Worker } from "node:worker_threads";
import { sibling } from "./sibling.ts";
import type { SearchAsk, SearchReply } from "./threadSearchWorker.ts";
import type { Item } from "@arcex/contracts";

/** Search large histories outside the RPC event loop and the workspace's writing connection. */
export function createThreadSearch(dataDir: string) {
  let worker: Worker | undefined;
  let sequence = 0;
  const pending = new Map<number, { resolve(reply: SearchReply): void; reject(error: Error): void }>();

  function reset(current: Worker, error: Error) {
    if (worker !== current) return;
    worker = undefined;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function start() {
    const current = new Worker(sibling("threadSearchWorker"), { workerData: path.join(dataDir, "arcex.db"), execArgv: [] });
    current.on("error", (error) => reset(current, error instanceof Error ? error : new Error(String(error))));
    current.on("exit", () => reset(current, new Error("Search stopped. Try again.")));
    current.on("message", (reply: SearchReply) => {
      if (worker !== current) return;
      const request = pending.get(reply.id);
      pending.delete(reply.id);
      if ("error" in reply) request?.reject(new Error(reply.error));
      else request?.resolve(reply);
      if (pending.size === 0) current.unref();
    });
    return current;
  }

  function send(ask: Omit<SearchAsk, "id">): Promise<SearchReply> {
    if (pending.size >= 16) return Promise.reject(new Error("Search is busy. Try again in a moment."));
    const current = (worker ??= start());
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      current.ref();
      current.postMessage({ id, ...ask } satisfies SearchAsk);
    });
  }

  return {
    global: async (query: string) => {
      const reply = await send({ query });
      return "global" in reply ? reply.global : [];
    },
    find: async (threadId: string, query: string, transient?: Item[]) => {
      const reply = await send({ query, threadId, transient });
      return "thread" in reply ? reply.thread : { matches: [], limited: false };
    },
    close() {
      if (!worker) return;
      const current = worker;
      reset(current, new Error("Search closed."));
      void current.terminate();
    },
  };
}
