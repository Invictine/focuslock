use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    io::Read,
    path::Path,
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use crate::{browser_bridge, restricted_catalog as catalog, restricted_provider as provider};

const FILE_NAME: &str = "restricted-browsing-v1.json";
const GRANT_TTL_SECONDS: i64 = 15 * 60;
const BATCH_SIZE: usize = 4;
const MAX_QUERY_CHARS: usize = 300;
const MAX_SETTINGS_BYTES: u64 = 8192;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    sites: Vec<String>,
    topics: Vec<String>,
    model: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Policy {
    settings: Settings,
    revision: Uuid,
    key: [u8; 32],
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Request {
    RestrictedStatus {
        version: u32,
    },
    RestrictedSearch {
        version: u32,
        site: String,
        query: String,
        offset: usize,
    },
    RestrictedPlay {
        version: u32,
        site: String,
        id: String,
        grant: String,
    },
    RestrictedReview {
        version: u32,
        site: String,
        candidates: Vec<provider::Candidate>,
    },
}

#[tauri::command]
pub fn get_restricted_browsing(app: AppHandle) -> Result<Settings, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(read_policy(&dir)?
        .map(|policy| policy.settings)
        .unwrap_or_default())
}

#[tauri::command]
pub fn set_restricted_browsing(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    if app
        .state::<crate::uninstall_guard::UninstallGuardRuntime>()
        .check(chrono::Utc::now().timestamp_millis().max(0) as u64)?
    {
        return Err("Restricted browsing settings are locked during Strict Mode.".into());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let settings = validate(settings)?;
    let mut key = [0; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| "Could not create playback permissions.")?;
    browser_bridge::write_json_atomic(
        &dir.join(FILE_NAME),
        &Policy {
            settings: settings.clone(),
            revision: Uuid::new_v4(),
            key,
        },
    )?;
    Ok(settings)
}

#[tauri::command]
pub async fn check_restricted_browsing() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(provider::login_status)
        .await
        .map_err(|_| "Could not check the local AI CLI login.")?
}

fn validate(mut settings: Settings) -> Result<Settings, String> {
    if settings.sites.len() > 2
        || settings
            .sites
            .iter()
            .any(|site| !matches!(site.as_str(), "youtube" | "x"))
    {
        return Err("Choose YouTube or X for restricted browsing.".into());
    }
    settings.sites.sort();
    settings.sites.dedup();
    if settings.topics.len() > 8
        || settings
            .topics
            .iter()
            .any(|topic| topic.chars().count() > 120 || topic.chars().any(char::is_control))
    {
        return Err("Enter up to eight topics, each up to 120 characters.".into());
    }
    settings.topics = settings
        .topics
        .into_iter()
        .map(|topic| topic.trim().to_owned())
        .filter(|topic| !topic.is_empty())
        .collect();
    if !settings.sites.is_empty() && settings.topics.is_empty() {
        return Err("Add at least one specific topic to allow.".into());
    }
    settings.model = settings
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_owned);
    if settings.model.as_ref().is_some_and(|model| {
        model.len() > 80
            || !model.as_bytes()[0].is_ascii_alphanumeric()
            || !model
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    }) {
        return Err("Enter a Codex model ID or leave it blank.".into());
    }
    Ok(settings)
}

fn read_policy(data_dir: &Path) -> Result<Option<Policy>, String> {
    let file = match File::open(data_dir.join(FILE_NAME)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Restricted browsing settings are unavailable.".into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_SETTINGS_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Could not read restricted browsing settings.")?;
    if bytes.len() as u64 > MAX_SETTINGS_BYTES {
        return Err("Restricted browsing settings exceed their limit.".into());
    }
    let mut policy: Policy =
        serde_json::from_slice(&bytes).map_err(|_| "Restricted browsing settings are invalid.")?;
    policy.settings = validate(policy.settings)?;
    Ok(Some(policy))
}

pub(crate) fn status(data_dir: &Path) -> Value {
    read_policy(data_dir)
        .ok()
        .flatten()
        .filter(|policy| !policy.settings.sites.is_empty())
        .map(|policy| json!({ "sites": policy.settings.sites, "revision": policy.revision }))
        .unwrap_or(Value::Null)
}

