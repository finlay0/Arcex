import path from "node:path";
import { Worker } from "node:worker_threads";
import type { Item, Requests } from "@arcex/contracts";

type GlobalMatches = Requests["thread.search"]["result"];
type ThreadMatches = Requests["thread.find"]["result"];
type Result = GlobalMatches | ThreadMatches;

/** Search large histories outside the RPC event loop and the workspace's writing connection. */
export function createThreadSearch(dataDir: string) {
  let worker: Worker | undefined;
  let sequence = 0;
  const pending = new Map<number, { resolve(result: Result): void; reject(error: Error): void }>();

  function reset(current: Worker, error: Error) {
    if (worker !== current) return;
    worker = undefined;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function send(query: string, threadId?: string, transient?: Item[]): Promise<Result> {
    if (pending.size >= 16) return Promise.reject(new Error("Search is busy. Try again in a moment."));
    if (!worker) {
      const current = new Worker(new URL("./threadSearchWorker.mjs", import.meta.url), { workerData: path.join(dataDir, "arcex.db"), execArgv: [] });
      worker = current;
      current.on("error", (error) => reset(current, error instanceof Error ? error : new Error(String(error))));
      current.on("exit", () => reset(current, new Error("Search stopped. Try again.")));
      current.on("message", (message: { id: number; result: Result; error?: string }) => {
        if (worker !== current) return;
        const request = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) request?.reject(new Error(message.error));
        else request?.resolve(message.result);
        if (!pending.size) current.unref();
      });
    }
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker!.ref();
      worker!.postMessage({ id, query, threadId, transient });
    });
  }

  return {
    global: (query: string) => send(query) as Promise<GlobalMatches>,
    find: (threadId: string, query: string, transient?: Item[]) => send(query, threadId, transient) as Promise<ThreadMatches>,
    close() {
      if (!worker) return;
      const current = worker;
      reset(current, new Error("Search closed."));
      return current.terminate();
    },
  };
}
