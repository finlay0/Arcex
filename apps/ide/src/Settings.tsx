import { useEffect, useState, type ReactNode } from "react";
import type { BuiltinStatus, BrowserKind, UsageReport, WorkspaceBackups } from "@arcex/contracts";
import { ResetsPanel } from "./PlanUsage.tsx";
import type { ClearableStorage, ConnectorAuth, ConnectorInput, ImportScan } from "@arcex/contracts";
import type { RemoteTarget } from "./shared.tsx";
import type { About, Agent, AgentMemory, Connector, DirectoryAgent, HookEntry, MemoryNote, InstructionFile, NamedProvider, Project, Settings as Prefs, SkillEntry, SpeechState, StorageEntry, StorageKind, Thread, Diagnostics } from "@arcex/contracts";
import { Icon, ZOOM_STEPS, ago, limitText, nameOf, plural } from "./shared.tsx";
import { call, useStore } from "./store.ts";
import { PhoneSettings } from "./PhoneSettings.tsx";
import { Account } from "./Account.tsx";
import { KEY_ACTIONS, changed, comboOf, refusal, resetKeys, setKey, shown, useKeys, type KeyAction } from "./keys.ts";
import { OPEN_FEEDBACK, diagnosticsReport } from "./Feedback.tsx";
import { authenticateProvider, checkProvider, openProviderLogin, useProviderStatus } from "./providerStatus.ts";
import { forgetModels } from "./ModelPicker.tsx";

export type Section = "profile" | "general" | "appearance" | "agents" | "connectors" | "import" | "machines" | "skills" | "memory" | "voice" | "notifications" | "projects" | "archived" | "storage" | "usage" | "diagnostics" | "shortcuts" | "about";
const SECTIONS: [Section, string][] = [
  ["profile", "Profile"],
  ["general", "General"],
  ["appearance", "Appearance"],
  ["agents", "Agents"],
  ["connectors", "Connectors"],
  ["import", "Bring over"],
  ["machines", "Other computers"],
  ["skills", "Skills and hooks"],
  ["memory", "Memory"],
  ["voice", "Voice"],
  ["notifications", "Notifications"],
  ["projects", "Projects"],
  ["archived", "Archived threads"],
  ["usage", "Usage"],
  ["storage", "Storage"],
  ["diagnostics", "Diagnostics"],
  ["shortcuts", "Shortcuts"],
  ["about", "About"],
];

export const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!.toUpperCase()).join("") || "?";

export const SECTION_NAMES = Object.fromEntries(SECTIONS) as Record<Section, string>;

/**
 * Every setting Ctrl K can find (X8): its section, the row's title as shown, and other words people may type.
 * The title must match the row's title, so the palette can scroll to the row.
 */
export const SETTINGS_INDEX: [Section, string, string][] = [
  ["profile", "Name", "profile account your name"],
  ["general", "New threads start with", "default agent model provider claude codex gemini"],
  ["general", "Send messages with", "enter ctrl enter submit keyboard"],
  ["general", "Open the details panel at start", "right panel side panel details"],
  ["general", "Terminal", "shell console command line"],
  ["general", "Wrap-ups after each turn", "recap summary next steps title"],
  ["general", "Keep the computer awake while agents work", "sleep power awake"],
  ["general", "Goals", "goal keep going until done loop autonomous turns"],
  ["general", "Keep running when the window closes", "tray background minimise close"],
  ["general", "Pick up after Arcex closes", "resume restart continue"],
  ["general", "Research library", "products examples radar"],
  ["notifications", "Notify me", "notifications alerts sound finished needs you"],
  ["appearance", "Theme", "dark light mode system colours"],
  ["appearance", "Interface size", "zoom scale bigger smaller"],
  ["appearance", "Conversation text", "font size text size messages"],
  ["appearance", "Code font", "monospace typeface font family"],
  ["projects", "Instructions for agents", "agents.md claude.md rules project instructions"],
  ["projects", "Folder", "project folder path location"],
  ["projects", "What you're building", "project goal description"],
  ["voice", "Dictation", "voice speech microphone talk"],
  ["voice", "Speech model", "whisper download voice model"],
  ["agents", "Plan limit", "usage quota subscription"],
  ["agents", "Sign in", "login log in account agent"],
  ["skills", "Hooks", "hooks automation commands"],
  ["memory", "Your instructions, in every project", "personal instructions memory always"],
  ["connectors", "Connectors", "mcp servers tools integrations"],
  ["import", "Bring over", "import claude code codex migrate existing setup conversations sessions mcp"],
  ["machines", "Other computers", "remote ssh wsl linux server machine devbox another computer"],
  ["storage", "Storage", "disk space clear attachments cache restore backup"],
  ["diagnostics", "Report", "logs memory cpu processes debug"],
  ["usage", "Usage", "usage over time tokens turns days cost history"],
  ["about", "Your data", "privacy data local"],
  ["about", "Send feedback", "bug report issue"],
  ["archived", "Archived threads", "archive restore old threads"],
  ["shortcuts", "Shortcuts", "keyboard keys hotkeys"],
];

/** Scrolls to a setting found from Ctrl K and marks it for a moment. */
export function showSetting(title: string, tries = 10): void {
  const row = [...document.querySelectorAll<HTMLElement>("[data-setting], .settings h2, .settings h3")].find((node) => (node.dataset.setting ?? node.textContent) === title);
  if (!row) {
    if (tries > 0) setTimeout(() => showSetting(title, tries - 1), 50);
    return;
  }
  row.scrollIntoView({ block: "center" });
  row.classList.remove("found");
  void row.offsetWidth;
  row.classList.add("found");
}

function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="srow" data-setting={title || undefined}>
      <div>
        <b>{title}</b>
        {hint && <p>{hint}</p>}
      </div>
      <div className="control">{children}</div>
    </div>
  );
}

function Choice<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange(value: T): void }) {
  return (
    <div className="pick" role="group">
      {options.map(([id, label]) => (
        <button key={id} aria-pressed={value === id} onClick={() => onChange(id)}>
          {label}
        </button>
      ))}
    </div>
  );
}

const Switch = ({ on, onChange, label }: { on: boolean; onChange(on: boolean): void; label: string }) => (
  <button className="switch" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}>
    <span />
  </button>
);

/** A text box that saves when you leave it or press Enter. */
function SavedField({ value, placeholder, max, save }: { value: string; placeholder?: string; max: number; save(value: string): void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft.trim() !== value) save(draft.trim());
  };
  return (
    <input
      className="textfield"
      value={draft}
      maxLength={max}
      placeholder={placeholder}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
    />
  );
}

/**
 * The project's standing instructions for agents, edited in place. AGENTS.md is the shared file; CLAUDE.md and
 * GEMINI.md get their own tab only when the project already has them with more than an import of AGENTS.md.
 */
/** H11: what the agent is asked when it writes a project's instructions (Codex and Claude call this /init). */
export const INIT_PROMPT = "Look around this project and write an AGENTS.md file at its top level: standing instructions for AI coding agents working here. Cover what the project is, how to install, build and run it, the main folders, how to check a change works (tests, build, lint), and conventions you can see in the code. Keep it short and specific to this project, under about 60 lines of plain Markdown, and only state what you found in the files. If AGENTS.md already exists, improve it and keep what the user wrote. If there is no CLAUDE.md, also create one containing just the line @AGENTS.md so Claude reads the same file. Don't change any other files.";

function Instructions({ projectId, fail }: { projectId: string; fail(error: unknown): void }) {
  const { settings } = useStore();
  const [starting, setStarting] = useState(false);
  // H11: a visible thread, with the user's default agent, writes the file; it uses their plan like any thread.
  const writeForMe = () => {
    if (!settings) return;
    setStarting(true);
    call("thread.create", { projectId, provider: settings.defaultProvider, model: settings.defaultModel, text: INIT_PROMPT })
      .then((thread) => window.dispatchEvent(new CustomEvent("arcex:open-thread", { detail: thread.id })))
      .catch(fail)
      .finally(() => setStarting(false));
  };
  const [files, setFiles] = useState<{ name: InstructionFile; text: string | null }[] | null>(null);
  const [editing, setEditing] = useState<InstructionFile | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const load = () => call("project.instructions", { projectId }).then(setFiles).catch(fail);
  useEffect(() => void load(), [projectId]);
  const own = (file: { name: InstructionFile; text: string | null }) => file.name === "AGENTS.md" || (file.text !== null && file.text.trim() !== "@AGENTS.md");
  const shown = (files ?? []).filter(own);
  const agents = files?.find((file) => file.name === "AGENTS.md");
  const open = (name: InstructionFile) => {
    setEditing(name);
    setDraft(files?.find((file) => file.name === name)?.text ?? "");
    setNote("");
  };
  const save = () => {
    if (!editing) return;
    setSaving(true);
    call("project.saveInstructions", { projectId, name: editing, text: draft })
      .then((result) => {
        setEditing(null);
        setNote(result.created.includes("CLAUDE.md") ? "Saved. Arcex also added a one-line CLAUDE.md so Claude follows these too." : "Saved.");
        return load();
      })
      .catch(fail)
      .finally(() => setSaving(false));
  };
  const hint = agents?.text?.trim()
    ? `${agents.text.trim().split(/\s+/).length} words in AGENTS.md. Every agent reads these before it starts.`
    : "Standing rules every agent follows here, like the tools you use or how to check work. Saved as AGENTS.md in the project folder.";
  return (
    <div className="instructions">
      <Row title="Instructions for agents" hint={note || hint}>
        {!editing && (
          <span className="control">
            {files && !agents?.text?.trim() && <button className="btn" disabled={starting} onClick={writeForMe} title="Starts a thread where your default agent looks at the project and writes AGENTS.md. It uses your plan like any thread.">{starting ? "Starting…" : "Have an agent write them"}</button>}
            <button className="btn" disabled={!files} onClick={() => open("AGENTS.md")}>{agents?.text?.trim() ? "Edit" : "Write them yourself"}</button>
          </span>
        )}
      </Row>
      {editing && (
        <div className="ieditor">
          {shown.length > 1 && (
            <div className="pick" role="group" aria-label="Instruction file">
              {shown.map((file) => (
                <button key={file.name} aria-pressed={editing === file.name} onClick={() => open(file.name)}>{file.name}</button>
              ))}
            </div>
          )}
          <textarea
            className="textfield"
            value={draft}
            autoFocus
            spellCheck
            maxLength={200_000}
            rows={14}
            placeholder={"For example:\n- This is a Next.js app with Tailwind.\n- Run the tests before saying a change is done.\n- Keep the design dark and simple."}
            aria-label={`Contents of ${editing}`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setEditing(null);
              if (event.key === "s" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                save();
              }
            }}
          />
          <div className="btns">
            <button className="btn primary" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</button>
            <button className="btn" onClick={() => setEditing(null)}>Cancel</button>
            <span className="muted">{editing === "AGENTS.md" ? "Codex and OpenCode read this directly, Claude through CLAUDE.md." : `Only ${editing === "CLAUDE.md" ? "Claude" : "Gemini"} reads ${editing}.`}</span>
          </div>
        </div>
      )}
    </div>
  );
}

