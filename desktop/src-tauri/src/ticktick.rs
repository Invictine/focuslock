use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};
use reqwest::blocking::Client;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;
use url::{form_urlencoded, Url};
use uuid::Uuid;

const TICKTICK_AUTHORIZE_URL: &str = "https://ticktick.com/oauth/authorize";
const TICKTICK_TOKEN_URL: &str = "https://ticktick.com/oauth/token";
const TICKTICK_API_BASE: &str = "https://api.ticktick.com";
const TICKTICK_SCOPES: &str = "tasks:read tasks:write";
const DEFAULT_REDIRECT_PORT: u16 = 8080;
const FALLBACK_REDIRECT_PORTS: [u16; 5] = [8081, 8082, 8083, 8084, 8085];
const OAUTH_LISTENER_TIMEOUT_SECS: u64 = 180;
const MAX_PROJECTS_TO_FETCH: usize = 30;
const MAX_FOCUS_SESSION_MINUTES: i64 = 480;
const MAX_WORKER_THREADS: usize = 6;

#[derive(Default)]
pub struct TickTickOAuthRuntime {
    inner: Mutex<Option<ActiveOAuthFlow>>,
}

struct ActiveOAuthFlow {
    flow_id: String,
    expected_state: String,
    redirect_uri: String,
    client_id: String,
    client_secret: String,
    cancel: Arc<AtomicBool>,
    result: Arc<Mutex<OAuthFlowProgress>>,
}

