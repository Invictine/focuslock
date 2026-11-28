//! Bounded discovery and progressive-media resolution for the restricted player.

use crate::restricted_provider::Candidate;
use serde_json::Value;
use std::io::Read;
use std::process::Command;
use std::time::Duration;

const PAGE_SIZE: usize = 4;
const MAX_QUERY_CHARS: usize = 160;
const MAX_TITLE_CHARS: usize = 180;
const MAX_DESCRIPTION_CHARS: usize = 500;

pub(crate) fn clean_text(value: &str, limit: usize) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .take(limit)
        .collect()
}

fn is_youtube_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn valid_id(site: &str, id: &str) -> bool {
    match site {
        "youtube" => is_youtube_id(id),
        "x" => !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()),
        _ => false,
    }
}

fn youtube_id_from_url(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || url.username() != ""
        || url.password().is_some()
    {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let id = match (host.as_str(), url.path()) {
        ("youtube.com" | "www.youtube.com" | "m.youtube.com", "/watch") => {
            url.query_pairs().find(|(k, _)| k == "v")?.1.into_owned()
        }
        ("youtu.be", path) => path.trim_matches('/').to_owned(),
        ("youtube.com" | "www.youtube.com" | "m.youtube.com", path)
            if path.starts_with("/shorts/") =>
        {
            path[8..].split('/').next()?.to_owned()
        }
        _ => return None,
    };
    is_youtube_id(&id).then_some(id)
}

fn x_id_from_url(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || url.username() != ""
        || url.password().is_some()
    {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if !matches!(
        host.as_str(),
        "x.com" | "www.x.com" | "twitter.com" | "www.twitter.com"
    ) {
        return None;
    }
    let parts: Vec<_> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    let id = match parts.as_slice() {
        [_, "status", id] | ["i", "web", "status", id] => *id,
        _ => return None,
    };
    valid_id("x", id).then(|| id.to_owned())
}

fn candidate_from_json(entry: &Value) -> Option<Candidate> {
    let id = entry.get("id")?.as_str()?;
    if !valid_id("youtube", id) {
        return None;
    }
    let title = clean_text(entry.get("title")?.as_str()?, MAX_TITLE_CHARS);
    if title.trim().is_empty() {
        return None;
    }
    let description = clean_text(
        entry
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or(""),
        MAX_DESCRIPTION_CHARS,
    );
    Some(Candidate {
        id: id.to_owned(),
        title,
        description,
    })
}

fn parse_one_printed_json(bytes: &[u8], platform: &str) -> Result<Value, String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| format!("{platform} returned unreadable metadata"))?;
    let mut lines = text.lines().filter(|line| !line.trim().is_empty());
    let first = lines
        .next()
        .ok_or_else(|| format!("{platform} returned no video metadata"))?;
    if lines.next().is_some() {
        return Err(format!(
            "{platform} returned multiple videos for one result"
        ));
    }
    serde_json::from_str(first).map_err(|_| format!("{platform} returned invalid video metadata"))
}

fn non_playlist_entry<'a>(data: &'a Value, expected_id: &str) -> Result<&'a Value, String> {
    if data.get("_type").and_then(Value::as_str) == Some("playlist")
        || data.get("entries").is_some()
        || data
            .get("playlist_id")
            .map_or(false, |value| !value.is_null())
        || data.get("playlist").map_or(false, |value| !value.is_null())
    {
        return Err("The platform returned a playlist instead of one video".into());
    }
    if data.get("id").and_then(Value::as_str) != Some(expected_id) {
        return Err("The platform returned a different video than the selected result".into());
    }
    Ok(data)
}

fn valid_x_media(data: &Value, expected_id: &str) -> Result<(), String> {
    if data.get("_type").and_then(Value::as_str) == Some("playlist")
        || data.get("entries").is_some()
    {
        return Err("The platform returned a playlist instead of one video".into());
    }
    let item = data;
    if item.get("display_id").and_then(Value::as_str) != Some(expected_id) {
        return Err("The platform returned a different X post than the selected result".into());
    }
    if item
        .get("_type")
        .and_then(Value::as_str)
        .map_or(false, |kind| kind != "video")
    {
        return Err("The X post did not resolve to one video".into());
    }
    if item
        .get("title")
        .and_then(Value::as_str)
        .map_or(true, |title| title.trim().is_empty())
    {
        return Err("X did not return usable post metadata".into());
    }
    Ok(())
}