fn clean_review_text(value: &str, limit: usize) -> String {
    value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(limit)
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn sanitize_review_candidates(site: &str, raw: Vec<provider::Candidate>) -> Vec<provider::Candidate> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for candidate in raw {
        let id = candidate.id.trim().to_owned();
        if !catalog::valid_id(site, &id) || !seen.insert(id.clone()) {
            continue;
        }
        let title = clean_review_text(&candidate.title, 180);
        if title.is_empty() {
            continue;
        }
        let description = clean_review_text(&candidate.description, 500);
        out.push(provider::Candidate {
            id,
            title,
            description,
        });
        if out.len() >= BATCH_SIZE {
            break;
        }
    }
    out
}

fn policy_for(data_dir: &Path, site: &str) -> Result<Policy, String> {
    read_policy(data_dir)?
        .filter(|policy| policy.settings.sites.iter().any(|allowed| allowed == site))
        .ok_or_else(|| "Restricted browsing is off for this site.".into())
}

fn still_current(data_dir: &Path, site: &str, policy: &Policy) -> Result<(), String> {
    if policy_for(data_dir, site)?.revision != policy.revision {
        return Err("Restricted browsing settings changed. Search again.".into());
    }
    Ok(())
}

fn content_lock(data_dir: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(data_dir.join("restricted-content.lock"))
        .map_err(|_| "Restricted browsing is unavailable.")?;
    file.try_lock()
        .map_err(|_| "Another restricted video check is running. Try again shortly.")?;
    Ok(file)
}

pub fn respond(data_dir: &Path, request: Request) -> Value {
    respond_inner(data_dir, request).unwrap_or_else(|error| json!({ "ok": false, "error": error }))
}

fn respond_inner(data_dir: &Path, request: Request) -> Result<Value, String> {
    match request {
        Request::RestrictedStatus { version: 1 } => Ok(json!({
            "ok": true, "restrictedBrowsing": status(data_dir),
        })),
        Request::RestrictedSearch {
            version: 1,
            site,
            query,
            offset,
        } => {
            let query = query.trim();
            if query.is_empty()
                || query.chars().count() > MAX_QUERY_CHARS
                || query.chars().any(char::is_control)
                || !matches!(offset, 0 | 4 | 8)
            {
                return Err("Enter a video search or a public video link.".into());
            }
            let policy = policy_for(data_dir, &site)?;
            let _lock = content_lock(data_dir)?;
            let (mut candidates, has_more) = catalog::search(&site, query, offset)?;
            let mut seen = std::collections::HashSet::new();
            candidates.retain(|candidate| {
                catalog::valid_id(&site, &candidate.id) && seen.insert(candidate.id.clone())
            });
            candidates.truncate(BATCH_SIZE);
            still_current(data_dir, &site, &policy)?;
            let allowed = if candidates.is_empty() {
                Vec::new()
            } else {
                provider::review(
                    "codex",
                    policy.settings.model.as_deref(),
                    &policy.settings.topics,
                    &candidates,
                )?
            };
            still_current(data_dir, &site, &policy)?;
            let expiry = chrono::Utc::now().timestamp() + GRANT_TTL_SECONDS;
            let results: Vec<_> = candidates
                .iter()
                .filter(|candidate| allowed.contains(&candidate.id))
                .map(|candidate| {
                    json!({
                        "id": candidate.id,
                        "title": candidate.title,
                        "grant": sign_grant(&policy, &site, &candidate.id, expiry),
                    })
                })
                .collect();
            Ok(json!({
                "ok": true, "results": results, "hasMore": has_more && offset < 8,
                "revision": policy.revision,
            }))
        }
        Request::RestrictedPlay {
            version: 1,
            site,
            id,
            grant,
        } => {
            let policy = policy_for(data_dir, &site)?;
            if !catalog::valid_id(&site, &id)
                || !verify_grant(&policy, &site, &id, &grant, chrono::Utc::now().timestamp())
            {
                return Err("This video approval expired. Search again.".into());
            }
            let _lock = content_lock(data_dir)?;
            let media_url = catalog::media_url(&site, &id)?;
            still_current(data_dir, &site, &policy)?;
            Ok(json!({ "ok": true, "mediaUrl": media_url, "revision": policy.revision }))
        }
        Request::RestrictedReview {
            version: 1,
            site,
            candidates,
        } => {
            let policy = policy_for(data_dir, &site)?;
            let candidates = sanitize_review_candidates(&site, candidates);
            if candidates.is_empty() {
                return Ok(json!({ "ok": true, "allowedIds": [], "revision": policy.revision }));
            }
            let _lock = content_lock(data_dir)?;
            still_current(data_dir, &site, &policy)?;
            let allowed = provider::review(
                "codex",
                policy.settings.model.as_deref(),
                &policy.settings.topics,
                &candidates,
            )?;
            still_current(data_dir, &site, &policy)?;
            Ok(json!({ "ok": true, "allowedIds": allowed, "revision": policy.revision }))
        }
        _ => Err("Update FocusLock and its browser extension to the same version.".into()),
    }
}