#[derive(Clone, Debug)]
enum OAuthFlowProgress {
    Pending,
    Completed(TickTickConnectionPayload),
    Failed(String),
    Cancelled,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TickTickConnectionPayload {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<i64>,
    pub user_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TickTickVerifyResult {
    pub valid: bool,
    pub user_name: String,
    pub projects_count: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TickTickOAuthStartResult {
    pub flow_id: String,
    pub authorize_url: String,
    pub redirect_uri: String,
    pub state: String,
    pub browser_opened: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TickTickOAuthPollResult {
    pub status: String,
    pub connection: Option<TickTickConnectionPayload>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TickTickFocusSessionPayload {
    pub record_id: String,
    pub focus_type: u8,
    pub title: String,
    pub duration_minutes: i64,
    pub timestamp: i64,
    pub project_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TickTickTaskItem {
    pub id: String,
    pub title: String,
    pub project_id: String,
    pub project_name: String,
    pub status: i32,
    pub priority: i32,
    pub completed_millis: Option<i64>,
    pub due_millis: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TickTickSyncPayload {
    pub expired_or_unauthorized: bool,
    pub error: Option<String>,
    pub focus_sessions: Vec<TickTickFocusSessionPayload>,
    pub focus_available: bool,
    pub projects_count: usize,
    pub completed_today_count: usize,
    pub completed_today: Vec<TickTickTaskItem>,
    pub open_tasks: Vec<TickTickTaskItem>,
    pub fetched_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ParsedOAuthCallback {
    code: String,
    state: Option<String>,
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn http_client() -> Result<Client, String> {
    static CLIENT: std::sync::OnceLock<Result<Client, String>> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .timeout(Duration::from_secs(15))
                .user_agent("FocusLock-Desktop/0.7")
                .build()
                .map_err(|err| format!("Could not build HTTP client: {err}"))
        })
        .clone()
}

fn build_authorize_url(client_id: &str, redirect_uri: &str, state: &str) -> Result<String, String> {
    let mut url = Url::parse(TICKTICK_AUTHORIZE_URL)
        .map_err(|err| format!("Invalid TickTick authorize URL: {err}"))?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id.trim())
        .append_pair("scope", TICKTICK_SCOPES)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", state);
    Ok(url.to_string())
}

fn bind_loopback_listener() -> Result<(TcpListener, u16), String> {
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", DEFAULT_REDIRECT_PORT)) {
        return Ok((listener, DEFAULT_REDIRECT_PORT));
    }
    for port in FALLBACK_REDIRECT_PORTS {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            return Ok((listener, port));
        }
    }
    Err(
        "Could not bind local OAuth callback port 127.0.0.1:8080 (or 8081-8085). Close the conflicting listener or connect with a TickTick personal token."
            .to_string(),
    )
}

fn parse_manual_callback(raw_input: &str) -> Result<ParsedOAuthCallback, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err("Paste the redirected browser URL or authorization code first.".to_string());
    }

    if trimmed.contains("://") {
        let parsed = Url::parse(trimmed).map_err(|_| {
            "Could not parse that redirect URL. Paste the full http://127.0.0.1:8080/?code=... URL or just the code."
                .to_string()
        })?;
        return extract_code_and_state(parsed.query_pairs());
    }

    if trimmed.contains('=') || trimmed.starts_with('?') {
        let query = trimmed.trim_start_matches('?');
        let parsed = Url::parse(&format!("http://127.0.0.1/?{query}"))
            .map_err(|_| "Could not read query parameters from the pasted value.".to_string())?;
        return extract_code_and_state(parsed.query_pairs());
    }

    if trimmed.chars().any(|ch| ch.is_whitespace()) {
        return Err("Authorization code cannot contain spaces.".to_string());
    }

    Ok(ParsedOAuthCallback {
        code: trimmed.to_string(),
        state: None,
    })
}

fn extract_code_and_state<'a>(
    pairs: impl Iterator<Item = (std::borrow::Cow<'a, str>, std::borrow::Cow<'a, str>)>,
) -> Result<ParsedOAuthCallback, String> {
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut err_code: Option<String> = None;
    let mut err_desc: Option<String> = None;

    for (k, v) in pairs {
        match k.as_ref() {
            "code" if !v.trim().is_empty() => code = Some(v.trim().to_string()),
            "state" if !v.trim().is_empty() => state = Some(v.trim().to_string()),
            "error" if !v.trim().is_empty() => err_code = Some(v.trim().to_string()),
            "error_description" if !v.trim().is_empty() => {
                err_desc = Some(v.trim().to_string())
            }
            _ => {}
        }
    }

    if let Some(err) = err_code {
        let detail = err_desc.unwrap_or_else(|| err.clone());
        return Err(format!("TickTick authorization failed: {detail}"));
    }

    let code = code.ok_or_else(|| {
        "No authorization code was found in that TickTick callback URL.".to_string()
    })?;
    Ok(ParsedOAuthCallback { code, state })
}

fn send_http_response(mut stream: TcpStream, status: &str, title: &str, message: &str) {
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title>\
        <style>body{{margin:0;min-height:100vh;display:grid;place-items:center;\
        background:#111111;color:#eeeeec;font-family:Inter,system-ui,sans-serif;padding:24px;}}\
        .card{{max-width:420px;background:#181818;border:1px solid #2b2b2b;border-radius:12px;\
        padding:24px 26px;text-align:center;}}h1{{margin:0 0 10px;font-size:18px;}}\
        p{{margin:0;color:#b2b2ae;font-size:14px;line-height:1.5;}}</style></head>\
        <body><div class=\"card\"><h1>{title}</h1><p>{message}</p></div></body></html>"
    );
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn read_request_target(stream: &mut TcpStream) -> Option<String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buf = [0u8; 4096];
    let mut collected = Vec::new();
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                collected.extend_from_slice(&buf[..n]);
                if collected.windows(4).any(|w| w == b"\r\n\r\n") || collected.len() >= 16_384 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&collected);
    let first_line = text.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let _method = parts.next()?;
    let target = parts.next()?;
    Some(target.to_string())
}

fn exchange_code_for_token(
    client: &Client,
    client_id: &str,
    client_secret: &str,
    code: &str,
    redirect_uri: &str,
) -> Result<TickTickConnectionPayload, String> {
    let auth = BASE64.encode(format!("{client_id}:{client_secret}"));
    let form = form_urlencoded::Serializer::new(String::new())
        .append_pair("client_id", client_id)
        .append_pair("client_secret", client_secret)
        .append_pair("code", code)
        .append_pair("grant_type", "authorization_code")
        .append_pair("scope", TICKTICK_SCOPES)
        .append_pair("redirect_uri", redirect_uri)
        .finish();

    let resp = client
        .post(TICKTICK_TOKEN_URL)
        .header(AUTHORIZATION, format!("Basic {auth}"))
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .map_err(|err| format!("Could not reach TickTick OAuth server: {err}"))?;

    parse_token_response(resp, None, client)
}

fn refresh_oauth_token_blocking(
    client: &Client,
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
) -> Result<TickTickConnectionPayload, String> {
    let auth = BASE64.encode(format!("{client_id}:{client_secret}"));
    let form = form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "refresh_token")
        .append_pair("refresh_token", refresh_token)
        .finish();

    let resp = client
        .post(TICKTICK_TOKEN_URL)
        .header(AUTHORIZATION, format!("Basic {auth}"))
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .map_err(|err| format!("Could not reach TickTick to refresh session: {err}"))?;

    parse_token_response(resp, Some(refresh_token), client)
}

fn parse_token_response(
    resp: reqwest::blocking::Response,
    existing_refresh_token: Option<&str>,
    client: &Client,
) -> Result<TickTickConnectionPayload, String> {
    let status = resp.status();
    let body_text = resp.text().unwrap_or_default();
    if !status.is_success() {
        let code = status.as_u16();
        let prefix = if code == 400 || code == 401 || code == 403 {
            "REAUTH_REQUIRED: "
        } else {
            ""
        };
        let snippet: String = body_text.trim().chars().take(180).collect();
        return Err(format!(
            "{prefix}TickTick token request failed (HTTP {code}){}",
            if snippet.is_empty() {
                String::new()
            } else {
                format!(": {snippet}")
            }
        ));
    }

    let json: Value = serde_json::from_str(&body_text)
        .map_err(|err| format!("Invalid JSON from TickTick token endpoint: {err}"))?;
    let access_token = json
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "TickTick token response omitted access_token.".to_string())?
        .to_string();
    let refresh_token = json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| existing_refresh_token.map(ToOwned::to_owned));
    let expires_in = json.get("expires_in").and_then(|v| v.as_i64());
    let expires_at = expires_in
        .filter(|&secs| secs > 0)
        .map(|secs| now_epoch_ms().saturating_add(secs.saturating_mul(1000)));

