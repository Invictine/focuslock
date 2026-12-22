//! Companion monitor for browser extension health.
//!
//! Website policy remains in the extension. This module only starts a local
//! repair grace for browser windows that do not have a valid extension lease,
//! then asks Windows to close that exact browser window after the grace ends.

use serde::Serialize;
use std::collections::HashMap;

pub const GRACE_MS: u64 = 60_000;
pub const DISABLED_GRACE_MS: u64 = 15_000;
pub const STARTUP_GRACE_MS: u64 = 4_000;
pub const RECONNECT_BLOCK_GRACE_MS: u64 = 2_000;
const MAX_HEALTHY_LOSS_SETTINGS_RESETS: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserWindowSample {
    pub window_handle: isize,
    pub process_id: u32,
    pub app_id: String,
    pub browser: String,
    pub healthy: bool,
    pub failure_reason: Option<&'static str>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRepairState {
    pub browser: String,
    pub app_id: String,
    pub grace_remaining_seconds: u64,
    pub reason: &'static str,
    #[serde(default)]
    pub closed: bool,
    #[serde(default)]
    pub was_healthy: bool,
}

#[derive(Clone, Debug)]
struct PendingWindow {
    process_id: u32,
    app_id: String,
    browser: String,
    started_at_ms: u64,
    grace_ms: u64,
    settings_resets: u8,
    reason: &'static str,
    healthy_since_ms: Option<u64>,
    was_healthy: bool,
}

/// Keeps a separate repair cycle for each observed browser HWND.
/// Recovery pauses only that window's countdown until its connection stabilizes.
#[derive(Debug, Default)]
pub struct BrowserGuard {
    pending: HashMap<isize, PendingWindow>,
    known_healthy: HashMap<isize, (u32, String)>,
}

impl BrowserGuard {
    /// Observe browser windows and return the ones due for a close request.
    /// `known_windows` contains the current identity of each pending HWND; stale handles
    /// are forgotten before they can receive a close message.
    pub fn update(
        &mut self,
        required: bool,
        windows: &[BrowserWindowSample],
        known_windows: &HashMap<isize, (u32, String)>,
        now_ms: u64,
    ) -> (Option<BrowserRepairState>, Vec<BrowserWindowSample>) {
        self.pending.retain(|hwnd, pending| {
            known_windows.get(hwnd).is_some_and(|(pid, app_id)| {
                *pid == pending.process_id && app_id.eq_ignore_ascii_case(&pending.app_id)
            })
        });
        self.known_healthy.retain(|hwnd, (expected_pid, expected_app)| {
            known_windows.get(hwnd).is_some_and(|(pid, app_id)| {
                *pid == *expected_pid && app_id.eq_ignore_ascii_case(expected_app)
            })
        });

        for window in windows {
            if window.window_handle == 0 || window.process_id == 0 {
                continue;
            }
            if window.healthy {
                self.known_healthy.insert(
                    window.window_handle,
                    (window.process_id, window.app_id.clone()),
                );
            }
            let pending = self.pending.get_mut(&window.window_handle).filter(|pending| {
                pending.process_id == window.process_id
                    && pending.app_id.eq_ignore_ascii_case(&window.app_id)
            });
            if let Some(pending) = pending {
                if window.healthy {
                    pending.was_healthy = true;
                    let healthy_since = *pending.healthy_since_ms.get_or_insert(now_ms);
                    if now_ms.saturating_sub(healthy_since) >= GRACE_MS {
                        self.pending.remove(&window.window_handle);
                    }
                } else {
                    if pending.reason != "browser_unsupported" {
                        if let Some(reason) = window.failure_reason {
                            pending.reason = reason;
                        }
                    }
                    if let Some(healthy_since) = pending.healthy_since_ms.take() {
                        // A short reconnect pauses the budget without refilling it.
                        pending.started_at_ms += now_ms.saturating_sub(healthy_since);
                        pending.was_healthy = true;
                    }
                }
                continue;
            }
            if required && !window.healthy {
                let was_healthy = self
                    .known_healthy
                    .get(&window.window_handle)
                    .is_some_and(|(pid, app_id)| {
                        *pid == window.process_id && app_id.eq_ignore_ascii_case(&window.app_id)
                    });
                let grace_ms = if was_healthy && !is_unsupported_browser(&window.app_id) {
                    DISABLED_GRACE_MS
                } else {
                    GRACE_MS
                };
                self.pending.insert(
                    window.window_handle,
                    PendingWindow {
                        process_id: window.process_id,
                        app_id: window.app_id.clone(),
                        browser: window.browser.clone(),
                        started_at_ms: now_ms,
                        grace_ms,
                        settings_resets: 0,
                        reason: if is_unsupported_browser(&window.app_id) {
                            "browser_unsupported"
                        } else {
                            window.failure_reason.unwrap_or("extension_missing")
                        },
                        healthy_since_ms: None,
                        was_healthy,
                    },
                );
            }
        }

        // Keep unresolved incidents while the optional checker is switched off.
        if !required {
            return (None, Vec::new());
        }

        let mut due: Vec<_> = self
            .pending
            .iter()
            .filter_map(|(hwnd, pending)| {
                if pending.healthy_since_ms.is_some()
                    || now_ms.saturating_sub(pending.started_at_ms) < pending.grace_ms
                {
                    return None;
                }
                Some(BrowserWindowSample {
                    window_handle: *hwnd,
                    process_id: pending.process_id,
                    app_id: pending.app_id.clone(),
                    browser: pending.browser.clone(),
                    healthy: false,
                    failure_reason: Some(pending.reason),
                })
            })
            .collect();
        due.sort_by_key(|window| window.window_handle);

        let state = self.repair_window_handle().and_then(|hwnd| self.repair_state(hwnd, now_ms));
        (state, due)
    }