fn query_is_valid(query: &str) -> bool {
    !query.trim().is_empty()
        && query.chars().count() <= MAX_QUERY_CHARS
        && !query.chars().any(char::is_control)
}

fn yt_dlp(args: &[&str], timeout: Duration, limit: usize) -> Result<Vec<u8>, String> {
    let executable = crate::restricted_command::executable("yt-dlp")?;
    let mut command = Command::new(executable);
    command.args([
        "--ignore-config",
        "--no-plugin-dirs",
        "--no-remote-components",
        "--no-warnings",
        "--no-progress",
        "--no-cache-dir",
    ]);
    if let Ok(node) = crate::restricted_command::executable("node") {
        command.arg(format!("--js-runtimes=node:{}", node.display()));
    }
    command.args(args);
    crate::restricted_command::run(command, None, timeout, limit)
}

fn parse_search_json(bytes: &[u8]) -> Result<(Vec<Candidate>, bool), String> {
    let data: Value = serde_json::from_slice(bytes)
        .map_err(|_| "YouTube returned an unreadable catalog response".to_owned())?;
    let entries = data
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| "YouTube returned no search results".to_owned())?;
    let has_more = entries.len() == PAGE_SIZE;
    Ok((
        entries
            .iter()
            .take(PAGE_SIZE)
            .filter_map(candidate_from_json)
            .collect(),
        has_more,
    ))
}

fn youtube_search(query: &str, offset: usize) -> Result<(Vec<Candidate>, bool), String> {
    if !query_is_valid(query) {
        return Err("Enter a YouTube search up to 160 characters".into());
    }
    let start = offset
        .checked_add(1)
        .filter(|n| matches!(*n, 1 | 5 | 9))
        .ok_or("Catalog pages start at 0, 4, or 8")?;
    let end = start + PAGE_SIZE - 1;
    let search = format!("ytsearch{}:{}", end, query.trim());
    let start_arg = start.to_string();
    let end_arg = end.to_string();
    let output = yt_dlp(
        &[
            "--skip-download",
            "--flat-playlist",
            "--dump-single-json",
            "--playlist-start",
            &start_arg,
            "--playlist-end",
            &end_arg,
            "--",
            &search,
        ],
        Duration::from_secs(12),
        256 * 1024,
    )?;
    parse_search_json(&output)
}

fn youtube_exact(url: &str) -> Result<(Vec<Candidate>, bool), String> {
    let id = youtube_id_from_url(url).ok_or("Paste a public YouTube watch or Shorts URL")?;
    let output = yt_dlp(
        &[
            "--skip-download",
            "--no-playlist",
            "--print",
            "%(.{id,display_id,title,description,_type})j",
            "--",
            &format!("https://www.youtube.com/watch?v={id}"),
        ],
        Duration::from_secs(12),
        16 * 1024,
    )?;
    let data = parse_one_printed_json(&output, "YouTube")?;
    let data = non_playlist_entry(&data, &id)?;
    let candidate = candidate_from_json(data)
        .ok_or("That YouTube video is unavailable or has no public title")?;
    Ok((vec![candidate], false))
}