    let user_name = resolve_user_display_name(client, &access_token).ok();
    Ok(TickTickConnectionPayload {
        access_token,
        refresh_token,
        expires_at,
        user_name,
    })
}

fn resolve_user_display_name(client: &Client, access_token: &str) -> Result<String, String> {
    let profile_url = format!("{TICKTICK_API_BASE}/open/v1/user/profile");
    if let Ok(resp) = client
        .get(&profile_url)
        .header(AUTHORIZATION, format!("Bearer {access_token}"))
        .send()
    {
        if resp.status().is_success() {
            if let Ok(json) = resp.json::<Value>() {
                for key in ["displayName", "username", "name", "email"] {
                    if let Some(name) = json
                        .get(key)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        return Ok(name.to_string());
                    }
                }
            }
        }
    }

    let projects = fetch_projects_list(client, access_token)?;
    Ok(format!("TickTick ({} projects)", projects.len()))
}

#[derive(Clone, Debug)]
struct ProjectMeta {
    id: String,
    name: String,
}

fn fetch_projects_list(client: &Client, access_token: &str) -> Result<Vec<ProjectMeta>, String> {
    let url = format!("{TICKTICK_API_BASE}/open/v1/project");
    let resp = client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {access_token}"))
        .send()
        .map_err(|err| format!("Could not reach TickTick API: {err}"))?;

    let status = resp.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(format!(
            "TICKTICK_UNAUTHORIZED: TickTick rejected credentials (HTTP {}).",
            status.as_u16()
        ));
    }
    if !status.is_success() {
        return Err(format!(
            "TickTick project fetch failed with HTTP {}.",
            status.as_u16()
        ));
    }

    let json: Value = resp
        .json()
        .map_err(|err| format!("Could not parse TickTick projects: {err}"))?;
    let arr = json
        .as_array()
        .ok_or_else(|| "Unexpected project list shape from TickTick.".to_string())?;

    let mut out = Vec::new();
    for item in arr {
        if item.get("closed").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let Some(id) = item
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Inbox")
            .to_string();
        out.push(ProjectMeta {
            id: id.to_string(),
            name,
        });
        if out.len() >= MAX_PROJECTS_TO_FETCH {
            break;
        }
    }
    Ok(out)
}

pub(crate) fn parse_ticktick_timestamp_ms(val: Option<&Value>) -> Option<i64> {
    let val = val?;
    if let Some(num) = val.as_i64() {
        if num <= 0 {
            return None;
        }
        return Some(if num < 10_000_000_000 {
            num.saturating_mul(1000)
        } else {
            num
        });
    }
    if let Some(num) = val.as_f64() {
        if !num.is_finite() || num <= 0.0 {
            return None;
        }
        let int_num = num as i64;
        return Some(if int_num < 10_000_000_000 {
            int_num.saturating_mul(1000)
        } else {
            int_num
        });
    }
    let raw = val.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }

    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return Some(dt.timestamp_millis());
    }

    for fmt in [
        "%Y-%m-%dT%H:%M:%S%.f%z",
        "%Y-%m-%dT%H:%M:%S%z",
        "%Y-%m-%d %H:%M:%S%.f%z",
        "%Y-%m-%d %H:%M:%S%z",
    ] {
        if let Ok(dt) = DateTime::parse_from_str(raw, fmt) {
            return Some(dt.timestamp_millis());
        }
    }

    for fmt in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(raw, fmt) {
            return Some(Utc.from_utc_datetime(&naive).timestamp_millis());
        }
    }

    if let Ok(date) = NaiveDate::parse_from_str(raw, "%Y-%m-%d") {
        let naive = date.and_hms_opt(0, 0, 0)?;
        return Some(Utc.from_utc_datetime(&naive).timestamp_millis());
    }

    None
}

fn format_ticktick_query_utc(epoch_ms: i64) -> String {
    Utc.timestamp_millis_opt(epoch_ms)
        .single()
        .unwrap_or_else(Utc::now)
        .format("%Y-%m-%dT%H:%M:%SZ")
        .to_string()
}

/// Normalizes a raw TickTick `/open/v1/focus` duration into seconds, handling API
/// responses that report seconds vs milliseconds relative to `end - start`.
pub(crate) fn normalize_focus_duration_seconds(
    raw_duration: Option<i64>,
    start_ms: i64,
    end_ms: i64,
) -> i64 {
    let elapsed_seconds = ((end_ms - start_ms).max(0)) / 1000;
    match raw_duration {
        Some(raw) if raw > 0 => {
            if elapsed_seconds > 0 {
                let as_seconds = raw;
                let as_millis_to_seconds = raw / 1000;
                let diff_seconds = (as_seconds - elapsed_seconds).abs();
                let diff_millis = (as_millis_to_seconds - elapsed_seconds).abs();
                if diff_millis < diff_seconds {
                    as_millis_to_seconds.max(1)
                } else {
                    as_seconds
                }
            } else if raw > 86_400 {
                (raw / 1000).max(1)
            } else {
                raw
            }
        }
        _ => elapsed_seconds,
    }
}

