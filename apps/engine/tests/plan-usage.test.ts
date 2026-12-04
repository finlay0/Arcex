import assert from "node:assert/strict";
import { test } from "node:test";
import { codexResets, codexWindows, codexWorkspace } from "../src/codexLimits.ts";
import { antigravityWindows, claudeWindows } from "../src/planUsage.ts";

test("plan usage retains provider windows, quota groups, and zero remaining", () => {
  const codex = {
    limitId: "codex",
    primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796353279 },
    secondary: { usedPercent: 0, windowDurationMins: 10080 },
  };
  assert.deepEqual(codexWindows({
    rateLimits: codex,
    rateLimitsByLimitId: {
      codex,
      codex_other: {
        limitName: "Another bucket",
        primary: { usedPercent: 100, windowDurationMins: 300 },
      },
    },
  }), [
    { label: "5-hour", detail: "Codex", remainingPercent: 75, resetsAt: 1796353279000 },
    { label: "Weekly", detail: "Codex", remainingPercent: 100, resetsAt: null },
    { label: "5-hour", detail: "Another bucket", remainingPercent: 0, resetsAt: null },
  ]);

  assert.deepEqual(antigravityWindows({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          { name: "Gemini Models", buckets: [
            { window: "5h", remaining_fraction: 0, reset_time: "2026-12-04T03:01:19Z" },
            { window: "weekly", remaining_fraction: 0.875, reset_time: "1970-01-01T00:00:00Z" },
          ] },
          { name: "Claude and GPT models", buckets: [
            { window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            { window: "5h", remaining_fraction: 1, disabled: true },
          ] },
        ],
      },
    },
  }), [
    { label: "5-hour", detail: "Gemini Models", remainingPercent: 0, resetsAt: 1796353279000 },
    { label: "Weekly", detail: "Gemini Models", remainingPercent: 87.5, resetsAt: null },
    { label: "Weekly", detail: "Claude and GPT models", remainingPercent: 100, resetsAt: null },
  ]);
});

test("Claude Code's /usage report becomes its 5-hour and weekly windows", () => {
  const now = new Date(2026, 11, 3, 19, 0).getTime();
  const report = "You are currently using your subscription\n\nCurrent session: 38% used · resets Dec 3, 10:50pm (America/Halifax)\nCurrent week (all models): 9% used · resets Dec 7, 5am (America/Halifax)\n\nLast 24h · 1170 requests";
  assert.deepEqual(claudeWindows(report, now), [
    { label: "5-hour", remainingPercent: 62, resetsAt: new Date(2026, 11, 3, 22, 50).getTime() },
    { label: "Weekly", remainingPercent: 91, resetsAt: new Date(2026, 11, 7, 5, 0).getTime(), detail: "All models" },
  ]);
});

test("keeps the ChatGPT workspace and plan Codex reports, and drops markup", () => {
  assert.deepEqual(codexWorkspace({ type: "chatgpt", workspaceName: "Arcex", planType: "team" } as never), { name: "Arcex", plan: "team" });
  assert.deepEqual(codexWorkspace({ workspaceName: "<img src=x>", planType: "plus" }), { name: null, plan: "plus" });
  assert.equal(codexWorkspace({}), undefined);
});

test("lists only resets Codex says can still be used, with their expiry", () => {
  const resets = codexResets({ availableCount: 1, credits: [
    { id: "a", title: "Weekly reset", expiresAt: 1_800_000_000, status: "available" },
    { id: "b", title: "Used", expiresAt: 1_700_000_000, status: "redeemed" },
  ] });
  assert.deepEqual(resets, { available: 1, credits: [{ title: "Weekly reset", expiresAt: 1_800_000_000_000 }] });
  assert.equal(codexResets({}), undefined);
});
