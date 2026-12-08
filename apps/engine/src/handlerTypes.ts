import type { Method, Params, Results } from "@arcex/contracts";

/** Every request the engine answers, by method. Backups are answered before a workspace opens, so main.ts has them. */
export type Handlers = { [M in Exclude<Method, "storage.backups" | "storage.restore">]: (params: Params<M>) => Promise<Results[M]> | Results[M] };
