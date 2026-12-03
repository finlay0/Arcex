# ADE redesign: plan

## Status (2026-12-03)

All six phases were built in one pass. Finlay's decisions were these:

- Dark is the default, and light mode is equal to it.
- Blue is fine as long as it fits the logo and the look.
- We iterate from here.

What shipped, and where it differs from the plan below:

- **Frame:**
  - a 52px titlebar with the project switcher (`Titlebar.tsx`);
  - places: Threads, Schedules, Tools, Usage;
  - an activity indicator, Find (Ctrl K) and Settings;
  - a slim sidebar (New thread, projects, profile);
  - the conversation on a raised sheet;
  - the details rail beside it.
- **Sheet tabs** are Chat · Changes N · Files.
  - Changes also holds saved versions.
  - Files opens files in place on the sheet.
  - The Browser and the opt-in Terminal stay as rail tabs, so an agent's browsing still shows beside the chat.
- **Steps:** each group has a check node, a summary, an "N steps ▾" tag and its duration. The running group is a faintly blue card with a spinning ring. The agent's mark sits beside its first reply in a turn. While a turn runs, the composer says "Steer this thread…" (for agents that take messages mid-turn).
- **Rail (`Rail.tsx`):**
  - the thread name with previous/next;
  - a status pill (state, elapsed time, Stop);
  - meter rows for the agent and model, the context window and the plan limit (from what the agent itself reports; no extra calls);
  - Outputs: changed files, commands run, the preview;
  - an execution timeline of the latest turn.
- **Timeline:**
  - lanes for Model, Tools and Files;
  - one segment per stretch of work;
  - a live "now" line;
  - scrubbing on hover with a time readout and the nearest event named;
  - a popover with files (+/− counts and bars), Fork from here, Open changes or Show in chat, pin, close and paging;
  - hovering a file marks its writes on the timeline;
  - clicking a step group in the chat selects its stretch.
  - The engine now stamps `at` and `end` on timeline items. Older turns show a note instead of a timeline.
- **Left out:** the Autonomy slider. Agents always run with full access, and effort already sits in the composer.
- **Colours** come from one token set (`ui.css`) in both themes: under, sheet, raised, three inks, ring shadows, one blue for live state, green and red for pass and fail. The desktop title bar overlay now matches.

Reference: the "Fernhill · Onboarding Agent · Run 1467" mock (gestalt.stream, studied 2026-12-03). It sets the general look and feel. We follow it closely but not one-to-one, using Arcex's own logo, agents and features.

## What the reference is

### Look

