/**
 * A script that runs on its own beside the engine (a worker, the agents' connector). From source Node runs the .ts
 * file directly; the installed app bundles each one to an .mjs file next to the engine's bundle.
 */
export const sibling = (name: string) => new URL(`./${name}.${import.meta.url.endsWith(".ts") ? "ts" : "mjs"}`, import.meta.url);