    #[cfg(test)]
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    pub fn pending_identities(&self) -> Vec<(isize, u32, String)> {
        self.pending
            .iter()
            .map(|(hwnd, pending)| (*hwnd, pending.process_id, pending.app_id.clone()))
            .collect()
    }

    pub fn known_healthy_identities(&self) -> Vec<(isize, u32, String)> {
        self.known_healthy
            .iter()
            .filter(|(hwnd, _)| !self.pending.contains_key(hwnd) || self.is_recovering(**hwnd))
            .map(|(hwnd, (pid, app_id))| (*hwnd, *pid, app_id.clone()))
            .collect()
    }

    pub fn has_pending(&self) -> bool {
        self.pending.values().any(|pending| pending.healthy_since_ms.is_none())
    }

    pub fn was_healthy(&self, hwnd: isize) -> bool {
        self.pending.get(&hwnd).is_some_and(|pending| pending.was_healthy)
    }

    pub fn is_recovering(&self, hwnd: isize) -> bool {
        self.pending.get(&hwnd).is_some_and(|pending| pending.healthy_since_ms.is_some())
    }

    /// Returns the block reason when a foreground browser window lacks a healthy
    /// extension lease outside its initial startup window (or immediately once
    /// a previously healthy window loses its lease).
    pub fn should_block_window(
        &self,
        hwnd: isize,
        process_id: u32,
        app_id: &str,
        now_ms: u64,
    ) -> Option<&'static str> {
        let pending = self.pending.get(&hwnd).filter(|pending| {
            pending.process_id == process_id && pending.app_id.eq_ignore_ascii_case(app_id)
        })?;
        if pending.healthy_since_ms.is_some() {
            return None;
        }
        if pending.reason == "browser_unsupported" {
            return Some("browser_unsupported");
        }
        if pending.reason == "extension_missing" || pending.reason == "permission_all_urls" {
            if pending.was_healthy
                || now_ms.saturating_sub(pending.started_at_ms) >= STARTUP_GRACE_MS
            {
                return Some(if pending.reason == "extension_missing" {
                    "browser_protection"
                } else {
                    "permission_all_urls"
                });
            }
            return None;
        }
        let elapsed = now_ms.saturating_sub(pending.started_at_ms);
        let threshold = if pending.was_healthy {
            RECONNECT_BLOCK_GRACE_MS
        } else {
            STARTUP_GRACE_MS
        };
        if elapsed >= threshold {
            return Some(pending.reason);
        }
        None
    }

    /// Select the same window as the repair notice, including deterministic
    /// ordering when multiple windows started their countdown together.
    pub fn repair_window_handle(&self) -> Option<isize> {
        self.pending.iter().filter(|(_, pending)| pending.healthy_since_ms.is_none())
            .min_by_key(|(hwnd, pending)| (pending.started_at_ms, **hwnd))
            .map(|(hwnd, _)| *hwnd)
    }

    pub fn repair_state(&self, hwnd: isize, now_ms: u64) -> Option<BrowserRepairState> {
        let pending = self.pending.get(&hwnd)?;
        if pending.healthy_since_ms.is_some() {
            return None;
        }
        Some(BrowserRepairState {
            browser: pending.browser.clone(),
            app_id: pending.app_id.clone(),
            grace_remaining_seconds: pending
                .grace_ms
                .saturating_sub(now_ms.saturating_sub(pending.started_at_ms))
                .div_ceil(1_000),
            reason: pending.reason,
            closed: false,
            was_healthy: pending.was_healthy,
        })
    }

    /// Start another repair interval only after attempting the native close.
    pub fn record_close_attempt(&mut self, hwnd: isize, now_ms: u64) {
        if let Some(pending) = self.pending.get_mut(&hwnd) {
            pending.started_at_ms = now_ms;
        }
    }

    /// Restart the repair grace for all pending windows of a browser. Used
    /// when the user opens extension settings to repair the browser setup.
    pub fn reset_browser(&mut self, app_id: &str, now_ms: u64) {
        let app_id = base_app_id(app_id);
        for pending in self.pending.values_mut() {
            if pending.healthy_since_ms.is_none() && base_app_id(&pending.app_id) == app_id {
                if pending.was_healthy && pending.settings_resets >= MAX_HEALTHY_LOSS_SETTINGS_RESETS {
                    continue;
                }
                pending.settings_resets = pending.settings_resets.saturating_add(1);
                pending.started_at_ms = now_ms;
            }
        }
    }
}

