# FocusLock for Chrome

Manifest V3 extension for website boundaries, local usage tracking, and account sync with Android and Windows.

## Build and load

1. Set public `CLERK_PUBLISHABLE_KEY` and `CONVEX_URL` in `extension/.env`, or use the corresponding `VITE_` settings from `desktop/.env`. Never put a secret key in browser configuration.
2. Run `npm ci` and `npm run build` in `extension/`.
3. In `chrome://extensions`, enable Developer mode and load the complete `build/extension-unpacked/` folder from the repository root. If FocusLock is already loaded from that exact folder, use **Reload** after each build. If replacing a different development install, export any device-local lists and usage first; Chrome may remove extension-local data when an extension is uninstalled.
4. Open the extension popup and choose **Account & sync** to sign in with the same account used on Android. Hosted sign-in uses HTTPS; the background tracker must confirm the session before the UI reports success.

The popup is the extension's working surface: it shows today's usage, the active site's time, quick block/allow actions, and account sync status. **Account & sync** opens a persistent tab for sign-in, connected-device status, manual sync, and sign-out. Detailed boundary editing and focus controls live in the FocusLock desktop and Android apps.

`extension/dist/` contains compiled scripts only. It is **not** a loadable extension. The build produces a complete loadable folder containing only runtime assets, excluding environment files, private keys, tests, and dependencies.

The stable development ID is `fkkpmoiageeieaoplphafmhjkkdadcnf`. Clerk must allow this extension origin and support the configured Sync Host. Optional `CLERK_SIGN_IN_URL` and `CLERK_SYNC_HOST` overrides must use HTTPS. See the root `SYNC_SETUP.md` for account setup.

## Behavior

- New installs start without website blocks. Signing out stops account website rules and channel filters and rechecks open tabs. Local blocks and active commitments still apply. Going offline while signed in keeps the last synced rules active.
- Account-shared selected websites use earned Focus time: a positive balance permits access, and Chrome records the spend. Local Chrome lists follow their own enable state, schedules, exceptions, and daily limits; earned time never bypasses them.
- Shared target groups combine app and website members under one daily limit. Chrome enforces the synced limit when a member website is opened; manage group membership and limits in the FocusLock desktop or Android app. Usage from other devices arrives in sync snapshots, so near-simultaneous cross-device use can exceed a cap before both clients observe it.
- Chrome enforces synced website schedules and per-target website limits as well as its local per-list schedules and limits. Native app blocking remains the job of Android and Windows.
- The global daily leisure cap is currently enforced by Chrome for selected account-shared websites using synced scroll totals plus locally observed spend. Android does not currently enforce that global preference.
- A positive daily allowance permits a matching site until its local tracked budget is exhausted. A zero allowance blocks matching sites whenever the list is active.
- Overnight schedules belong to the day on which they start.
- Frozen lists and policy blocks such as schedules, daily limits, Frog, Permanent, and Nuclear reject snoozes. A real zero-credit block can be snoozed during Strict Mode. Snoozes are capped at five minutes by the worker, regardless of the requested duration.
- Strict commitments, weekly activation, and trusted-person approvals remain enforced by the Chrome worker when received from the account. Configure them in FocusLock desktop or Android; the extension does not expose those editors.
- Existing browser Frog tasks remain usable from the popup: choose or mark the task done and start or finish a focus session. The lock releases only after both focus time and task completion. Frog state remains separate from Android's local task/TickTick state.
- Focus timers persist in the background worker. Closing the popup does not lose a running session. Signed-in sessions of at least five minutes queue an idempotent account-bound credit event; anonymous sessions can advance the local Frog without shared credit.
- Chrome continues enforcing synced website schedules, target caps, and group limits received from the account. Manage these settings in FocusLock desktop or Android; existing rules stay active locally while offline.
- Active Strict Mode commitments survive sign-out/account changes. Another account cannot shorten the commitment. During a commitment, users can add blocked websites and permanent blocks; existing boundaries cannot be removed or weakened. Strict Mode does not carry one account's boundary list into another account or create site blocks itself.
- Permalock is a device-local, append-only permanent block list. Its verdict wins over snoozes, exceptions, schedules, daily allowances, and both Nuclear modes; no dashboard control, import, or reset can remove an entry, and the blocked page offers no snooze or dashboard escape. It is never uploaded or restored by account sync.
- Shared Nuke is separate from local timed Nuclear mode. Shared Nuke remains active until the originating account completes its reset; the configured HTTPS sign-in origins remain reachable for account recovery.
- Browser history and fragment navigation trigger enforcement. Maintenance rechecks open active tabs as schedules, limits, and temporary passes change.
- Only the focused active tab contributes usage; idle time pauses accumulation. A session-storage cursor survives background worker restarts. Usage is kept by local date for up to 60 days and saved on the one-minute maintenance interval and navigation/focus transitions.
- Chrome subscribes to the authenticated Convex enforcement query over a WebSocket. Strict Mode edit-lock state, shared websites, schedules, groups, credit balance, and relevant daily usage changes apply directly when Convex pushes them; Strict Mode state does not change website access verdicts. No minute policy polling is required. Chrome 116+ supports WebSocket activity in extension workers. The subscription refreshes tokens, reconnects automatically, and is recreated when a worker wakes. Ordinary usage upload and device heartbeat remain on a four-hour cadence; **Sync now** forces an immediate upload. Offline clients enforce their latest saved snapshot. Cross-device caps remain best-effort because other devices must upload their usage before it can be shared.

