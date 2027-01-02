use crate::config::AppConfig;
use crate::db::Database;
use crate::library::scanner::{scan_library, AUDIO_EXTS};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Component, Path, PathBuf};
use parking_lot::RwLock;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc, watch};

const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(1200);
const SUPPRESSION_COOLDOWN_MS: i64 = 1500;

/// Protected / staging directory names that the live filesystem watcher must NEVER react to.
pub const IGNORED_DIR_NAMES: &[&str] = &[
    ".incoming",
    ".trash",
    "vault",
    "downloads",
    "_playlists",
    "staging",
    ".git",
];

/// Temp / partial file extensions ignored by the watcher.
const IGNORED_TEMP_EXTS: &[&str] = &[
    "tmp",
    "part",
    "crdownload",
    "download",
    "partial",
    "swp",
    "swo",
    "bak",
];

/// Temp / partial filename prefixes ignored by the watcher.
const IGNORED_FILE_PREFIXES: &[&str] = &[".noctis-", ".crate-", "~$"];

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Coordinates suppression of redundant filesystem watcher triggers while Crate's own
/// library scan or track import is in flight (plus a short trailing cooldown for late OS events).
#[derive(Debug, Default)]
pub struct WatcherSuppression {
    active_ops: AtomicUsize,
    suppress_until_ms: AtomicI64,
}

impl WatcherSuppression {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin(&self) -> SuppressionGuard<'_> {
        self.active_ops.fetch_add(1, Ordering::SeqCst);
        SuppressionGuard { inner: self }
    }

    pub fn is_suppressed(&self) -> bool {
        if self.active_ops.load(Ordering::SeqCst) > 0 {
            return true;
        }
        let until = self.suppress_until_ms.load(Ordering::SeqCst);
        until > 0 && now_unix_ms() < until
    }

    fn end(&self) {
        let until = now_unix_ms() + SUPPRESSION_COOLDOWN_MS;
        let _ = self.suppress_until_ms.fetch_max(until, Ordering::SeqCst);
        self.active_ops.fetch_sub(1, Ordering::SeqCst);
    }
}

pub struct SuppressionGuard<'a> {
    inner: &'a WatcherSuppression,
}

impl Drop for SuppressionGuard<'_> {
    fn drop(&mut self) {
        self.inner.end();
    }
}

pub fn global_suppression() -> &'static WatcherSuppression {
    static GLOBAL: OnceLock<WatcherSuppression> = OnceLock::new();
    GLOBAL.get_or_init(WatcherSuppression::new)
}

pub fn begin_library_op_suppression() -> SuppressionGuard<'static> {
    global_suppression().begin()
}

pub fn is_library_op_suppressed() -> bool {
    global_suppression().is_suppressed()
}

fn strip_verbatim_prefix(p: &Path) -> PathBuf {
    let raw = p.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        p.to_path_buf()
    }
}

fn relative_components_for_filter(root: &Path, path: &Path) -> Vec<String> {
    let norm_root = strip_verbatim_prefix(root);
    let norm_path = strip_verbatim_prefix(path);

    if let Ok(rel) = norm_path.strip_prefix(&norm_root) {
        return rel
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
                _ => None,
            })
            .collect();
    }

    // Case-insensitive prefix match fallback (Windows drive letter / folder case differences)
    let root_comps: Vec<String> = norm_root
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    let path_comps: Vec<String> = norm_path
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();

    if path_comps.len() >= root_comps.len()
        && root_comps
            .iter()
            .zip(path_comps.iter())
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
    {
        return path_comps[root_comps.len()..].to_vec();
    }

    path_comps
}

/// Returns `true` if `path` falls inside an ignored/protected folder or is a temp/partial file.
pub fn is_ignored_library_path(root: &Path, path: &Path) -> bool {
    let comps = relative_components_for_filter(root, path);
    if comps.is_empty() {
        return true;
    }

    for (idx, comp) in comps.iter().enumerate() {
        let lower = comp.to_ascii_lowercase();
        let is_last = idx + 1 == comps.len();

        // Any hidden dot-segment or explicitly protected/staging folder anywhere in the path
        if lower.starts_with('.') {
            return true;
        }
        if IGNORED_DIR_NAMES.iter().any(|d| *d == lower) {
            return true;
        }

        if is_last {
            if IGNORED_FILE_PREFIXES
                .iter()
                .any(|prefix| lower.starts_with(prefix))
                || lower.ends_with('~')
            {
                return true;
            }
            if let Some(ext) = Path::new(comp).extension().and_then(|e| e.to_str()) {
                let ext_lower = ext.to_ascii_lowercase();
                if IGNORED_TEMP_EXTS.iter().any(|bad| *bad == ext_lower) {
                    return true;
                }
            }
        }
    }

    false
}

