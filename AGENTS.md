# Project work

Use Luna subagents for well-scoped tasks they can complete reliably. Keep planning, difficult reasoning, and final integration with the primary agent. Preserve unrelated changes.

Inspect the actual Git root and initial status before editing. Reuse this repository, preserve history/remotes/visibility, and never create a nested repository. After a coherent feature or fix, run appropriate checks, review the diff, commit only task changes, and push the intended branch to its existing upstream. Never force-push or commit credentials, local data, caches, or generated output. Report any validation or push limitation.

## FocusLock Void and standalone Void

`windows/void/` contains the shared Windows launcher source, mirrored from the standalone `Invictine/Void` repository. FocusLock packages that source as `FocusLock.Void.exe`; standalone Void builds the same project as `Void.exe`.

**Every feature or fix added to FocusLock Void's shared launcher must also be backported to standalone Void in the same task, before reporting completion.** Do not leave two implementations drifting. Improvements applicable to standalone use must be reachable in standalone use; an unused copy of a class is not a feature backport. FocusLock-specific task, policy, account, and credit integration remains in the desktop host. If a change genuinely only concerns that host, document why it has no standalone equivalent.

1. Locate the standalone Void checkout and inspect its Git status. Do not overwrite unrelated work.
2. Update shared source and both relevant user flows. Reconcile concurrent changes manually before copying.
3. Use `node scripts/sync-void.mjs --void-root <standalone-checkout> --direction to-standalone --write` to backport reviewed source, or `--direction from-standalone --write` to import reviewed standalone improvements. The tool does not delete files; reconcile intentional removals manually.
4. Run the command without `--write` to require byte-for-byte parity of shared source, tests, packaging, and documentation.
5. Build/test both the standalone launcher and FocusLock's bundled launcher, plus desktop tests affected by the integration. Validate startup, approved-tool launching, timer/progress, task completion, and disconnect/recovery for native behavior changes.
6. Commit and push the completed task in both repositories. Report both commits and any blocked backport or native validation. Never claim completion while silently skipping the standalone backport.

The launcher is a presentation/tool-launch layer. FocusLock owns Frog state and blocking, including permanent blocks and browser boundaries. Never introduce a competing Void foreground guard in integrated mode, double-count work, auto-complete a task when a timer expires, or clear Frog policy on emergency exit. Standalone behavior, settings, and user history must remain available.

## UI development, E2E testing, and agent workflow

Never claim a UI or E2E change works from code reading alone. Run the matching verification command and inspect real output (`verification-before-completion`, `systematic-debugging`).

### Token-lean UI & browser QA CLIs (prefer over always-on browser MCPs)

1. **`agent-browser`** (default fast UI loop — snapshots, `@eN` refs, embedded axe-core a11y, React tree, Web Vitals, console/errors):
   - Always isolate per task: `agent-browser --session <task> --enable react-devtools open <url>`
   - Inspect & interact: `snapshot -i` → `click @e1` / `fill @e2 "..."` → `a11y --tags wcag2a,wcag2aa` → `vitals` → `react tree` → `errors` → `close`.
   - Use `screenshot --annotate <path>` only when checking visual layout/contrast or when asked.
2. **`playwright-cli`** (cross-browser, traces, Playwright tests over HTTP; `file:` URLs are blocked):
   - `playwright-cli -s=<task> open <http-url>` → `snapshot` / `tracing-start` / `tracing-stop` → `close`. Keep `.playwright-cli/` untracked.
3. **`chrome-devtools` CLI** (deep console, network requests, LCP/performance traces, memory heap snapshots):
   - `chrome-devtools new_page <url>` / `list_console_messages` / `list_network_requests` / `stop`.

### FocusLock surface verification matrix

- **Desktop React UI (deterministic multi-width/dialog/error walkthrough):** `node scripts/verify-desktop-ui.mjs`
- **Desktop live Vite QA:** start `desktop` dev server detached (never hang foreground PowerShell stdio), then drive `http://localhost:1420/` with `agent-browser --enable react-devtools`.
- **Compiled Tauri v2 desktop E2E (Windows WebView2 CDP):** launch debug/QA `.exe` with `$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"`, then attach `agent-browser --cdp 9222 snapshot -i` or Playwright `chromium.connectOverCDP("http://127.0.0.1:9222")`. Never hardcode `--remote-debugging-port` in `desktop/src-tauri/tauri.conf.json`.
- **Chrome extension E2E (unpacked MV3 Chromium):** `npm --prefix extension run test:browser` and `npm --prefix extension run test:ui`
- **Core tests / typecheck / theme parity:** `npm test`, `npm run typecheck`, `npm run theme:check`
- **Android (`app/`):** `.\gradlew.bat testDebugUnitTest` (plus `adb` / `phone-mcp` when a device/emulator is attached)

### Global skills (`~/.agents/skills/`)

Load relevant installed skills before acting: `agent-browser`, `playwright-cli`, `chrome-devtools-cli`, `a11y-debugging`, `vercel-react-best-practices`, `vercel-composition-patterns`, `web-design-guidelines`, `frontend-design`, `webapp-testing`, `systematic-debugging`, `verification-before-completion`, `test-driven-development`, `writing-plans`, `dispatching-parallel-agents`, `requesting-code-review`, `using-git-worktrees`.
