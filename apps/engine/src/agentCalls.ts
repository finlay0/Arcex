// What the Arcex connector (connector.ts) asks the engine for over its local HTTP routes, checked on both ends.
import { z } from "zod";

const id = z.string().min(1).max(160);
const ref = z.int().min(1).describe("The element's number from the latest browser_snapshot");

/** One action in the project's Browser tab. Typing is exact: an empty string clears the field and spaces matter. */
export const BrowserCall = z.discriminatedUnion("action", [
  z.object({ action: z.literal("open"), url: z.url({ protocol: /^https?$/ }).max(2000) }),
  z.object({ action: z.literal("click"), ref }),
  z.object({ action: z.literal("type"), ref, text: z.string().max(5000), submit: z.boolean().default(false) }),
  z.object({ action: z.literal("press"), key: z.string().min(1).max(20) }),
  z.object({ action: z.enum(["snapshot", "screenshot", "console", "back", "reload"]) }),
]);
export type BrowserCall = z.output<typeof BrowserCall>;
export const BrowserRequest = z.object({ projectId: id, call: BrowserCall });
export type BrowserRequest = z.output<typeof BrowserRequest>;

/** What the desktop app's Browser tab answers with. Which fields are set depends on the action. */
export const BrowserResult = z.object({
  url: z.string().default(""),
  title: z.string().default(""),
  page: z.string().default(""),
  image: z.string().optional(),
  mimeType: z.string().optional(),
  messages: z.array(z.object({ level: z.string(), message: z.string(), source: z.string() })).default([]),
});
export type BrowserResult = z.output<typeof BrowserResult>;

/** Separate work the agent suggests; the user starts it from a card, or doesn't. */
export const SideRequest = z.object({ threadId: id, title: z.string().trim().min(1).max(80), prompt: z.string().trim().min(1).max(8000) });
export type SideRequest = z.output<typeof SideRequest>;
export const ScheduleRun = z.object({ id });

/** The engine's answer on every route: the result, or what went wrong. */
export const RouteReply = z.object({ result: z.unknown(), error: z.string().optional() });
