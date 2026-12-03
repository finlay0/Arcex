import assert from "node:assert/strict";
import { test } from "node:test";
import { codexWindows } from "../src/codexLimits.ts";
import { antigravityWindows } from "../src/planUsage.ts";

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
