# Arcex

This repository holds two things: the Arcex ADE (desktop AI development environment, the main product since November 10, 2026) and the arcex.dev platform (Radar, Vault, MCP), which is kept and may feed the ADE later.

## ADE

- Architecture and phases are in docs/ade-plan.md. Electron shell (apps/desktop), local Node engine (apps/engine), client talks to the engine only through the WebSocket contract. Windows first.
- Agents connect through the Agent Client Protocol. Each provider runs as its vendor's own CLI with the user's own sign-in. Never read, store or proxy provider credentials.
- The audience is vibe coders. Terminal, git and CLIs stay hidden by default and are opt-in views.
- The UI follows the 2026-12-03 redesign (docs/ade-redesign.md): a titlebar with project switcher and nav chips, a slim sidebar of projects and threads, the conversation on one raised sheet with Chat/Changes/Files tabs, and a details rail on the right with the thread's status, usage and execution timeline. Dark is the default theme and light mode is kept equal. Monochrome neutrals with hairline ring shadows, one restrained blue for live state, green for passed, red for removed. Curved silver light art behind start and empty screens only. Everything should sit with the black pinwheel logo; no neon glows.
- This is a new build. Read T3 Code's source for how things work underneath, but do not fork it or copy its UI.
- Never start the user's own Arcex (desktop app or engine on their real data folder) from an agent's shell. Agent apps such as the Claude desktop app are Windows packages, and anything they start writes AppData into their sandbox, which split the user's database on 2026-12-03. Arcex now refuses or relaunches itself outside (apps/desktop/src/sandbox.cjs, apps/engine/src/dataGuard.ts); keep those guards. Test against an isolated ARCEX_DATA_DIR, and if the real app must be restarted, start it through `Invoke-CimMethod Win32_Process Create`. Daily checked copies of the database are kept in the data folder's backups/.
- Keep the ADE folders self-contained: no imports from the platform's src/. They will move to a public repository before release.

## Platform (src/, apps/web, packages/mcp)

- Use D1 for relational records and the existing Supabase Free project for private evidence files. R2 stays disabled because the user requires zero overage charges. Never upgrade a plan or activate a metered fallback. Evidence storage is capped at 900 MB inside Supabase Free's 1 GB (Finlay approved on November 6, 2026 for full desktop and mobile screenshots of 1,000 products).
- Finlay paused ChatGPT Work research on November 5, 2026 and requested Cursor Automations/Grok Bot onboarding for roughly the next month. Do not launch more Terra/Luna Work research or resume their schedules. Prepare the replacement using included plan usage only, with paid overages/top-ups off. Finish upfront research and owner review before enabling daily 09:00 America/Halifax runs. Both old schedules stay paused. On November 6, 2026 Finlay approved turning on production COLLECTION_ENABLED and the free hourly HTTP workflow: code-only homepage checks and brand icons run daily for pending and accepted products (not excluded ones); browser/model monitoring stays accepted-only. No automatic date-based reversion.
- Finlay then increased the upfront target to 1,000 strong source-backed Radar products and requested frequent bootstrap batches, not one daily research run. Use code/HTTP and supplied-text batches for breadth, browser jobs for selected flows/ambiguity. Activate the bounded bootstrap cadence only after real Cursor pilots and included-only usage are verified; daily09:00 is the later maintenance phase. Counts of raw leads or full teardowns are separate.
- Keep source observations, inference, and editorial claims separate. Ad observations do not prove revenue or continuous ad activity.
- Follow docs/product-direction.md for strategic context and later user decisions. Products serve the AI-native builder audience; they need not be vibe-coded. Unknown scale is allowed but must never be presented as verified small.
- Work runs bootstrap through research_context, use bounded read_product_research/read_capture retrieval, and persist save_research_checkpoint. The versioned src/research-playbook.ts and database are authoritative; chat memory is not the run ledger.
- New imports are drafts. On November 6, 2026 Finlay chose automatic publication: an independent reviewer run publishes through record_review_decision, whose server gates (positive source-backed assessment, recent first-party evidence, live homepage check, no same-name duplicate, screenshots checked for personal data) must all pass. Never publish raw captures without that review; the owner can unpublish any time.
- Any one-off browser/computer-use work in this chat must still be delegated to GPT-6.1 Terra at medium reasoning. Production cloud research uses the separately selected Cursor/Grok worker. HTTP and runtime tests need no browser.
- Never commit secrets, browser profiles, auth state, private DOM captures, or personally identifying screenshots.
- Preserve ownership, publication and Pro access checks across API and MCP. Use parameterized SQL and bounded input.
- Validate with pnpm check and pnpm smoke against an isolated local database. Do not test billing against live accounts.
- Keep checks and tests lean and proportional to actual risk. Do not add tests that merely restate implementation, duplicate existing coverage, or inflate counts. Preserve vital access, credential, publication, billing and cost protections. Once checks pass, repeat only for a relevant change or unresolved issue.
- Do not create a separate platform repository.