fn x_search(query: &str, offset: usize) -> Result<(Vec<Candidate>, bool), String> {
    if offset != 0 {
        return Err("X search has one bounded page".into());
    }
    if !query_is_valid(query) {
        return Err("Enter an X search up to 160 characters".into());
    }
    let token = std::env::var("FOCUSLOCK_X_BEARER_TOKEN").map_err(|_| {
        "X keyword search needs FOCUSLOCK_X_BEARER_TOKEN; paste a public video post URL instead"
            .to_owned()
    })?;
    if token.trim().is_empty() || token.len() > 4096 {
        return Err("X keyword search token is invalid".into());
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Could not initialize X search".to_owned())?;
    let mut response = client
        .get("https://api.x.com/2/tweets/search/recent")
        .bearer_auth(token.trim())
        .query(&[
            ("query", format!("{} has:videos -is:retweet", query.trim())),
            ("max_results", "10".into()),
            ("expansions", "attachments.media_keys".into()),
            ("tweet.fields", "attachments,text,referenced_tweets".into()),
            ("media.fields", "type,variants".into()),
        ])
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|_| "X search failed or its recent-search quota is unavailable".to_owned())?;
    let mut bytes = Vec::with_capacity(16 * 1024);
    response
        .by_ref()
        .take((256 * 1024 + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "Could not read the bounded X search response".to_owned())?;
    if bytes.len() > 256 * 1024 {
        return Err("X search response exceeded the 256 KiB limit".into());
    }
    let response: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "X search returned an invalid JSON response".to_owned())?;
    let includes_media = response
        .get("includes")
        .and_then(|v| v.get("media"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let tweets = response
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut results = Vec::new();
    for tweet in tweets {
        let Some(id) = tweet
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_id("x", id))
        else {
            continue;
        };
        let keys = tweet
            .pointer("/attachments/media_keys")
            .and_then(Value::as_array);
        let video_count = keys
            .map(|keys| {
                keys.iter()
                    .filter_map(Value::as_str)
                    .filter(|key| {
                        includes_media.iter().any(|m| {
                            m.get("media_key").and_then(Value::as_str) == Some(key)
                                && m.get("type").and_then(Value::as_str) == Some("video")
                        })
                    })
                    .count()
            })
            .unwrap_or(0);
        if video_count != 1 || tweet.get("referenced_tweets").is_some() {
            continue;
        }
        let Some(raw_title) = tweet.get("text").and_then(Value::as_str) else {
            continue;
        };
        let title = clean_text(raw_title, MAX_TITLE_CHARS);
        if title.trim().is_empty() {
            continue;
        }
        results.push(Candidate {
            id: id.to_owned(),
            title,
            description: String::new(),
        });
        if results.len() == PAGE_SIZE {
            break;
        }
    }
    Ok((results, false))
}

pub fn search(site: &str, query: &str, offset: usize) -> Result<(Vec<Candidate>, bool), String> {
    match site {
        "youtube" if youtube_id_from_url(query.trim()).is_some() => youtube_exact(query.trim()),
        "youtube" => youtube_search(query, offset),
        "x" if x_id_from_url(query.trim()).is_some() => {
            let id = x_id_from_url(query.trim()).expect("validated above");
            let output = yt_dlp(
                &[
                    "--skip-download",
                    "--print",
                    "%(.{id,display_id,title,_type,playlist,playlist_id,entries})j",
                    "--",
                    &format!("https://x.com/i/status/{id}"),
                ],
                Duration::from_secs(12),
                16 * 1024,
            )?;
            let data = parse_one_printed_json(&output, "X")?;
            valid_x_media(&data, &id)?;
            let title = clean_text(
                data.get("title")
                    .and_then(Value::as_str)
                    .ok_or("X did not return a post title")?,
                MAX_TITLE_CHARS,
            );
            Ok((
                vec![Candidate {
                    id,
                    title,
                    description: String::new(),
                }],
                false,
            ))
        }
        "x" => x_search(query, offset),
        _ => Err("Unsupported video catalog".into()),
    }
}

fn safe_media_url(value: &str, site: &str) -> Option<String> {
    let parsed = url::Url::parse(value).ok()?;
    if parsed.scheme() != "https"
        || parsed.username() != ""
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let allowed = match site {
        "youtube" => host.ends_with(".googlevideo.com"),
        "x" => host == "video.twimg.com" && parsed.path().to_ascii_lowercase().ends_with(".mp4"),
        _ => false,
    };
    allowed.then(|| parsed.to_string())
}

pub fn media_url(site: &str, id: &str) -> Result<String, String> {
    if !valid_id(site, id) {
        return Err("Invalid public video identifier".into());
    }
    let url = match site {
        "youtube" => format!("https://www.youtube.com/watch?v={id}"),
        "x" => format!("https://x.com/i/status/{id}"),
        _ => return Err("Unsupported video catalog".into()),
    };
    let mut args = Vec::new();
    if site == "youtube" {
        args.extend([
            "--no-playlist",
            "--extractor-args",
            "youtube:player_client=android",
        ]);
    }
    args.push("--skip-download");
    let format = if site == "youtube" {
        "best[protocol=https][ext=mp4][vcodec!=none][acodec!=none]"
    } else {
        "best[protocol=https][ext=mp4]"
    };
    args.extend(["--format", format]);
    args.extend([
        "--print",
        "%(.{id,display_id,title,_type,playlist,playlist_id,entries,protocol,ext,vcodec,acodec,url})j",
        "--",
        &url,
    ]);
    let output = yt_dlp(&args, Duration::from_secs(18), 32 * 1024)?;
    let data = parse_one_printed_json(&output, "Video host")?;
    if site == "x" {
        valid_x_media(&data, id)?;
    } else {
        non_playlist_entry(&data, id)?;
    }
    let value = if site == "youtube" {
        if data.get("ext").and_then(Value::as_str) != Some("mp4")
            || data.get("protocol").and_then(Value::as_str) != Some("https")
            || data
                .get("vcodec")
                .and_then(Value::as_str)
                .map_or(true, |v| v == "none")
            || data
                .get("acodec")
                .and_then(Value::as_str)
                .map_or(true, |v| v == "none")
        {
            return Err("This video has no single progressive HTTPS MP4 stream".into());
        }
        data.get("url")
            .and_then(Value::as_str)
            .ok_or("The platform returned no direct media URL")?
    } else {
        if data.get("protocol").and_then(Value::as_str) != Some("https")
            || data.get("ext").and_then(Value::as_str) != Some("mp4")
        {
            return Err("This X post has no single progressive HTTPS MP4 stream".into());
        }
        data.get("url")
            .and_then(Value::as_str)
            .ok_or("The platform returned no direct media URL")?
    };
    let approved = safe_media_url(value, site).ok_or_else(|| {
        "The video host did not provide an approved progressive stream".to_owned()
    })?;
    Ok(approved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_canonical_public_video_ids() {
        assert_eq!(
            youtube_id_from_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            Some("dQw4w9WgXcQ".into())
        );
        assert_eq!(
            youtube_id_from_url("https://youtu.be/dQw4w9WgXcQ"),
            Some("dQw4w9WgXcQ".into())
        );
        assert!(youtube_id_from_url("https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ").is_none());
        assert!(youtube_id_from_url("http://youtube.com/watch?v=dQw4w9WgXcQ").is_none());
        assert_eq!(
            x_id_from_url("https://x.com/user/status/12345"),
            Some("12345".into())
        );
        assert_eq!(
            x_id_from_url("https://x.com/user/status/12345?s=20#video"),
            Some("12345".into())
        );
        assert_eq!(
            x_id_from_url("https://x.com/i/status/12345"),
            Some("12345".into())
        );
        assert!(x_id_from_url("https://x.com/user/status/12345/video/1").is_none());
        assert!(x_id_from_url("https://x.com/user/extra/status/12345").is_none());
        assert!(x_id_from_url("https://x.com.evil.test/user/status/12345").is_none());
    }

    #[test]
    fn filters_untrusted_media_hosts_and_bad_catalog_json() {
        assert!(safe_media_url("https://r1.googlevideo.com/videoplayback", "youtube").is_some());
        assert!(safe_media_url("https://googlevideo.com.evil.test/video", "youtube").is_none());
        assert!(safe_media_url("http://video.twimg.com/video", "x").is_none());
        let (entries, _) = parse_search_json(
            br#"{"entries":[{"id":"bad","title":"x"},{"id":"dQw4w9WgXcQ","title":"ok"}]}"#,
        )
        .unwrap();
        assert_eq!(entries.len(), 1);
    }

    #[test]
    fn bounds_queries_by_characters_and_rejects_wrong_or_multi_video_posts() {
        assert!(query_is_valid(&"é".repeat(MAX_QUERY_CHARS)));
        assert!(!query_is_valid(&"é".repeat(MAX_QUERY_CHARS + 1)));
        assert!(valid_x_media(
            &serde_json::json!({"id":"99999", "display_id":"12345", "_type":"video", "title":"public post"}),
            "12345"
        )
        .is_ok());
        assert!(valid_x_media(
            &serde_json::json!({"id":"99999", "display_id":"12345", "_type":"playlist", "entries":[]}),
            "12345"
        )
        .is_err());
        assert!(valid_x_media(
            &serde_json::json!({"id":"99999", "display_id":"54321", "_type":"video", "title":"wrong post"}),
            "12345"
        )
        .is_err());
    }
}