/// Returns `true` when `path` should trigger a debounced library re-index for the given event kind.
pub fn is_relevant_library_path(root: &Path, path: &Path, kind: &EventKind) -> bool {
    if kind.is_access() || matches!(kind, EventKind::Other) {
        return false;
    }
    if is_ignored_library_path(root, path) {
        return false;
    }

    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let ext_lower = ext.to_ascii_lowercase();
        return AUDIO_EXTS.contains(&ext_lower.as_str());
    }

    // Extensionless paths represent artist/album folders being removed or renamed
    // (on Windows, deleting or renaming an album directory emits a directory remove/rename event).
    // Empty folder creation does not need a scan until audio files arrive inside it.
    matches!(
        kind,
        EventKind::Remove(_)
            | EventKind::Modify(notify::event::ModifyKind::Name(_))
            | EventKind::Any
    )
}

pub fn is_relevant_library_event(root: &Path, event: &Event) -> bool {
    if event.kind.is_access() || matches!(event.kind, EventKind::Other) {
        return false;
    }
    event
        .paths
        .iter()
        .any(|p| is_relevant_library_path(root, p, &event.kind))
}

enum WatcherControl {
    Rebind(PathBuf),
    Shutdown,
}

fn build_os_watcher(
    root: PathBuf,
    tx_events: mpsc::Sender<()>,
    suppression: Option<Arc<WatcherSuppression>>,
) -> Option<RecommendedWatcher> {
    if !root.exists() {
        return None;
    }
    let watch_root = root.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        let Ok(event) = res else {
            return;
        };
        let suppressed = match &suppression {
            Some(s) => s.is_suppressed(),
            None => is_library_op_suppressed(),
        };
        if suppressed {
            return;
        }
        if is_relevant_library_event(&watch_root, &event) {
            let _ = tx_events.try_send(());
        }
    })
    .ok()?;

    if let Err(err) = watcher.watch(&root, RecursiveMode::Recursive) {
        tracing::warn!(path = %root.display(), error = %err, "Failed to watch music library folder");
        return None;
    }
    tracing::info!(path = %root.display(), "Live library filesystem watcher active");
    Some(watcher)
}

pub fn spawn_library_watcher(
    db: Database,
    cfg: Arc<RwLock<AppConfig>>,
    events: broadcast::Sender<serde_json::Value>,
    path_rx: watch::Receiver<PathBuf>,
) -> tokio::task::JoinHandle<()> {
    spawn_library_watcher_with_options(db, cfg, events, path_rx, DEFAULT_DEBOUNCE, None)
}

