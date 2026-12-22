//! Native, nonblocking browser-extension repair notice.

use crate::browser_guard::{BrowserRepairState, GRACE_MS};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const WINDOW_LABEL: &str = "browser-repair";
const WINDOW_URL: &str = "browser-repair.html";
// Allow two heartbeat intervals for startup and tab/window transitions.
const NOTICE_GRACE_THRESHOLD_SECONDS: u64 = GRACE_MS / 1_000 - 4;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct NoticeVisibility {
    visible_for: Option<isize>,
}

impl NoticeVisibility {
    fn update(&mut self, repair: Option<(isize, &BrowserRepairState)>) -> bool {
        self.visible_for = repair.and_then(|(hwnd, state)| {
            (self.visible_for == Some(hwnd)
                || state.reason == "browser_unsupported"
                || state.was_healthy
                || state.grace_remaining_seconds <= NOTICE_GRACE_THRESHOLD_SECONDS)
                .then_some(hwnd)
        });
        self.visible_for.is_some()
    }
}

#[derive(Clone, Default)]
pub struct BrowserRepairRuntime {
    state: Arc<Mutex<Option<BrowserRepairState>>>,
    closed_notice: Arc<Mutex<Option<BrowserRepairState>>>,
    notice_visibility: Arc<Mutex<NoticeVisibility>>,
}

impl BrowserRepairRuntime {
    pub fn shared_state(&self) -> Arc<Mutex<Option<BrowserRepairState>>> {
        self.state.clone()
    }

    pub fn set(&self, state: Option<BrowserRepairState>) {
        if let Ok(mut current) = self.state.lock() {
            *current = state;
        }
    }

    pub fn set_closed(&self, state: BrowserRepairState) {
        if let Ok(mut closed) = self.closed_notice.lock() {
            *closed = Some(state);
        }
    }

    pub fn clear_closed(&self) {
        if let Ok(mut closed) = self.closed_notice.lock() {
            *closed = None;
        }
    }

    pub fn has_closed(&self) -> bool {
        self.closed_notice
            .lock()
            .map(|closed| closed.is_some())
            .unwrap_or(false)
    }
}

pub fn build_browser_warning_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App(WINDOW_URL.into()))
        .title("FocusLock browser protection")
        .inner_size(360.0, 220.0)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        .build()
}

fn resolve_foreground_target(
    foreground: Option<isize>,
    warning_hwnd: Option<isize>,
    latched_hwnd: Option<isize>,
) -> Option<isize> {
    let foreground = foreground?;
    if warning_hwnd == Some(foreground) {
        // Keep the notice usable while the user clicks or drags it.
        return latched_hwnd;
    }
    Some(foreground)
}

/// Only the actual foreground HWND can present its warning. Owned Chrome
/// menus have their own HWND; looking up their browser owner would cover them.
pub fn foreground_target(app: &AppHandle) -> Option<isize> {
    #[cfg(windows)]
    {
        let foreground = crate::windows_capture::foreground_window();
        let warning_hwnd = app
            .get_webview_window(WINDOW_LABEL)
            .and_then(|window| window.hwnd().ok())
            .map(|hwnd| hwnd.0 as isize);
        let latched_hwnd = app.try_state::<BrowserRepairRuntime>().and_then(|runtime| {
            runtime
                .notice_visibility
                .lock()
                .ok()
                .and_then(|visibility| visibility.visible_for)
        });
        resolve_foreground_target(foreground, warning_hwnd, latched_hwnd)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        None
    }
}

