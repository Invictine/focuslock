# Browser extension protection on Windows

The extension owns website boundaries, website limits, schedules, and Frog
website enforcement. The desktop records browser usage and checks that the
extension is available; it does not cover websites with a second blocker.
Explicit application boundaries, including a browser executable selected as an
app, still use the native app blocker.

The companion check is optional and defaults to off, including on upgrades.
It runs only while signed in, enabled in Settings, and website boundaries,
limits, or schedules require protection. Desktop Eat the Frog is temporarily
disabled and does not activate the check. Strict Mode freezes boundary edits;
it does not force this checker on. Signing out pauses it without a cloud
heartbeat, and turning it off clears the repair notice.

## Setup

1. Build/reload the extension from `build/extension-unpacked` and open the
   updated desktop app. It registers the current user's
   `com.focuslock.browser` native messaging host on startup.
2. Install or enable FocusLock in each browser profile you use.
3. Give it access to all websites. **Allow in incognito** is optional for
   normal windows; enable it if you want the extension in incognito windows.
4. Sign in and enable Settings → Windows tracking → Browser extension
   protection. The switch shows the current browser connection state.

Chrome, Edge, Brave, Vivaldi, Opera/Opera GX, and Arc use the Chromium bridge.
Firefox has no FocusLock extension yet, so its warning asks you to use a
supported browser. Browser brands other than Chromium still need individual
native acceptance testing.

## Countdown and recovery

- Heartbeats arrive every two seconds. The native host derives the browser PID
  from its process ancestry and matches active-tab titles and window bounds
  to native Windows handles. A healthy profile cannot authorize a different
  unprotected window or process.
- Leases expire after ten seconds. Missing permissions, disabled or removed
  extensions, guest profiles, or crashed native hosts produce a missing lease.
- When an unprotected browser window is observed, a compact notice gives you
  60 seconds to install or enable the extension. The notice appears when that
  window has focus and hides while its profile menu or another window has focus.
  Extension settings and browser settings remain available.
- The countdown continues when another app takes focus. Switching windows,
  profiles, or processes does not reset an existing window's countdown. A
  newly opened window gets its own full 60 seconds. Closing the notice does
  not cancel the countdown.
- A valid extension connection hides the notice and pauses that window's
  countdown. After 60 seconds of healthy checks, a later outage gets a fresh
  minute. A brief reconnect resumes with the remaining time. Turning the checker
  off suspends warnings and close requests while retaining unresolved deadlines.
  Restoring one profile leaves other profiles' countdowns in place.
- At the deadline, FocusLock asks the affected browser window to close using
  Windows' normal close message, after checking its handle, PID, and executable.
  It does not terminate unrelated browser profiles or processes. A browser may
  show its own unsaved-work confirmation; another close attempt gets a new
  60-second repair period rather than leaving the countdown at zero.
- A previously healthy window that loses its extension or all-websites
  permission is detected within ~250ms, blocks browsing immediately outside
  extension settings, shows the repair notice with no 4-second debounce, and
  gives 15 seconds to reconnect before closing that window (with at most one
  settings-click reset per incident).
- **Open extension settings** opens the browser's management page directly to
  FocusLock's card (`?id=<extension-id>`) in a dedicated window, even after the
  previous window has closed. It selects the last-used regular profile (or the
  last active regular profile when Guest was used) to avoid the profile picker.
  Chromium discards internal settings URLs passed on its command line, so the
  launcher navigates its newly created blank window through the address bar.
  It checks window identity and keyboard focus before entering the URL and
  reports an error if the new window cannot be identified or focused.
  Guest profiles cannot install extensions. If the selected regular profile
  differs from the affected profile, switch to the affected profile before
  enabling the extension. Give it the required permissions and return to your
  browsing tab so the desktop can verify the connection.
- Tracking cannot be paused while browser protection is required. Adding
  website rules resumes a paused tracker. Closing the main window minimizes it
  while protection is active. Removing the rules outside a commitment restores
  normal closing. Turning the optional checker off also restores normal
  closing; active Strict Mode does not prevent disabling it.

The repair notice is hidden using the same Windows visibility API that shows
it, so recovery leaves no success dialog on screen. Its webview renders nothing
between incidents. Native acceptance checks the actual visible Windows handle
after recovery, as well as the extension-health state.

## Scope

This check requires the desktop app to remain running. Administrators and
programs running as the same Windows user can stop it or alter its local data.
Arbitrarily renamed/custom browsers are not detected. Window matching fails
closed when titles/bounds are missing or ambiguous; unusual displays,
languages, and browser versions need native verification.

Short-lived evidence is stored in
`%APPDATA%\com.focuslock.desktop\browser-leases`. It contains process and window
identifiers, not URLs, webpage contents, account tokens, or credentials. Tab
titles are matched in memory.

These changes concern the FocusLock desktop host. Standalone Void owns neither
website policy nor an extension, so no shared launcher source or standalone
backport is involved.

## Checks

Run desktop `npm run build`, native `cargo test`, and root
`npm test -- --run tests/browser-protection.test.ts`. The extension bridge is
unchanged by the countdown revision.

`scripts/verify-browser-protection.mjs` uses a separate Tauri app identity and
disposable Chromium profiles. Build with a temporary config whose identifier
starts with `com.focuslock.browserqa.`, copy that executable to an isolated
path, then supply its absolute path with `--exe` and the identifier with
`--identifier`. The runner verifies the isolated app-data directory before
sending policy commands. It tests normal browsing without a desktop website
overlay, settings access, the visible countdown, recovery, profile isolation,
and closure with another app in foreground.

The runner saves/restores the 12 exact native-host registry default values and
writes reports/screenshots under `build/browser-protection`. After an
interrupted run, use `--restore <registry-backup.json>`. Rebuild normally after
acceptance to restore the production executable's usual identity. Passing
builds or isolated Chromium acceptance does not establish signed-in device
sync or acceptance on every supported browser brand.

The October 6, 2026 Chromium acceptance passed: configured website targets
and extension settings produced no desktop overlay; disabling the extension
showed a nonmodal countdown; enabling it canceled the close. A second profile
without the extension closed 59.9 seconds after its countdown was observed,
with the desktop in foreground and the healthy profile still open. The repair
notice cleared afterward, and the native-host registry entries were restored.

The recovery-notice regression also passed an independent Windows handle
visibility check: the compact window was physically visible while repair was
needed and no longer visible after recovery or browser closure. The recovered
webview contained no success dialog. Checking only a null health/repair state
is insufficient to verify that a native window has disappeared.

These changes concern FocusLock's desktop host and browser companion only;
the shared Void launcher has no checker or account flow to backport.