pub fn is_browser(app_id: &str) -> bool {
    matches!(
        base_app_id(app_id).as_str(),
        "chrome.exe"
            | "msedge.exe"
            | "brave.exe"
            | "firefox.exe"
            | "vivaldi.exe"
            | "opera.exe"
            | "opera_gx.exe"
            | "arc.exe"
    )
}

pub fn is_unsupported_browser(app_id: &str) -> bool {
    base_app_id(app_id) == "firefox.exe"
}

fn base_app_id(app_id: &str) -> String {
    app_id
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(app_id)
        .to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(hwnd: isize, pid: u32, app_id: &str, healthy: bool) -> BrowserWindowSample {
        BrowserWindowSample {
            window_handle: hwnd,
            process_id: pid,
            app_id: app_id.into(),
            browser: app_id.into(),
            healthy,
            failure_reason: None,
        }
    }

    fn known(samples: &[BrowserWindowSample]) -> HashMap<isize, (u32, String)> {
        samples
            .iter()
            .map(|window| {
                (
                    window.window_handle,
                    (window.process_id, window.app_id.clone()),
                )
            })
            .collect()
    }

    #[test]
    fn deadline_is_per_window_and_independent_of_foreground_switches() {
        let mut guard = BrowserGuard::default();
        let first = sample(10, 100, "chrome.exe", false);
        let (state, due) = guard.update(true, &[first.clone()], &known(&[first.clone()]), 0);
        assert_eq!(state.unwrap().grace_remaining_seconds, 60);
        assert!(due.is_empty());

        let second = sample(11, 101, "chrome.exe", false);
        let all = [first.clone(), second.clone()];
        let (state, due) = guard.update(true, &[second], &known(&all), 20_000);
        assert_eq!(state.unwrap().grace_remaining_seconds, 40);
        assert!(due.is_empty());

        let (_, due) = guard.update(true, &[], &known(&all), 60_000);
        assert_eq!(due.iter().map(|window| window.window_handle).collect::<Vec<_>>(), [10]);
        guard.record_close_attempt(10, 60_000);
        let (state, due) = guard.update(true, &[], &known(&all), 61_999);
        assert!(due.is_empty());
        assert_eq!(state.unwrap().grace_remaining_seconds, 19);
        let (_, due) = guard.update(true, &[], &known(&all), 80_000);
        assert_eq!(due.iter().map(|window| window.window_handle).collect::<Vec<_>>(), [11]);
        guard.record_close_attempt(11, 80_000);
        let (_, due) = guard.update(true, &[], &known(&all), 120_000);
        assert_eq!(due.iter().map(|window| window.window_handle).collect::<Vec<_>>(), [10]);
        guard.record_close_attempt(10, 120_000);
        let (_, due) = guard.update(true, &[], &known(&all), 140_000);
        assert_eq!(due.iter().map(|window| window.window_handle).collect::<Vec<_>>(), [11]);
    }

    #[test]
    fn healthy_profile_cancels_only_its_own_window() {
        let mut guard = BrowserGuard::default();
        let one = sample(10, 100, "chrome.exe", false);
        let two = sample(11, 100, "chrome.exe", false);
        let both = [one.clone(), two.clone()];
        guard.update(true, &both, &known(&both), 0);
        let healthy_one = sample(10, 100, "chrome.exe", true);
        let (_, due) = guard.update(true, &[healthy_one, two.clone()], &known(&both), 59_000);
        assert!(due.is_empty());
        assert!(guard.repair_state(10, 59_000).is_none());
        let (_, due) = guard.update(true, &[], &known(&[two]), 60_000);
        assert_eq!(
            due.iter()
                .map(|window| window.window_handle)
                .collect::<Vec<_>>(),
            [11]
        );
    }

    #[test]
    fn firefox_gets_same_grace_with_unsupported_reason() {
        assert!(is_browser("C:\\Apps\\Firefox.exe"));
        assert!(is_unsupported_browser("firefox.exe"));
        let mut guard = BrowserGuard::default();
        let firefox = sample(20, 200, "firefox.exe", false);
        let (state, due) =
            guard.update(true, &[firefox.clone()], &known(&[firefox.clone()]), 1_000);
        let state = state.unwrap();
        assert_eq!(state.reason, "browser_unsupported");
        assert_eq!(state.grace_remaining_seconds, 60);
        assert!(due.is_empty());
        let (_, due) = guard.update(true, &[], &known(&[firefox]), 61_000);
        assert_eq!(due.len(), 1);
    }

    #[test]
    fn sustained_healthy_restoration_cancels_and_later_outage_gets_new_grace() {
        let mut guard = BrowserGuard::default();
        let unhealthy = sample(10, 100, "chrome.exe", false);
        let known = known(&[unhealthy.clone()]);
        guard.update(true, &[unhealthy.clone()], &known, 0);
        let healthy = sample(10, 100, "chrome.exe", true);
        assert!(guard.update(true, &[healthy.clone()], &known, 30_000).0.is_none());
        assert!(guard.update(true, &[healthy], &known, 90_000).0.is_none());
        let (state, _) = guard.update(true, &[unhealthy], &known, 91_000);
        let state = state.unwrap();
        assert!(state.was_healthy);
        assert_eq!(state.grace_remaining_seconds, 15);
    }

    #[test]
    fn quick_extension_reconnect_keeps_the_remaining_grace() {
        let mut guard = BrowserGuard::default();
        let unhealthy = sample(10, 100, "chrome.exe", false);
        let healthy = sample(10, 100, "chrome.exe", true);
        let known = known(std::slice::from_ref(&unhealthy));
        guard.update(true, std::slice::from_ref(&unhealthy), &known, 0);
        let (repair, due) = guard.update(true, &[healthy], &known, 45_000);
        assert!(repair.is_none() && due.is_empty());

        let (repair, due) = guard.update(true, std::slice::from_ref(&unhealthy), &known, 50_000);
        assert_eq!(repair.unwrap().grace_remaining_seconds, 15);
        assert!(due.is_empty());
        let (_, due) = guard.update(true, &[unhealthy], &known, 65_000);
        assert_eq!(due[0].window_handle, 10);
    }

    #[test]
    fn turning_checker_off_does_not_reset_an_unresolved_deadline() {
        let mut guard = BrowserGuard::default();
        let unhealthy = sample(10, 100, "chrome.exe", false);
        let known = known(std::slice::from_ref(&unhealthy));
        let windows = std::slice::from_ref(&unhealthy);
        guard.update(true, windows, &known, 0);
        let (repair, due) = guard.update(false, windows, &known, 40_000);
        assert!(repair.is_none() && due.is_empty());
        let (repair, due) = guard.update(true, windows, &known, 50_000);
        assert_eq!(repair.unwrap().grace_remaining_seconds, 10);
        assert!(due.is_empty());

        // An expired sample does not consume grace if the switch changes
        // before tracking can send the native close request.
        let (_, due) = guard.update(true, windows, &known, 60_000);
        assert_eq!(due[0].window_handle, 10);
        let (repair, due) = guard.update(false, windows, &known, 65_000);
        assert!(repair.is_none() && due.is_empty());
        let (_, due) = guard.update(true, windows, &known, 66_000);
        assert_eq!(due[0].window_handle, 10);
    }

    #[test]
    fn destroyed_or_reused_hwnds_are_forgotten_without_closing_new_identity() {
        let mut guard = BrowserGuard::default();
        let old = sample(10, 100, "chrome.exe", false);
        guard.update(
            true,
            &[old],
            &known(&[sample(10, 100, "chrome.exe", false)]),
            0,
        );
        let reused = sample(10, 200, "msedge.exe", false);
        let (state, due) = guard.update(true, &[reused.clone()], &known(&[reused]), 60_000);
        assert_eq!(state.unwrap().grace_remaining_seconds, 60);
        assert!(due.is_empty());
    }

    #[test]
    fn closing_and_reopening_browser_starts_a_fresh_window_grace() {
        let mut guard = BrowserGuard::default();
        let old = sample(10, 100, "chrome.exe", false);
        guard.update(true, &[old.clone()], &known(&[old]), 0);
        // A newly observed HWND is a new repair incident even if Chrome's
        // extension lease has not yet recovered.
        assert!(guard.update(true, &[], &HashMap::new(), 20_000).0.is_none());
        let reopened = sample(11, 200, "chrome.exe", false);
        let (state, due) = guard.update(
            true,
            &[reopened.clone()],
            &known(&[reopened.clone()]),
            40_000,
        );
        assert_eq!(state.unwrap().grace_remaining_seconds, 60);
        assert!(due.is_empty());
        let (_, due) = guard.update(true, &[], &known(&[reopened]), 100_000);
        assert_eq!(due.len(), 1);
    }

    #[test]
    fn opening_extension_settings_resets_only_that_browser_grace() {
        let mut guard = BrowserGuard::default();
        let chrome = sample(10, 100, "chrome.exe", false);
        let edge = sample(11, 101, "msedge.exe", false);
        let both = [chrome.clone(), edge.clone()];
        guard.update(true, &both, &known(&both), 0);
        guard.reset_browser("C:\\Apps\\Chrome.exe", 50_000);
        let (_, due) = guard.update(true, &[], &known(&both), 60_000);
        assert_eq!(due.iter().map(|window| window.window_handle).collect::<Vec<_>>(), [11]);
        guard.record_close_attempt(11, 60_000);
        let (state, due) = guard.update(true, &[], &known(&both), 100_000);
        assert!(due.is_empty());
        assert_eq!(state.unwrap().grace_remaining_seconds, 10);
        let (_, due) = guard.update(true, &[], &known(&both), 110_000);
        assert_eq!(due.iter().map(|window| window.window_handle).collect::<Vec<_>>(), [10]);
    }

    #[test]
    fn failed_close_attempt_starts_another_full_repair_interval() {
        let mut guard = BrowserGuard::default();
        let chrome = sample(10, 100, "chrome.exe", false);
        let known = known(&[chrome.clone()]);
        guard.update(true, &[chrome], &known, 0);
        let (_, due) = guard.update(true, &[], &known, GRACE_MS);
        assert_eq!(due.len(), 1);
        guard.record_close_attempt(10, GRACE_MS);
        let (state, due) = guard.update(true, &[], &known, GRACE_MS + 1);
        assert!(due.is_empty());
        assert_eq!(state.unwrap().grace_remaining_seconds, 60);
        let (_, due) = guard.update(true, &[], &known, GRACE_MS * 2);
        assert_eq!(due.len(), 1);
    }

    #[test]
    fn drops_destroyed_windows_while_disabled() {
        let mut guard = BrowserGuard::default();
        let chrome = sample(10, 100, "chrome.exe", false);
        guard.update(true, &[chrome.clone()], &known(&[chrome]), 0);
        assert!(guard.update(false, &[], &HashMap::new(), 1).0.is_none());
        assert_eq!(guard.pending_count(), 0);
    }

    #[test]
    fn previously_healthy_window_blocks_immediately_while_startup_gets_short_grace() {
        let mut guard = BrowserGuard::default();
        let startup = sample(10, 100, "chrome.exe", false);
        let live_healthy = sample(11, 100, "chrome.exe", true);
        let both = [startup.clone(), live_healthy.clone()];
        guard.update(true, &both, &known(&both), 0);

        assert_eq!(guard.should_block_window(10, 100, "chrome.exe", 0), None);
        assert_eq!(
            guard.should_block_window(10, 100, "chrome.exe", STARTUP_GRACE_MS - 1),
            None
        );
        assert_eq!(
            guard.should_block_window(10, 100, "chrome.exe", STARTUP_GRACE_MS),
            Some("browser_protection")
        );
        assert_eq!(guard.should_block_window(11, 100, "chrome.exe", 0), None);

        // Once the previously healthy window loses its lease, it is blocked at 0ms.
        let disabled = sample(11, 100, "chrome.exe", false);
        let next = [startup, disabled.clone()];
        guard.update(true, &next, &known(&next), 10_000);
        assert_eq!(
            guard.should_block_window(11, 100, "chrome.exe", 10_000),
            Some("browser_protection")
        );

        // Recovering stops blocking immediately, and re-disabling even after
        // a full recovery cycle still blocks at 0ms.
        let recovered = sample(11, 100, "chrome.exe", true);
        guard.update(true, &[recovered.clone()], &known(&[recovered.clone()]), 15_000);
        assert_eq!(guard.should_block_window(11, 100, "chrome.exe", 15_000), None);
        guard.update(true, &[recovered.clone()], &known(&[recovered]), 15_000 + GRACE_MS);
        guard.update(true, &[disabled.clone()], &known(&[disabled]), 20_000 + GRACE_MS);
        assert_eq!(
            guard.should_block_window(11, 100, "chrome.exe", 20_000 + GRACE_MS),
            Some("browser_protection")
        );
    }

    #[test]
    fn unsupported_browser_blocks_immediately() {
        let mut guard = BrowserGuard::default();
        let firefox = sample(20, 200, "firefox.exe", false);
        guard.update(true, &[firefox.clone()], &known(&[firefox]), 1_000);
        assert_eq!(
            guard.should_block_window(20, 200, "firefox.exe", 1_000),
            Some("browser_unsupported")
        );
    }

    #[test]
    fn previously_healthy_window_gets_tight_grace_and_immediate_permission_block() {
        let mut guard = BrowserGuard::default();
        let healthy = sample(10, 100, "chrome.exe", true);
        let k = known(&[healthy.clone()]);
        guard.update(true, &[healthy], &k, 0);
        assert_eq!(guard.known_healthy_identities(), vec![(10, 100, "chrome.exe".into())]);

        let stripped = BrowserWindowSample {
            window_handle: 10,
            process_id: 100,
            app_id: "chrome.exe".into(),
            browser: "chrome.exe".into(),
            healthy: false,
            failure_reason: Some("permission_all_urls"),
        };
        let (state, due) = guard.update(true, &[stripped.clone()], &k, 1_000);
        let state = state.unwrap();
        assert!(state.was_healthy);
        assert_eq!(state.grace_remaining_seconds, 15);
        assert_eq!(
            guard.should_block_window(10, 100, "chrome.exe", 1_000),
            Some("permission_all_urls")
        );
        assert!(due.is_empty());
        assert!(guard.known_healthy_identities().is_empty());

        // First settings reset works; repeated resets cannot stall closing forever.
        guard.reset_browser("chrome.exe", 5_000);
        assert!(guard.update(true, &[], &k, 16_000).1.is_empty());
        guard.reset_browser("chrome.exe", 18_000);
        let (_, due) = guard.update(true, &[], &k, 20_000);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].window_handle, 10);
    }
}