- The app is a light grey "under" surface (#ecedf0) with very faint radial tints. On it sit one white **sheet** (the conversation) and a translucent **rail** (the run's details).
- There are no borders. Edges are hairline rings drawn as shadows:
  - controls use a 1px ring plus a 1px drop;
  - the sheet uses a ring plus a soft drop;
  - popovers use a ring plus a large drop.
- Radii are 15 for the sheet and popovers, 11 for rows and cards, and 7 for controls.
- Type is 13/20 for the interface and 15 for message text. Weights are 500 and 550, never bold. Times and counts use tabular figures.
- Ink comes in three greys: #1b1c20, #6b6d76 and #92949c.
- Colour is reserved for state:
  - blue means live (the spinner, the playhead, the composer focus ring);
  - green means passed or added;
  - red means removed;
  - graphite means selected.
- Primary buttons are a dark graphite gradient, like the Send button.
- Motion is short (110–300 ms) on one ease curve, `cubic-bezier(.3,.7,.2,1)`, and turns off under reduced motion.

### Layout

- **Titlebar (52px):**
  - a workspace switcher (gradient tile and name);
  - nav chips (Agents, Runs, Tools, Memory), where the active chip is a white raised control;
  - on the right, a "fleet" dot indicator ("12 active") and Find (Ctrl K).
- **Stage:** the sheet takes the flexible width and the rail is fixed at 348px. There is no left sidebar; the breadcrumb and switcher do that job.
- **Sheet head:**
  - a breadcrumb (group / agent ▾);
  - a centred segmented control (Chat · Tasks 3 · Artifacts 2 · Traces);
  - Share and More.
- **Thread** (a 680px column, 720 above 1700px wide):
  - the user's message is a right-aligned grey bubble;
  - the agent's message has a small tile avatar and plain text;
  - under it comes the **step list**.
- **Step list:**
  - 38px rows, each with a check node, connector lines between nodes, the name, a grey note, an optional tag ("3 files ▾", a green dot with "14 of 14 passed"), and the duration on the right;
  - a selection highlight slides between rows;
  - the live step is a faintly blue-tinted card with a spinner ring and its own sub-checklist.
- **Composer:**
  - a fade above it, then a white rounded box with "Steer this run…" as the placeholder;
  - a bar with + (attach), a tools chip ("6 tools ▾"), a memory chip and a dark Send.
- **Rail:**
  - "Run 1467" with previous and next arrows;
  - a status pill ("Running 0:36") with pause;
  - rows for Model ▾, an Autonomy slider (a fill bar with detents and a handle) and a Budget meter ($0.31 of $0.75, drawn as a fill);
  - "Outputs 2" cards (Test report, Run log);
  - at the bottom, the **execution timeline**.

### Behaviour

Only one part of the reference is really interactive. Its tabs and nav chips are static.

- **Timeline:**
  - three lanes (Model, Tools, Files) over a time axis;
  - dots for events, bars for long tool runs, squares for file writes;
  - track segments for each step;
  - a blue "now" playhead that pulses.
- **Step rows and timeline segments are linked.** Clicking either selects that step:
  - the band highlights that span of the timeline;
  - that step's events darken;
  - the row highlight slides to it;
  - a **step popover** opens above the timeline.
- **The popover:**
  - the step name and its time span;
  - the step's contents: plan items, files with +/− counts and green/red bars, test groups with pass counts, or live checks;
  - two actions: "Fork from here" and a primary that depends on the step (Edit plan / Open diff / Open report / Open trace);
  - pin ("Keep in place"), close, and "Step 2 of 4" paging.
- **Scrubbing:**
  - hovering the timeline shows a probe line and a time readout (0:10.0);
  - the popover switches to the step under the cursor, and the nearest event is highlighted and named in the footer ("Draft edits · 11.6k tokens");
  - leaving restores the kept step after 150 ms unless the popover is pinned.
- **File provenance:** hovering a file in the popover marks every write to it on the timeline ("2 writes · 0:09.7 – 0:12.0").
- **Arrival:** when a trace loads, events ink in left to right.
- **Autonomy** is a draggable slider with detents.

## Arcex today

- The interface is dark monochrome, with Geist and Geist Mono and a light theme already built (`ui.css` tokens).
- The layout is a left sidebar (projects and threads), the conversation, and a right Panel with Details, Browser and Terminal tabs.
- Tool calls arrive as `step` items:
  - each has a label, detail, status, files, tool kind, +/− counts, patch and output;
  - `WorkGroup`, `PlanList`, `SubagentSteps` and `TurnChanges` render them.
- Steps **have no start or end times**. The timeline needs them.
- These pieces already exist and map straight onto the reference:
  - `ModelPicker` → Model;
  - `PlanUsage` → Budget;
  - `forkThread(threadId, itemId)` → Fork from here;
  - `TurnChanges` and `DiffLines` → Open diff;
  - `Palette` → Find;
  - `Toolbox` and connectors → tools chip;
  - `AgentMemory` and `MemoryNote` → Memory;
  - `Schedules` → Runs;
  - `GoalBar` → the status pill;
  - `Previews` and `Versions` → Outputs;
  - "Under the hood" → Traces.

## Mapping

| Reference | Arcex |
|---|---|
| Workspace switcher (gradient tile) | Arcex mark + project switcher |
| Nav: Agents · Runs · Tools · Memory | Threads · Schedules · Tools (connectors, skills, hooks) · Memory |
| Fleet dots, "12 active" | Threads working now / needing you, from all projects; click for the list |
| Find ⌘K | The existing palette (Ctrl K) |
| Breadcrumb group / agent ▾ | Project / thread title, with the agent (Claude, Codex, Gemini) ▾ |
| Chat · Tasks · Artifacts · Traces | Chat · Changes N · Previews N · Under the hood (opt-in, as today) |
| Share, More | Publish (GitHub/PR), thread menu |
| Step list with nodes, notes, durations, tags | Restyled `WorkGroup`: plain-language label, grey note, "3 files ▾", test pass dot, duration |
| Live step card with sub-checklist | The running step plus the agent's live plan (`PlanList`) |
| Composer "Steer this run…" | Same: "Steer this thread…" while working, "Ask for anything…" when idle; + attach, tools chip, memory chip, model, Send |
| Run 1467 ‹ › | Thread title with previous/next thread (Alt ↑/↓) |
| Running 0:36 ⏸ | Working 0:36 with stop; goals show Turn 3 of 10 with pause |
| Model row | `ModelPicker` (model and effort) |
| Autonomy slider | **Needs a decision.** Agents always run with full access, so this can't be permissions. Options: reasoning effort, or how many turns a goal may take |
| Budget meter | Plan usage: the 5-hour window (e.g. 42%), shown as a fill, from the vendor's own report. No dollar figures |
| Outputs | Previews (dev server), test reports, saved versions |
| Execution timeline + popover | New: Model / Tools / Files lanes built from step times; popover with files, diff bars, Fork from here, Open diff |
| Browser and Terminal panel tabs | Kept as rail views you can switch to. The Terminal stays opt-in |

## Decisions for Finlay

1. **Theme.** The reference is light with a blue live colour. AGENTS.md and the brand say dark monochrome by default, with no blue.
   - Recommendation: build the reference's structure, shadows, density and motion as a **light theme that is the new default**, with a matching dark variant.
   - That means changing AGENTS.md and the brand memory.
2. **Accent.** Should live state be blue, as in the reference, or graphite plus Arcex green (no blue)?
   - Recommendation: keep to the brand. Live is green: a green spinner, a green playhead with a soft pulse, a graphite focus ring. Selection stays graphite.
3. **Left sidebar.** The reference has none. AGENTS.md asks for a sidebar of projects and threads.
   - Recommendation: keep a slim, collapsible sidebar on the grey under surface (Ctrl B). It matches the rail and leaves the white sheet as the only card.
   - Alternative: drop it and rely on the switcher, breadcrumb and previous/next only.
4. **Font.** The reference uses Inter; Arcex uses Geist.
   - Recommendation: keep Geist at the reference's sizes (13/20 interface, 15 messages).
5. **The Autonomy slider:** effort, goal turns, or leave it out (see the table).

## Build phases

Each phase ships on its own, is checked in the browser pane against the reference (screenshots side by side), and is committed.

1. **Tokens and frame.**
   - New tokens: under, sheet, rail rows, three ink greys, radii 15/11/7, ring shadows, one ease.
   - The 52px titlebar with switcher, nav chips, activity dots and Find.
   - The stage grid (sidebar? / sheet / 348px rail).
   - The Electron title bar overlay matched to the new chrome.
2. **Sheet and thread.**
   - Sheet head: breadcrumb, segmented control, Publish, More.
   - Message styles: the user bubble and the agent tile avatar.
   - The step list: nodes, connectors, notes, tags, durations, the sliding selection and the live step card.
   - The composer and its chips.
3. **Rail.**
   - The status pill, Model row, usage meter, the slider (if kept) and Outputs.
   - Browser and Terminal as rail views.
4. **Timeline.**
   - Engine: stamp `startedAt` and `endedAt` on step items, and the time of think/say items. This is a contract change.
   - Client: lanes, segments, the playhead, scrubbing with a readout, the step popover (pin, paging, file provenance, Fork from here, Open diff) and the arrival animation.
5. **Everything else in the new style:**
   - start and empty screens, keeping the silver light art there only;
   - Settings, palette, menus, dialogs, ask/question cards, the diff view and new-project.
6. **Polish:**
   - the dark variant;
   - reduced motion, keyboard paths and contrast checks;
   - narrow-window behaviour (the rail folds away below about 1100px, as the reference hides breadcrumb text below 1380px);
   - parity ledger updates.

## Not changing

- How agents connect and run, credentials, and the engine contract (apart from the step times).
- Developer surfaces stay hidden by default.
- No blue glow, and the light art stays only on start and empty screens, unless Finlay changes those rules in decisions 1 and 2.
