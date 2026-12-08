import { numberOf } from "./inputs.ts";
import type { IssueDetail, IssueEntry, PublishState, PullRequestDetail, PullRequestEntry, ThreadNote } from "@arcex/contracts";
import { z } from "zod";
import { runFile } from "./run.ts";

// What the GitHub CLI's --json answers hold, as far as Arcex reads them.
const text = z.string().nullish();
const Author = z.object({ login: text }).nullish();
const Comment = z.object({ author: Author, body: text, createdAt: text, submittedAt: text, state: text });
const Check = z.object({ name: text, context: text, conclusion: text, state: text, status: text, detailsUrl: text, targetUrl: text, workflowName: text });
const Labels = z.array(z.object({ name: text })).nullish();
const PrState = z.object({ number: z.number(), url: z.string(), state: z.string(), title: z.string(), statusCheckRollup: z.array(Check).nullish() });
const PrRows = z.array(z.object({ number: z.number(), title: z.string(), headRefName: z.string(), author: Author, updatedAt: z.string(), isDraft: z.boolean().nullish() }));
const PrView = z.object({ number: z.number(), title: z.string(), body: text, headRefName: z.string(), baseRefName: z.string(), author: Author, url: z.string() });
const PrDetail = PrView.extend({
  state: z.string(), isDraft: z.boolean().nullish(), additions: z.number().nullish(), deletions: z.number().nullish(), createdAt: text, mergeable: text,
  files: z.array(z.object({ path: z.string(), additions: z.number().nullish(), deletions: z.number().nullish() })).nullish(),
  comments: z.array(Comment).nullish(), reviews: z.array(Comment).nullish(), statusCheckRollup: z.array(Check).nullish(),
});
const IssueRows = z.array(z.object({ number: z.number(), title: z.string(), author: Author, updatedAt: z.string(), labels: Labels, comments: z.array(z.unknown()).nullish() }));
const IssueView = z.object({ number: z.number(), title: z.string(), body: text, author: Author, state: z.string(), url: z.string(), createdAt: text, labels: Labels, comments: z.array(Comment).nullish() });
type RawComment = z.infer<typeof Comment>;
type RawCheck = z.infer<typeof Check>;

/** The CLI's JSON answer read with its schema. */
function answer<T>(schema: z.ZodType<T>, out: string, what: string): T {
  const parsed = schema.safeParse(JSON.parse(out));
  if (!parsed.success) throw new Error(`the GitHub CLI's answer about ${what} wasn't in the form Arcex reads`);
  return parsed.data;
}

/**
 * Pushing and pull requests, for people whose project already has a remote. Git and the GitHub CLI use the user's own
 * sign-in; Arcex never sees a token. Prompts are off, so a missing sign-in fails with a message instead of waiting.
 */
const run = (file: string, cwd: string, args: string[], timeout = 20_000) =>
  runFile(file, args, { cwd, timeout, maxBuffer: 2_000_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } });

const BRANCH = /^[\w./-]{1,200}$/;