pub(crate) fn parse_focus_sessions_json(
    json: &Value,
    focus_type: u8,
    completed_since_ms: i64,
    now_ms: i64,
) -> Vec<TickTickFocusSessionPayload> {
    let items: Option<&Vec<Value>> = json
        .as_array()
        .or_else(|| json.get("data").and_then(|v| v.as_array()))
        .or_else(|| json.get("records").and_then(|v| v.as_array()));

    let Some(items) = items else {
        return Vec::new();
    };

    let future_cap = now_ms.saturating_add(5 * 60_000);
    let mut out = Vec::with_capacity(items.len());

    for item in items {
        let id = item
            .get("id")
            .and_then(|v| {
                v.as_str()
                    .map(str::trim)
                    .map(ToOwned::to_owned)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            })
            .filter(|s| !s.is_empty());
        let Some(id) = id else {
            continue;
        };

        let Some(start_ms) = parse_ticktick_timestamp_ms(item.get("startTime")) else {
            continue;
        };
        // Unfinished sessions omit endTime and must never grant focus credit.
        let Some(end_ms) = parse_ticktick_timestamp_ms(item.get("endTime")) else {
            continue;
        };
        if end_ms < start_ms || end_ms < completed_since_ms || end_ms > future_cap {
            continue;
        }

        let raw_duration = item
            .get("duration")
            .or_else(|| item.get("focusDuration"))
            .or_else(|| item.get("totalDuration"))
            .and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_f64().filter(|n| n.is_finite()).map(|n| n.round() as i64))
            });
        let duration_seconds = normalize_focus_duration_seconds(raw_duration, start_ms, end_ms);
        let duration_minutes = duration_seconds / 60;
        if duration_minutes < 1 {
            continue;
        }
        let duration_minutes = duration_minutes.min(MAX_FOCUS_SESSION_MINUTES);

        let first_task = item
            .get("tasks")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first());

        let title = first_task
            .and_then(|t| t.get("title").and_then(|v| v.as_str()))
            .or_else(|| item.get("taskTitle").and_then(|v| v.as_str()))
            .or_else(|| item.get("title").and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if focus_type == 0 {
                    "TickTick Pomo"
                } else {
                    "TickTick Focus"
                }
            })
            .to_string();

        let project_name = first_task
            .and_then(|t| t.get("projectName").and_then(|v| v.as_str()))
            .or_else(|| item.get("projectName").and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        out.push(TickTickFocusSessionPayload {
            record_id: format!("ticktick_focus_{focus_type}_{id}"),
            focus_type,
            title,
            duration_minutes,
            timestamp: end_ms,
            project_name,
        });
    }

    out
}

fn fetch_focus_sessions_for_type(
    client: &Client,
    access_token: &str,
    focus_type: u8,
    from_iso: &str,
    to_iso: &str,
    completed_since_ms: i64,
    now_ms: i64,
) -> Result<Vec<TickTickFocusSessionPayload>, String> {
    let mut url = Url::parse(&format!("{TICKTICK_API_BASE}/open/v1/focus"))
        .map_err(|err| format!("Invalid TickTick focus URL: {err}"))?;
    url.query_pairs_mut()
        .append_pair("from", from_iso)
        .append_pair("to", to_iso)
        .append_pair("type", &focus_type.to_string());

    let resp = client
        .get(url)
        .header(AUTHORIZATION, format!("Bearer {access_token}"))
        .send()
        .map_err(|err| format!("Could not fetch TickTick focus sessions: {err}"))?;

    let status = resp.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(format!(
            "TICKTICK_UNAUTHORIZED: TickTick focus API rejected token (HTTP {}).",
            status.as_u16()
        ));
    }
    if !status.is_success() {
        return Err(format!(
            "TickTick focus endpoint returned HTTP {}.",
            status.as_u16()
        ));
    }

    let json: Value = resp
        .json()
        .map_err(|err| format!("Invalid TickTick focus JSON: {err}"))?;
    Ok(parse_focus_sessions_json(
        &json,
        focus_type,
        completed_since_ms,
        now_ms,
    ))
}

fn fetch_project_tasks(
    client: &Client,
    access_token: &str,
    project: &ProjectMeta,
) -> Result<Vec<TickTickTaskItem>, String> {
    let url = format!("{TICKTICK_API_BASE}/open/v1/project/{}/data", project.id);
    let resp = client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {access_token}"))
        .send()
        .map_err(|err| format!("Could not fetch tasks for {}: {err}", project.name))?;

    let status = resp.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(format!(
            "TICKTICK_UNAUTHORIZED: TickTick tasks API rejected token (HTTP {}).",
            status.as_u16()
        ));
    }
    if !status.is_success() {
        return Err(format!(
            "TickTick project {} data returned HTTP {}.",
            project.name,
            status.as_u16()
        ));
    }

    let json: Value = resp
        .json()
        .map_err(|err| format!("Invalid project task JSON: {err}"))?;
    let Some(tasks) = json.get("tasks").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };

    let mut parsed = Vec::with_capacity(tasks.len());
    for task in tasks {
        let Some(id) = task
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(title) = task
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let status = task.get("status").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let priority = task.get("priority").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let completed_millis = parse_ticktick_timestamp_ms(task.get("completedTime"));
        let due_millis = parse_ticktick_timestamp_ms(task.get("dueDate"));

        parsed.push(TickTickTaskItem {
            id: id.to_string(),
            title: title.to_string(),
            project_id: project.id.clone(),
            project_name: project.name.clone(),
            status,
            priority,
            completed_millis,
            due_millis,
        });
    }
    Ok(parsed)
}