/// Reflect the latest repair state in the warning window. Lazily creates the
/// helper WebView2 only when an active warning must be displayed so healthy
/// sessions keep zero helper-webview memory overhead.
pub fn sync_window(app: &AppHandle, repair: Option<(isize, &BrowserRepairState)>) {
    let runtime = app.try_state::<BrowserRepairRuntime>();
    let live_visible = runtime
        .as_ref()
        .and_then(|runtime| runtime.notice_visibility.lock().ok().map(|mut latch| latch.update(repair)))
        .unwrap_or_else(|| NoticeVisibility::default().update(repair));
    let visible = live_visible || runtime.as_ref().is_some_and(|runtime| runtime.has_closed());
    let Some(window) = (if visible {
        app.get_webview_window(WINDOW_LABEL)
            .or_else(|| build_browser_warning_window(app).ok())
    } else {
        app.get_webview_window(WINDOW_LABEL)
    }) else {
        return;
    };
    if visible {
        #[cfg(windows)]
        if let Ok(hwnd) = window.hwnd() {
            let _ = crate::windows_capture::show_nonactivating_topmost(hwnd.0 as isize);
        }
        #[cfg(not(windows))]
        let _ = window.show();
    } else {
        // ShowWindow bypasses Tauri's cached visibility. Hide through the same
        // native API so a recovered notice cannot remain on screen.
        #[cfg(windows)]
        if let Ok(hwnd) = window.hwnd() {
            unsafe {
                let _ = windows::Win32::UI::WindowsAndMessaging::ShowWindow(
                    windows::Win32::Foundation::HWND(hwnd.0),
                    windows::Win32::UI::WindowsAndMessaging::SW_HIDE,
                );
            }
        }
        #[cfg(not(windows))]
        let _ = window.hide();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(seconds: u64, reason: &'static str) -> BrowserRepairState {
        BrowserRepairState {
            browser: "Chrome".into(),
            app_id: "chrome.exe".into(),
            grace_remaining_seconds: seconds,
            reason,
            closed: false,
            was_healthy: false,
        }
    }

    #[test]
    fn previously_healthy_window_shows_notice_immediately() {
        let mut notice = NoticeVisibility::default();
        let mut lost = state(15, "extension_missing");
        lost.was_healthy = true;
        assert!(notice.update(Some((10, &lost))));
        assert!(!notice.update(None));
    }

    #[test]
    fn foreground_target_works_before_lazy_warning_window_exists() {
        assert_eq!(resolve_foreground_target(Some(42), None, None), Some(42));
        assert_eq!(resolve_foreground_target(Some(99), Some(99), Some(42)), Some(42));
        assert_eq!(resolve_foreground_target(Some(99), Some(99), None), None);
        assert_eq!(resolve_foreground_target(None, None, Some(42)), None);
    }

    #[test]
    fn supported_notice_debounces_and_recovers_without_a_flash() {
        let mut notice = NoticeVisibility::default();
        assert!(!notice.update(Some((10, &state(60, "extension_missing")))));
        assert!(!notice.update(Some((10, &state(59, "extension_missing")))));
        assert!(!notice.update(Some((10, &state(58, "extension_missing")))));
        assert!(!notice.update(Some((10, &state(57, "extension_missing")))));
        assert!(!notice.update(None));
    }

    #[test]
    fn sustained_loss_shows_at_threshold_and_latches_across_countdown_reset() {
        let mut notice = NoticeVisibility::default();
        assert!(!notice.update(Some((10, &state(57, "extension_missing")))));
        assert!(notice.update(Some((10, &state(56, "extension_missing")))));
        assert!(notice.update(Some((10, &state(60, "extension_missing")))));
    }

    #[test]
    fn recovery_resets_latch_and_new_outage_debounces() {
        let mut notice = NoticeVisibility::default();
        assert!(notice.update(Some((10, &state(56, "extension_missing")))));
        assert!(!notice.update(None));
        assert!(!notice.update(Some((10, &state(60, "extension_missing")))));
    }

    #[test]
    fn unsupported_browser_shows_immediately_and_none_hides_immediately() {
        let mut notice = NoticeVisibility::default();
        assert!(notice.update(Some((10, &state(60, "browser_unsupported")))));
        assert!(!notice.update(None));
    }

    #[test]
    fn debouncing_notice_preserves_native_window_close_deadline() {
        use crate::browser_guard::{BrowserGuard, BrowserWindowSample};
        use std::collections::HashMap;

        let window = BrowserWindowSample {
            window_handle: 10,
            process_id: 100,
            app_id: "chrome.exe".into(),
            browser: "Chrome".into(),
            healthy: false,
            failure_reason: None,
        };
        let known = HashMap::from([(10, (100, "chrome.exe".into()))]);
        let mut guard = BrowserGuard::default();
        let mut notice = NoticeVisibility::default();
        let (repair, due) = guard.update(true, &[window.clone()], &known, 0);
        assert!(!notice.update(repair.as_ref().map(|state| (10, state))));
        assert!(due.is_empty());
        let (repair, due) = guard.update(true, &[window.clone()], &known, 4_000);
        assert!(notice.update(repair.as_ref().map(|state| (10, state))));
        assert_eq!(repair.unwrap().grace_remaining_seconds, 56);
        assert!(due.is_empty());
        let (repair, due) = guard.update(true, &[window], &known, GRACE_MS);
        assert!(notice.update(repair.as_ref().map(|state| (10, state))));
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].window_handle, 10);
    }

    #[test]
    fn warning_does_not_follow_focus_into_a_menu_or_another_profile() {
        use crate::browser_guard::{BrowserGuard, BrowserWindowSample};
        use std::collections::HashMap;

        let window = BrowserWindowSample {
            window_handle: 10,
            process_id: 100,
            app_id: "chrome.exe".into(),
            browser: "Chrome".into(),
            healthy: false,
            failure_reason: None,
        };
        let known = HashMap::from([(10, (100, "chrome.exe".into()))]);
        let mut guard = BrowserGuard::default();
        guard.update(true, &[window], &known, 0);
        let mut notice = NoticeVisibility::default();
        for (foreground, expected) in [(10, true), (11, false), (12, false), (10, true)] {
            let repair = guard.repair_state(foreground, 10_000);
            assert_eq!(notice.update(repair.as_ref().map(|state| (foreground, state))), expected);
        }
    }
}

#[tauri::command]
pub fn get_browser_repair_state(
    state: State<'_, BrowserRepairRuntime>,
) -> Result<Option<BrowserRepairState>, String> {
    let live = state
        .state
        .lock()
        .map(|current| current.clone())
        .map_err(|_| "Browser repair state is unavailable".to_string())?;
    if live.is_some() {
        return Ok(live);
    }
    state
        .closed_notice
        .lock()
        .map(|closed| closed.clone())
        .map_err(|_| "Browser repair state is unavailable".into())
}

#[tauri::command]
pub fn dismiss_browser_repair_notice(
    app: AppHandle,
    state: State<'_, BrowserRepairRuntime>,
) {
    state.clear_closed();
    sync_window(&app, None);
}
