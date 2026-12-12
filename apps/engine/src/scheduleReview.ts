import { runFile } from "./run.ts";

// A scheduled review never executes the patch or sends it to an agent. Persist only
// locations and rule names, never diff lines, which can contain sensitive values.
export function inspectPatch(diff: string) {
  const findings: string[] = [];
  let file = "";
  let line = 0;
  let inHunk = false;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) {
      file = "";
      inHunk = false;
    } else if (!inHunk && row.startsWith("+++ ")) {
      file = row.slice(4).replace(/^b\//, "").replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 150);
      if (/(^|\/)\.env(\.local|\.production)?$/.test(file)) findings.push(`${file} · Review environment file`);
    } else if (row.startsWith("@@ ")) {
      line = Number(/\+(\d+)/.exec(row)?.[1]);
      inHunk = true;
    } else if (inHunk && row.startsWith(" ")) line++;
    else if (inHunk && row.startsWith("+")) {
      const added = row.slice(1);
      const reason = /^(<<<<<<< |=======\s*$|>>>>>>> )/.test(added) ? "Possible merge conflict"
        : /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(added) ? "Possible private key"
        : /\b(?:it|test|describe)\.only\s*\(/.test(added) ? "Focused test may skip the rest of the suite"
        : /[\u202a-\u202e\u2066-\u2069]/.test(added) ? "Bidirectional text control" : "";
      if (reason) findings.push(`${file}:${line} · ${reason}`);
      line++;
    }
    if (findings.length >= 10) break;
  }
  return findings;
}

export async function reviewRevision(cwd: string, number: number, previous?: { base: string; head: string }, execute = runFile) {
  const options = { cwd, timeout: 30_000, maxBuffer: 1_500_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } };
  const pr = await execute("gh", ["pr", "view", String(number), "--json", "baseRefOid,headRefOid,state"], options);
  if (!pr.ok) throw new Error("Could not read the pull request. Check the number and GitHub CLI connection.");
  const { baseRefOid: base, headRefOid: head, state } = JSON.parse(pr.out);
  if (state !== "OPEN") return "Pull request is closed";
  if (![base, head].every((sha) => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha))) throw new Error("Could not verify both revisions.");
  if (previous && previous.base === base && previous.head === head) return "No new revision";
  const diff = await execute("gh", ["api", "repos/{owner}/{repo}/compare/" + base + "..." + head, "-H", "Accept: application/vnd.github.diff"], options);
  if (!diff.ok) throw new Error("Could not read the revision diff within the 1.5 MB limit.");
  return { base: String(base), head: String(head), findings: inspectPatch(diff.out) };
}