#[tauri::command]
pub async fn ticktick_verify_token(access_token: String) -> Result<TickTickVerifyResult, String> {
    let trimmed = access_token.trim().to_string();
    if trimmed.is_empty() {
        return Err("Enter a TickTick access token first.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let client = http_client()?;
        let projects = fetch_projects_list(&client, &trimmed)?;
        let user_name = resolve_user_display_name(&client, &trimmed)
            .unwrap_or_else(|_| format!("TickTick ({} projects)", projects.len()));
        Ok(TickTickVerifyResult {
            valid: true,
            user_name,
            projects_count: Some(projects.len()),
        })
    })
    .await
    .map_err(|err| format!("Verification task failed: {err}"))?
}

#[tauri::command]
pub async fn ticktick_start_oauth(
    client_id: String,
    client_secret: String,
    runtime: State<'_, TickTickOAuthRuntime>,
) -> Result<TickTickOAuthStartResult, String> {
    let cid = client_id.trim().to_string();
    let csec = client_secret.trim().to_string();
    if cid.is_empty() || csec.is_empty() {
        return Err(
            "TickTick OAuth requires both Client ID and Client Secret on this build. Enter them in OAuth settings or use a Personal Token."
                .to_string(),
        );
    }

    let (listener, port) = bind_loopback_listener()?;
    listener
        .set_nonblocking(true)
        .map_err(|err| format!("Could not configure OAuth listener: {err}"))?;

    let redirect_uri = format!("http://127.0.0.1:{port}/");
    let state_token = Uuid::new_v4().simple().to_string();
    let flow_id = Uuid::new_v4().simple().to_string();
    let authorize_url = build_authorize_url(&cid, &redirect_uri, &state_token)?;

    let cancel = Arc::new(AtomicBool::new(false));
    let result = Arc::new(Mutex::new(OAuthFlowProgress::Pending));

    {
        let mut guard = runtime
            .inner
            .lock()
            .map_err(|_| "Could not access OAuth state.".to_string())?;
        if let Some(prev) = guard.take() {
            prev.cancel.store(true, Ordering::SeqCst);
        }
        *guard = Some(ActiveOAuthFlow {
            flow_id: flow_id.clone(),
            expected_state: state_token.clone(),
            redirect_uri: redirect_uri.clone(),
            client_id: cid.clone(),
            client_secret: csec.clone(),
            cancel: Arc::clone(&cancel),
            result: Arc::clone(&result),
        });
    }

    let expected_state = state_token.clone();
    let thread_redirect_uri = redirect_uri.clone();
    std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(OAUTH_LISTENER_TIMEOUT_SECS);
        while !cancel.load(Ordering::SeqCst) {
            if Instant::now() >= deadline {
                if let Ok(mut guard) = result.lock() {
                    if matches!(*guard, OAuthFlowProgress::Pending) {
                        *guard = OAuthFlowProgress::Failed(
                            "Timed out waiting for TickTick browser authorization.".to_string(),
                        );
                    }
                }
                break;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let Some(target) = read_request_target(&mut stream) else {
                        continue;
                    };
                    if target.starts_with("/favicon.ico") {
                        send_http_response(stream, "404 Not Found", "Not Found", "");
                        continue;
                    }
                    let Ok(parsed) =
                        Url::parse(&format!("http://127.0.0.1:{port}{target}"))
                    else {
                        send_http_response(
                            stream,
                            "400 Bad Request",
                            "Invalid callback",
                            "Could not read authorization parameters from TickTick.",
                        );
                        continue;
                    };
                    match extract_code_and_state(parsed.query_pairs()) {
                        Ok(cb) => {
                            if cb.state.as_deref() != Some(expected_state.as_str()) {
                                send_http_response(
                                    stream,
                                    "400 Bad Request",
                                    "Authorization mismatch",
                                    "The authorization state did not match this FocusLock request. Please start sign-in again.",
                                );
                                if let Ok(mut guard) = result.lock() {
                                    *guard = OAuthFlowProgress::Failed(
                                        "TickTick OAuth state mismatch. Please retry.".to_string(),
                                    );
                                }
                                break;
                            }
                            send_http_response(
                                stream,
                                "200 OK",
                                "TickTick connected",
                                "Authorization succeeded. Return to FocusLock Desktop to finish syncing.",
                            );
                            let exchanged = http_client().and_then(|client| {
                                exchange_code_for_token(
                                    &client,
                                    &cid,
                                    &csec,
                                    &cb.code,
                                    &thread_redirect_uri,
                                )
                            });
                            if let Ok(mut guard) = result.lock() {
                                *guard = match exchanged {
                                    Ok(conn) => OAuthFlowProgress::Completed(conn),
                                    Err(err) => OAuthFlowProgress::Failed(err),
                                };
                            }
                            break;
                        }
                        Err(err) => {
                            send_http_response(
                                stream,
                                "400 Bad Request",
                                "TickTick connection error",
                                &err,
                            );
                            if let Ok(mut guard) = result.lock() {
                                *guard = OAuthFlowProgress::Failed(err);
                            }
                            break;
                        }
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(120));
                }
                Err(err) => {
                    if let Ok(mut guard) = result.lock() {
                        if matches!(*guard, OAuthFlowProgress::Pending) {
                            *guard = OAuthFlowProgress::Failed(format!(
                                "OAuth loopback listener error: {err}"
                            ));
                        }
                    }
                    break;
                }
            }
        }
    });

    let browser_opened = open::that(&authorize_url).is_ok();
    Ok(TickTickOAuthStartResult {
        flow_id,
        authorize_url,
        redirect_uri,
        state: state_token,
        browser_opened,
    })
}

