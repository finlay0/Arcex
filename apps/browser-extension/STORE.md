# Arcex extension: Chrome Web Store listing

Ready to submit. Until it's listed, load this folder unpacked (Arcex's Settings › Connectors › Your browser walks through it).

## Before uploading

1. Zip this folder's contents without this file and without the `"key"` line in manifest.json (the store refuses uploaded keys and assigns its own ID).
2. After the store gives the listing its ID, add that ID to `EXTENSION_IDS` in apps/engine/src/browserRelay.ts, so Arcex accepts the store copy as well as the unpacked one.
3. Screenshots (1280×800): the popup showing "Connected", and a browser window with the blue "Arcex" tab group while an agent works.

## Listing

- **Name:** Arcex
- **Category:** Developer Tools
- **Short description (132 max):** Let the AI agents in your Arcex app work in this browser, in tabs of their own, signed in as you.
- **Description:**

  Arcex is a desktop app where AI coding agents build and test your apps. This extension lets those agents use your browser the way you would: open pages, click, type, fill forms, read what's on screen and check their own work, with the sign-ins you already have.

  - Agents only work in tabs they open themselves, gathered in a blue "Arcex" tab group. Your own tabs are never read or touched.
  - Stop it any time from the Arcex button in the toolbar, or by closing the Arcex tab group.
  - It talks only to the Arcex app on this computer (127.0.0.1). Nothing is sent to Arcex's servers or anyone else.
  - Needs the Arcex desktop app. Without it, the extension does nothing.

## Permission justifications

- **debugger:** to control the tabs Arcex opens (navigate, click, type, read the page, take screenshots) using the browser's built-in automation commands. It is attached only to tabs the extension itself created for Arcex.
- **tabs:** to open and close Arcex's own tabs and notice when one is closed.
- **tabGroups:** to keep Arcex's tabs together in a labelled "Arcex" group so they are easy to see and close.
- **alarms:** to check every half minute whether the Arcex app is running, so it connects without the user doing anything.
- **storage:** to remember, for the current browser session, which tabs belong to Arcex and whether the user pressed Stop.

**Single purpose:** lets the Arcex desktop app's agents operate browser tabs that the extension opens for them.

## Privacy (data use disclosure)

- Collects no personal data and sends nothing off the user's computer. The only connection is to the Arcex app on the same computer, over 127.0.0.1.
- Page content of Arcex's own tabs is passed to that local app, at the request of the agent the user is running, to carry out the user's task.
- No analytics, no remote code, no sale or transfer of data.

Privacy policy URL: publish this section at https://arcex.dev/privacy/extension before submitting.