export async function publishState(cwd: string): Promise<PublishState> {
  const remotes = (await run("git", cwd, ["remote"])).out.split(/\r?\n/).filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
  const branch = (await run("git", cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).out.trim();
  if (!remote || !BRANCH.test(branch) || branch === "HEAD") return { remote: null, branch: BRANCH.test(branch) ? branch : null, ahead: 0, upstream: false, main: null, pr: null, gh: false, github: false };
  const url = (await run("git", cwd, ["remote", "get-url", remote])).out.trim();
  const upstream = (await run("git", cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])).ok;
  const ahead = numberOf(
    (upstream
      ? await run("git", cwd, ["rev-list", "--count", "@{u}..HEAD"])
      : await run("git", cwd, ["rev-list", "--count", "HEAD", "--not", `--remotes=${remote}`])
    ).out.trim(),
  );
  const head = (await run("git", cwd, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`])).out.trim();
  const main = head.startsWith(`${remote}/`) ? head.slice(remote.length + 1) : null;
  const onGitHub = /github\.com[:/]/i.test(url);
  let gh = false;
  let pr: PublishState["pr"] = null;
  if (onGitHub) {
    const view = await run("gh", cwd, ["pr", "view", branch, "--json", "number,url,state,title,statusCheckRollup"]);
    gh = !view.missing;
    if (view.ok) {
      try {
        const data = answer(PrState, view.out, "the pull request");
        const checks = data.statusCheckRollup ?? [];
        const outcome = (check: RawCheck) => (check.conclusion || check.state || check.status || "").toUpperCase();
        const failing = checks.some((check) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(outcome(check)));
        const pending = checks.some((check) => ["", "PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING"].includes(outcome(check)));
        pr = {
          number: data.number,
          url: data.url.startsWith('https://github.com/') ? data.url : "",
          state: data.state === "MERGED" ? "merged" : data.state === "CLOSED" ? "closed" : "open",
          title: data.title.slice(0, 200),
          checks: checks.length === 0 ? "none" : failing ? "failing" : pending ? "running" : "passing",
        };
      } catch {
        pr = null;
      }
    }
  }
  return { remote, branch, ahead, upstream, main, pr, gh, github: onGitHub };
}

export async function push(cwd: string): Promise<PublishState> {
  const state = await publishState(cwd);
  if (!state.remote || !state.branch) throw new Error("this project has no remote to push to");
  const result = await run("git", cwd, ["push", ...(state.upstream ? [] : ["-u"]), state.remote, `HEAD:refs/heads/${state.branch}`], 120_000);
  if (!result.ok) {
    if (/rejected|non-fast-forward|fetch first/i.test(result.err)) throw new Error("GitHub has changes this computer doesn't. Ask an agent to pull them in, then push again.");
    if (/auth|credential|permission|403|could not read username/i.test(result.err)) throw new Error("Git couldn't sign in to push. Sign in to GitHub with Git on this computer, then try again.");
    throw new Error(result.err.split(/\r?\n/).slice(-2).join(" ").slice(0, 300) || "Git couldn't push.");
  }
  return publishState(cwd);
}

/** Opens a pull request for the current branch, titled and described from its first saved version. */
export async function createPullRequest(cwd: string): Promise<PublishState> {
  const state = await publishState(cwd);
  if (!state.remote || !state.branch) throw new Error("this project has no remote");
  if (!state.gh) throw new Error("install the GitHub CLI (gh) and sign in with it to open pull requests from Arcex");
  if (state.branch === state.main) throw new Error(`you're on ${state.main}. Pull requests need their own branch`);
  if (state.pr?.state === "open") return state;
  if (state.ahead > 0 || !state.upstream) await push(cwd);
  // The description is every saved version's message on the branch (G9), which Arcex writes from the changes.
  let result = await run("gh", cwd, ["pr", "create", "--head", state.branch, "--fill-verbose"], 60_000);
  if (!result.ok && /unknown flag/i.test(result.err)) result = await run("gh", cwd, ["pr", "create", "--head", state.branch, "--fill-first"], 60_000);
  if (!result.ok) {
    if (/auth login|not logged/i.test(result.err)) throw new Error("the GitHub CLI isn't signed in. Run gh auth login in a terminal, then try again.");
    throw new Error(result.err.split(/\r?\n/).slice(-2).join(" ").slice(0, 300) || "the GitHub CLI couldn't open the pull request");
  }
  return publishState(cwd);
}

/** Open pull requests on the project's GitHub repository, newest first. */
export async function listPullRequests(cwd: string): Promise<PullRequestEntry[]> {
  const result = await run("gh", cwd, ["pr", "list", "--state", "open", "--limit", "30", "--json", "number,title,headRefName,author,updatedAt,isDraft"]);
  if (result.missing) throw new Error("install the GitHub CLI (gh) and sign in with it to see pull requests");
  if (!result.ok) {
    if (/auth login|not logged/i.test(result.err)) throw new Error("the GitHub CLI isn't signed in. Run gh auth login in a terminal, then try again.");
    throw new Error(result.err.split(/\r?\n/).slice(-1)[0]?.slice(0, 300) || "the GitHub CLI couldn't list pull requests");
  }
  try {
    return answer(PrRows, result.out, "pull requests").map((row) => ({
      number: row.number,
      title: row.title.slice(0, 200),
      branch: row.headRefName.slice(0, 200),
      author: login(row.author),
      updatedAt: numberOf(Date.parse(row.updatedAt)),
      draft: row.isDraft === true,
    }));
  } catch {
    return [];
  }
}

/**
 * Switches the project to a pull request's branch and returns what a thread needs to start on it. Refuses while files
 * the project tracks have unsaved changes, so switching never mixes work.
 */
export async function checkoutPullRequest(cwd: string, number: number): Promise<{ number: number; title: string; body: string; branch: string; base: string; author: string; url: string }> {
  if (!Number.isInteger(number) || number < 1 || number > 10_000_000) throw new Error("that isn't a pull request number");
  const dirty = await run("git", cwd, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.out.trim()) throw new Error("save or undo the unsaved changes first. Switching to a pull request changes the project's files");
  const view = await run("gh", cwd, ["pr", "view", String(number), "--json", "number,title,body,headRefName,baseRefName,author,url"]);
  if (!view.ok) throw new Error(view.err.split(/\r?\n/).slice(-1)[0]?.slice(0, 300) || "the GitHub CLI couldn't read that pull request");
  const data = answer(PrView, view.out, "that pull request");
  const checkout = await run("gh", cwd, ["pr", "checkout", String(number)], 120_000);
  if (!checkout.ok && /couldn't find remote ref/i.test(checkout.err)) throw new Error("that pull request's branch is no longer on GitHub, so there's nothing to switch to");
  if (!checkout.ok) throw new Error(checkout.err.split(/\r?\n/).slice(-2).join(" ").slice(0, 300) || "the GitHub CLI couldn't switch to that pull request");
  return {
    number: data.number,
    title: data.title.slice(0, 200),
    body: (data.body ?? "").slice(0, 6_000),
    branch: data.headRefName.slice(0, 200),
    base: data.baseRefName.slice(0, 200),
    author: login(data.author),
    url: data.url.startsWith('https://github.com/') ? data.url : "",
  };
}

/** The branch the project is on and the branch it grew from (the remote's default, else a local main or master). */
export async function branchInfo(cwd: string): Promise<{ branch: string | null; base: string | null; ahead: number }> {
  const branch = (await run("git", cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).out.trim();
  if (!BRANCH.test(branch) || branch === "HEAD") return { branch: null, base: null, ahead: 0 };
  const remoteHead = (await run("git", cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).out.trim();
  const candidates = [remoteHead.startsWith("origin/") ? remoteHead.slice(7) : "", "main", "master"].filter(Boolean);
  let base: string | null = null;
  for (const name of candidates) {
    if (!BRANCH.test(name)) continue;
    if ((await run("git", cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).ok) {
      base = name;
      break;
    }
  }
  if (!base || base === branch) return { branch, base: null, ahead: 0 };
  const ahead = numberOf((await run("git", cwd, ["rev-list", "--count", `refs/heads/${base}..HEAD`])).out.trim());
  return { branch, base, ahead };
}

/** Whether this project can be put on GitHub from Arcex (G10): the GitHub CLI installed and signed in, and a saved version. */
export async function githubSetup(cwd: string): Promise<{ gh: boolean; signedIn: boolean; account: string | null; saved: boolean; remote: boolean }> {
  const remote = (await run("git", cwd, ["remote"])).out.trim().length > 0;
  const saved = (await run("git", cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])).ok;
  const status = await run("gh", cwd, ["auth", "status", "--hostname", "github.com"]);
  const text = `${status.out}\n${status.err}`;
  const account = /Logged in to github\.com (?:account|as) ([\w-]+)/.exec(text)?.[1] ?? null;
  return { gh: !status.missing, signedIn: status.ok && !!account, account, saved, remote };
}

/** Creates a GitHub repository under the signed-in account and pushes the project to it, using the GitHub CLI's own sign-in. */
export async function createRepository(cwd: string, name: string, visibility: "private" | "public"): Promise<PublishState> {
  const setup = await githubSetup(cwd);
  if (!setup.gh) throw new Error("install the GitHub CLI (gh) to put projects on GitHub from Arcex");
  if (!setup.signedIn) throw new Error("the GitHub CLI isn't signed in. Run gh auth login in a terminal, then try again.");
  if (setup.remote) throw new Error("this project already has a remote");
  if (!setup.saved) throw new Error("save a version of this project first, so there is something to put on GitHub");
  if (!/^[\w.-]{1,100}$/.test(name) || /^\.+$/.test(name)) throw new Error("use letters, numbers, dots, dashes or underscores for the name");
  const result = await run("gh", cwd, ["repo", "create", name, `--${visibility}`, "--source", ".", "--remote", "origin", "--push"], 180_000);
  if (!result.ok) throw new Error(result.err.split(/\r?\n/).filter(Boolean).slice(-2).join(" ").replace(/^X /, "").slice(0, 300) || "the GitHub CLI couldn't create the repository");
  return publishState(cwd);
}

// G11: reading pull requests and issues, with the GitHub CLI's own sign-in. Nothing here writes to GitHub.

function numberArg(number: number): string {
  if (!Number.isInteger(number) || number < 1 || number > 10_000_000) throw new Error("that isn't a valid number");
  return String(number);
}
const login = (author: z.infer<typeof Author>) => (author?.login ?? "").slice(0, 100);
const time = (value: string | null | undefined) => numberOf(Date.parse(value ?? ""));
/** Text as GitHub shows it: without the hidden <!-- --> notes that templates and bots leave. */
const shown = (body: string | null | undefined, max: number) => (body ?? "").replace(/<!--[\s\S]*?-->/g, "").trim().slice(0, max);
const githubUrl = (url: unknown) => (typeof url === "string" && url.startsWith('https://github.com/') ? url : "");

async function ghJson<T>(schema: z.ZodType<T>, cwd: string, args: string[], what: string, timeout = 30_000): Promise<T> {
  const result = await run("gh", cwd, args, timeout);
  if (result.missing) throw new Error(`install the GitHub CLI (gh) and sign in with it to see ${what}`);
  if (!result.ok) {
    if (/auth login|not logged/i.test(result.err)) throw new Error("the GitHub CLI isn't signed in. Run gh auth login in a terminal, then try again.");
    throw new Error(result.err.split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 300) || `the GitHub CLI couldn't read ${what}`);
  }
  return answer(schema, result.out, what);
}

function notesOf(comments: RawComment[] | null | undefined, reviews: RawComment[] | null | undefined = []): ThreadNote[] {
  const review = (state: string | null | undefined): ThreadNote["review"] => (state === "APPROVED" ? "approved" : state === "CHANGES_REQUESTED" ? "changes" : "commented");
  return [
    ...(comments ?? []).map((c) => ({ author: login(c.author), body: shown(c.body, 20_000), at: time(c.createdAt), review: null })),
    ...(reviews ?? [])
      .filter((r) => shown(r.body, 20_000) !== "" || r.state === "APPROVED" || r.state === "CHANGES_REQUESTED")
      .map((r) => ({ author: login(r.author), body: shown(r.body, 20_000), at: time(r.submittedAt ?? r.createdAt), review: review(r.state) })),
  ]
    .sort((a, b) => a.at - b.at)
    .slice(-200);
}

function checkOf(check: RawCheck): PullRequestDetail["checks"][number] {
  const outcome = (check.conclusion || check.state || check.status || "").toUpperCase();
  const state: PullRequestDetail["checks"][number]["state"] = ["SUCCESS", "NEUTRAL"].includes(outcome) ? "passing" : ["SKIPPED", "STALE"].includes(outcome) ? "skipped"
    : ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(outcome) ? "failing" : "running";
  const name = check.name || check.context || "Check";
  return { name: (check.workflowName && check.workflowName !== name ? `${check.workflowName} · ${name}` : name).slice(0, 200), state, url: githubUrl(check.detailsUrl ?? check.targetUrl) };
}

export async function readPullRequest(cwd: string, number: number): Promise<PullRequestDetail> {
  const data = await ghJson(PrDetail, cwd, ["pr", "view", numberArg(number), "--json", "number,title,body,author,state,isDraft,url,headRefName,baseRefName,additions,deletions,createdAt,files,comments,reviews,statusCheckRollup,mergeable"], "that pull request");
  return {
    number: data.number,
    title: data.title.slice(0, 300),
    body: shown(data.body, 60_000),
    author: login(data.author),
    state: data.state === "MERGED" ? "merged" : data.state === "CLOSED" ? "closed" : "open",
    draft: data.isDraft === true,
    url: githubUrl(data.url),
    branch: data.headRefName.slice(0, 200),
    base: data.baseRefName.slice(0, 200),
    additions: numberOf(data.additions),
    deletions: numberOf(data.deletions),
    createdAt: time(data.createdAt),
    conflicts: data.mergeable === "CONFLICTING",
    files: (data.files ?? []).slice(0, 300).map((file) => ({ path: file.path.slice(0, 500), additions: numberOf(file.additions), deletions: numberOf(file.deletions) })),
    notes: notesOf(data.comments, data.reviews),
    checks: (data.statusCheckRollup ?? []).slice(0, 100).map(checkOf),
  };
}

/** The pull request's whole diff, cut at about 1.5 MB. */
export async function pullRequestDiff(cwd: string, number: number): Promise<{ text: string; cut: boolean }> {
  const result = await run("gh", cwd, ["pr", "diff", numberArg(number), "--color", "never"], 60_000);
  if (result.missing) throw new Error("install the GitHub CLI (gh) to see the changes");
  if (!result.ok && !result.out) throw new Error(result.err.split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 300) || "the GitHub CLI couldn't read the changes");
  return { text: result.out.slice(0, 1_500_000), cut: result.out.length > 1_500_000 || !result.ok };
}

export async function listIssues(cwd: string): Promise<IssueEntry[]> {
  const rows = await ghJson(IssueRows,
    cwd, ["issue", "list", "--state", "open", "--limit", "50", "--json", "number,title,author,updatedAt,labels,comments"], "issues");
  return rows.map((row) => ({
    number: row.number,
    title: row.title.slice(0, 300),
    author: login(row.author),
    updatedAt: time(row.updatedAt),
    labels: (row.labels ?? []).map((label) => (label.name ?? "").slice(0, 50)).filter(Boolean).slice(0, 6),
    comments: row.comments?.length ?? 0,
  }));
}

export async function readIssue(cwd: string, number: number): Promise<IssueDetail> {
  const data = await ghJson(IssueView,
    cwd, ["issue", "view", numberArg(number), "--json", "number,title,body,author,state,url,createdAt,labels,comments"], "that issue");
  return {
    number: data.number,
    title: data.title.slice(0, 300),
    body: shown(data.body, 60_000),
    author: login(data.author),
    state: data.state === "CLOSED" ? "closed" : "open",
    url: githubUrl(data.url),
    createdAt: time(data.createdAt),
    labels: (data.labels ?? []).map((label) => (label.name ?? "").slice(0, 50)).filter(Boolean).slice(0, 10),
    notes: notesOf(data.comments),
  };
}