## YouTube channel blocking (BlockTube-style)

The popup's **YouTube channels** section (shown on youtube.com tabs, and whenever rules exist) filters videos by channel without blocking youtube.com itself. Rules are stored locally in `youtubeChannels` and also ride the per-account snapshot used when switching accounts in this browser; there is no Convex/Android/Desktop sync for them yet.

- Add a channel by opening a watch or channel page and choosing **Block this channel**, or by pasting an `@handle`, a channel URL (`/@handle`, `/channel/UC…`, `/c/…`, `/user/…`), or a bare `UC…` channel ID. Rules match by channel ID first, then handle, then slug, then display name.
- **Scroll-only** hides the channel only on passive surfaces: home/subscription/trending feeds, Shorts feed and shelves, and watch-page Up Next/related/endscreen. Search results, direct channel-page visits, and the video you intentionally opened stay visible.
- **Hard** hides the channel everywhere it appears — feeds, search, channel pages, related videos, and Shorts — and blocks playback when you open one of its videos directly.
- The filter works whether or not youtube.com is blocked by your lists. When restricted browsing is active it layers on top (hard rules also hide search results there) without changing restricted-mode behavior.
- Rules can be disabled, re-scoped, or removed from the same popup section.

Limitations: browser-only (the YouTube app and embeds are unaffected); matching depends on channel links/names YouTube renders in the page, so a handle-only rule cannot recognize a card that only exposes a channel ID (and vice versa); display-name-only matches are a fragile fallback. Editing these rules from the desktop/Android apps is not available yet.

## Safeguards

Content scripts may ask only for a verdict on their own document. Account operations and state-changing messages require a page from this extension. Local storage access is restricted to trusted extension contexts. Imported malformed collections are normalized before enforcement.

Convex calls have a seven-second deadline. Pending writes remain durable when requests fail or the server rejects a stale update. Returned account data is checked against the current Clerk identity before being displayed. Local controls remain available when popup authentication is unavailable.

Chrome still lets a user disable or uninstall an extension. Native app blocking, Android location/home-only rules, phone TickTick ingestion, and OS-level permissions do not transfer to Chrome. Browser Frog state and weekly activation are device-local. Group limits cover shared app and website usage, but cross-device totals depend on synced snapshots and cannot guarantee exact concurrent cutoff. See [EXTENSION_MOBILE_PARITY.md](EXTENSION_MOBILE_PARITY.md) for the current feature boundary and acceptance status, and `HARDENING.md` for security and test notes.

## Verification

From `extension/`:

- `npm test` — account sync, auth, enforcement, matching, and UI guard regressions.
- `npm run check` — syntax-check every runtime JavaScript entry.
- `npm run test:ui` — isolated popup and persistent account/sync UI fixtures.
- `npm run test:browser` — build and load the real extension into disposable Chromium; test navigation blocking and offline cached enforcement.

Browser checks require Playwright's Chromium (`npx playwright-core install chromium`). They do not sign into a personal account or modify the user's installed extension.

For live acceptance, reload the final build, sign into the same account on Chrome and Android, change a disposable website boundary, and verify propagation and blocking in both directions. Then test an offline edit/reconnect and account switching. Passing fixture tests is not evidence that this signed-in round trip succeeded.
