use crate::catalog::normalize::is_valid_artist_portrait_url;
use crate::config::AppConfig;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const KEYRING_SERVICE: &str = "crate-music-manager";
const BYOK_TEST_TIMEOUT: Duration = Duration::from_secs(4);
const FANART_PORTRAIT_TIMEOUT: Duration = Duration::from_secs(4);
const FANART_TEST_MBID: &str = "a74b1b7f-71a5-4011-9441-d0b5e4122711"; // Radiohead

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ByokProvider {
    FanartTv,
    Lastfm,
    Genius,
    ListenBrainz,
}

impl ByokProvider {
    pub const ALL: [ByokProvider; 4] = [
        ByokProvider::FanartTv,
        ByokProvider::Lastfm,
        ByokProvider::Genius,
        ByokProvider::ListenBrainz,
    ];

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "fanart_tv" | "fanarttv" | "fanart" => Some(Self::FanartTv),
            "lastfm" | "last_fm" => Some(Self::Lastfm),
            "genius" => Some(Self::Genius),
            "listenbrainz" | "listen_brainz" => Some(Self::ListenBrainz),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::FanartTv => "fanart_tv",
            Self::Lastfm => "lastfm",
            Self::Genius => "genius",
            Self::ListenBrainz => "listenbrainz",
        }
    }

    pub fn display_name(&self) -> &'static str {
        match self {
            Self::FanartTv => "Fanart.tv",
            Self::Lastfm => "Last.fm",
            Self::Genius => "Genius",
            Self::ListenBrainz => "ListenBrainz",
        }
    }

    pub fn keyring_account(&self) -> String {
        format!("byok:{}", self.as_str())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ByokProviderStatus {
    pub provider: String,
    pub enabled: bool,
    pub has_key: bool,
    pub masked_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ByokTestResult {
    pub ok: bool,
    pub message: String,
}

/// Produces a redacted hint for a stored key (never exposes the raw key or key prefix).
pub fn mask_secret_hint(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 6 {
        return "••••".to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("••••{}", tail)
}

fn entry_for(provider: ByokProvider) -> Result<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, &provider.keyring_account())
        .context("initialize OS keychain entry")
}

pub fn get_keychain_secret(provider: ByokProvider) -> Result<Option<String>> {
    let entry = entry_for(provider)?;
    match entry.get_password() {
        Ok(val) => {
            let trimmed = val.trim().to_string();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed))
            }
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(anyhow::anyhow!(
            "OS keychain read failed for {}: {}",
            provider.as_str(),
            err
        )),
    }
}

pub fn set_keychain_secret(provider: ByokProvider, raw_key: &str) -> Result<()> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return delete_keychain_secret(provider);
    }
    let entry = entry_for(provider)?;
    entry
        .set_password(trimmed)
        .map_err(|err| anyhow::anyhow!("OS keychain write failed for {}: {}", provider.as_str(), err))
}

pub fn delete_keychain_secret(provider: ByokProvider) -> Result<()> {
    let entry = entry_for(provider)?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(anyhow::anyhow!(
            "OS keychain delete failed for {}: {}",
            provider.as_str(),
            err
        )),
    }
}

pub fn build_provider_status(
    provider: ByokProvider,
    enabled: bool,
    secret: Option<&str>,
) -> ByokProviderStatus {
    let clean = secret.map(str::trim).filter(|s| !s.is_empty());
    ByokProviderStatus {
        provider: provider.as_str().to_string(),
        enabled,
        has_key: clean.is_some(),
        masked_hint: clean.map(mask_secret_hint),
    }
}

pub fn read_provider_status(cfg: &AppConfig, provider: ByokProvider) -> ByokProviderStatus {
    let enabled = cfg.byok.is_enabled(provider.as_str());
    let secret = get_keychain_secret(provider).ok().flatten();
    build_provider_status(provider, enabled, secret.as_deref())
}

pub fn list_all_provider_statuses(cfg: &AppConfig) -> Vec<ByokProviderStatus> {
    ByokProvider::ALL
        .iter()
        .map(|&p| read_provider_status(cfg, p))
        .collect()
}

fn sanitize_http_error(provider: ByokProvider, err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return format!("{} request timed out after 4 seconds.", provider.display_name());
    }
    if err.is_connect() {
        return format!(
            "Could not connect to {}. Check your internet connection.",
            provider.display_name()
        );
    }
    if let Some(status) = err.status() {
        return format!("{} returned HTTP {}.", provider.display_name(), status.as_u16());
    }
    format!("Network error while contacting {}.", provider.display_name())
}

