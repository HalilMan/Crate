use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ByokProviderFlags {
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ByokProvidersConfig {
    pub fanart_tv: ByokProviderFlags,
    pub lastfm: ByokProviderFlags,
    pub genius: ByokProviderFlags,
    pub listenbrainz: ByokProviderFlags,
}

impl ByokProvidersConfig {
    pub fn is_enabled(&self, provider: &str) -> bool {
        match provider {
            "fanart_tv" => self.fanart_tv.enabled,
            "lastfm" => self.lastfm.enabled,
            "genius" => self.genius.enabled,
            "listenbrainz" => self.listenbrainz.enabled,
            _ => false,
        }
    }

    pub fn set_enabled(&mut self, provider: &str, enabled: bool) -> bool {
        match provider {
            "fanart_tv" => {
                self.fanart_tv.enabled = enabled;
                true
            }
            "lastfm" => {
                self.lastfm.enabled = enabled;
                true
            }
            "genius" => {
                self.genius.enabled = enabled;
                true
            }
            "listenbrainz" => {
                self.listenbrainz.enabled = enabled;
                true
            }
            _ => false,
        }
    }

    pub fn enabled_names(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.fanart_tv.enabled {
            out.push("fanart_tv".to_string());
        }
        if self.lastfm.enabled {
            out.push("lastfm".to_string());
        }
        if self.genius.enabled {
            out.push("genius".to_string());
        }
        if self.listenbrainz.enabled {
            out.push("listenbrainz".to_string());
        }
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub library_path: String,
    pub server_port: u16,
    pub soulseek_username: String,
    pub soulseek_password: String,
    pub slskd_port: u16,
    pub slskd_api_key: String,
    pub listen_port: u16,
    pub upnp_enabled: bool,
    pub allow_lossy_fallback: bool,
    pub prefer_hires_24bit: bool,
    pub manual_source_selection: bool,
    pub search_interval_ms: u64,
    pub excluded_share_dirs: Vec<String>,
    pub local_only_folders: Vec<String>,
    pub launch_at_startup: bool,
    pub forensics_mode: String,
    pub fetch_lyrics_on_import: bool,
    pub max_concurrent_downloads: usize,
    pub min_peer_speed_kbps: u64,
    pub auto_clear_completed_mins: u64,
    pub filename_template: String,
    pub minimize_to_tray_on_close: bool,
    pub desktop_notifications_on_import: bool,
    pub remote_api_token: String,
    pub remote_public_url: String,
    pub remote_access_enabled: bool,
    pub custom_titlebar: bool,
    pub app_icon: String,
    pub live_media_local_enabled: bool,
    pub live_media_apple_enabled: bool,
    pub live_media_ytdlp_enabled: bool,
    pub upload_slots: usize,
    pub upload_speed_limit_kib: u32,
    pub trash_retention_days: u32,
    pub byok: ByokProvidersConfig,
}

impl AppConfig {
    /// Returns a portable copy of `AppConfig` safe to include in `.cratebak` backups.
    /// Strips machine-local tokens and Soulseek password; BYOK stores only `{ enabled }` flags.
    pub fn sanitized_for_backup(&self) -> Self {
        let mut copy = self.clone();
        copy.remote_api_token.clear();
        copy.slskd_api_key.clear();
        copy.soulseek_password.clear();
        copy
    }
}

impl Default for AppConfig {
    fn default() -> Self {
        let default_music = dirs::audio_dir()
            .or_else(|| dirs::home_dir().map(|h| h.join("Music")))
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "Music".to_string());
        Self {
            library_path: default_music,
            server_port: 48120,
            soulseek_username: String::new(),
            soulseek_password: String::new(),
            slskd_port: 5030,
            slskd_api_key: generate_hex_key(32),
            listen_port: 50300,
            upnp_enabled: true,
            allow_lossy_fallback: true,
            prefer_hires_24bit: true,
            manual_source_selection: false,
            search_interval_ms: 4500,
            excluded_share_dirs: vec![".incoming".to_string(), ".trash".to_string()],
            local_only_folders: vec![],
            launch_at_startup: false,
            forensics_mode: "smart".to_string(),
            fetch_lyrics_on_import: true,
            max_concurrent_downloads: 3,
            min_peer_speed_kbps: 0,
            auto_clear_completed_mins: 0,
            filename_template: "{track} - {title}".to_string(),
            minimize_to_tray_on_close: true,
            desktop_notifications_on_import: true,
            remote_api_token: generate_hex_key(32),
            remote_public_url: String::new(),
            remote_access_enabled: true,
            custom_titlebar: true,
            app_icon: "icon1".to_string(),
            live_media_local_enabled: true,
            live_media_apple_enabled: true,
            live_media_ytdlp_enabled: false,
            upload_slots: 3,
            upload_speed_limit_kib: 50,
            trash_retention_days: 14,
            byok: ByokProvidersConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicSettings {
    pub library_path: String,
    pub server_port: u16,
    pub soulseek_username: String,
    pub has_soulseek_password: bool,
    pub listen_port: u16,
    pub upnp_enabled: bool,
    pub allow_lossy_fallback: bool,
    pub prefer_hires_24bit: bool,
    pub manual_source_selection: bool,
    pub search_interval_ms: u64,
    pub excluded_share_dirs: Vec<String>,
    pub local_only_folders: Vec<String>,
    pub launch_at_startup: bool,
    pub forensics_mode: String,
    pub fetch_lyrics_on_import: bool,
    pub max_concurrent_downloads: usize,
    pub min_peer_speed_kbps: u64,
    pub auto_clear_completed_mins: u64,
    pub filename_template: String,
    pub minimize_to_tray_on_close: bool,
    pub desktop_notifications_on_import: bool,
    pub remote_public_url: String,
    pub remote_access_enabled: bool,
    pub custom_titlebar: bool,
    pub app_icon: String,
    pub live_media_local_enabled: bool,
    pub live_media_apple_enabled: bool,
    pub live_media_ytdlp_enabled: bool,
    pub upload_slots: usize,
    pub upload_speed_limit_kib: u32,
    pub trash_retention_days: u32,
}

impl From<&AppConfig> for PublicSettings {
    fn from(c: &AppConfig) -> Self {
        Self {
            library_path: c.library_path.clone(),
            server_port: c.server_port,
            soulseek_username: c.soulseek_username.clone(),
            has_soulseek_password: !c.soulseek_password.is_empty(),
            listen_port: c.listen_port,
            upnp_enabled: c.upnp_enabled,
            allow_lossy_fallback: c.allow_lossy_fallback,
            prefer_hires_24bit: c.prefer_hires_24bit,
            manual_source_selection: c.manual_source_selection,
            search_interval_ms: c.search_interval_ms,
            excluded_share_dirs: c.excluded_share_dirs.clone(),
            local_only_folders: c.local_only_folders.clone(),
            launch_at_startup: c.launch_at_startup,
            forensics_mode: c.forensics_mode.clone(),
            fetch_lyrics_on_import: c.fetch_lyrics_on_import,
            max_concurrent_downloads: c.max_concurrent_downloads.clamp(1, 4),
            min_peer_speed_kbps: c.min_peer_speed_kbps,
            auto_clear_completed_mins: c.auto_clear_completed_mins,
            filename_template: c.filename_template.clone(),
            minimize_to_tray_on_close: c.minimize_to_tray_on_close,
            desktop_notifications_on_import: c.desktop_notifications_on_import,
            remote_public_url: c.remote_public_url.clone(),
            remote_access_enabled: c.remote_access_enabled,
            custom_titlebar: c.custom_titlebar,
            app_icon: normalize_app_icon(&c.app_icon).to_string(),
            live_media_local_enabled: c.live_media_local_enabled,
            live_media_apple_enabled: c.live_media_apple_enabled,
            live_media_ytdlp_enabled: c.live_media_ytdlp_enabled,
            upload_slots: c.upload_slots.clamp(1, 20),
            upload_speed_limit_kib: c.upload_speed_limit_kib,
            trash_retention_days: c.trash_retention_days,
        }
    }
}

pub fn normalize_app_icon(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "icon2" => "icon2",
        "icon3" => "icon3",
        "icon4" => "icon4",
        _ => "icon1",
    }
}

pub fn generate_hex_key(len: usize) -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| format!("{:x}", rng.gen_range(0..16)))
        .collect()
}

pub fn app_data_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("music-manager")
}