#[tauri::command]
pub fn ticktick_poll_oauth(
    flow_id: String,
    runtime: State<'_, TickTickOAuthRuntime>,
) -> Result<TickTickOAuthPollResult, String> {
    let guard = runtime
        .inner
        .lock()
        .map_err(|_| "Could not read OAuth state.".to_string())?;
    let Some(flow) = guard.as_ref().filter(|f| f.flow_id == flow_id) else {
        return Ok(TickTickOAuthPollResult {
            status: "cancelled".to_string(),
            connection: None,
            error: Some("No active OAuth flow.".to_string()),
        });
    };
    let progress = flow
        .result
        .lock()
        .map_err(|_| "Could not read OAuth progress.".to_string())?
        .clone();
    Ok(match progress {
        OAuthFlowProgress::Pending => TickTickOAuthPollResult {
            status: "pending".to_string(),
            connection: None,
            error: None,
        },
        OAuthFlowProgress::Completed(conn) => TickTickOAuthPollResult {
            status: "completed".to_string(),
            connection: Some(conn),
            error: None,
        },
        OAuthFlowProgress::Failed(err) => TickTickOAuthPollResult {
            status: "failed".to_string(),
            connection: None,
            error: Some(err),
        },
        OAuthFlowProgress::Cancelled => TickTickOAuthPollResult {
            status: "cancelled".to_string(),
            connection: None,
            error: None,
        },
    })
}

#[tauri::command]
pub async fn ticktick_complete_oauth_manual(
    flow_id: Option<String>,
    input: String,
    client_id: Option<String>,
    client_secret: Option<String>,
    runtime: State<'_, TickTickOAuthRuntime>,
) -> Result<TickTickConnectionPayload, String> {
    let callback = parse_manual_callback(&input)?;

    let (cid, csec, redirect_uri, expected_state) = {
        let mut guard = runtime
            .inner
            .lock()
            .map_err(|_| "Could not access OAuth state.".to_string())?;
        let active = guard.as_ref().filter(|f| {
            flow_id
                .as_deref()
                .map(|id| f.flow_id == id)
                .unwrap_or(true)
        });
        let (cid, csec, redirect_uri, expected_state) = if let Some(flow) = active {
            (
                client_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&flow.client_id)
                    .to_string(),
                client_secret
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&flow.client_secret)
                    .to_string(),
                flow.redirect_uri.clone(),
                Some(flow.expected_state.clone()),
            )
        } else {
            (
                client_id.unwrap_or_default().trim().to_string(),
                client_secret.unwrap_or_default().trim().to_string(),
                format!("http://127.0.0.1:{DEFAULT_REDIRECT_PORT}/"),
                None,
            )
        };
        if let Some(prev) = guard.take() {
            prev.cancel.store(true, Ordering::SeqCst);
        }
        (cid, csec, redirect_uri, expected_state)
    };

    if let (Some(expected), Some(actual)) = (expected_state.as_deref(), callback.state.as_deref()) {
        if expected != actual {
            return Err(
                "That callback URL belonged to a different sign-in attempt. Start TickTick sign-in again."
                    .to_string(),
            );
        }
    }
    if cid.is_empty() || csec.is_empty() {
        return Err("Enter your TickTick OAuth Client ID and Client Secret first.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let client = http_client()?;
        exchange_code_for_token(&client, &cid, &csec, &callback.code, &redirect_uri)
    })
    .await
    .map_err(|err| format!("OAuth code exchange failed: {err}"))?
}