/// Runs a lightweight, 4-second live validation ping for a provider API key.
/// Never logs or includes the raw key in returned messages.
pub async fn test_provider_key(
    http: &reqwest::Client,
    provider: ByokProvider,
    raw_key: &str,
) -> ByokTestResult {
    let key = raw_key.trim();
    if key.is_empty() {
        return ByokTestResult {
            ok: false,
            message: format!("No {} API key configured.", provider.display_name()),
        };
    }

    match provider {
        ByokProvider::FanartTv => {
            let url = format!("https://webservice.fanart.tv/v3/music/{}", FANART_TEST_MBID);
            let res = http
                .get(url)
                .header("api-key", key)
                .timeout(BYOK_TEST_TIMEOUT)
                .send()
                .await;
            match res {
                Ok(resp) if resp.status().is_success() => ByokTestResult {
                    ok: true,
                    message: "Fanart.tv API key verified.".to_string(),
                },
                Ok(resp) if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 => {
                    ByokTestResult {
                        ok: false,
                        message: "Fanart.tv rejected this API key (unauthorized).".to_string(),
                    }
                }
                Ok(resp) => ByokTestResult {
                    ok: false,
                    message: format!("Fanart.tv returned HTTP {}.", resp.status().as_u16()),
                },
                Err(err) => ByokTestResult {
                    ok: false,
                    message: sanitize_http_error(provider, &err),
                },
            }
        }
        ByokProvider::Lastfm => {
            let res = http
                .get("https://ws.audioscrobbler.com/2.0/")
                .query(&[
                    ("method", "artist.getinfo"),
                    ("artist", "Radiohead"),
                    ("api_key", key),
                    ("format", "json"),
                ])
                .timeout(BYOK_TEST_TIMEOUT)
                .send()
                .await;
            match res {
                Ok(resp) => {
                    let status = resp.status();
                    let body = resp.json::<serde_json::Value>().await.ok();
                    if let Some(err_code) = body.as_ref().and_then(|v| v.get("error")).and_then(|v| v.as_i64()) {
                        let msg = match err_code {
                            10 => "Last.fm rejected this API key (invalid key).".to_string(),
                            26 => "Last.fm API key is suspended.".to_string(),
                            29 => "Last.fm rate limit exceeded; try again shortly.".to_string(),
                            _ => format!("Last.fm returned API error {}.", err_code),
                        };
                        return ByokTestResult { ok: false, message: msg };
                    }
                    if status.is_success() {
                        ByokTestResult {
                            ok: true,
                            message: "Last.fm API key verified.".to_string(),
                        }
                    } else if status.as_u16() == 401 || status.as_u16() == 403 {
                        ByokTestResult {
                            ok: false,
                            message: "Last.fm rejected this API key (unauthorized).".to_string(),
                        }
                    } else {
                        ByokTestResult {
                            ok: false,
                            message: format!("Last.fm returned HTTP {}.", status.as_u16()),
                        }
                    }
                }
                Err(err) => ByokTestResult {
                    ok: false,
                    message: sanitize_http_error(provider, &err),
                },
            }
        }
        ByokProvider::Genius => {
            let res = http
                .get("https://api.genius.com/search")
                .query(&[("q", "Radiohead")])
                .bearer_auth(key)
                .timeout(BYOK_TEST_TIMEOUT)
                .send()
                .await;
            match res {
                Ok(resp) if resp.status().is_success() => ByokTestResult {
                    ok: true,
                    message: "Genius access token verified.".to_string(),
                },
                Ok(resp) if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 => {
                    ByokTestResult {
                        ok: false,
                        message: "Genius rejected this access token (unauthorized).".to_string(),
                    }
                }
                Ok(resp) => ByokTestResult {
                    ok: false,
                    message: format!("Genius returned HTTP {}.", resp.status().as_u16()),
                },
                Err(err) => ByokTestResult {
                    ok: false,
                    message: sanitize_http_error(provider, &err),
                },
            }
        }
        ByokProvider::ListenBrainz => {
            let res = http
                .get("https://api.listenbrainz.org/1/validate-token")
                .header("Authorization", format!("Token {}", key))
                .timeout(BYOK_TEST_TIMEOUT)
                .send()
                .await;
            match res {
                Ok(resp) => {
                    let status = resp.status();
                    let body = resp.json::<serde_json::Value>().await.ok();
                    let valid = body
                        .as_ref()
                        .and_then(|v| v.get("valid"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if status.is_success() && valid {
                        let user = body
                            .as_ref()
                            .and_then(|v| v.get("user_name"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let message = match user {
                            Some(name) => format!("ListenBrainz token verified for {}.", name),
                            None => "ListenBrainz token verified.".to_string(),
                        };
                        ByokTestResult { ok: true, message }
                    } else if status.as_u16() == 401 || status.as_u16() == 403 || !valid {
                        ByokTestResult {
                            ok: false,
                            message: "ListenBrainz rejected this user token.".to_string(),
                        }
                    } else {
                        ByokTestResult {
                            ok: false,
                            message: format!("ListenBrainz returned HTTP {}.", status.as_u16()),
                        }
                    }
                }
                Err(err) => ByokTestResult {
                    ok: false,
                    message: sanitize_http_error(provider, &err),
                },
            }
        }
    }
}

#[derive(Debug, Deserialize)]
struct FanartThumbEntry {
    url: Option<String>,
    likes: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct FanartArtistResponse {
    #[serde(default)]
    artistthumb: Vec<FanartThumbEntry>,
}

pub fn pick_best_fanart_portrait(body: &str) -> Option<String> {
    let parsed: FanartArtistResponse = serde_json::from_str(body).ok()?;
    let mut ranked: Vec<(i64, String)> = parsed
        .artistthumb
        .into_iter()
        .filter_map(|entry| {
            let url = entry.url?.trim().to_string();
            if !is_valid_artist_portrait_url(&url) {
                return None;
            }
            let likes = match entry.likes {
                Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0),
                Some(serde_json::Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
                _ => 0,
            };
            Some((likes, url))
        })
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    ranked.into_iter().next().map(|(_, u)| u)
}

/// Fetches a verified high-res artist portrait URL from Fanart.tv for a known MusicBrainz artist UUID.
pub async fn fetch_fanart_artist_portrait(
    http: &reqwest::Client,
    mbid: &str,
    api_key: &str,
) -> Option<String> {
    let clean_mbid = mbid.trim();
    let clean_key = api_key.trim();
    if clean_mbid.len() < 16 || clean_key.is_empty() {
        return None;
    }
    let url = format!(
        "https://webservice.fanart.tv/v3/music/{}",
        urlencoding::encode(clean_mbid)
    );
    let resp = http
        .get(url)
        .header("api-key", clean_key)
        .timeout(FANART_PORTRAIT_TIMEOUT)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    pick_best_fanart_portrait(&body)
}

/// Optional Fanart.tv portrait enrichment: silently returns `None` when disabled or unconfigured.
pub async fn lookup_fanart_portrait_if_enabled(
    http: &reqwest::Client,
    cfg: &AppConfig,
    mbid: &str,
) -> Option<String> {
    if !cfg.byok.fanart_tv.enabled {
        return None;
    }
    let key = tokio::task::spawn_blocking(|| get_keychain_secret(ByokProvider::FanartTv))
        .await
        .ok()?
        .ok()??;
    fetch_fanart_artist_portrait(http, mbid, &key).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{save_config_to_path, AppConfig};

    #[test]
    fn byok_config_never_writes_raw_keys_and_redacts_hints_cleanly() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.byok.fanart_tv.enabled = true;
        cfg.byok.listenbrainz.enabled = true;
        save_config_to_path(&cfg, &cfg_path).expect("save config");

        let raw_toml = std::fs::read_to_string(&cfg_path).expect("read config.toml");
        assert!(raw_toml.contains("[byok.fanart_tv]"));
        assert!(raw_toml.contains("enabled = true"));
        let byok_toml = toml::to_string_pretty(&cfg.byok).expect("serialize byok");
        assert!(!byok_toml.contains("api_key"));
        assert!(!byok_toml.contains("secret"));
        assert!(!byok_toml.contains("token"));
        for line in byok_toml.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('[') {
                continue;
            }
            assert!(
                trimmed == "enabled = true" || trimmed == "enabled = false",
                "unexpected field serialized under [byok]: {}",
                trimmed
            );
        }

        // Verify masked hints never expose raw keys or prefixes
        let raw_secret = "sk-live-super-secret-9f8e7d6c";
        let hint = mask_secret_hint(raw_secret);
        assert_eq!(hint, "••••7d6c");
        assert!(!hint.contains("super-secret"));
        assert!(!hint.contains("sk-live"));

        // Short secrets are completely masked
        assert_eq!(mask_secret_hint("abcd"), "••••");
        assert_eq!(mask_secret_hint("123456"), "••••");
        assert_eq!(mask_secret_hint("   "), "");

        let status = build_provider_status(ByokProvider::FanartTv, true, Some(raw_secret));
        let json = serde_json::to_string(&status).expect("serialize status");
        assert!(status.has_key);
        assert_eq!(status.masked_hint.as_deref(), Some("••••7d6c"));
        assert!(!json.contains(raw_secret));
    }

    #[test]
    fn pick_best_fanart_portrait_prefers_highest_likes_and_rejects_placeholders() {
        let sample = r#"{
            "artistthumb": [
                { "url": "https://assets.fanart.tv/fanart/music/a1/artistthumb/low.jpg", "likes": "2" },
                { "url": "https://assets.fanart.tv/fanart/music/a1/artistthumb/placeholder.jpg", "likes": "99" },
                { "url": "https://assets.fanart.tv/fanart/music/a1/artistthumb/best.jpg", "likes": "14" }
            ]
        }"#;
        assert_eq!(
            pick_best_fanart_portrait(sample).as_deref(),
            Some("https://assets.fanart.tv/fanart/music/a1/artistthumb/best.jpg")
        );
    }
}