pub fn spawn_library_watcher_with_options(
    db: Database,
    cfg: Arc<RwLock<AppConfig>>,
    events: broadcast::Sender<serde_json::Value>,
    mut path_rx: watch::Receiver<PathBuf>,
    debounce: Duration,
    custom_suppression: Option<Arc<WatcherSuppression>>,
) -> tokio::task::JoinHandle<()> {
    let initial_path = path_rx.borrow().clone();
    let (ev_tx, mut ev_rx) = mpsc::channel::<()>(64);
    let (ctrl_tx, ctrl_rx) = std::sync::mpsc::channel::<WatcherControl>();

    // Dedicated OS thread owns the `notify::RecommendedWatcher` and cleanly rebinds on path changes.
    let ev_tx_thread = ev_tx.clone();
    let sup_thread = custom_suppression.clone();
    std::thread::spawn(move || {
        let mut target_path = initial_path;
        let mut active_watcher = build_os_watcher(
            target_path.clone(),
            ev_tx_thread.clone(),
            sup_thread.clone(),
        );

        loop {
            let wait = if active_watcher.is_some() {
                Duration::from_secs(30)
            } else {
                Duration::from_secs(3)
            };
            match ctrl_rx.recv_timeout(wait) {
                Ok(WatcherControl::Rebind(new_path)) => {
                    if new_path != target_path || active_watcher.is_none() {
                        target_path = new_path;
                        drop(active_watcher);
                        active_watcher = build_os_watcher(
                            target_path.clone(),
                            ev_tx_thread.clone(),
                            sup_thread.clone(),
                        );
                    }
                }
                Ok(WatcherControl::Shutdown)
                | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    drop(active_watcher);
                    break;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if active_watcher.is_none() && target_path.exists() {
                        active_watcher = build_os_watcher(
                            target_path.clone(),
                            ev_tx_thread.clone(),
                            sup_thread.clone(),
                        );
                    }
                }
            }
        }
    });

    tokio::spawn(async move {
        let mut pending = false;
        let debounce_timer = tokio::time::sleep(Duration::from_secs(3600));
        tokio::pin!(debounce_timer);

        loop {
            tokio::select! {
                changed = path_rx.changed() => {
                    match changed {
                        Ok(()) => {
                            let next_path = path_rx.borrow().clone();
                            let _ = ctrl_tx.send(WatcherControl::Rebind(next_path));
                            pending = false;
                        }
                        Err(_) => {
                            let _ = ctrl_tx.send(WatcherControl::Shutdown);
                            break;
                        }
                    }
                }
                ev = ev_rx.recv() => {
                    match ev {
                        Some(()) => {
                            pending = true;
                            debounce_timer.as_mut().reset(tokio::time::Instant::now() + debounce);
                        }
                        None => break,
                    }
                }
                _ = &mut debounce_timer, if pending => {
                    pending = false;
                    let suppressed = match &custom_suppression {
                        Some(s) => s.is_suppressed(),
                        None => is_library_op_suppressed(),
                    };
                    if suppressed {
                        continue;
                    }
                    let snap = cfg.read().clone();
                    match scan_library(db.clone(), snap, events.clone()).await {
                        Ok(count) => {
                            let _ = events.send(serde_json::json!({
                                "type": "library_updated",
                                "data": { "tracks": count, "source": "watcher" }
                            }));
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "Live watcher library rescan failed");
                        }
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, CreateKind, DataChange, ModifyKind, RemoveKind, RenameMode};

    #[test]
    fn filters_ignored_folders_and_temp_files_strictly() {
        let root = Path::new(r"C:\TestMusic");

        // All protected/staging folders must be ignored regardless of case or nesting
        for ignored in [
            r"C:\TestMusic\.incoming\01 - Song.flac",
            r"C:\TestMusic\.trash\Artist\Album\01 - Song.flac",
            r"C:\TestMusic\Vault\Rare\01 - Song.flac",
            r"C:\TestMusic\vault\sub\02 - Track.mp3",
            r"C:\TestMusic\Downloads\Album\01 - Track.flac",
            r"C:\TestMusic\_Playlists\Chill.m3u",
            r"C:\TestMusic\_Playlists\01 - Track.flac",
            r"C:\TestMusic\staging\complete\01 - Track.flac",
            r"C:\TestMusic\.git\objects\pack\abc",
            r"C:\TestMusic\Artist\.hidden\01 - Track.flac",
            r"C:\TestMusic\Artist\Album\01 - Track.flac.tmp",
            r"C:\TestMusic\Artist\Album\01 - Track.part",
            r"C:\TestMusic\Artist\Album\.noctis-12345.flac",
            r"C:\TestMusic\Artist\Album\.crate-staging.flac",
            r"C:\TestMusic\Artist\Album\~$temp.flac",
            r"C:\TestMusic\Artist\Album\cover.jpg",
            r"C:\TestMusic\Artist\Album\notes.txt",
        ] {
            assert!(
                !is_relevant_library_path(root, Path::new(ignored), &EventKind::Create(CreateKind::File)),
                "expected path to be ignored: {}",
                ignored
            );
        }

        // Valid audio files and album folder renames/deletes are accepted
        for valid in [
            (r"C:\TestMusic\Artist\Album\01 - Track.flac", EventKind::Create(CreateKind::File)),
            (r"C:\TestMusic\Artist\Album\02 - Track.MP3", EventKind::Remove(RemoveKind::File)),
            (r"C:\TestMusic\Artist\Album\03 - Track.wav", EventKind::Modify(ModifyKind::Data(DataChange::Content))),
            (r"C:\TestMusic\Artist\Album\04 - Track.m4a", EventKind::Modify(ModifyKind::Name(RenameMode::Any))),
            (r"C:\TestMusic\Artist\Album", EventKind::Remove(RemoveKind::Folder)),
            (r"C:\TestMusic\Artist\Album", EventKind::Modify(ModifyKind::Name(RenameMode::To))),
        ] {
            assert!(
                is_relevant_library_path(root, Path::new(valid.0), &valid.1),
                "expected path to be relevant: {} ({:?})",
                valid.0,
                valid.1
            );
        }

        // Access events are always ignored
        assert!(!is_relevant_library_path(
            root,
            Path::new(r"C:\TestMusic\Artist\Album\01 - Track.flac"),
            &EventKind::Access(AccessKind::Any),
        ));
    }

    #[tokio::test]
    async fn watcher_detects_audio_add_and_delete_and_ignores_protected_folders() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let root = dir.path().to_path_buf();

        let db = Database::open_in_memory().expect("open in-memory db");
        let mut cfg = AppConfig::default();
        cfg.library_path = root.to_string_lossy().to_string();
        let cfg_arc = Arc::new(RwLock::new(cfg));
        let (events_tx, mut events_rx) = broadcast::channel(64);
        let (path_tx, path_rx) = watch::channel(root.clone());
        let suppression = Arc::new(WatcherSuppression::new());

        let handle = spawn_library_watcher_with_options(
            db.clone(),
            cfg_arc,
            events_tx,
            path_rx,
            Duration::from_millis(250),
            Some(suppression),
        );

        // Give OS watcher thread a brief moment to register recursive watch
        tokio::time::sleep(Duration::from_millis(200)).await;

        // 1. Write into ignored folders & temp files -> must NOT emit watcher library_updated
        let ignored_dir = root.join("Vault").join("Secret");
        std::fs::create_dir_all(&ignored_dir).unwrap();
        std::fs::write(ignored_dir.join("01 - Hidden.flac"), b"fake").unwrap();

        let staging_dir = root.join(".incoming");
        std::fs::create_dir_all(&staging_dir).unwrap();
        std::fs::write(staging_dir.join("02 - Incoming.flac"), b"fake").unwrap();

        let album_dir = root.join("Live Artist").join("Live Album");
        std::fs::create_dir_all(&album_dir).unwrap();
        std::fs::write(album_dir.join(".noctis-temp.flac"), b"fake").unwrap();
        std::fs::write(album_dir.join("01 - Partial.part"), b"fake").unwrap();

        // Drain any non-watcher events briefly and confirm no watcher sync occurs
        let no_event = tokio::time::timeout(Duration::from_millis(500), async {
            while let Ok(msg) = events_rx.recv().await {
                if msg.get("type").and_then(|v| v.as_str()) == Some("library_updated")
                    && msg.pointer("/data/source").and_then(|v| v.as_str()) == Some("watcher")
                {
                    return Some(msg);
                }
            }
            None
        })
        .await;
        assert!(
            no_event.is_err(),
            "ignored folders and temp files must not trigger watcher rescan"
        );

        // 2. Add a real audio file -> watcher must index it and emit library_updated
        let track_path = album_dir.join("01 - Added Track.flac");
        std::fs::write(&track_path, b"minimal-audio-bytes-for-path-indexing").unwrap();

        let _add_evt = tokio::time::timeout(Duration::from_secs(5), async {
            while let Ok(msg) = events_rx.recv().await {
                if msg.get("type").and_then(|v| v.as_str()) == Some("library_updated")
                    && msg.pointer("/data/source").and_then(|v| v.as_str()) == Some("watcher")
                {
                    return Some(msg);
                }
            }
            None
        })
        .await
        .expect("timed out waiting for watcher add event")
        .expect("channel closed");

        let (added_count, hidden_temp_count): (i64, i64) = db
            .with_conn(|conn| {
                let added: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM local_tracks WHERE filename = '01 - Added Track.flac'",
                    [],
                    |r| r.get(0),
                )?;
                let temp: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM local_tracks WHERE filename = '.noctis-temp.flac'",
                    [],
                    |r| r.get(0),
                )?;
                Ok((added, temp))
            })
            .unwrap();
        assert_eq!(added_count, 1);
        assert_eq!(hidden_temp_count, 0);

        // 3. Delete the audio file on disk -> watcher must remove it and emit library_updated
        std::fs::remove_file(&track_path).unwrap();

        let _del_evt = tokio::time::timeout(Duration::from_secs(5), async {
            while let Ok(msg) = events_rx.recv().await {
                if msg.get("type").and_then(|v| v.as_str()) == Some("library_updated")
                    && msg.pointer("/data/source").and_then(|v| v.as_str()) == Some("watcher")
                {
                    let rem: i64 = db
                        .with_conn(|conn| {
                            Ok(conn.query_row(
                                "SELECT COUNT(*) FROM local_tracks WHERE filename = '01 - Added Track.flac'",
                                [],
                                |r| r.get(0),
                            )?)
                        })
                        .unwrap_or(-1);
                    if rem == 0 {
                        return Some(msg);
                    }
                }
            }
            None
        })
        .await
        .expect("timed out waiting for watcher delete event")
        .expect("channel closed");

        let count_after_del: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM local_tracks WHERE filename = '01 - Added Track.flac'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(count_after_del, 0);

        drop(path_tx);
        let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
    }
}