fn grant_message(policy: &Policy, site: &str, id: &str, expiry: i64) -> String {
    format!("{}\n{site}\n{id}\n{expiry}", policy.revision)
}

fn sign_grant(policy: &Policy, site: &str, id: &str, expiry: i64) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, &policy.key);
    let tag = hmac::sign(&key, grant_message(policy, site, id, expiry).as_bytes());
    format!("{expiry}.{}", URL_SAFE_NO_PAD.encode(tag.as_ref()))
}

fn verify_grant(policy: &Policy, site: &str, id: &str, grant: &str, now: i64) -> bool {
    if grant.len() > 64 {
        return false;
    }
    let Some((expiry, tag)) = grant.split_once('.') else {
        return false;
    };
    let Ok(expiry) = expiry.parse::<i64>() else {
        return false;
    };
    if expiry <= now || expiry > now + GRANT_TTL_SECONDS {
        return false;
    }
    let Ok(tag) = URL_SAFE_NO_PAD.decode(tag) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, &policy.key);
    hmac::verify(
        &key,
        grant_message(policy, site, id, expiry).as_bytes(),
        &tag,
    )
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approvals_only_authorize_one_video_under_the_current_policy() {
        let mut policy = Policy {
            settings: Settings::default(),
            revision: Uuid::new_v4(),
            key: [7; 32],
        };
        let grant = sign_grant(&policy, "youtube", "abcdefghijk", 1000);
        assert!(verify_grant(&policy, "youtube", "abcdefghijk", &grant, 300));
        assert!(!verify_grant(
            &policy,
            "youtube",
            "bbbbbbbbbbb",
            &grant,
            300
        ));
        assert!(!verify_grant(&policy, "x", "abcdefghijk", &grant, 300));
        assert!(!verify_grant(
            &policy,
            "youtube",
            "abcdefghijk",
            &grant,
            1000
        ));
        policy.revision = Uuid::new_v4();
        assert!(!verify_grant(
            &policy,
            "youtube",
            "abcdefghijk",
            &grant,
            300
        ));
    }

    #[test]
    fn an_enabled_site_requires_a_nonempty_topic() {
        let settings = Settings {
            sites: vec!["youtube".into()],
            topics: vec!["  ".into()],
            model: None,
        };
        assert!(validate(settings).is_err());
    }

    #[test]
    fn review_candidate_sanitization_drops_invalid_duplicates_and_caps_batch() {
        let raw = vec![
            provider::Candidate {
                id: "bad-id".into(),
                title: "Nope".into(),
                description: "".into(),
            },
            provider::Candidate {
                id: "dQw4w9WgXcQ".into(),
                title: "  Calculus\nlecture 1  ".into(),
                description: "Limits\tand derivatives".into(),
            },
            provider::Candidate {
                id: "dQw4w9WgXcQ".into(),
                title: "Duplicate".into(),
                description: "".into(),
            },
            provider::Candidate {
                id: "abcdefghijk".into(),
                title: "   ".into(),
                description: "".into(),
            },
            provider::Candidate {
                id: "12345678901".into(),
                title: "Two".into(),
                description: "".into(),
            },
            provider::Candidate {
                id: "12345678902".into(),
                title: "Three".into(),
                description: "".into(),
            },
            provider::Candidate {
                id: "12345678903".into(),
                title: "Four".into(),
                description: "".into(),
            },
            provider::Candidate {
                id: "12345678904".into(),
                title: "Five".into(),
                description: "".into(),
            },
        ];
        let cleaned = sanitize_review_candidates("youtube", raw);
        assert_eq!(cleaned.len(), BATCH_SIZE);
        assert_eq!(cleaned[0].id, "dQw4w9WgXcQ");
        assert_eq!(cleaned[0].title, "Calculus lecture 1");
        assert_eq!(cleaned[0].description, "Limits and derivatives");
        assert_eq!(cleaned[3].id, "12345678903");
    }
}