#[tauri::command]
pub fn ticktick_cancel_oauth(
    flow_id: Option<String>,
    runtime: State<'_, TickTickOAuthRuntime>,
) -> Result<(), String> {
    let mut guard = runtime
        .inner
        .lock()
        .map_err(|_| "Could not access OAuth state.".to_string())?;
    let matches = guard
        .as_ref()
        .map(|f| flow_id.as_deref().map(|id| f.flow_id == id).unwrap_or(true))
        .unwrap_or(false);
    if matches {
        if let Some(flow) = guard.take() {
            flow.cancel.store(true, Ordering::SeqCst);
            if let Ok(mut progress) = flow.result.lock() {
                if matches!(*progress, OAuthFlowProgress::Pending) {
                    *progress = OAuthFlowProgress::Cancelled;
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn ticktick_refresh_token(
    client_id: String,
    client_secret: String,
    refresh_token: String,
) -> Result<TickTickConnectionPayload, String> {
    let cid = client_id.trim().to_string();
    let csec = client_secret.trim().to_string();
    let rtok = refresh_token.trim().to_string();
    if cid.is_empty() || csec.is_empty() || rtok.is_empty() {
        return Err("Missing OAuth credentials to refresh the TickTick session.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let client = http_client()?;
        refresh_oauth_token_blocking(&client, &cid, &csec, &rtok)
    })
    .await
    .map_err(|err| format!("Token refresh task failed: {err}"))?
}

#[tauri::command]
pub async fn ticktick_fetch_sync_data(
    access_token: String,
    completed_since_ms: i64,
    start_of_today_ms: i64,
    now_ms: i64,
) -> Result<TickTickSyncPayload, String> {
    let token = access_token.trim().to_string();
    if token.is_empty() {
        return Err("TickTick access token is missing.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let client = http_client()?;
        let effective_now = if now_ms > 0 { now_ms } else { now_epoch_ms() };

        // Query 24 hours earlier than completed_since_ms so overnight sessions ending
        // inside the requested window are returned reliably.
        let query_from_ms = completed_since_ms
            .min(effective_now)
            .saturating_sub(24 * 60 * 60 * 1000);
        let from_iso = format_ticktick_query_utc(query_from_ms);
        let to_iso = format_ticktick_query_utc(effective_now.saturating_add(60_000));

        let projects = match fetch_projects_list(&client, &token) {
            Ok(list) => list,
            Err(err) if err.starts_with("TICKTICK_UNAUTHORIZED:") => {
                return Ok(TickTickSyncPayload {
                    expired_or_unauthorized: true,
                    error: Some(err.trim_start_matches("TICKTICK_UNAUTHORIZED:").trim().to_string()),
                    focus_sessions: Vec::new(),
                    focus_available: false,
                    projects_count: 0,
                    completed_today_count: 0,
                    completed_today: Vec::new(),
                    open_tasks: Vec::new(),
                    fetched_at_ms: effective_now,
                });
            }
            Err(err) => return Err(err),
        };

        let mut focus_sessions = Vec::new();
        let mut focus_available = true;
        let mut focus_error: Option<String> = None;

        for focus_type in [0u8, 1u8] {
            match fetch_focus_sessions_for_type(
                &client,
                &token,
                focus_type,
                &from_iso,
                &to_iso,
                completed_since_ms,
                effective_now,
            ) {
                Ok(mut items) => focus_sessions.append(&mut items),
                Err(err) if err.starts_with("TICKTICK_UNAUTHORIZED:") => {
                    return Ok(TickTickSyncPayload {
                        expired_or_unauthorized: true,
                        error: Some(
                            err.trim_start_matches("TICKTICK_UNAUTHORIZED:")
                                .trim()
                                .to_string(),
                        ),
                        focus_sessions: Vec::new(),
                        focus_available: false,
                        projects_count: projects.len(),
                        completed_today_count: 0,
                        completed_today: Vec::new(),
                        open_tasks: Vec::new(),
                        fetched_at_ms: effective_now,
                    });
                }
                Err(err) => {
                    focus_available = false;
                    focus_error.get_or_insert(err);
                }
            }
        }

        // Dedupe focus sessions by record_id and sort oldest-first so credit accrual stays ordered.
        let mut seen_records = HashSet::new();
        focus_sessions.retain(|s| seen_records.insert(s.record_id.clone()));
        focus_sessions.sort_by_key(|s| s.timestamp);

        let projects_count = projects.len();
        let mut all_tasks = Vec::new();
        let mut unauthorized_hit = false;

        for chunk in projects.chunks(MAX_WORKER_THREADS) {
            let chunk_results: Vec<Result<Vec<TickTickTaskItem>, String>> = std::thread::scope(|s| {
                let handles: Vec<_> = chunk
                    .iter()
                    .map(|project| {
                        let client_ref = &client;
                        let token_ref = &token;
                        s.spawn(move || fetch_project_tasks(client_ref, token_ref, project))
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|h| {
                        h.join()
                            .unwrap_or_else(|_| Err("Task worker panicked".to_string()))
                    })
                    .collect()
            });

            for res in chunk_results {
                match res {
                    Ok(mut items) => all_tasks.append(&mut items),
                    Err(err) if err.starts_with("TICKTICK_UNAUTHORIZED:") => {
                        unauthorized_hit = true;
                        focus_error.get_or_insert(err);
                    }
                    Err(err) => {
                        focus_error.get_or_insert(err);
                    }
                }
            }
        }

        if unauthorized_hit {
            return Ok(TickTickSyncPayload {
                expired_or_unauthorized: true,
                error: focus_error.map(|e| {
                    e.trim_start_matches("TICKTICK_UNAUTHORIZED:")
                        .trim()
                        .to_string()
                }),
                focus_sessions: Vec::new(),
                focus_available: false,
                projects_count,
                completed_today_count: 0,
                completed_today: Vec::new(),
                open_tasks: Vec::new(),
                fetched_at_ms: effective_now,
            });
        }

        let mut seen_completed = HashSet::new();
        let mut completed_today = Vec::new();
        let mut seen_open = HashSet::new();
        let mut open_tasks = Vec::new();
        let future_cap = effective_now.saturating_add(5 * 60_000);

        for task in all_tasks {
            if task.status == 2 {
                let Some(completed_ms) = task.completed_millis else {
                    continue;
                };
                if completed_ms >= start_of_today_ms
                    && completed_ms <= future_cap
                    && seen_completed.insert(task.id.clone())
                {
                    completed_today.push(task);
                }
            } else if seen_open.insert(task.id.clone()) {
                open_tasks.push(task);
            }
        }

        completed_today.sort_by(|a, b| b.completed_millis.cmp(&a.completed_millis));
        open_tasks.sort_by(|a, b| {
            b.priority
                .cmp(&a.priority)
                .then_with(|| match (a.due_millis, b.due_millis) {
                    (Some(da), Some(db)) => da.cmp(&db),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => std::cmp::Ordering::Equal,
                })
                .then_with(|| a.title.cmp(&b.title))
        });
        open_tasks.truncate(60);

        let completed_today_count = completed_today.len();

        Ok(TickTickSyncPayload {
            expired_or_unauthorized: false,
            error: focus_error,
            focus_sessions,
            focus_available,
            projects_count,
            completed_today_count,
            completed_today,
            open_tasks,
            fetched_at_ms: effective_now,
        })
    })
    .await
    .map_err(|err| format!("TickTick sync task failed: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_manual_callback_url_query_and_bare_code() {
        let full = parse_manual_callback("http://127.0.0.1:8080/?code=abc123&state=xyz789")
            .expect("full callback URL should parse");
        assert_eq!(
            full,
            ParsedOAuthCallback {
                code: "abc123".to_string(),
                state: Some("xyz789".to_string())
            }
        );

        let query = parse_manual_callback("?code=q999&state=s1").expect("query string should parse");
        assert_eq!(query.code, "q999");
        assert_eq!(query.state.as_deref(), Some("s1"));

        let bare = parse_manual_callback("  bareCode42 ").expect("bare code should parse");
        assert_eq!(bare.code, "bareCode42");
        assert_eq!(bare.state, None);

        let err = parse_manual_callback("http://127.0.0.1:8080/?error=access_denied&error_description=User+cancelled")
            .expect_err("OAuth error should fail");
        assert!(err.contains("User cancelled"));
    }

    #[test]
    fn parses_ticktick_timestamps_with_and_without_colon() {
        let with_compact_offset =
            parse_ticktick_timestamp_ms(Some(&json!("2026-11-28T06:30:00.000+0000")));
        let with_rfc3339 = parse_ticktick_timestamp_ms(Some(&json!("2026-11-28T06:30:00Z")));
        assert!(with_compact_offset.is_some());
        assert_eq!(with_compact_offset, with_rfc3339);

        let epoch_secs = parse_ticktick_timestamp_ms(Some(&json!(1_700_000_000)));
        assert_eq!(epoch_secs, Some(1_700_000_000_000));
    }

    #[test]
    fn normalizes_focus_duration_in_seconds_and_milliseconds() {
        let start = 1_764_300_000_000i64;
        let end = start + 25 * 60 * 1000;
        assert_eq!(normalize_focus_duration_seconds(Some(1500), start, end), 1500);
        assert_eq!(
            normalize_focus_duration_seconds(Some(1_500_000), start, end),
            1500
        );
        assert_eq!(normalize_focus_duration_seconds(None, start, end), 1500);
    }

    #[test]
    fn parses_focus_sessions_skipping_unfinished_and_short_runs() {
        let start_iso = "2026-11-28T08:00:00.000+0000";
        let end_iso = "2026-11-28T08:30:00.000+0000";
        let since_ms = parse_ticktick_timestamp_ms(Some(&json!("2026-11-28T00:00:00Z"))).unwrap();
        let now_ms = parse_ticktick_timestamp_ms(Some(&json!("2026-11-28T09:00:00Z"))).unwrap();

        let payload = json!([
            {
                "id": "valid-ms",
                "startTime": start_iso,
                "endTime": end_iso,
                "duration": 1800000,
                "tasks": [{ "title": "Ship TickTick desktop sync", "projectName": "FocusLock" }]
            },
            {
                "id": "unfinished",
                "startTime": start_iso,
                "duration": 1800
            },
            {
                "id": "too-short",
                "startTime": "2026-11-28T08:40:00Z",
                "endTime": "2026-11-28T08:40:40Z",
                "duration": 40
            }
        ]);

        let sessions = parse_focus_sessions_json(&payload, 0, since_ms, now_ms);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].record_id, "ticktick_focus_0_valid-ms");
        assert_eq!(sessions[0].title, "Ship TickTick desktop sync");
        assert_eq!(sessions[0].project_name.as_deref(), Some("FocusLock"));
        assert_eq!(sessions[0].duration_minutes, 30);
    }
}