pub fn config_path() -> PathBuf {
    app_data_dir().join("config.toml")
}

pub fn db_path() -> PathBuf {
    app_data_dir().join("music_manager.db")
}

pub fn slskd_bin_path() -> PathBuf {
    #[cfg(windows)]
    let bin_name = "slskd.exe";
    #[cfg(not(windows))]
    let bin_name = "slskd";
    app_data_dir().join("bin").join(bin_name)
}

pub fn slskd_config_dir() -> PathBuf {
    app_data_dir().join("slskd")
}

pub fn slskd_staging_complete_dir() -> PathBuf {
    app_data_dir().join("staging").join("complete")
}

pub fn slskd_staging_incomplete_dir() -> PathBuf {
    app_data_dir().join("staging").join("incomplete")
}

pub fn thumb_cache_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    if let Some(cache) = dirs::cache_dir() {
        return cache.join("music-manager").join("thumb_cache");
    }
    app_data_dir().join("thumb_cache")
}

pub fn media_cache_dir() -> PathBuf {
    app_data_dir().join("media-cache")
}

pub fn load_or_create_config() -> Result<AppConfig> {
    let dir = app_data_dir();
    fs::create_dir_all(&dir).context("create app data dir")?;
    let path = config_path();
    if path.exists() {
        let raw = fs::read_to_string(&path).context("read config.toml")?;
        let mut cfg: AppConfig = toml::from_str(&raw).context("parse config.toml")?;
        let mut dirty = false;
        if cfg.slskd_api_key.is_empty() {
            cfg.slskd_api_key = generate_hex_key(32);
            dirty = true;
        }
        if cfg.remote_api_token.is_empty() {
            cfg.remote_api_token = generate_hex_key(32);
            dirty = true;
        }
        if dirty {
            save_config(&cfg)?;
        }
        Ok(cfg)
    } else {
        let cfg = AppConfig::default();
        save_config(&cfg)?;
        Ok(cfg)
    }
}

