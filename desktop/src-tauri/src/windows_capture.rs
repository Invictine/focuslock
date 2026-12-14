use serde::Serialize;
use url::Url;

#[derive(Clone, Debug)]
pub struct CapturedWindow {
    pub window_handle: isize,
    pub process_id: u32,
    pub app_id: String,
    pub app_name: String,
    pub executable_path: Option<String>,
    pub window_title: String,
    pub browser_domain: Option<String>,
    pub is_extension_settings_page: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunningApp {
    pub app_id: String,
    pub app_name: String,
    pub executable_path: Option<String>,
    pub window_title: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserWindowIdentity {
    pub window_handle: isize,
    pub process_id: u32,
    pub app_id: String,
    pub app_name: String,
    pub visible: bool,
}

pub fn normalized_domain(value: &str) -> Option<String> {
    let candidate = value.trim();
    if candidate.is_empty() || candidate.chars().any(char::is_whitespace) {
        return None;
    }
    let with_scheme = if candidate.contains("://") {
        candidate.to_string()
    } else {
        format!("https://{candidate}")
    };
    let parsed = Url::parse(&with_scheme).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed
        .host_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if !host.contains('.') && host != "localhost" {
        return None;
    }
    Some(host.strip_prefix("www.").unwrap_or(&host).to_string())
}

pub fn is_extension_settings_url(value: &str) -> bool {
    let candidate = value.trim();
    if candidate.is_empty() || candidate.chars().any(char::is_whitespace) {
        return false;
    }
    let Ok(parsed) = Url::parse(candidate) else {
        return false;
    };
    matches!(
        parsed.scheme(),
        "chrome" | "edge" | "brave" | "vivaldi" | "opera" | "arc"
    ) && parsed.host_str() == Some("extensions")
}

/// The value exposed by a browser's address bar is also the value being typed
/// before navigation is committed. Do not turn that transient edit into a
/// tracked domain; once the address bar loses keyboard focus, the committed
/// page URL is still captured and normal website enforcement remains intact.
fn committed_browser_url(value: &str, has_keyboard_focus: bool) -> Option<String> {
    if has_keyboard_focus {
        return None;
    }
    (!value.trim().is_empty()).then(|| value.to_string())
}

pub fn is_supported_browser(app_id: &str) -> bool {
    matches!(
        app_id.to_ascii_lowercase().as_str(),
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
fn friendly_app_name(app_id: &str) -> String {
    match app_id.to_ascii_lowercase().as_str() {
        "chrome.exe" => "Google Chrome".into(),
        "msedge.exe" => "Microsoft Edge".into(),
        "brave.exe" => "Brave".into(),
        "firefox.exe" => "Mozilla Firefox".into(),
        "vivaldi.exe" => "Vivaldi".into(),
        "opera.exe" => "Opera".into(),
        "opera_gx.exe" => "Opera GX".into(),
        "arc.exe" => "Arc".into(),
        other => other.strip_suffix(".exe").unwrap_or(other).to_string(),
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        cell::RefCell,
        collections::{BTreeMap, HashMap},
        path::Path,
        sync::{Mutex, OnceLock},
    };
    use windows::{
        core::{BOOL, PCWSTR, PWSTR},
        Win32::{
            Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, FILETIME, HWND, LPARAM, RECT},
            Graphics::Gdi::{
                CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP,
                BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, HGDIOBJ,
            },
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
                },
                Threading::{
                    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                    PROCESS_QUERY_LIMITED_INFORMATION,
                },
            },
            UI::{
                Accessibility::{
                    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
                    TreeScope_Descendants, UIA_ControlTypePropertyId, UIA_EditControlTypeId,
                    UIA_ValuePatternId,
                },
                Input::KeyboardAndMouse::{
                    keybd_event, GetLastInputInfo, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, LASTINPUTINFO,
                    VK_MENU,
                },
                Shell::ExtractIconExW,
                WindowsAndMessaging::{
                    DestroyIcon, EnumWindows, GetForegroundWindow, GetIconInfo, GetWindowRect,
                    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindow,
                    IsWindowVisible, IsIconic, PostMessageW, SetForegroundWindow, SetWindowPos,
                    ShowWindow, HICON, HWND_TOPMOST, ICONINFO, SWP_NOACTIVATE, SWP_NOMOVE,
                    SWP_NOSIZE, SWP_SHOWWINDOW, SW_MINIMIZE, SW_SHOWNOACTIVATE, WM_CLOSE,
                },
            },
        },
    };

    pub fn capture_foreground(
        capture_browser_domains: bool,
    ) -> Result<Option<CapturedWindow>, String> {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.0.is_null() {
                return Ok(None);
            }
            let title = window_title(hwnd);
            let path = process_path(hwnd);
            let app_id = path
                .as_deref()
                .and_then(|v| Path::new(v).file_name())
                .and_then(|v| v.to_str())
                .unwrap_or("unknown")
                .to_ascii_lowercase();
            let browser_url = if is_supported_browser(&app_id) {
                browser_url(hwnd).ok().flatten()
            } else {
                None
            };
            let browser_domain = if capture_browser_domains {
                browser_url.as_deref().and_then(normalized_domain)
            } else { None };
            let is_extension_settings_page = browser_url
                .as_deref()
                .is_some_and(is_extension_settings_url);
            let mut process_id = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut process_id));
            Ok(Some(CapturedWindow {
                window_handle: hwnd.0 as isize,
                process_id,
                app_name: friendly_app_name(&app_id),
                app_id,
                executable_path: path,
                window_title: title,
                browser_domain,
                is_extension_settings_page,
            }))
        }
    }

    pub fn idle_millis() -> Result<u64, String> {
        unsafe {
            let mut info = LASTINPUTINFO {
                cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
                dwTime: 0,
            };
            if !GetLastInputInfo(&mut info).as_bool() {
                return Err("GetLastInputInfo failed".into());
            }
            let now = windows::Win32::System::SystemInformation::GetTickCount();
            Ok(now.wrapping_sub(info.dwTime) as u64)
        }
    }

    pub fn minimize_foreground() -> Result<(), String> {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.0.is_null() {
                return Err("No foreground window to minimize".into());
            }
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
            Ok(())
        }
    }

    pub fn foreground_window() -> Option<isize> {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.0.is_null() {
                None
            } else {
                Some(hwnd.0 as isize)
            }
        }
    }

    /// Recheck a pending HWND's PID and executable before retaining or closing
    /// it. This makes handle reuse harmless and prevents closing a replacement
    /// process that happens to receive the old numeric HWND.
    pub fn browser_window_identity(hwnd_value: isize) -> Option<BrowserWindowIdentity> {
        // Chrome menus, tab previews, tooltips and owned dialogs belong to the
        // browser process but cannot carry an extension window lease.
        if !crate::browser_window::is_browser_content_window(hwnd_value) {
            return None;
        }
        let hwnd = HWND(hwnd_value as *mut _);
        if hwnd.0.is_null() {
            return None;
        }
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return None;
            }
            let mut pid = 0_u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 {
                return None;
            }
            let path = process_path(hwnd)?;
            let app_id = Path::new(&path)
                .file_name()
                .and_then(|v| v.to_str())?
                .to_ascii_lowercase();
            crate::browser_guard::is_browser(&app_id).then(|| BrowserWindowIdentity {
                window_handle: hwnd_value,
                process_id: pid,
                app_name: friendly_app_name(&app_id),
                app_id,
                visible: IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool(),
            })
        }
    }

    /// Enumerate browser windows independently of the foreground window.
    /// Minimized windows are excluded because browser bridge discovery does
    /// not consider them actionable; this also avoids treating minimized
    /// windows as extension failures during initial discovery.
    pub fn get_browser_windows() -> Result<Vec<BrowserWindowIdentity>, String> {
        unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
            unsafe {
                if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                    return BOOL(1);
                }
                let windows = &mut *(lparam.0 as *mut Vec<BrowserWindowIdentity>);
                if let Some(identity) = browser_window_identity(hwnd.0 as isize) {
                    windows.push(identity);
                }
                BOOL(1)
            }
        }

        let mut windows: Vec<BrowserWindowIdentity> = Vec::new();
        unsafe {
            EnumWindows(Some(callback), LPARAM(&mut windows as *mut _ as isize))
                .map_err(|error| format!("Could not enumerate browser windows: {error}"))?;
        }
        windows.sort_by_key(|window| window.window_handle);
        Ok(windows)
    }

    /// Request a normal close only after revalidating the current HWND, PID,
    /// and browser executable against the identity recorded by the guard.
    pub fn request_browser_window_close(
        hwnd_value: isize,
        expected_pid: u32,
        expected_app_id: &str,
    ) -> Result<(), String> {
        let current = browser_window_identity(hwnd_value)
            .ok_or_else(|| "Browser window no longer exists".to_string())?;
        if current.process_id != expected_pid
            || !current.app_id.eq_ignore_ascii_case(expected_app_id)
        {
            return Err("Browser window identity changed; close request cancelled".into());
        }
        let hwnd = HWND(hwnd_value as *mut _);
        unsafe {
            PostMessageW(Some(hwnd), WM_CLOSE, Default::default(), Default::default())
                .map_err(|error| format!("Could not request browser window close: {error}"))
        }
    }

    /// Physical screen rectangle (`left`, `top`, `right`, `bottom`) of a window.
    pub fn window_rect(hwnd: isize) -> Option<(i32, i32, i32, i32)> {
        let hwnd = HWND(hwnd as *mut _);
        if hwnd.0.is_null() {
            return None;
        }
        unsafe {
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).ok()?;
            Some((rect.left, rect.top, rect.right, rect.bottom))
        }
    }

    pub fn minimize_window(hwnd: isize) -> Result<(), String> {
        let hwnd = HWND(hwnd as *mut _);
        if hwnd.0.is_null() {
            return Err("No window to minimize".into());
        }
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return Err("Blocked window is no longer available".into());
            }
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
            Ok(())
        }
    }

    pub fn show_nonactivating_topmost(hwnd_value: isize) -> Result<(), String> {
        let hwnd = HWND(hwnd_value as *mut _);
        if hwnd.0.is_null() {
            return Err("Warning window is unavailable".into());
        }
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return Err("Warning window no longer exists".into());
            }
            if IsWindowVisible(hwnd).as_bool() {
                return Ok(());
            }
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE,
            )
            .map_err(|error| format!("Could not show browser repair notice: {error}"))
        }
    }

    /// Best-effort foreground grab for the blocker window. Windows refuses
    /// `SetForegroundWindow` from a background process unless it recently
    /// received input, so an ALT tap is used to lift that restriction.
    pub fn focus_window(hwnd: isize) {
        let hwnd = HWND(hwnd as *mut _);
        if hwnd.0.is_null() {
            return;
        }
        unsafe {
            keybd_event(VK_MENU.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
            keybd_event(VK_MENU.0 as u8, 0, KEYEVENTF_KEYUP, 0);
            let _ = SetForegroundWindow(hwnd);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
            );
        }
    }

    pub fn get_running_windows() -> Result<Vec<RunningApp>, String> {
        unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
            unsafe {
                if !IsWindowVisible(hwnd).as_bool() || GetWindowTextLengthW(hwnd) <= 0 {
                    return BOOL(1);
                }
                let apps = &mut *(lparam.0 as *mut Vec<RunningApp>);
                let title = window_title(hwnd);
                if let Some(path) = process_path(hwnd) {
                    let app_id = Path::new(&path)
                        .file_name()
                        .and_then(|v| v.to_str())
                        .unwrap_or("unknown")
                        .to_ascii_lowercase();
                    apps.push(RunningApp {
                        app_name: friendly_app_name(&app_id),
                        app_id,
                        executable_path: Some(path),
                        window_title: title,
                    });
                }
                BOOL(1)
            }
        }
        let mut apps: Vec<RunningApp> = Vec::new();
        unsafe {
            EnumWindows(Some(callback), LPARAM(&mut apps as *mut _ as isize))
                .map_err(|e| format!("Could not enumerate windows: {e}"))?;
        }
        let mut unique = BTreeMap::new();
        for app in apps {
            unique.entry(app.app_id.clone()).or_insert(app);
        }
        Ok(unique.into_values().collect())
    }

    unsafe fn window_title(hwnd: HWND) -> String {
        unsafe {
            let length = GetWindowTextLengthW(hwnd);
            if length <= 0 {
                return String::new();
            }
            if length < 256 {
                let mut stack_buf = [0_u16; 256];
                let copied = GetWindowTextW(hwnd, &mut stack_buf);
                return String::from_utf16_lossy(&stack_buf[..copied.max(0) as usize]);
            }
            let mut buffer = vec![0_u16; length as usize + 1];
            let copied = GetWindowTextW(hwnd, &mut buffer);
            String::from_utf16_lossy(&buffer[..copied.max(0) as usize])
        }
    }
    thread_local! {
        static PROCESS_PATH_CACHE: RefCell<HashMap<u32, (u64, String)>> = RefCell::new(HashMap::new());
    }
    unsafe fn process_path(hwnd: HWND) -> Option<String> {
        unsafe {
            let mut pid = 0_u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 {
                return None;
            }
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut created = FILETIME::default();
            let mut exit = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            let start_key = if GetProcessTimes(process, &mut created, &mut exit, &mut kernel, &mut user).is_ok() {
                Some(((created.dwHighDateTime as u64) << 32) | (created.dwLowDateTime as u64))
            } else {
                None
            };
            if let Some(key) = start_key {
                let cached = PROCESS_PATH_CACHE.with(|cell| {
                    cell.borrow().get(&pid).and_then(|(ts, path)| (*ts == key).then(|| path.clone()))
                });
                if let Some(path) = cached {
                    let _ = CloseHandle(process);
                    return Some(path);
                }
            }
            let mut stack_buf = [0_u16; 1024];
            let mut length = stack_buf.len() as u32;
            let result = QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(stack_buf.as_mut_ptr()),
                &mut length,
            );
            let path = match result {
                Ok(()) => Some(String::from_utf16_lossy(&stack_buf[..length as usize])),
                Err(err) if err.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => {
                    let mut heap_buf = vec![0_u16; 32_768];
                    let mut heap_len = heap_buf.len() as u32;
                    let res = QueryFullProcessImageNameW(
                        process,
                        PROCESS_NAME_WIN32,
                        PWSTR(heap_buf.as_mut_ptr()),
                        &mut heap_len,
                    );
                    res.ok().map(|()| String::from_utf16_lossy(&heap_buf[..heap_len as usize]))
                }
                Err(_) => None,
            };
            let _ = CloseHandle(process);
            if let (Some(key), Some(ref resolved)) = (start_key, &path) {
                PROCESS_PATH_CACHE.with(|cell| {
                    let mut map = cell.borrow_mut();
                    if map.len() >= 128 {
                        map.clear();
                    }
                    map.insert(pid, (key, resolved.clone()));
                });
            }
            path
        }
    }
    // Building the UIA client (CoInitializeEx + CoCreateInstance CUIAutomation)
    // costs more than the actual tree walk. `capture_foreground` runs on one
    // dedicated tracker thread, so a thread-local cache is safe and avoids
    // re-initialising COM on every 1s sample.
    thread_local! {
        static CACHED_AUTOMATION: RefCell<Option<IUIAutomation>> = RefCell::new(None);
        static CACHED_URL_BAR: RefCell<Option<(isize, IUIAutomationElement)>> = RefCell::new(None);
    }

    unsafe fn cached_automation() -> windows::core::Result<IUIAutomation> {
        unsafe {
            if let Some(automation) = CACHED_AUTOMATION.with(|cell| cell.borrow().clone()) {
                return Ok(automation);
            }
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
            CACHED_AUTOMATION.with(|cell| {
                *cell.borrow_mut() = Some(automation.clone());
            });
            Ok(automation)
        }
    }

    unsafe fn read_url_from_element(element: &IUIAutomationElement) -> Option<Option<String>> {
        unsafe {
            let has_keyboard_focus = element
                .CurrentHasKeyboardFocus()
                .ok()?
                .as_bool();
            let pattern: IUIAutomationValuePattern =
                element.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
            let value = pattern.CurrentValue().ok()?.to_string();
            Some(committed_browser_url(&value, has_keyboard_focus))
        }
    }

    unsafe fn browser_url(hwnd: HWND) -> windows::core::Result<Option<String>> {
        unsafe {
            let hwnd_key = hwnd.0 as isize;
            if let Some(cached_elem) = CACHED_URL_BAR.with(|cell| {
                cell.borrow()
                    .as_ref()
                    .and_then(|(k, elem)| (*k == hwnd_key).then(|| elem.clone()))
            }) {
                if let Some(url_opt) = read_url_from_element(&cached_elem) {
                    return Ok(url_opt);
                }
                CACHED_URL_BAR.with(|cell| *cell.borrow_mut() = None);
            }
            let automation = cached_automation()?;
            let root: IUIAutomationElement = automation.ElementFromHandle(hwnd)?;
            let condition = automation.CreatePropertyCondition(
                UIA_ControlTypePropertyId,
                &windows::Win32::System::Variant::VARIANT::from(UIA_EditControlTypeId.0),
            )?;
            let elements = root.FindAll(TreeScope_Descendants, &condition)?;
            for index in 0..elements.Length()? {
                let element = elements.GetElement(index)?;
                let name = element
                    .CurrentName()
                    .map(|v| v.to_string())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let automation_id = element
                    .CurrentAutomationId()
                    .map(|v| v.to_string())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                // Only address-bar-like elements can yield a tracked domain, so
                // bail before paying for the (expensive) value-pattern fetch on
                // every other edit control. Same observable result as before —
                // non-address elements never contributed a domain.
                let likely = name.contains("address and search")
                    || name.contains("search or enter address")
                    || name.contains("address bar")
                    || automation_id.contains("urlbar")
                    || automation_id.contains("omnibox");
                if !likely {
                    continue;
                }
                if let Some(url_opt) = read_url_from_element(&element) {
                    CACHED_URL_BAR.with(|cell| *cell.borrow_mut() = Some((hwnd_key, element)));
                    return Ok(url_opt);
                }
            }
            Ok(None)
        }
    }

    /// Resolve `app_id` (an executable basename such as "chrome.exe") against
    /// the currently running windows and return the executable's icon as a
    /// compact 32x32 max BMP data URL. Results are cached process-wide.
    pub fn app_icon_data_url(app_id: &str) -> Option<String> {
        let wanted = app_id.trim().to_ascii_lowercase();
        if wanted.is_empty() {
            return None;
        }
        static ICON_CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
        let cache = ICON_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(guard) = cache.lock() {
            if let Some(cached) = guard.get(&wanted) {
                return cached.clone();
            }
        }
        let exe_path = get_running_windows().ok().and_then(|windows| {
            windows.into_iter().find_map(|app| {
                let by_basename = app
                    .executable_path
                    .as_deref()
                    .and_then(|path| Path::new(path).file_name()?.to_str())
                    .map(|name| name.to_ascii_lowercase() == wanted)
                    .unwrap_or(false);
                if by_basename || app.app_id == wanted {
                    app.executable_path
                } else {
                    None
                }
            })
        });
        let resolved = exe_path.as_deref().and_then(extract_icon_data_url);
        if resolved.is_some() {
            if let Ok(mut guard) = cache.lock() {
                if guard.len() >= 256 {
                    guard.clear();
                }
                guard.insert(wanted, resolved.clone());
            }
        }
        resolved
    }

    fn extract_icon_data_url(exe_path: &str) -> Option<String> {
        unsafe {
            let wide: Vec<u16> = exe_path
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let mut hicon_large = HICON(std::ptr::null_mut());
            let mut hicon_small = HICON(std::ptr::null_mut());
            let extracted = ExtractIconExW(
                PCWSTR(wide.as_ptr()),
                0,
                Some(&mut hicon_large as *mut HICON),
                Some(&mut hicon_small as *mut HICON),
                1,
            );
            if extracted == 0 {
                return None;
            }
            let target = if !hicon_small.0.is_null() { hicon_small } else { hicon_large };
            let data_url = if target.0.is_null() { None } else { icon_to_bmp_data_url(target) };
            if !hicon_large.0.is_null() {
                let _ = DestroyIcon(hicon_large);
            }
            if !hicon_small.0.is_null() {
                let _ = DestroyIcon(hicon_small);
            }
            data_url
        }
    }

    /// Convert an HICON to a 32bpp BMP data URL. The color bitmap supplies
    /// BGRA pixels; the 1bpp mask supplies transparency for legacy icons
    /// whose alpha byte is zero even where they are opaque (those pixels
    /// become fully opaque unless the mask clears them).
    unsafe fn icon_to_bmp_data_url(hicon: HICON) -> Option<String> {
        unsafe {
            let mut info = ICONINFO::default();
            if GetIconInfo(hicon, &mut info).is_err() {
                return None;
            }
            let hbm_color = info.hbmColor;
            let hbm_mask = info.hbmMask;
            let mut pixels: Option<(i32, i32, Vec<u8>)> = None;
            let mut bitmap = BITMAP::default();
            let object_bytes = if hbm_color.0.is_null() {
                0
            } else {
                GetObjectW(
                    HGDIOBJ(hbm_color.0),
                    std::mem::size_of::<BITMAP>() as i32,
                    Some(&mut bitmap as *mut BITMAP as *mut std::ffi::c_void),
                )
            };
            let fix_alpha = |bits: &mut [u8]| {
                for pixel in bits.chunks_exact_mut(4) {
                    if pixel[3] == 0 {
                        pixel[3] = 255;
                    }
                }
            };
            if object_bytes > 0
                && bitmap.bmWidth > 0
                && bitmap.bmHeight > 0
                && bitmap.bmWidth <= 256
                && bitmap.bmHeight <= 256
            {
                let width = bitmap.bmWidth;
                let height = bitmap.bmHeight;
                let dc = CreateCompatibleDC(None);
                if !dc.0.is_null() {
                    let mut color_info = BITMAPINFO::default();
                    color_info.bmiHeader.biSize =
                        std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                    color_info.bmiHeader.biWidth = width;
                    color_info.bmiHeader.biHeight = -height;
                    color_info.bmiHeader.biPlanes = 1;
                    color_info.bmiHeader.biBitCount = 32;
                    let mut color_bits =
                        vec![0u8; width as usize * height as usize * 4];
                    let rows = GetDIBits(
                        dc,
                        hbm_color,
                        0,
                        height as u32,
                        Some(color_bits.as_mut_ptr() as *mut std::ffi::c_void),
                        &mut color_info,
                        DIB_RGB_COLORS,
                    );
                    if rows > 0 {
                        let mut mask_applied = false;
                        if !hbm_mask.0.is_null() {
                            let stride = ((width as usize + 31) / 32) * 4;
                            let mut mask_info = BITMAPINFO::default();
                            mask_info.bmiHeader.biSize =
                                std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                            mask_info.bmiHeader.biWidth = width;
                            mask_info.bmiHeader.biHeight = -height;
                            mask_info.bmiHeader.biPlanes = 1;
                            mask_info.bmiHeader.biBitCount = 1;
                            let mut mask_bits =
                                vec![0u8; stride * height as usize];
                            let mask_rows = GetDIBits(
                                dc,
                                hbm_mask,
                                0,
                                height as u32,
                                Some(
                                    mask_bits.as_mut_ptr() as *mut std::ffi::c_void,
                                ),
                                &mut mask_info,
                                DIB_RGB_COLORS,
                            );
                            if mask_rows > 0 {
                                for y in 0..height as usize {
                                    for x in 0..width as usize {
                                        let masked = (mask_bits[y * stride + x / 8]
                                            >> (7 - (x % 8)))
                                            & 1
                                            == 1;
                                        let idx = (y * width as usize + x) * 4;
                                        if masked {
                                            color_bits[idx] = 0;
                                            color_bits[idx + 1] = 0;
                                            color_bits[idx + 2] = 0;
                                            color_bits[idx + 3] = 0;
                                        } else if color_bits[idx + 3] == 0 {
                                            color_bits[idx + 3] = 255;
                                        }
                                    }
                                }
                                mask_applied = true;
                            }
                        }
                        if !mask_applied {
                            fix_alpha(&mut color_bits);
                        }
                        pixels = Some((width, height, color_bits));
                    }
                    let _ = DeleteDC(dc);
                }
            }
            if !hbm_color.0.is_null() {
                let _ = DeleteObject(HGDIOBJ(hbm_color.0));
            }
            if !hbm_mask.0.is_null() {
                let _ = DeleteObject(HGDIOBJ(hbm_mask.0));
            }
            let (raw_w, raw_h, raw_bits) = pixels?;
            let (width, height, color_bits) = if raw_w > 32 || raw_h > 32 {
                let tw = 32usize;
                let th = 32usize;
                let sw = raw_w as usize;
                let sh = raw_h as usize;
                let mut down = vec![0u8; tw * th * 4];
                for y in 0..th {
                    let sy = (y * sh) / th;
                    for x in 0..tw {
                        let sx = (x * sw) / tw;
                        let src = (sy * sw + sx) * 4;
                        let dst = (y * tw + x) * 4;
                        down[dst..dst + 4].copy_from_slice(&raw_bits[src..src + 4]);
                    }
                }
                (tw as i32, th as i32, down)
            } else {
                (raw_w, raw_h, raw_bits)
            };
            let mut bmp = Vec::with_capacity(54 + color_bits.len());
            bmp.extend_from_slice(b"BM");
            bmp.extend_from_slice(&(54u32 + color_bits.len() as u32).to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(&54u32.to_le_bytes());
            bmp.extend_from_slice(&40u32.to_le_bytes());
            bmp.extend_from_slice(&width.to_le_bytes());
            bmp.extend_from_slice(&(-height).to_le_bytes());
            bmp.extend_from_slice(&1u16.to_le_bytes());
            bmp.extend_from_slice(&32u16.to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(&(color_bits.len() as u32).to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(&color_bits);
            use base64::Engine as _;
            Some(format!(
                "data:image/bmp;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&bmp)
            ))
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub fn capture_foreground(_: bool) -> Result<Option<CapturedWindow>, String> {
        Ok(None)
    }
    pub fn idle_millis() -> Result<u64, String> { Ok(0) }
    pub fn minimize_foreground() -> Result<(), String> {
        Ok(())
    }
    pub fn foreground_window() -> Option<isize> {
        None
    }
    pub fn browser_window_identity(_: isize) -> Option<BrowserWindowIdentity> {
        None
    }
    pub fn get_browser_windows() -> Result<Vec<BrowserWindowIdentity>, String> {
        Ok(Vec::new())
    }
    pub fn request_browser_window_close(_: isize, _: u32, _: &str) -> Result<(), String> {
        Err("Browser window close is only available on Windows".into())
    }
    pub fn window_rect(_: isize) -> Option<(i32, i32, i32, i32)> {
        None
    }
    pub fn minimize_window(_: isize) -> Result<(), String> {
        Ok(())
    }
    pub fn show_nonactivating_topmost(_: isize) -> Result<(), String> {
        Ok(())
    }
    pub fn focus_window(_: isize) {}
    pub fn get_running_windows() -> Result<Vec<RunningApp>, String> {
        Ok(Vec::new())
    }
    pub fn app_icon_data_url(_: &str) -> Option<String> {
        None
    }
}
pub use platform::{
    app_icon_data_url, browser_window_identity, capture_foreground, focus_window,
    foreground_window, get_browser_windows, get_running_windows, idle_millis,
    minimize_foreground, minimize_window, request_browser_window_close,
    show_nonactivating_topmost, window_rect,
};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalizes_without_paths() {
        assert_eq!(
            normalized_domain("https://www.YouTube.com/watch?v=secret"),
            Some("youtube.com".into())
        );
        assert_eq!(
            normalized_domain("reddit.com/r/rust"),
            Some("reddit.com".into())
        );
    }
    #[test]
    fn rejects_search_and_files() {
        assert_eq!(normalized_domain("cats doing things"), None);
        assert_eq!(normalized_domain("file:///C:/private.txt"), None);
    }
    #[test]
    fn ignores_focused_address_bar_candidates_but_tracks_committed_values() {
        assert_eq!(committed_browser_url("x.com", true), None);
        assert_eq!(committed_browser_url("x.com", false).as_deref().and_then(normalized_domain), Some("x.com".into()));
        assert_eq!(committed_browser_url("chrome://extensions/", true), None);
        assert_eq!(committed_browser_url("chrome://extensions/", false), Some("chrome://extensions/".into()));
    }

    #[test]
    fn recognizes_chromium_extension_settings_urls_only() {
        assert!(is_extension_settings_url("chrome://extensions/"));
        assert!(is_extension_settings_url("chrome://extensions"));
        assert!(is_extension_settings_url(
            "chrome://extensions/?id=fkkpmoiageeieaoplphafmhjkkdadcnf"
        ));
        assert!(is_extension_settings_url("edge://extensions/"));
        assert!(is_extension_settings_url("brave://extensions/"));
        assert!(is_extension_settings_url("vivaldi://extensions/"));
        assert!(is_extension_settings_url("opera://extensions/"));
        assert!(is_extension_settings_url("arc://extensions/"));

        assert!(!is_extension_settings_url(""));
        assert!(!is_extension_settings_url("https://www.youtube.com/"));
        assert!(!is_extension_settings_url("https://extensions/"));
        assert!(!is_extension_settings_url("chrome://settings/"));
        assert!(!is_extension_settings_url("chrome://newtab/"));
        assert!(!is_extension_settings_url("chrome://extensions/ extra"));
    }
    #[test]
    fn recognizes_browsers() {
        assert!(is_supported_browser("MSEDGE.EXE"));
        assert!(is_supported_browser("firefox.exe"));
        assert!(!is_supported_browser("notepad.exe"));
    }
}