/** Asks once more before doing something that cannot be undone. */
function Confirm({ label, sure, run }: { label: string; sure: string; run(): void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button className={armed ? "btn danger" : "btn"} onClick={() => (armed ? run() : setArmed(true))}>
      {armed ? sure : label}
    </button>
  );
}

export function SettingsView(props: {
  section: Section;
  go(section: Section): void;
  settings: Prefs;
  about: About;
  agents: Agent[];
  projects: Project[];
  threads: Thread[];
  /** Asks the app to re-check which agents are ready, after something here may have changed it. */
  /** The project the user was last in, so project lists start there. */
  projectId: string | null;
  /** Starts a new thread in a project with this message ready to send. */
  draft(projectId: string, text: string): void;
  /** Shows a file of a project in the side panel. */
  openFile(projectId: string, path: string): void;
  /** Opens a thread. */
  openThread(threadId: string): void;
  fail(error: unknown): void;
}) {
  const { settings, fail } = props;
  const set = (change: Partial<Prefs>) => call("settings.set", change).catch(fail);

  return (
    <div className="settings">
      <nav className="snav">
        {SECTIONS.map(([id, label]) => (
          <button key={id} className="row" aria-current={props.section === id} onClick={() => props.go(id)}>
            {label}
          </button>
        ))}
      </nav>
      <div className="sbody">
        <div className="scol">
          {props.section === "profile" && (
            <>
              <h2>Profile</h2>
              <Account />
              <div className="card who">
                <span className="avatar big">{initials(settings.name)}</span>
                <div>
                  <b>{settings.name || "No name yet"}</b>
                  <p>Local workspace profile</p>
                </div>
              </div>
              <div className="card">
                <Row title="Name" hint="How the app greets you.">
                  <SavedField value={settings.name} placeholder="Your name" max={60} save={(name) => set({ name })} />
                </Row>
              </div>
            </>
          )}

          {props.section === "general" && (
            <>
              <h2>General</h2>
              <div className="card">
                <Row title="New threads start with" hint="The agent and model you used last. Change it from the model menu under any message box.">
                  <span className="mono">
                    {nameOf(settings.defaultProvider)} · {settings.defaultModel?.name ?? "Default model"}
                  </span>
                </Row>
                <Row title="Send messages with" hint="With Ctrl + Enter, plain Enter makes a new line.">
                  <Choice value={settings.sendWith} options={[["enter", "Enter"], ["ctrl-enter", "Ctrl + Enter"]]} onChange={(sendWith) => set({ sendWith })} />
                </Row>
                <Row title="Open the details panel at start" hint="The panel on the right with changes and the preview.">
                  <Switch on={settings.showDetails} onChange={(showDetails) => set({ showDetails })} label="Open the details panel at start" />
                </Row>
                <Row title="Terminal" hint="Adds a Terminal tab to the side panel with a shell in the project folder. Agents don't need it; it's there if you want to type commands yourself.">
                  <Switch on={settings.terminal} onChange={(terminal) => set({ terminal })} label="Terminal" />
                </Row>
                <Row title="Wrap-ups after each turn" hint="The thread's agent writes a short recap, next steps you can pick, and the thread's title, in a small follow-up after each turn. It uses a little of your plan.">
                  <Switch on={settings.wrapUp !== false} onChange={(wrapUp) => set({ wrapUp })} label="Wrap-ups after each turn" />
                </Row>
                <Row title="Keep the computer awake while agents work" hint="In the desktop app, the computer doesn't go to sleep while a thread is working, so long jobs finish. The screen can still turn off. Closing Arcex while threads work asks first.">
                  <Switch on={settings.keepAwake !== false} onChange={(keepAwake) => set({ keepAwake })} label="Keep the computer awake while agents work" />
                </Row>
                <Row title="Goals" hint={'Type /goal and what done looks like, and the agent keeps taking turns until it says the goal is met. Every turn shows in the thread and uses your plan like a message you send. You can pause or stop it any time.'}>
                  <Switch on={settings.goals !== false} onChange={(goals) => set({ goals })} label="Goals" />
                </Row>
                {settings.goals !== false && (
                  <Row title="Most turns per goal" hint="After this many turns without the goal met, it stops and asks you.">
                    <select className="textfield narrow" aria-label="Most turns per goal" value={settings.goalTurns ?? 10} onChange={(event) => set({ goalTurns: Number(event.target.value) })}>
                      {[3, 5, 10, 20, 30, 50].map((turns) => <option key={turns} value={turns}>{turns} turns</option>)}
                    </select>
                  </Row>
                )}
                {window.arcex && (
                  <Row title="Keep running when the window closes" hint="Closing the window leaves Arcex in the tray by the clock, so threads keep working. Open it again from there, or choose Quit Arcex there to stop it.">
                    <Switch on={settings.background === true} onChange={(background) => set({ background })} label="Keep running when the window closes" />
                  </Row>
                )}
                {window.arcex?.setUpdateTrack && (
                  <Row title="Updates" hint="Beta versions arrive sooner and may have rough edges. Switching back to Stable waits for the next finished version rather than going back a version.">
                    <Choice value={settings.updateTrack ?? "stable"} options={[["stable", "Stable"], ["beta", "Beta"]]} onChange={(updateTrack) => set({ updateTrack })} />
                  </Row>
                )}
                <Row title="Pick up after Arcex closes" hint="Threads that were working when Arcex closed or stopped carry on by themselves when it opens again (within a day). The thread says when this happens. It uses your plan as the turn would have.">
                  <Switch on={settings.resume !== false} onChange={(resume) => set({ resume })} label="Pick up after Arcex closes" />
                </Row>
                <Row title="Research library" hint="New agent sessions can search the library at arcex.dev when you ask. Already running sessions keep their current access.">
                  <Switch on={settings.research} onChange={(research) => set({ research })} label="Research library" />
                </Row>
              </div>
            </>
          )}

          {props.section === "notifications" && (
            <>
              <h2>Notifications</h2>
              <div className="card">
                <Row title="Notify me" hint="A desktop notification when a thread finishes, fails or needs your OK while Arcex is in the background.">
                  <Switch
                    on={settings.notify}
                    label="Notify me"
                    onChange={(notify) => {
                      if (notify && "Notification" in window && Notification.permission === "default") void Notification.requestPermission();
                      void set({ notify });
                    }}
                  />
                </Row>
                {settings.notify && "Notification" in window && Notification.permission === "denied" && (
                  <Row title="Blocked on this computer" hint="Windows or Arcex has notifications turned off. Turn them on in Windows Settings › System › Notifications.">
                    <span />
                  </Row>
                )}
              </div>
              {!props.about.machine && <PhoneSettings threads={props.threads} projects={props.projects} fail={fail} />}
            </>
          )}

          {props.section === "voice" && <Voice fail={fail} />}
          {props.section === "memory" && <Memory projects={props.projects} start={props.projectId} fail={fail} />}
          {props.section === "skills" && <Skills projects={props.projects} start={props.projectId} draft={props.draft} openFile={props.openFile} fail={fail} />}

          {props.section === "appearance" && (
            <>
              <h2>Appearance</h2>
              <div className="card">
                <Row title="Theme" hint="System follows your Windows setting.">
                  <Choice value={settings.theme} options={[["light", "Light"], ["dark", "Dark"], ["system", "System"]]} onChange={(theme) => set({ theme })} />
                </Row>
                <Row title="Interface size" hint="Ctrl + and Ctrl − change it anywhere, Ctrl 0 goes back to 100%.">
                  <select className="textfield narrow" aria-label="Interface size" value={settings.zoom ?? 100} onChange={(event) => set({ zoom: Number(event.target.value) })}>
                    {[...new Set([...ZOOM_STEPS, settings.zoom ?? 100])].sort((a, b) => a - b).map((size) => <option key={size} value={size}>{size}%</option>)}
                  </select>
                </Row>
                <Row title="Conversation text" hint="The size of messages and answers.">
                  <Choice value={settings.textSize ?? "default"} options={[["small", "Small"], ["default", "Default"], ["large", "Large"]]} onChange={(textSize) => set({ textSize })} />
                </Row>
                <Row title="Code font" hint="The name of a font on this computer, like Cascadia Code or Consolas. Leave empty for Arcex's own.">
                  <SavedField value={settings.codeFont ?? ""} placeholder="Geist Mono" max={60} save={(codeFont) => set({ codeFont })} />
                </Row>
              </div>
            </>
          )}

          {props.section === "agents" && <Agents agents={props.agents} fail={fail} />}

          {props.section === "import" && <BringOver openThread={props.openThread} fail={fail} />}
          {props.section === "machines" && <Machines fail={fail} />}
          {props.section === "connectors" && <Connectors connectors={settings.connectors ?? []} projects={props.projects} start={props.projectId} fail={fail} builtin={<BuiltinTools settings={settings} set={set} fail={fail} />} />}

          {props.section === "projects" && (
            <>
              <h2>Projects</h2>
              <p className="sdesc">Removing a project only forgets it in Arcex. The folder and every file in it stay where they are.</p>
              {props.projects.length === 0 && <p className="muted">No projects yet.</p>}
              {props.projects.map((project) => (
                <div key={project.id} className="card">
                  <Row title="Name">
                    <SavedField value={project.name} max={60} save={(name) => call("project.update", { projectId: project.id, name }).catch(fail)} />
                  </Row>
                  <Row title="What you're building" hint="Agents and the details panel show this.">
                    <SavedField value={project.goal} max={2000} save={(goal) => call("project.update", { projectId: project.id, goal }).catch(fail)} />
                  </Row>
                  <Instructions projectId={project.id} fail={fail} />
                  <Row title="Folder" hint={project.cwd}>
                    <Confirm label="Remove from Arcex" sure="Remove project and its threads" run={() => call("project.remove", { projectId: project.id }).catch(fail)} />
                  </Row>
                </div>
              ))}
            </>
          )}

          {props.section === "archived" && (
            <>
              <h2>Archived threads</h2>
              <p className="sdesc">Archived threads are hidden from the sidebar and the board. Restore one to pick it back up.</p>
              {props.threads.filter((t) => t.archived && !t.deletedAt).length === 0 && <p className="muted">Nothing archived.</p>}
              <div className="card list">
                {props.threads.filter((t) => t.archived && !t.deletedAt).map((thread) => (
                  <div key={thread.id} className="srow">
                    <div>
                      <b>{thread.title}</b>
                      <p>
                        {props.projects.find((p) => p.id === thread.projectId)?.name} · {nameOf(thread.provider)} · {ago(thread.updatedAt)} ago
                      </p>
                    </div>
                    <div className="control">
                      <button className="btn" onClick={() => call("thread.update", { threadId: thread.id, archived: false }).catch(fail)}>Restore</button>
                      <Confirm label="Delete" sure={thread.copy ? "Delete and keep copy" : "Move to Recently deleted"} run={() => call("thread.remove", { threadId: thread.id }).catch(fail)} />
                    </div>
                  </div>
                ))}
              </div>
              <h2>Recently deleted</h2>
              <p className="sdesc">Threads and their separate copies stay here until you restore them or delete them permanently.</p>
              <div className="card list">
                {props.threads.filter(t => t.deletedAt).map(thread => (
                  <div key={thread.id} className="srow">
                    <div>
                      <b>{thread.title}</b>
                      <p>{props.projects.find(p => p.id === thread.projectId)?.name} · Deleted {ago(thread.deletedAt!)} ago</p>
                      {thread.copy && <p>Separate copy kept. Restore to bring in or discard its changes first.</p>}
                    </div>
                    <div className="control">
                      <button className="btn" onClick={() => call("thread.restoreDeleted", { threadId: thread.id }).catch(fail)}>Restore</button>
                      {!thread.copy && <Confirm label="Delete permanently" sure="Delete forever" run={() => call("thread.purge", { threadId: thread.id, deletedAt: thread.deletedAt! }).catch(fail)} />}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {props.section === "shortcuts" && (
            <>
              <h2>Shortcuts</h2>
              <p className="sdesc">Click a shortcut to change it, then press the new keys. Changes are kept on this computer.</p>
              <ShortcutList terminal={settings.terminal} />
              <h3>Fixed</h3>
              <div className="card">
                {([
                  ["Make everything bigger or smaller", "Ctrl + / Ctrl −"],
                  ["Back to the usual size", "Ctrl 0"],
                  ["Back from Settings or the Toolbox", "Esc"],
                ] as string[][]).map(([what, keys]) => (
                  <Row key={what} title={what!}>
                    <span className="keys">{keys!.split(" ").map((key) => <kbd key={key}>{key}</kbd>)}</span>
                  </Row>
                ))}
              </div>
              <h3>In the message box</h3>
              <div className="card">
                {[
                  ["Send a message", settings.sendWith === "enter" ? "Enter" : "Ctrl Enter"],
                  ["New line in a message", settings.sendWith === "enter" ? "Shift Enter" : "Enter"],
                  ["Agent commands", "/"],
                  ["Mention a file", "@"],
                  ["Earlier messages you sent (in an empty box)", "↑ ↓"],
                  ["Move to the next control", "Tab"],
                ].map(([what, keys]) => (
                  <Row key={what} title={what!}>
                    <span className="keys">{keys!.split(" ").map((key) => <kbd key={key}>{key}</kbd>)}</span>
                  </Row>
                ))}
              </div>
            </>
          )}

          {props.section === "storage" && <Storage fail={fail} />}
          {props.section === "usage" && <UsageView agents={props.agents} openThread={props.openThread} fail={fail} />}
          {props.section === "diagnostics" && <DiagnosticsView fail={fail} />}

          {props.section === "about" && (
            <>
              <h2>About</h2>
              <div className="card">
                <Row title="Arcex" hint="An AI development environment built around what you're building."><span className="mono">{props.about.version}</span></Row>
                <Row title="Your data" hint="Projects, threads and settings are saved in this folder on your computer."><span className="mono path" title={props.about.dataDir}>{props.about.dataDir}</span></Row>
                <Row title="New projects" hint="Where Arcex creates a folder when you start from an idea."><span className="mono path" title={props.about.projectsDir}>{props.about.projectsDir}</span></Row>
                <Row title="Usage" hint={`${plural(props.projects.length, "project")} and ${plural(props.threads.length, "thread")} on this computer.`}><span /></Row>
                <Row title="Send feedback" hint="Report a problem or ask for something. It opens a GitHub issue you check before submitting.">
                  <button className="btn" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_FEEDBACK, { detail: null }))}>Send feedback</button>
                </Row>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const STORAGE: Record<StorageKind, { title: string; hint: string; clear?: string }> = {
  attachments: { title: "Attached files", hint: "Copies of files you attached to messages. Ones no message or queue still uses go on their own after a week.", clear: "Clear unused" },
  copies: { title: "Separate copies", hint: "Project copies that threads work in apart from the project folder. Copies of deleted threads can be cleared.", clear: "Clear unused" },
  snapshots: { title: "Undo history", hint: "What each turn changed, so you can undo or rewind it. Entries for deleted threads go on their own.", clear: "Clear unused" },
  speech: { title: "Dictation model", hint: "The speech model voice dictation runs on this computer. Clearing it is safe: it downloads again the next time you dictate.", clear: "Remove" },
  agents: { title: "Added agents", hint: "Agents you added from the agent directory, and its list and icons. Remove an agent in Agents to free its space." },
  logs: { title: "Logs", hint: "Arcex's own record of errors, for diagnostics. Older logs can be cleared.", clear: "Clear old" },
  database: { title: "Threads and settings", hint: "Your projects, threads, messages and settings. Delete threads to make it smaller." },
};

const bytes = (size: number) => (size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${Math.round(size / 1024)} KB` : size < 1024 ** 3 ? `${Math.round((size / 1024 ** 2) * 10) / 10} MB` : `${Math.round((size / 1024 ** 3) * 10) / 10} GB`);

/** Versions, what each running agent uses, and Arcex's own log (X10). */
const span = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`;
const tokenCount = (tokens: number) => (tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens));

/** H15: what agents did, by day and by thread. Time is how long turns ran; tokens show only where the agent reported them. */
function UsageView({ agents, openThread, fail }: { agents: Agent[]; openThread(id: string): void; fail(error: unknown): void }) {
  const [days, setDays] = useState<"7" | "14" | "30">("14");
  const [report, setReport] = useState<UsageReport | null>(null);
  const live = useStore().threads;
  useEffect(() => {
    let current = true;
    call("usage.report", { days: Number(days) }).then((result) => current && setReport(result)).catch(fail);
    return () => {
      current = false;
    };
  }, [days]);
  const name = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id;
  const calendar = Array.from({ length: Number(days) }, (_, back) => {
    const day = new Date(Date.now() - (Number(days) - 1 - back) * 86_400_000);
    return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  });
  const rows = report?.days ?? [];
  const agentsUsed = [...new Set(rows.map((row) => row.agent))];
  const perDay = calendar.map((day) => {
    const own = rows.filter((row) => row.day === day);
    return { day, seconds: own.reduce((sum, row) => sum + row.seconds, 0), turns: own.reduce((sum, row) => sum + row.turns, 0), tokens: own.reduce((sum, row) => sum + row.tokens, 0), parts: own };
  });
  const most = Math.max(1, ...perDay.map((day) => day.seconds));
  const total = perDay.reduce((sum, day) => ({ seconds: sum.seconds + day.seconds, turns: sum.turns + day.turns, tokens: sum.tokens + day.tokens }), { seconds: 0, turns: 0, tokens: 0 });
  return (
    <>
      <h2>Usage</h2>
      <p className="sdesc">How much your agents worked, from Arcex's own record of each turn. Time is how long turns ran. Tokens show where the agent reports them. Your plan's limits are on each agent's page under Agents.</p>
      <h3>Resets</h3>
      <p className="sdesc">Resets some plans give you to clear a limit early. Arcex never uses one without your click.</p>
      <ResetsPanel agents={agents} fail={fail} />
      <h3>Activity</h3>
      <div className="usagehead">
        <Choice<"7" | "14" | "30"> value={days} options={[["7", "7 days"], ["14", "14 days"], ["30", "30 days"]]} onChange={setDays} />
        {report && <span className="muted">{plural(total.turns, "turn")} · {span(total.seconds)}{total.tokens ? ` · ${tokenCount(total.tokens)} tokens` : ""}</span>}
      </div>
      {!report ? <p className="muted">Loading…</p> : report.since === null ? (
        <p className="muted">Nothing yet. Arcex starts counting with the next turn an agent finishes.</p>
      ) : (
        <>
          <div className="card usagechart" role="img" aria-label={`Agent time per day over the last ${days} days`}>
            {perDay.map((day) => (
              <div key={day.day} className="uday" title={`${new Date(`${day.day}T12:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}: ${day.turns ? `${plural(day.turns, "turn")}, ${span(day.seconds)}${day.tokens ? `, ${tokenCount(day.tokens)} tokens` : ""}${agentsUsed.length > 1 ? ` (${day.parts.map((part) => `${name(part.agent)} ${span(part.seconds)}`).join(", ")})` : ""}` : "nothing"}`}>
                <div className="ubar">
                  {day.parts.map((part) => (
                    <span key={part.agent} className={`useg a${agentsUsed.indexOf(part.agent) % 3}`} style={{ height: `${(part.seconds / most) * 100}%` }} />
                  ))}
                </div>
                <span className="ulabel">{Number(day.day.slice(8))}</span>
              </div>
            ))}
          </div>
          {agentsUsed.length > 1 && (
            <p className="ulegend">{agentsUsed.map((agent, index) => <span key={agent}><i className={`useg a${index % 3}`} />{name(agent)}</span>)}</p>
          )}
          <h3>By thread</h3>
          <div className="card">
            {report.threads.map((row) => (
              <Row key={row.threadId} title={live.find((t) => t.id === row.threadId)?.title ?? row.title} hint={`${name(row.agent)} · ${plural(row.turns, "turn")} · last ${ago(row.last)}${live.some((t) => t.id === row.threadId) ? "" : " · deleted"}`}>
                <span className="ustat">{span(row.seconds)}{row.tokens ? ` · ${tokenCount(row.tokens)}` : ""}</span>
                {live.some((t) => t.id === row.threadId) && <button className="btn" onClick={() => openThread(row.threadId)}>Open</button>}
              </Row>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** X6: every shortcut that can change, each a button that records the next keys pressed. */
function ShortcutList({ terminal }: { terminal: boolean }) {
  const keys = useKeys();
  const [recording, setRecording] = useState<KeyAction | null>(null);
  const [problem, setProblem] = useState<{ action: KeyAction; text: string } | null>(null);
  useEffect(() => {
    if (!recording) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") return setRecording(null);
      const combo = comboOf(event);
      if (!combo) return;
      const why = refusal(recording, combo);
      if (why) return setProblem({ action: recording, text: why });
      setKey(recording, combo);
      setProblem(null);
      setRecording(null);
    };
    // Captured first, so the app's own shortcuts don't also run.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording]);
  const anyChanged = KEY_ACTIONS.some((action) => changed(action.id));
  return (
    <>
      <div className="card">
        {KEY_ACTIONS.filter((action) => terminal || action.id !== "terminal").map((action) => (
          <Row key={action.id} title={action.label} hint={problem?.action === action.id ? problem.text : undefined}>
            {changed(action.id) && recording !== action.id && (
              <button className="btn ghost" onClick={() => setKey(action.id, null)} title={`Back to ${shown(KEY_ACTIONS.find((entry) => entry.id === action.id)!.key)}`}>Reset</button>
            )}
            <button
              className={recording === action.id ? "keybtn keyrecord" : "keybtn"}
              aria-label={`${action.label}: ${shown(keys[action.id])}. Click to change`}
              onClick={() => {
                setProblem(null);
                setRecording(recording === action.id ? null : action.id);
              }}
            >
              {recording === action.id ? "Press the new keys…" : <span className="keys">{shown(keys[action.id]).split(" ").map((key) => <kbd key={key}>{key}</kbd>)}</span>}
            </button>
          </Row>
        ))}
      </div>
      {anyChanged && <p><button className="link" onClick={resetKeys}>Put every shortcut back</button></p>}
    </>
  );
}

function DiagnosticsView({ fail }: { fail(error: unknown): void }) {
  const [info, setInfo] = useState<Diagnostics | null>(null);
  const [copied, setCopied] = useState(false);
  const load = () => call("diagnostics.get", {}).then(setInfo).catch(fail);
  useEffect(() => void load(), []);
  return (
    <>
      <h2>Diagnostics</h2>
      <p className="sdesc">What Arcex and its agents are using right now, and Arcex's own record of errors. Nothing here leaves your computer unless you copy it.</p>
      {!info ? <p className="muted">Measuring…</p> : (
        <>
          <div className="card">
            <Row title="Arcex" hint={`${info.system} · ${info.runtime}`}><span className="mono">{info.version}</span></Row>
            <Row title="Engine" hint={`Running for ${info.uptime < 3600 ? `${Math.max(1, Math.round(info.uptime / 60))} min` : `${Math.round(info.uptime / 360) / 10} h`}.`}><span className="mono">{bytes(info.engineMemory)}</span></Row>
            {info.agents.length === 0 && <Row title="Agents" hint="No agent is running. Each thread starts its agent when it works and keeps it while open."><span /></Row>}
            {info.agents.map((agent) => (
              <Row key={agent.threadId} title={`${nameOf(agent.provider)} · ${agent.title}`} hint={`${agent.processes} ${agent.processes === 1 ? "process" : "processes"} · ${agent.state.replace("_", " ")}`}>
                <span className="mono">{bytes(agent.memory)} · {agent.cpu}%</span>
              </Row>
            ))}
            <Row title="Report" hint="Copies versions, running agents and the end of the log, to paste into feedback.">
              <span className="control">
                <button className="btn" onClick={() => void load()}>Measure again</button>
                <button className="btn" onClick={() => {
                  void navigator.clipboard.writeText(diagnosticsReport(info));
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}>{copied ? "Copied" : "Copy a report"}</button>
              </span>
            </Row>
          </div>
          <h2 className="sub2">Log</h2>
          <pre className="diaglog">{info.log.length ? info.log.join("\n") : "Nothing logged yet."}</pre>
        </>
      )}
    </>
  );
}

/** What Arcex keeps on this computer, and clearing what nothing needs (X9). */
function Storage({ fail }: { fail(error: unknown): void }) {
  const [list, setList] = useState<StorageEntry[] | null>(null);
  const [busy, setBusy] = useState<StorageKind | null>(null);
  const [freed, setFreed] = useState<{ kind: StorageKind; bytes: number } | null>(null);
  const load = () => call("storage.get", {}).then(setList).catch(fail);
  useEffect(() => void load(), []);
  const clearable = (kind: StorageKind): kind is ClearableStorage => kind !== "agents" && kind !== "database";
  const clear = (kind: ClearableStorage) => {
    setBusy(kind);
    call("storage.clear", { kind })
      .then((result) => {
        setFreed({ kind, bytes: result.freed });
        return load();
      })
      .catch(fail)
      .finally(() => setBusy(null));
  };
  const all = list?.reduce((sum, entry) => sum + entry.bytes, 0) ?? 0;
  return (
    <>
      <h2>Storage</h2>
      <p className="sdesc">{list ? `Arcex keeps ${bytes(all)} on this computer, apart from your project folders.` : "Measuring…"}</p>
      <div className="card">
        {(list ?? []).map((entry) => {
          const about = STORAGE[entry.kind];
          const canClear = about.clear && (entry.kind === "speech" ? entry.bytes > 0 : entry.freeable > 0);
          return (
            <Row key={entry.kind} title={`${about.title} · ${bytes(entry.bytes)}`} hint={`${about.hint}${freed?.kind === entry.kind ? ` Freed ${bytes(freed.bytes)}.` : ""}`}>
              {about.clear ? (
                <button className="btn" disabled={!canClear || busy === entry.kind} onClick={() => clearable(entry.kind) && clear(entry.kind)} title={canClear ? `Frees ${bytes(entry.kind === "speech" ? entry.bytes : entry.freeable)}` : "Nothing to clear"}>
                  {busy === entry.kind ? "Clearing…" : about.clear}
                </button>
              ) : <span />}
            </Row>
          );
        })}
      </div>
      <BackupSettings fail={fail} />
    </>
  );
}

export function BackupSettings({ fail }: { fail(error: unknown): void }) {
  const [backups, setBackups] = useState<WorkspaceBackups | null>(null);
  const [choice, setChoice] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const reloadBackups = () => call("storage.backups", {}).then(setBackups).catch(fail);
  useEffect(() => { void reloadBackups(); }, []);
  const restore = (id: string | null) => {
    setSaving(true);
    call("storage.restore", { id }).then(setBackups).then(() => setConfirming(false)).catch(fail).finally(() => setSaving(false));
  };
  return (<>
      <h3>Workspace backups</h3>
      <p className="sdesc">Arcex keeps the last 14 daily copies of your conversations, projects and settings on this computer. Project files and attachments stay in their folders.</p>
      {backups?.failed && <p role="alert">The last restore failed. Your previous workspace is still in place.</p>}
      {backups?.pending ? (
        <Row title="Restore queued" hint="Quit Arcex completely and reopen it. The backup takes effect when you next open this workspace.">
          <button className="btn" disabled={saving} onClick={() => restore(null)}>Cancel restore</button>
        </Row>
      ) : backups?.entries.length ? (
        <div className="card">
          <Row title="Restore a backup" hint="Choose the workspace copy to return to.">
            <select aria-label="Workspace backup" value={choice} disabled={saving} onChange={e => { setChoice(e.target.value); setConfirming(false); }}>
              <option value="">Choose a backup</option>
              {backups.entries.map(copy => <option key={copy.id} value={copy.id}>{copy.id === "arcex-before-restore.db" ? "Before last restore" : copy.id.slice(6, -3)} · {bytes(copy.bytes)}</option>)}
            </select>
            <button className="btn" disabled={!choice || confirming} onClick={() => setConfirming(true)}>Restore…</button>
          </Row>
          {confirming && <Row title="Replace this workspace on next launch?" hint="Changes since the selected backup will be replaced. Arcex saves a copy of the current workspace first.">
            <button className="btn" disabled={saving} onClick={() => setConfirming(false)}>Cancel</button>
            <button className="btn primary" disabled={saving} onClick={() => restore(choice)}>{saving ? "Checking backup…" : "Confirm restore"}</button>
          </Row>}
        </div>
      ) : <Row title={backups ? "No backup is ready yet" : "Loading backups…"} hint="The first copy is created in the background.">
        <button className="btn" onClick={() => void reloadBackups()}>Refresh</button>
      </Row>}
  </>);
}

export const setupGuides: Record<string, string> = {
  claude: "https://code.claude.com/docs/en/setup",
  codex: "https://learn.chatgpt.com/docs/codex/cli",
  opencode: "https://opencode.ai/docs/",
  gemini: "https://geminicli.com/docs/get-started/",
  antigravity: "https://antigravity.google/docs/getting-started",
};

/** Directory icons are one-colour SVGs, drawn as a mask so they take the text colour, like every other icon. */
const AgentMark = ({ id }: { id: string }) => {
  const url = `${import.meta.env.DEV ? "http://127.0.0.1:4517" : ""}/agent-icons/${encodeURIComponent(id)}.svg`;
  return <span className="agentmark" aria-hidden="true" style={{ WebkitMaskImage: `url("${url}")`, maskImage: `url("${url}")` }} />;
};

/** Every coding agent in the ACP registry, model makers' own first. One click adds one. */
function AgentDirectory({ added, fail }: { added: Agent[]; fail(error: unknown): void }) {
  const [list, setList] = useState<DirectoryAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    call("agents.directory", {}).then(setList).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  }, []);
  const have = new Set(added.map((agent) => agent.id));
  const words = query.toLowerCase().trim();
  const matches = (list ?? []).filter((agent) => !words || `${agent.name} ${agent.description}`.toLowerCase().includes(words));
  const shown = words || all ? matches : matches.filter((agent) => agent.featured);
  return (
    <>
      <h2 className="sub2">Add more agents</h2>
      <p className="sdesc">
        Coding agents from every major model maker, from the open Agent Client Protocol directory. Each runs as its maker's own tool and signs in with
        your own account. Programs are downloaded over a secure connection and checked before they run.
      </p>
      <div className="field dirsearch">
        <Icon name="search" />
        <input value={query} placeholder="Search agents" aria-label="Search agents" onChange={(event) => setQuery(event.target.value)} />
      </div>
      {error && <p className="sdesc">{error}</p>}
      {!list && !error && <p className="sdesc">Loading the directory…</p>}
      {list && (
        <div className="card dirlist">
          {shown.map((agent) => {
            const isAdded = have.has(`dir-${agent.id}`);
            return (
              <div key={agent.id} className="dirrow">
                <AgentMark id={agent.id} />
                <div className="dirtext">
                  <b>{agent.name}</b>
                  <span>{agent.description}</span>
                </div>
                {isAdded ? (
                  <span className="pillstate ok">Added</span>
                ) : (
                  <button
                    className="btn"
                    disabled={!agent.runs || adding !== null}
                    title={agent.runs ? undefined : "No build for this computer yet"}
                    onClick={() => {
                      setAdding(agent.id);
                      call("agents.addFromDirectory", { id: agent.id }).catch(fail).finally(() => setAdding(null));
                    }}
                  >
                    {adding === agent.id ? (agent.runs === "binary" ? "Downloading…" : "Adding…") : agent.runs ? "Add" : "Not on Windows"}
                  </button>
                )}
              </div>
            );
          })}
          {shown.length === 0 && <p className="sdesc">No agents match.</p>}
        </div>
      )}
      {list && !words && (
        <div>
          <button className="btn" onClick={() => setAll(!all)}>{all ? "Show model makers' agents only" : `Show all ${list.length} agents`}</button>
        </div>
      )}
    </>
  );
}

function Agents({ agents, fail }: { agents: Agent[]; fail(error: unknown): void }) {
  const { limits } = useStore();
  const status = useProviderStatus();
  const [copied, setCopied] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<{ agentId: string; message: string } | null>(null);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [refreshed, setRefreshed] = useState<{ agentId: string; count: number } | null>(null);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [accountProvider, setAccountProvider] = useState<NamedProvider>("claude");
  const [accountName, setAccountName] = useState("");
  const [addingAccount, setAddingAccount] = useState(false);
  const check = () => { for (const agent of agents) if (!agent.disabled) void checkProvider(agent.id).catch(fail); };

  const add = () => {
    if (!name.trim() || !command.trim()) return;
    call("agents.add", { name, command })
      .then(() => {
        setName("");
        setCommand("");
      })
      .catch(fail);
  };

  return (
    <>
      <h2>Agents</h2>
      <p className="sdesc">
        Agents run through their makers' own tools on this computer, using your own sign-in with each one. Arcex never sees your passwords or keys. Each
        agent brings its own list of models, which you pick from the model menu under any message box.
      </p>
      <form className="card" onSubmit={(event) => {
        event.preventDefault();
        setAddingAccount(true);
        void call("agents.addAccount", { provider: accountProvider, name: accountName })
          .then(() => setAccountName(""))
          .catch(fail)
          .finally(() => setAddingAccount(false));
      }}>
        <Row title="Add an account" hint="Add another Claude, ChatGPT or Google sign-in with a label such as Work or Personal. Each keeps its own sign-in, and you can run them side by side. Pick the account from the model menu when you start a thread.">
          <select className="textfield narrow" aria-label="Account provider" value={accountProvider} onChange={(event) => setAccountProvider(event.target.value === "codex" || event.target.value === "gemini" ? event.target.value : "claude")}>
            <option value="claude">Claude</option>
            <option value="codex">ChatGPT (Codex)</option>
            <option value="gemini">Google (Gemini CLI)</option>
          </select>
          <input className="textfield narrow" aria-label="Account name" value={accountName} maxLength={40} placeholder="Work" onChange={(event) => setAccountName(event.target.value)} />
          <button type="submit" className="btn" disabled={addingAccount || !accountName.trim()}>{addingAccount ? "Adding…" : "Add account"}</button>
        </Row>
      </form>
      {agents.map((agent) => {
        if (agent.disabled) return (
          <div key={agent.id} className="card">
            <Row title={agent.name} hint="Hidden from the model menu for new threads. Existing threads still use this account.">
              <button className="btn" onClick={() => void call("agents.setAccountEnabled", { agentId: agent.id, enabled: true }).then(check).catch(fail)}>Enable account</button>
            </Row>
          </div>
        );
        const state = status?.find((entry) => entry.id === agent.id);
        const ready = state?.installed && state.signedIn === true;
        const provider = agent.providerFamily ?? agent.id;
        const setup = Object.hasOwn(setupGuides, provider) ? setupGuides[provider] : undefined;
        return (
          <div key={agent.id} className="card">
            <Row
              title={agent.name}
              hint={
                !state ? "Checking…"
                : !agent.builtin ? agent.command ?? ""
                : !state.installed ? "Not installed on this computer."
                : state.signedIn === false ? "Installed, but not signed in."
                : agent.providerFamily ? "Additional account"
                : `Version ${state.version ?? "unknown"}`
              }
            >
              {state && (
                  <span className={ready ? "pillstate ok" : "pillstate warn"}>
                  {!agent.builtin && state.signedIn === null ? "Added by you" : !state.installed ? "Not installed" : state.signedIn === false ? "Sign in needed" : state.signedIn === true ? "Ready" : "Sign-in unchecked"}
                </span>
              )}
              {!agent.builtin && <Confirm label="Remove" sure="Remove agent" run={() => call("agents.remove", { agentId: agent.id }).catch(fail)} />}
              {agent.providerFamily && <button className="btn" onClick={() => void call("agents.setAccountEnabled", { agentId: agent.id, enabled: false }).then(check).catch(fail)}>Hide account</button>}
            </Row>
            {state && setup && (!state.installed || state.signedIn === null) && (
              <Row title={!state.installed ? "Install the agent" : "Check sign-in"} hint={!state.installed ? "Follow the provider’s setup guide, then return here to check again." : "Check your sign-in using the provider’s own tool."}>
                <button className="btn" onClick={() => {
                  if (window.arcex) window.arcex.openExternal(setup);
                  else window.open(setup, "_blank", "noopener");
                }}>Open setup guide <Icon name="out" /></button>
              </Row>
            )}
            {state && state.installed && state.signedIn === false && (state.signInMethods?.length ?? 0) > 0 && (
              <Row
                title="Sign in"
                hint={signingIn === agent.id ? `Finish signing in to ${agent.name} in your browser. This updates by itself when you're done.` : `${agent.name} handles the sign-in and keeps it. Arcex never sees it.`}
              >
                {state.signInMethods!.map((method) => (
                  <button
                    key={method.id}
                    className="btn"
                    disabled={signingIn !== null}
                    onClick={() => {
                      setSigningIn(agent.id);
                      setSignInError(null);
                      authenticateProvider(agent.id, method.id)
                        .catch((error: Error) => setSignInError({ agentId: agent.id, message: error.message }))
                        .finally(() => setSigningIn(null));
                    }}
                  >
                    {signingIn === agent.id ? "Waiting for your browser…" : method.name}
                  </button>
                ))}
              </Row>
            )}
            {state && agent.builtin && state.installed && state.signedIn === false && state.signInCommand && (
              <Row title={(state.signInMethods?.length ?? 0) > 0 ? "Or sign in from a terminal" : "Sign in"} hint={agent.providerFamily ? "Use the provider’s own sign-in window for this account." : "Arcex opens a terminal with the sign-in ready. Finish there or in your browser, then check again."}>
                <button className="btn" onClick={() => void openProviderLogin(agent.id).then(() => forgetModels(agent.id)).catch(fail)}>
                  {agent.providerFamily ? "Open sign-in" : "Open a terminal"}
                </button>
                <button className="btn" onClick={() => void checkProvider(agent.id).catch(fail)}>Check sign-in</button>
                {!agent.providerFamily && <button
                  className="btn mono"
                  onClick={() => {
                    void navigator.clipboard.writeText(state.signInCommand).then(() => setCopied(agent.id)).catch(fail);
                  }}
                >
                  {copied === agent.id ? "Copied" : state.signInCommand}
                </button>}
              </Row>
            )}
            {signInError?.agentId === agent.id && !ready && <p className="sdesc" role="alert">{signInError.message}</p>}
            {limits[agent.id] && limitText(agent.name, limits[agent.id], true) && (
              <Row title="Plan limit" hint={`As ${agent.name} last reported it${ago(limits[agent.id]!.at) === "now" ? ", just now" : `, ${ago(limits[agent.id]!.at)} ago`}.`}>
                <span className="limitnote">{limitText(agent.name, limits[agent.id], true)}</span>
              </Row>
            )}
            {state && state.installed && state.update && (
              <Row title={`Update to ${state.update.latest}`} hint={`You have ${state.version ?? "an older version"}. Arcex opens a terminal with ${agent.name}'s own update ready.`}>
                <button className="btn" onClick={() => void call("agents.openTerminal", { agentId: agent.id, purpose: "update" }).catch(fail)}>
                  Update {agent.name}
                </button>
                <button
                  className="btn mono"
                  onClick={() => {
                    void navigator.clipboard.writeText(state.update!.command).then(() => setCopied(`update:${agent.id}`)).catch(fail);
                  }}
                >
                  {copied === `update:${agent.id}` ? "Copied" : state.update.command}
                </button>
              </Row>
            )}
            {state && state.installed && state.providersCommand && (
              <Row
                title="Other model makers"
                hint={`Use Anthropic, OpenAI, Google, xAI and more through ${agent.name} with your own account. ${agent.name} keeps the sign-in.`}
              >
                <button className="btn" onClick={() => void call("agents.openTerminal", { agentId: agent.id, purpose: "providers" }).catch(fail)}>
                  Connect a provider
                </button>
                <button
                  className="btn"
                  disabled={refreshing === agent.id}
                  onClick={() => {
                    setRefreshing(agent.id);
                    forgetModels(agent.id);
                    call("agents.models", { agentId: agent.id, refresh: true })
                      .then((models) => setRefreshed({ agentId: agent.id, count: models.options.filter((option) => option.value !== "default").length }))
                      .catch(fail)
                      .finally(() => setRefreshing(null));
                  }}
                >
                  {refreshing === agent.id ? "Asking…" : refreshed?.agentId === agent.id ? `${plural(refreshed.count, "model")} ready` : "Refresh models"}
                </button>
              </Row>
            )}
          </div>
        );
      })}
      <div>
        <button className="btn" onClick={check}>
          <Icon name="reload" /> Check again
        </button>
      </div>

      <AgentDirectory added={agents} fail={fail} />

      <h2 className="sub2">Add an agent by hand</h2>
      <p className="sdesc">
        Any agent that speaks the Agent Client Protocol works. Give it a name and the command that starts it in that mode. Its models then appear in the
        model menu.
      </p>
      <div className="card">
        <Row title="Name">
          <input className="textfield" value={name} maxLength={40} placeholder="Goose" onChange={(event) => setName(event.target.value)} />
        </Row>
        <Row title="Command" hint="The command you would type in a terminal.">
          <input className="textfield mono" value={command} maxLength={300} placeholder="goose acp" onChange={(event) => setCommand(event.target.value)} onKeyDown={(event) => event.key === "Enter" && add()} />
        </Row>
        <Row title="">
          <button className="btn primary" disabled={!name.trim() || !command.trim()} onClick={add}>
            Add agent
          </button>
        </Row>
      </div>
    </>
  );
}

/** Voice dictation runs on this computer. This shows whether its speech model is here and fetches it on request. */
function Voice({ fail }: { fail(error: unknown): void }) {
  const live = useStore().speech;
  const [first, setFirst] = useState<SpeechState | null>(null);
  useEffect(() => {
    call("speech.status", {}).then(setFirst).catch(() => {});
  }, []);
  // Download progress arrives as events; the first answer covers the time before any.
  const speech = live ?? first;
  const megabytes = speech?.size ? `${Math.round(speech.size / 1_000_000)} MB` : "";
  const status = !speech
    ? "Checking…"
    : speech.state === "ready"
      ? "Ready"
      : speech.state === "downloading"
        ? `Fetching the speech model, ${Math.round(speech.progress * 100)}%`
        : speech.state === "failed"
          ? `Couldn't set up: ${speech.error ?? "unknown error"}`
          : `Not set up yet${megabytes ? ` (${megabytes} download)` : ""}`;
  return (
    <>
      <h2>Voice</h2>
      <div className="card">
        <Row title="Dictation" hint="Press the mic in the message box and talk. It runs on this computer, so what you say stays here and costs nothing. Enter or a second press puts the words in the box.">
          <span className="mono">{status}</span>
        </Row>
        {speech && (speech.state === "missing" || speech.state === "failed") && (
          <Row title="Set up now" hint="Fetches the speech model once, so the first press of the mic starts listening straight away.">
            <button className="btn" onClick={() => void call("speech.prepare", {}).catch(fail)}>
              {speech.state === "failed" ? "Try again" : "Set up"}
            </button>
          </Row>
        )}
        <Row title="Speech model" hint="NVIDIA Parakeet TDT-CTC 110M (CC BY 4.0), run with transcribe.cpp (MIT).">
          <span className="mono">Parakeet 110M</span>
        </Row>
      </div>
    </>
  );
}

const SKILL_PROMPT =
  "Write a skill for this project, the kind your agent loads when it's relevant. Ask me what it should do first, then put it where you load project skills from, with a short name and a description that says when to use it.";

/** The skills and hooks the project's agents load, with a switch per skill. */
function Skills(props: { projects: Project[]; start: string | null; draft(projectId: string, text: string): void; openFile(projectId: string, path: string): void; fail(error: unknown): void }) {
  const [projectId, setProjectId] = useState(props.start && props.projects.some((p) => p.id === props.start) ? props.start : (props.projects[0]?.id ?? null));
  const [found, setFound] = useState<{ skills: SkillEntry[]; hooks: HookEntry[] } | null>(null);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  useEffect(() => {
    setFound(null);
    if (projectId) call("project.skills", { projectId }).then(setFound).catch(props.fail);
  }, [projectId]);
  if (!projectId) return (<><h2>Skills and hooks</h2><p className="muted">Add a project first.</p></>);
  const toggle = (skill: SkillEntry, enabled: boolean) => {
    setBusyPath(skill.path);
    call("project.toggleSkill", { projectId, path: skill.path, enabled })
      .then(({ skills }) => setFound((current) => (current ? { ...current, skills } : current)))
      .catch(props.fail)
      .finally(() => setBusyPath(null));
  };
  const group = (scope: "project" | "personal") => found?.skills.filter((skill) => skill.scope === scope) ?? [];
  const list = (skills: SkillEntry[]) =>
    skills.map((skill) => (
      <Row key={skill.path} title={skill.name} hint={`${skill.agent}${skill.description ? ` · ${skill.description}` : ""}`}>
        {skill.relative && (
          <button className="link" onClick={() => props.openFile(projectId, skill.relative!)}>
            Open
          </button>
        )}
        <Switch on={skill.enabled} onChange={(on) => busyPath !== skill.path && toggle(skill, on)} label={`${skill.name} skill`} />
      </Row>
    ));
  return (
    <>
      <h2>Skills and hooks</h2>
      <p className="sdesc">
        Skills are instructions an agent loads when they fit the task. Turning one off keeps it on disk; agents skip it until you turn it back on. New
        threads pick up changes.
      </p>
      {props.projects.length > 1 && (
        <label className="field skproj">
          <span>Project</span>
          <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {props.projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
      )}
      {!found && <p className="muted">Looking…</p>}
      {found && (
        <>
          <h3>In this project</h3>
          <div className="card skills">
            {list(group("project"))}
            <Row title={group("project").length ? "Add another" : "No skills yet"} hint="An agent writes it with you and saves it where it loads skills from.">
              <button className="btn" onClick={() => props.draft(projectId, SKILL_PROMPT)}>Write a skill</button>
            </Row>
          </div>
          {group("personal").length > 0 && (
            <>
              <h3>Yours, in every project</h3>
              <div className="card skills">{list(group("personal"))}</div>
            </>
          )}
          <h3>Hooks</h3>
          <div className="card">
            {found.hooks.length === 0 && (
              <Row title="No hooks" hint="Hooks run a command when something happens in a session, such as after each file edit. Claude Code reads them from .claude/settings.json."><span /></Row>
            )}
            {found.hooks.map((hook, index) => (
              <Row key={`${hook.id}${index}`} title={`${hook.event}${hook.matcher ? ` · ${hook.matcher}` : ""}`} hint={`${hook.agent} · ${hook.scope === "project" ? "this project" : "every project"} · ${hook.file}${hook.off ? " · all hooks turned off in that file" : ""}${hook.enabled ? "" : " · off, kept aside by Arcex"}`}>
                <span className="mono hookrun" title={hook.run}>{hook.run}</span>
                <Switch
                  on={hook.enabled}
                  onChange={(on) => {
                    if (busyPath === hook.id) return;
                    setBusyPath(hook.id);
                    call("project.toggleHook", { projectId, id: hook.id, enabled: on })
                      .then(({ hooks }) => setFound((current) => (current ? { ...current, hooks } : current)))
                      .catch(props.fail)
                      .finally(() => setBusyPath(null));
                  }}
                  label={`${hook.event} hook`}
                />
              </Row>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** What agents carry between sessions: your personal instructions for each, and the notes Claude keeps per project. */
function Memory(props: { projects: Project[]; start: string | null; fail(error: unknown): void }) {
  const [personal, setPersonal] = useState<AgentMemory[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [projectId, setProjectId] = useState(props.start && props.projects.some((p) => p.id === props.start) ? props.start : (props.projects[0]?.id ?? null));
  const [notes, setNotes] = useState<MemoryNote[] | null>(null);
  const load = () => call("memory.personal", {}).then(setPersonal).catch(props.fail);
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    setNotes(null);
    if (projectId) call("memory.notes", { projectId }).then(setNotes).catch(() => setNotes([]));
  }, [projectId]);
  const save = () => {
    if (!editing) return;
    setSaving(true);
    call("memory.savePersonal", { agent: editing, text: draft })
      .then(() => {
        setEditing(null);
        return load();
      })
      .catch(props.fail)
      .finally(() => setSaving(false));
  };
  const project = props.projects.find((p) => p.id === projectId);
  return (
    <>
      <h2>Memory</h2>
      <p className="sdesc">What your agents carry from one session to the next. Project rules live in each project's instructions (Settings › Projects).</p>
      <h3>Your instructions, in every project</h3>
      <div className="card">
        {!personal && <p className="muted">Looking…</p>}
        {personal?.filter((entry) => entry.available).map((entry) => (
          <div key={entry.agent}>
            <Row
              title={entry.agent}
              hint={`${entry.text?.trim() ? `${entry.text.trim().split(/\s+/).length} words` : "Nothing yet"} · ${entry.path}`}
            >
              {editing !== entry.agent && (
                <button className="btn" onClick={() => { setEditing(entry.agent); setDraft(entry.text ?? ""); }}>
                  {entry.text?.trim() ? "Edit" : "Write"}
                </button>
              )}
            </Row>
            {editing === entry.agent && (
              <div className="ieditor">
                <textarea
                  className="textfield"
                  value={draft}
                  autoFocus
                  spellCheck
                  maxLength={200_000}
                  rows={12}
                  placeholder={"For example:\n- Explain changes in plain words.\n- Ask before adding a paid service."}
                  aria-label={`${entry.agent}'s instructions for every project`}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setEditing(null);
                    if (event.key === "s" && (event.ctrlKey || event.metaKey)) {
                      event.preventDefault();
                      save();
                    }
                  }}
                />
                <div className="btns">
                  <button className="btn primary" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</button>
                  <button className="btn" onClick={() => setEditing(null)}>Cancel</button>
                  <span className="muted">Only {entry.agent} reads this file, in every project.</span>
                </div>
              </div>
            )}
          </div>
        ))}
        {personal && !personal.some((entry) => entry.available) && <p className="muted">Set up an agent first; its instructions file appears here.</p>}
      </div>
      <h3>What Claude remembers{project ? ` about ${project.name}` : ""}</h3>
      {props.projects.length > 1 && (
        <label className="field skproj">
          <span>Project</span>
          <select value={projectId ?? ""} onChange={(event) => setProjectId(event.target.value)}>
            {props.projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
      )}
      <div className="card">
        {!notes && <p className="muted">Looking…</p>}
        {notes?.length === 0 && <p className="muted">Claude hasn't saved notes for this project. It writes them as it learns how you like to work.</p>}
        {notes?.map((note) => (
          <details key={note.name} className="memnote">
            <summary>
              <span className="trunc">{note.name.replace(/\.md$/, "")}</span>
              <span className="when">{ago(note.changed)}</span>
            </summary>
            <pre>{note.text}</pre>
          </details>
        ))}
      </div>
    </>
  );
}

type ConnectorDraft = { id?: string; name: string; scope: string; kind: "command" | "web"; command: string; url: string; pairs: string; on: boolean };
const EMPTY_CONNECTOR: ConnectorDraft = { name: "", scope: "all", kind: "command", command: "", url: "", pairs: "", on: true };

/** "NAME=value" lines for variables, "Name: value" lines for headers. */
function readPairs(text: string, kind: "command" | "web"): { name: string; value: string }[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const at = kind === "web" ? line.indexOf(":") : line.indexOf("=");
    if (at < 1) throw new Error(kind === "web" ? `Write each header as Name: value ("${line.slice(0, 30)}")` : `Write each variable as NAME=value ("${line.slice(0, 30)}")`);
    return { name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() };
  });
}
const writePairs = (list: { name: string; value: string }[] | undefined, kind: "command" | "web") =>
  (list ?? []).map((pair) => (kind === "web" ? `${pair.name}: ${pair.value}` : `${pair.name}=${pair.value}`)).join("\n");

/** MCP servers the user added. Agents get them when a session starts, in every project or in one. */
function Connectors(props: { connectors: Connector[]; projects: Project[]; start: string | null; fail(error: unknown): void; builtin?: ReactNode }) {
  const [draft, setDraft] = useState<ConnectorDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [tests, setTests] = useState<Record<string, { busy?: boolean; tools?: string[]; error?: string }>>({});
  // H13: which web connectors want a sign-in, and whether Codex has done it. The sign-in itself stays with each agent.
  const [auth, setAuth] = useState<Record<string, ConnectorAuth>>({});
  const [signing, setSigning] = useState<string | null>(null);
  const webKey = props.connectors.filter((c) => c.kind === "web").map((c) => `${c.id}:${c.name}:${c.url}`).join("|");
  const loadAuth = () =>
    call("connectors.auth", {})
      .then((list) => setAuth(Object.fromEntries(list.map((entry) => [entry.id, entry]))))
      .catch(() => {});
  useEffect(() => {
    if (webKey) void loadAuth();
  }, [webKey]);
  const signIn = (connector: Connector) => {
    setSigning(connector.id);
    call("connectors.codexSignIn", { id: connector.id })
      .then(loadAuth)
      .catch(props.fail)
      .finally(() => setSigning(null));
  };
  const signInNote = (connector: Extract<Connector, { kind: "web" }>) => {
    const state = auth[connector.id];
    if (!state || (!state.needsSignIn && state.codex !== "signed-in" && state.codex !== "signed-out")) return null;
    return (
      <div className="csign">
        {state.needsSignIn && <p>This connector needs you to sign in. Each agent keeps its own sign-in; Arcex never sees it.</p>}
        {state.codexUrlDiffers ? (
          <p>Codex has its own {connector.name} at another address and uses that one.</p>
        ) : state.codex === "signed-in" ? (
          <p className="good"><Icon name="check" /> Signed in for Codex</p>
        ) : state.codex === "signed-out" ? (
          <p>
            Codex: {signing === connector.id ? "finish signing in in your browser…" : "not signed in yet."}{" "}
            {signing === connector.id ? (
              <button className="link" onClick={() => void call("connectors.cancelSignIn", {}).catch(() => {})}>Cancel</button>
            ) : (
              <button className="link" disabled={signing !== null} onClick={() => signIn(connector)}>Sign in for Codex</button>
            )}
          </p>
        ) : null}
        {state.needsSignIn && (
          <p>Claude: Claude Code signs in to connectors only from its own /mcp screen. Add it there with the same name and address (<span className="mono">claude mcp add --transport http {connector.name} {connector.url}</span>), then sign in with /mcp.</p>
        )}
      </div>
    );
  };
  const where = (scope: string) => (scope === "all" ? "Every project" : (props.projects.find((p) => p.id === scope)?.name ?? "A removed project"));
  const toConnector = (d: ConnectorDraft): ConnectorInput => ({
    ...(d.id ? { id: d.id } : {}),
    name: d.name.trim(),
    scope: d.scope,
    on: d.on,
    ...(d.kind === "web" ? { kind: "web", url: d.url.trim(), headers: readPairs(d.pairs, "web") } : { kind: "command", command: d.command.trim(), env: readPairs(d.pairs, "command") }),
  });
  const test = (key: string, connector: ConnectorInput) => {
    setTests((current) => ({ ...current, [key]: { busy: true } }));
    call("connectors.test", { connector })
      .then((result) => setTests((current) => ({ ...current, [key]: { tools: result.tools } })))
      .catch((error: unknown) => setTests((current) => ({ ...current, [key]: { error: error instanceof Error ? error.message : String(error) } })));
  };
  const save = () => {
    if (!draft) return;
    let connector: ConnectorInput;
    try {
      connector = toConnector(draft);
    } catch (error) {
      props.fail(error);
      return;
    }
    setSaving(true);
    call("connectors.save", { connector })
      .then(() => setDraft(null))
      .catch(props.fail)
      .finally(() => setSaving(false));
  };
  const result = (key: string) => {
    const state = tests[key];
    if (!state) return null;
    if (state.busy) return <p className="ctest">Starting it…</p>;
    if (state.error) return <p className="ctest bad">{state.error}</p>;
    return <p className="ctest good">Works. {state.tools!.length ? `${plural(state.tools!.length, "tool")}: ${state.tools!.slice(0, 12).join(", ")}${state.tools!.length > 12 ? "…" : ""}` : "It offers no tools."}</p>;
  };
  return (
    <>
      <h2>Connectors</h2>
      <p className="sdesc">
        Connectors give agents more tools, such as a database, a design file or an issue tracker, through MCP servers. Each agent starts or reaches them
        itself when a thread begins, so new threads pick up changes. Keys you enter stay on this computer.
      </p>
      {props.builtin}
      <h3>Added by you</h3>
      {(props.connectors.length > 0 || !draft) && <div className="card">
        {props.connectors.length === 0 && !draft && (
          <Row title="No connectors yet" hint="Add one with the command its instructions give, or its web address.">
            <span />
          </Row>
        )}
        {props.connectors.map((connector) => (
          <div key={connector.id} className="srow cconn">
            <div>
              <b>{connector.name}</b>
              <p>
                {where(connector.scope)}
                {(connector.kind === "web" ? connector.headers : connector.env)?.length ? ` · ${plural((connector.kind === "web" ? connector.headers : connector.env)!.length, connector.kind === "web" ? "header" : "variable")}` : ""}
                <span className="mono" title={connector.kind === "web" ? connector.url : connector.command}>{connector.kind === "web" ? connector.url : connector.command}</span>
              </p>
              {result(connector.id)}
              {connector.kind === "web" && signInNote(connector)}
            </div>
            <div className="control">
              <button className="link" disabled={tests[connector.id]?.busy} onClick={() => test(connector.id, connector)}>Test</button>
              <button className="link" onClick={() => setDraft({ id: connector.id, name: connector.name, scope: connector.scope, kind: connector.kind, command: connector.kind === "command" ? connector.command : "", url: connector.kind === "web" ? connector.url : "", pairs: writePairs(connector.kind === "web" ? connector.headers : connector.env, connector.kind), on: connector.on })}>Edit</button>
              <button className="link" onClick={() => void call("connectors.remove", { id: connector.id }).catch(props.fail)}>Remove</button>
              <Switch on={connector.on} onChange={(on) => void call("connectors.save", { connector: { ...connector, on } }).catch(props.fail)} label={`${connector.name} connector`} />
            </div>
          </div>
        ))}
        {!draft && (
          <Row title="">
            <button className="btn primary" onClick={() => setDraft({ ...EMPTY_CONNECTOR, scope: "all" })}>Add a connector</button>
          </Row>
        )}
      </div>}
      {draft && (
        <>
          <h2 className="sub2">{draft.id ? `Change ${draft.name || "connector"}` : "Add a connector"}</h2>
          <div className="card">
            <Row title="Name" hint="A short name agents see, such as github or figma.">
              <input className="textfield" value={draft.name} maxLength={40} placeholder="github" onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </Row>
            <Row title="How it runs">
              <Choice value={draft.kind} options={[["command", "A command"], ["web", "A web address"]]} onChange={(kind) => setDraft({ ...draft, kind })} />
            </Row>
            {draft.kind === "command" ? (
              <Row title="Command" hint="The command from the server's instructions.">
                <input className="textfield mono" value={draft.command} maxLength={2000} placeholder="npx -y @example/mcp-server" onChange={(event) => setDraft({ ...draft, command: event.target.value })} />
              </Row>
            ) : (
              <Row title="Address" hint="The server's MCP address. Some agents can only use connectors that run as a command.">
                <input className="textfield mono" value={draft.url} maxLength={2000} placeholder="https://example.com/mcp" onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
              </Row>
            )}
            <Row title={draft.kind === "web" ? "Headers" : "Environment variables"} hint={draft.kind === "web" ? "Optional. One per line, as Name: value, such as Authorization: Bearer your-key." : "Optional. One per line, as NAME=value, such as API_KEY=your-key."}>
              <textarea className="textfield mono cpairs" value={draft.pairs} rows={3} spellCheck={false} onChange={(event) => setDraft({ ...draft, pairs: event.target.value })} />
            </Row>
            <Row title="Use in">
              <select className="textfield" value={draft.scope} onChange={(event) => setDraft({ ...draft, scope: event.target.value })}>
                <option value="all">Every project</option>
                {props.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Row>
            <div className="srow">
              <div>{result("draft")}</div>
              <div className="control">
                <button
                  className="btn"
                  disabled={tests.draft?.busy || !draft.name.trim() || !(draft.kind === "web" ? draft.url.trim() : draft.command.trim())}
                  onClick={() => {
                    try {
                      test("draft", toConnector(draft));
                    } catch (error) {
                      props.fail(error);
                    }
                  }}
                >
                  Test
                </button>
                <button className="btn" onClick={() => { setDraft(null); setTests((current) => ({ ...current, draft: undefined! })); }}>Cancel</button>
                <button className="btn primary" disabled={saving || !draft.name.trim() || !(draft.kind === "web" ? draft.url.trim() : draft.command.trim())} onClick={save}>
                  {saving ? "Saving…" : draft.id ? "Save" : "Add connector"}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </>
  );
}

/**
 * H12: what the user already set up in Claude Code and Codex on this computer. Their MCP servers become connectors, and
 * a recent conversation becomes a thread here that carries on the same conversation. Only their settings and
 * conversation files are read; sign-in files are never opened, and secret values are left for the user to fill in.
 */
/**
 * D12: projects on another computer. Arcex starts itself there over SSH or inside WSL and opens a window on it; the
 * agents, their sign-ins and the files stay on that computer.
 */
function Machines({ fail }: { fail(error: unknown): void }) {
  const desktop = window.arcex;
  const [targets, setTargets] = useState<RemoteTarget[] | null>(null);
  const [host, setHost] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [line, setLine] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!desktop?.remoteTargets) return;
    desktop.onRemoteStatus?.(setLine);
    desktop.remoteTargets().then(setTargets).catch(() => setTargets([]));
  }, []);
  if (desktop?.remote) {
    return (<><h2>Other computers</h2><p className="sdesc">This window is on {desktop.remote}. Open other computers from Arcex's main window.</p></>);
  }
  if (!desktop?.openRemote) {
    return (<><h2>Other computers</h2><p className="sdesc">Opening another computer needs the Arcex desktop app.</p></>);
  }
  const open = (target: { kind: "ssh" | "wsl"; name: string }) => {
    const key = `${target.kind}:${target.name}`;
    setBusy(key);
    setError(null);
    setLine("");
    desktop.openRemote!(target)
      .catch((reason: unknown) => setError(String(reason instanceof Error ? reason.message : reason).replace(/^Error invoking remote method '[\w-]+': (Error: )?/, "")))
      .finally(() => setBusy(null));
  };
  const status = (key: string) => busy === key ? <p className="mono">{line || "Connecting…"}</p> : null;
  const wsl = targets?.filter((target) => target.kind === "wsl") ?? [];
  const ssh = targets?.filter((target) => target.kind === "ssh") ?? [];
  return (
    <>
      <h2>Other computers</h2>
      <p className="sdesc">
        Work on projects that live on another computer, or inside WSL. Arcex starts itself there and opens a window for it. The agents run there with
        that computer's own sign-ins, and closing the window stops them.
      </p>
      {error && <p className="fperror" role="alert">{error}</p>}
      {(wsl.length > 0 || desktop.platform === "win32") && (
        <>
          <h2 className="sub2">WSL</h2>
          <div className="card">
            {targets && wsl.length === 0 && (
              <Row title="No Linux distributions" hint="Install one with: wsl --install Ubuntu. It needs Node 22.13 or newer, and the agents you want to use, installed inside it.">
                <span />
              </Row>
            )}
            {wsl.map((target) => (
              <div key={target.name} className="srow cconn">
                <div>
                  <b>{target.name}</b>
                  {status(`wsl:${target.name}`) ?? <p>Linux on this computer</p>}
                </div>
                <div className="control">
                  <button className="btn" disabled={busy !== null} onClick={() => open(target)}>{busy === `wsl:${target.name}` ? "Opening…" : "Open"}</button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      <h2 className="sub2">SSH</h2>
      <div className="card">
        {ssh.map((target) => (
          <div key={target.name} className="srow cconn">
            <div>
              <b>{target.name}</b>
              {status(`ssh:${target.name}`) ?? <p>From your SSH config</p>}
            </div>
            <div className="control">
              <button className="btn" disabled={busy !== null} onClick={() => open(target)}>{busy === `ssh:${target.name}` ? "Opening…" : "Open"}</button>
            </div>
          </div>
        ))}
        <div className="srow cconn" data-setting="Other computers">
          <div>
            <b>Another computer</b>
            {status(`ssh:${host.trim()}`) ?? (
              <p>
                A name from your SSH config, or user@address. Arcex signs in with your SSH key, the way ssh does without asking, and never asks for a
                password. The computer needs Node 22.13 or newer.
              </p>
            )}
          </div>
          <form
            className="control"
            onSubmit={(event) => {
              event.preventDefault();
              if (host.trim()) open({ kind: "ssh", name: host.trim() });
            }}
          >
            <input className="textfield mono" aria-label="Computer to open" placeholder="me@devbox" value={host} maxLength={200} spellCheck={false} onChange={(event) => setHost(event.target.value)} />
            <button className="btn" disabled={busy !== null || !host.trim()}>{busy === `ssh:${host.trim()}` ? "Opening…" : "Open"}</button>
          </form>
        </div>
      </div>
    </>
  );
}

function BringOver(props: { openThread(threadId: string): void; fail(error: unknown): void }) {
  const [scan, setScan] = useState<ImportScan | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const load = () =>
    call("import.scan", {})
      .then((result) => {
        setScan(result);
        setPicked(new Set(result.servers.filter((server) => !server.added).map((server) => server.name)));
      })
      .catch(props.fail);
  useEffect(() => {
    void load();
  }, []);
  if (!scan) return (<><h2>Bring over</h2><p className="muted">Looking for Claude Code and Codex on this computer…</p></>);
  const open = scan.servers.filter((server) => !server.added);
  const addServers = () => {
    setBusy("servers");
    call("import.servers", { names: [...picked] })
      .then(load)
      .catch(props.fail)
      .finally(() => setBusy(null));
  };
  const carryOn = (agent: string, id: string) => {
    setBusy(id);
    call("import.session", { agent, id })
      .then((thread) => props.openThread(thread.id))
      .catch(props.fail)
      .finally(() => setBusy(null));
  };
  return (
    <>
      <h2>Bring over</h2>
      <p className="sdesc">
        Pick up where you left off in Claude Code or Codex. Arcex reads their settings and conversations on this computer, never their sign-in.
      </p>
      <h2 className="sub2">Connectors</h2>
      <div className="card">
        {scan.servers.length === 0 && (
          <Row title="No MCP servers found" hint="Neither Claude Code nor Codex has any set up for all projects.">
            <span />
          </Row>
        )}
        {scan.servers.map((server) => (
          <div key={`${server.source}:${server.name}`} className="srow cconn">
            <div>
              <b>{server.name}</b>
              <p>
                From {server.source}
                {server.added ? " · already here" : server.secretsLeft.length ? ` · fill in ${server.secretsLeft.join(", ")} after adding; it stays off until then` : ""}
                {server.detail && <span className="mono" title={server.detail}>{server.detail}</span>}
              </p>
            </div>
            <div className="control">
              {!server.added && (
                <input
                  type="checkbox"
                  aria-label={`Bring over ${server.name}`}
                  checked={picked.has(server.name)}
                  onChange={(event) =>
                    setPicked((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(server.name);
                      else next.delete(server.name);
                      return next;
                    })
                  }
                />
              )}
            </div>
          </div>
        ))}
        {open.length > 0 && (
          <Row title="">
            <button className="btn primary" disabled={!picked.size || busy === "servers"} onClick={addServers}>
              {busy === "servers" ? "Adding…" : `Add ${plural(picked.size, "connector")}`}
            </button>
          </Row>
        )}
      </div>
      <h2 className="sub2">Recent conversations</h2>
      <div className="card">
        {scan.sessions.length === 0 && (
          <Row title="Nothing new to bring over" hint="Recent Claude Code and Codex conversations show here, unless they're already threads.">
            <span />
          </Row>
        )}
        {scan.sessions.map((session) => (
          <div key={session.id} className="srow">
            <div>
              <b>{session.title}</b>
              <p>
                {session.agent === "claude" ? "Claude Code" : "Codex"} · {ago(session.updatedAt) === "now" ? "just now" : `${ago(session.updatedAt)} ago`}
                <span className="mono" title={session.cwd}>{session.cwd}</span>
              </p>
            </div>
            <div className="control">
              <button className="link" disabled={busy !== null} onClick={() => carryOn(session.agent, session.id)}>
                {busy === session.id ? "Bringing over…" : "Carry on here"}
              </button>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

/**
 * Two connectors that come with Arcex, both open source and off until turned on: agents working in the user's own
 * browser (Microsoft's Playwright tools, through its extension) and in apps on this computer (open-computer-use, built
 * like Codex's Computer Use). Each agent gets them when a thread starts.
 */
function BuiltinTools({ settings, set, fail }: { settings: Prefs; set(change: Partial<Prefs>): void; fail(error: unknown): void }) {
  const [status, setStatus] = useState<BuiltinStatus | null>(null);
  const load = () => call("builtin.status", {}).then(setStatus).catch(() => {});
  useEffect(() => {
    void load();
    const again = () => void load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, []);
  const browser = settings.yourBrowser ?? { on: false, browser: null };
  const computer = settings.computerUse ?? { on: false, pointer: false };
  const browsers = status?.browsers ?? [];
  const chosen = browsers.find((entry) => entry.id === browser.browser) ?? browsers.find((entry) => entry.isDefault) ?? browsers[0];
  const pick = (id: BrowserKind, on = browser.on) => {
    set({ yourBrowser: { on, browser: id } });
    setTimeout(() => void load(), 400);
  };
  const connected = !!status?.extension.connected;
  // The extension looks for Arcex every half minute; while it isn't connected yet, check along with it.
  useEffect(() => {
    if (!browser.on || connected) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [browser.on, connected]);
  const [shown, setShown] = useState<string | null>(null);
  return (
    <>
      <h3>Built in</h3>
      <div className="card">
        <Row title="Your browser" hint={!chosen
          ? "Agents can work in Brave, Chrome or Edge. None of them is installed on this computer."
          : !browser.on
            ? `Agents can open pages, click, type and read them in ${chosen.name}. Works right away in an Arcex window; add the Arcex extension and they work in your own ${chosen.name}, signed in as you.`
            : connected
              ? `Agents work in your own ${chosen.name}, signed in as you, in tabs of their own in an "Arcex" group. Your tabs are never touched. Uses Microsoft's Playwright tools.`
              : `Agents work in an Arcex window of ${chosen.name}, with a profile of its own: sign in to sites there once and they stay signed in. Uses Microsoft's Playwright tools.`}>
          <Switch label="Let agents use your browser" on={browser.on && !!chosen} onChange={(on) => chosen && pick(chosen.id, on)} />
        </Row>
        {browser.on && chosen && (
          <>
            {browsers.length > 1 && (
              <Row title="Which browser" hint="Your default browser is picked first.">
                <Choice<BrowserKind> value={chosen.id} options={browsers.map((entry) => [entry.id, entry.isDefault ? `${entry.name} (default)` : entry.name])} onChange={(id) => pick(id)} />
              </Row>
            )}
            {connected ? (
              <Row title={`Arcex extension is connected in ${chosen.name}`} hint={`Stop it any time from the Arcex button in ${chosen.name}'s toolbar, or close the Arcex tab group.`}>
                <span className="qstate ok">Connected</span>
              </Row>
            ) : (
              <Row title={`Use your own ${chosen.name} (optional)`} hint={shown
                ? `In the ${chosen.name} page that opened: turn on Developer mode (top right), click "Load unpacked" and pick the Arcex folder that opened beside it. It connects by itself within half a minute. (Once Arcex is in the Chrome Web Store this becomes one click.)`
                : `Add the Arcex extension to ${chosen.name} so agents use your real browser and sign-ins instead of an Arcex window.`}>
                <button className="btn" onClick={() => void call("builtin.showExtension", { browser: chosen.id }).then(({ folder }) => setShown(folder)).catch(fail)}>{shown ? "Show again" : "Add the extension"}</button>
              </Row>
            )}
          </>
        )}
        <Row title="Computer use" hint={status && !status.computer.supported
          ? "Not available on this computer yet."
          : "Agents can use the apps on this computer: see a window, click, type and scroll, like Codex. It works through Windows' accessibility, so it doesn't move your mouse or take over your screen. Uses open-computer-use."}>
          <Switch label="Let agents use apps on this computer" on={computer.on} onChange={(on) => set({ computerUse: { ...computer, on } })} />
        </Row>
        {computer.on && (
          <Row title="Let it move the mouse when an app needs it" hint="Some apps only answer to a real click or key press. With this on, the agent may move your pointer and bring a window to the front while it works.">
            <Switch label="Let computer use move the mouse" on={computer.pointer} onChange={(pointer) => set({ computerUse: { ...computer, pointer } })} />
          </Row>
        )}
      </div>
      <p className="sdesc">Changes reach new threads. Agents work with full access, so they use these without asking each time.</p>
    </>
  );
}