pub fn save_config(cfg: &AppConfig) -> Result<()> {
    save_config_to_path(cfg, &config_path())
}

pub fn save_config_to_path(cfg: &AppConfig, path: &Path) -> Result<()> {
    use std::io::Write;
    let parent = path
        .parent()
        .context("config path has no parent directory")?;
    fs::create_dir_all(parent)?;
    let content = toml::to_string_pretty(cfg)?;
    let tmp_path = parent.join(format!(".config.{}.tmp", uuid::Uuid::new_v4()));
    let write_res = (|| -> Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts
            .open(&tmp_path)
            .context("create temp config.toml")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
                .context("chmod 600 temp config.toml")?;
        }
        f.write_all(content.as_bytes()).context("write temp config.toml")?;
        f.flush().context("flush temp config.toml")?;
        f.sync_all().context("sync temp config.toml")?;
        drop(f);
        fs::rename(&tmp_path, path).context("atomically replace config.toml")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    Ok(())
}

pub fn staging_dir_in(data_dir: &Path) -> PathBuf {
    data_dir.join("staging")
}

pub fn trash_dir_in(data_dir: &Path) -> PathBuf {
    data_dir.join("trash")
}

pub fn crate_staging_dir() -> PathBuf {
    staging_dir_in(&app_data_dir())
}

pub fn crate_trash_dir() -> PathBuf {
    trash_dir_in(&app_data_dir())
}

pub fn legacy_incoming_dir(library_path: &Path) -> PathBuf {
    library_path.join(".incoming")
}

pub fn legacy_trash_dir(library_path: &Path) -> PathBuf {
    library_path.join(".trash")
}
