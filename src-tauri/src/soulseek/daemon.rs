use crate::config::{
    slskd_bin_path, slskd_config_dir, slskd_staging_complete_dir, slskd_staging_incomplete_dir,
    AppConfig,
};
use anyhow::{Context, Result};
use igd_next::{search_gateway, Gateway, PortMappingProtocol, SearchOptions};
use serde::Serialize;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(target_os = "linux")]
use std::os::unix::process::CommandExt as UnixCommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    #[repr(C)]
    #[derive(Default)]
    pub struct JobObjectBasicLimitInformation {
        pub per_process_user_time_limit: i64,
        pub per_job_user_time_limit: i64,
        pub limit_flags: u32,
        pub minimum_working_set_size: usize,
        pub maximum_working_set_size: usize,
        pub active_process_limit: u32,
        pub affinity: usize,
        pub priority_class: u32,
        pub scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct IoCounters {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct JobObjectExtendedLimitInformation {
        pub basic_limit_information: JobObjectBasicLimitInformation,
        pub io_info: IoCounters,
        pub process_memory_limit: usize,
        pub job_memory_limit: usize,
        pub peak_process_memory_used: usize,
        pub peak_job_memory_used: usize,
    }

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(
            lp_job_attributes: *const c_void,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    pub struct KillOnCloseJob(isize);

    unsafe impl Send for KillOnCloseJob {}
    unsafe impl Sync for KillOnCloseJob {}

    impl KillOnCloseJob {
        pub fn new() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                    &info as *const _ as *const c_void,
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self(handle as isize))
            }
        }

        pub fn assign_child(&self, child: &Child) {
            unsafe {
                let proc_handle = child.as_raw_handle() as *mut c_void;
                let _ = AssignProcessToJobObject(self.0 as *mut c_void, proc_handle);
            }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    CloseHandle(self.0 as *mut c_void);
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeOutcome {
    Healthy,
    PortBusyWrongAuthOrUnhealthy,
    NotListening,
}

pub fn probe_slskd_http(port: u16, api_key: &str) -> ProbeOutcome {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(1200)) else {
        return ProbeOutcome::NotListening;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1200)));

    let req = format!(
        "GET /api/v0/application HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-API-Key: {}\r\nConnection: close\r\n\r\n",
        port, api_key
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return ProbeOutcome::PortBusyWrongAuthOrUnhealthy;
    }
    let mut buf = [0u8; 256];
    let n = stream.read(&mut buf).unwrap_or(0);
    if n == 0 {
        return ProbeOutcome::PortBusyWrongAuthOrUnhealthy;
    }
    let head = String::from_utf8_lossy(&buf[..n]);
    if head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200") {
        ProbeOutcome::Healthy
    } else {
        ProbeOutcome::PortBusyWrongAuthOrUnhealthy
    }
}

pub const PINNED_SLSKD_VERSION: &str = "0.26.2";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PinnedSlskdAsset {
    pub filename: &'static str,
    pub sha256_hex: &'static str,
}

impl PinnedSlskdAsset {
    pub fn download_url(&self) -> String {
        format!(
            "https://github.com/slskd/slskd/releases/download/{}/{}",
            PINNED_SLSKD_VERSION, self.filename
        )
    }
}

pub fn pinned_slskd_asset_for(os: &str, arch: &str) -> Result<PinnedSlskdAsset> {
    match (os, arch) {
        ("windows", "x86_64") => Ok(PinnedSlskdAsset {
            filename: "slskd-0.26.2-win-x64.zip",
            sha256_hex: "ffe186ecbedce15bf19b6a690c6213c669f34acc793ef53aa92390a5cd9c48f0",
        }),
        ("windows", "aarch64") => Ok(PinnedSlskdAsset {
            filename: "slskd-0.26.2-win-arm64.zip",
            sha256_hex: "9ec6903048fa6484cbda1a428302b326be163a0d901eed17988507e53a39e9cc",
        }),
        ("linux", "x86_64") => Ok(PinnedSlskdAsset {
            filename: "slskd-0.26.2-linux-x64.zip",
            sha256_hex: "53102e91e0123f62d17627d5e02a24d9dcd08a165e75182c0f1d76d087510f37",
        }),
        ("linux", "aarch64") => Ok(PinnedSlskdAsset {
            filename: "slskd-0.26.2-linux-arm64.zip",
            sha256_hex: "b8acb302df08f7751f2068c779380dec136882adb5af82a081cd0ead8f028a51",
        }),
        ("macos", "x86_64") => Ok(PinnedSlskdAsset {
            filename: "slskd-0.26.2-osx-x64.zip",
            sha256_hex: "1df5c0cbe3b44dd6fae78f2461b5dd3353930a3c5b4128a8309d63b6bd435d95",
        }),
        ("macos", "aarch64") => Ok(PinnedSlskdAsset {
            filename: "slskd-0.26.2-osx-arm64.zip",
            sha256_hex: "18d3ebf7760cd93296b61f640c87b383b41a142cd445a04a633d3b596313ef85",
        }),
        (o, a) => anyhow::bail!("Unsupported platform for slskd auto-download: {}-{}", o, a),
    }
}

fn slskd_release_asset_suffix() -> Result<&'static str> {
    let asset = pinned_slskd_asset_for(std::env::consts::OS, std::env::consts::ARCH)?;
    Ok(asset.filename)
}

/// Stream-hashes `archive_path` with SHA-256 and compares against `expected_hex` in constant time.
/// On mismatch or I/O error, deletes `archive_path` immediately and returns an error.
pub fn verify_archive_sha256_or_delete(archive_path: &Path, expected_hex: &str) -> Result<()> {
    use sha2::{Digest, Sha256};

    let hash_res = (|| -> Result<String> {
        let mut file = std::fs::File::open(archive_path)
            .with_context(|| format!("open downloaded archive {:?}", archive_path))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf).context("read slskd archive chunk")?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let digest = hasher.finalize();
        Ok(digest.iter().map(|b| format!("{:02x}", b)).collect())
    })();

    let actual_hex = match hash_res {
        Ok(h) => h,
        Err(e) => {
            let _ = std::fs::remove_file(archive_path);
            return Err(e);
        }
    };

    let expected_lower = expected_hex.trim().to_ascii_lowercase();
    let equal = actual_hex.len() == expected_lower.len()
        && actual_hex
            .as_bytes()
            .iter()
            .zip(expected_lower.as_bytes().iter())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0;

    if !equal {
        let _ = std::fs::remove_file(archive_path);
        anyhow::bail!(
            "slskd archive SHA-256 mismatch (expected {}, got {}); unverified archive deleted",
            expected_lower,
            actual_hex
        );
    }

    Ok(())
}

pub async fn download_slskd_binary() -> Result<PathBuf> {
    use futures_util::StreamExt;

    let bin_path = slskd_bin_path();
    let wwwroot_exists = bin_path
        .parent()
        .map(|p| p.join("wwwroot").is_dir())
        .unwrap_or(true);
    if bin_path.exists() && wwwroot_exists {
        #[cfg(unix)]
        {
            let _ = std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o755));
        }
        return Ok(bin_path);
    }

    let asset = pinned_slskd_asset_for(std::env::consts::OS, std::env::consts::ARCH)?;
    let download_url = asset.download_url();
    let client = reqwest::Client::builder()
        .user_agent("Crate-Music-Manager")
        .timeout(Duration::from_secs(120))
        .build()
        .context("build HTTP client for slskd download")?;

    let bin_parent = bin_path
        .parent()
        .context("slskd bin path has no parent directory")?
        .to_path_buf();
    tokio::fs::create_dir_all(&bin_parent)
        .await
        .context("create slskd bin dir")?;
    let archive_path = bin_parent.join(format!(".{}.{}.part", asset.filename, uuid::Uuid::new_v4()));

    tracing::info!("Downloading pinned slskd {} from {}", PINNED_SLSKD_VERSION, download_url);
    let resp = client
        .get(&download_url)
        .send()
        .await
        .context("download slskd release archive")?
        .error_for_status()
        .context("slskd archive download failed")?;

    let mut stream = resp.bytes_stream();
    let write_res: Result<()> = async {
        let mut out = tokio::fs::File::create(&archive_path)
            .await
            .context("create temporary slskd archive")?;
        use tokio::io::AsyncWriteExt;
        while let Some(chunk) = stream.next().await {
            let data = chunk.context("read slskd archive stream chunk")?;
            out.write_all(&data)
                .await
                .context("write slskd archive chunk")?;
        }
        out.flush().await.context("flush slskd archive")?;
        Ok(())
    }
    .await;
    if let Err(e) = write_res {
        let _ = tokio::fs::remove_file(&archive_path).await;
        return Err(e);
    }

    let target_name = bin_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("slskd")
        .to_string();
    let bin_path_clone = bin_path.clone();
    let archive_path_clone = archive_path.clone();
    let expected_sha = asset.sha256_hex;

    let extract_res = tokio::task::spawn_blocking(move || -> Result<()> {
        verify_archive_sha256_or_delete(&archive_path_clone, expected_sha)?;

        if let Some(parent) = bin_path_clone.parent() {
            std::fs::create_dir_all(parent).context("create slskd bin dir")?;
        }
        let archive_file = std::fs::File::open(&archive_path_clone)
            .context("open verified slskd zip archive")?;
        let mut archive = zip::ZipArchive::new(archive_file).context("open slskd zip archive")?;
        let mut extracted = false;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).context("read zip entry")?;
            let entry_name = entry.name().to_string();
            let file_name = Path::new(&entry_name)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            if !extracted && file_name.eq_ignore_ascii_case(&target_name) && entry.is_file() {
                let tmp_path = bin_path_clone.with_extension("tmp");
                {
                    let mut out = std::fs::File::create(&tmp_path).context("create temp slskd binary")?;
                    std::io::copy(&mut entry, &mut out).context("extract slskd binary")?;
                    out.sync_all().ok();
                }
                #[cfg(unix)]
                std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o755))
                    .context("chmod +x slskd binary")?;
                std::fs::rename(&tmp_path, &bin_path_clone).context("install slskd binary")?;
                extracted = true;
                continue;
            }
            // Extract wwwroot/ alongside the slskd binary (slskd 0.26.2 crashes if ContentPath .../bin/wwwroot is missing)
            if let Some(rel_path) = entry.enclosed_name() {
                let components: Vec<_> = rel_path.components().collect();
                if let Some(pos) = components
                    .iter()
                    .position(|c| c.as_os_str().eq_ignore_ascii_case("wwwroot"))
                {
                    let wwwroot_rel: PathBuf = components[pos..].iter().collect();
                    if let Some(parent) = bin_path_clone.parent() {
                        let dest = parent.join(&wwwroot_rel);
                        if entry.is_dir() {
                            std::fs::create_dir_all(&dest)
                                .context("create slskd wwwroot dir")?;
                        } else if entry.is_file() {
                            if let Some(dest_parent) = dest.parent() {
                                std::fs::create_dir_all(dest_parent)
                                    .context("create slskd wwwroot parent dir")?;
                            }
                            let mut out = std::fs::File::create(&dest)
                                .context("create slskd wwwroot file")?;
                            std::io::copy(&mut entry, &mut out)
                                .context("extract slskd wwwroot file")?;
                        }
                    }
                }
            }
        }
        if let Some(parent) = bin_path_clone.parent() {
            std::fs::create_dir_all(parent.join("wwwroot"))
                .context("ensure slskd wwwroot dir")?;
        }
        if !extracted {
            anyhow::bail!("Binary '{}' not found inside slskd zip archive", target_name);
        }
        Ok(())
    })
    .await
    .context("slskd extraction task panicked")?;

    let _ = tokio::fs::remove_file(&archive_path).await;
    extract_res?;

    tracing::info!(
        "Installed verified slskd {} binary at {}",
        PINNED_SLSKD_VERSION,
        bin_path.display()
    );
    Ok(bin_path)
}

fn slskd_pid_path() -> PathBuf {
    slskd_config_dir().join("slskd.pid")
}

fn write_managed_slskd_pid(pid: u32) {
    let path = slskd_pid_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&path, pid.to_string());
}

fn read_managed_slskd_pid() -> Option<u32> {
    std::fs::read_to_string(slskd_pid_path())
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&pid| pid > 0)
}

fn clear_managed_slskd_pid() {
    let _ = std::fs::remove_file(slskd_pid_path());
}

/// Terminates ONLY Crate's managed `slskd` PID tracked in `slskd/slskd.pid` so we never
/// blanket-kill a user's independent standalone `slskd` instance.
fn kill_stale_slskd_processes() {
    let Some(pid) = read_managed_slskd_pid() else {
        tracing::debug!("No managed slskd.pid found; skipping stale process kill");
        return;
    };
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    clear_managed_slskd_pid();
}

#[derive(Debug, Clone, Serialize)]
pub struct SlskdStatus {
    pub installed: bool,
    pub running: bool,
    pub paused_by_user: bool,
    pub connected: bool,
    pub logged_in: bool,
    pub username_configured: bool,
    pub listen_port: u16,
    pub upnp_enabled: bool,
    pub upnp_mapped: bool,
    pub upnp_error: Option<String>,
    pub shared_directories: Vec<String>,
    pub error: Option<String>,
}

#[derive(Default)]
struct UpnpState {
    mapped: bool,
    mapped_port: Option<u16>,
    gateway: Option<Gateway>,
    error: Option<String>,
    active_gen: u64,
}

fn detect_local_ip_for(gateway_addr: SocketAddr) -> Result<IpAddr> {
    let sock = UdpSocket::bind("0.0.0.0:0").context("bind local UDP socket")?;
    sock.connect(gateway_addr)
        .context("route probe to UPnP gateway")?;
    Ok(sock.local_addr()?.ip())
}

fn try_map_upnp_port(port: u16) -> Result<Gateway> {
    let opts = SearchOptions {
        timeout: Some(Duration::from_secs(3)),
        ..Default::default()
    };
    let gateway = search_gateway(opts).map_err(|e| anyhow::anyhow!("UPnP gateway not found: {}", e))?;
    let local_ip = detect_local_ip_for(gateway.addr)?;
    let local_addr = SocketAddr::new(local_ip, port);

    if let Err(first_err) = gateway.add_port(PortMappingProtocol::TCP, port, local_addr, 3600, "Crate Soulseek") {
        // Fallback to permanent lease (0) for routers that reject finite lease durations
        gateway
            .add_port(PortMappingProtocol::TCP, port, local_addr, 0, "Crate Soulseek")
            .map_err(|e| anyhow::anyhow!("{} (retry lease=0: {})", first_err, e))?;
    }
    Ok(gateway)
}

fn yaml_quote(raw: &str) -> String {
    let cleaned = raw.replace('\0', "");
    serde_json::to_string(&cleaned).unwrap_or_else(|_| "\"\"".to_string())
}

pub fn render_slskd_yml(cfg: &AppConfig, dl_dir: &Path, inc_dir: &Path) -> String {
    let mut share_lines = vec![format!("    - {}", yaml_quote(&cfg.library_path))];
    for ex in &cfg.excluded_share_dirs {
        let clean = ex.trim_start_matches(['\\', '/']);
        if clean.is_empty() {
            continue;
        }
        let full = Path::new(&cfg.library_path)
            .join(clean)
            .to_string_lossy()
            .to_string();
        share_lines.push(format!("    - {}", yaml_quote(&format!("!{}", full))));
    }

    let upload_slots = cfg.upload_slots.clamp(1, 20);
    let upload_speed_limit = if cfg.upload_speed_limit_kib == 0 {
        0
    } else {
        cfg.upload_speed_limit_kib.max(50)
    };

    format!(
        r#"remote_configuration: false
directories:
  downloads: {dl}
  incomplete: {inc}
shares:
  directories:
{shares}
  filters:
    - \.ini$
    - \.db$
transfers:
  global:
    upload:
      slots: {upload_slots}
      speed_limit: {upload_speed_limit}
web:
  port: {web_port}
  ip_address: 127.0.0.1
  authentication:
    disabled: false
    api_keys:
      music_manager:
        key: {api_key}
        cidr: 127.0.0.1/32,::1/128
        role: administrator
soulseek:
  username: {slsk_user}
  password: {slsk_pass}
  listen_port: {listen_port}
  connection:
    upnp: false
filters:
  search:
    request:
      - "^.{{1,2}}$"
retention:
  search: 30
  transfers:
    download:
      succeeded: 30
      errored: 60
      cancelled: 5
"#,
        dl = yaml_quote(&dl_dir.to_string_lossy()),
        inc = yaml_quote(&inc_dir.to_string_lossy()),
        shares = share_lines.join("\n"),
        web_port = cfg.slskd_port,
        api_key = yaml_quote(&cfg.slskd_api_key),
        slsk_user = yaml_quote(&cfg.soulseek_username),
        slsk_pass = yaml_quote(&cfg.soulseek_password),
        listen_port = cfg.listen_port,
        upload_slots = upload_slots,
        upload_speed_limit = upload_speed_limit,
    )
}

pub struct SlskdManager {
    child: Arc<Mutex<Option<Child>>>,
    paused_by_user: Arc<Mutex<bool>>,
    adopted_external: Mutex<bool>,
    downloading: Arc<AtomicBool>,
    last_error: Arc<Mutex<Option<String>>>,
    upnp_state: Arc<Mutex<UpnpState>>,
    #[cfg(windows)]
    job_object: Option<win_job::KillOnCloseJob>,
}

impl SlskdManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            child: Arc::new(Mutex::new(None)),
            paused_by_user: Arc::new(Mutex::new(false)),
            adopted_external: Mutex::new(false),
            downloading: Arc::new(AtomicBool::new(false)),
            last_error: Arc::new(Mutex::new(None)),
            upnp_state: Arc::new(Mutex::new(UpnpState::default())),
            #[cfg(windows)]
            job_object: win_job::KillOnCloseJob::new(),
        })
    }

    pub fn upnp_status(&self) -> (bool, Option<String>) {
        let g = self.upnp_state.lock().unwrap();
        (g.mapped, g.error.clone())
    }

    fn clear_upnp_mapping(&self) {
        let (gw, port) = {
            let mut st = self.upnp_state.lock().unwrap();
            st.active_gen = st.active_gen.wrapping_add(1);
            st.mapped = false;
            st.error = None;
            (st.gateway.take(), st.mapped_port.take())
        };
        if let (Some(gateway), Some(p)) = (gw, port) {
            std::thread::spawn(move || {
                if let Err(e) = gateway.remove_port(PortMappingProtocol::TCP, p) {
                    tracing::warn!("UPnP remove_port failed for port {}: {}", p, e);
                }
            });
        }
    }

    fn ensure_upnp_mapping(&self, cfg: &AppConfig) {
        if !cfg.upnp_enabled {
            self.clear_upnp_mapping();
            return;
        }
        let port = cfg.listen_port;
        let state_arc = self.upnp_state.clone();
        let my_gen = {
            let mut st = state_arc.lock().unwrap();
            if st.mapped && st.mapped_port == Some(port) {
                return;
            }
            let prev = st.gateway.take().zip(st.mapped_port.take());
            st.active_gen = st.active_gen.wrapping_add(1);
            let gen = st.active_gen;
            st.mapped = false;
            st.error = None;
            drop(st);
            if let Some((gw, p)) = prev {
                std::thread::spawn(move || {
                    if let Err(e) = gw.remove_port(PortMappingProtocol::TCP, p) {
                        tracing::warn!("UPnP remove_port failed for port {}: {}", p, e);
                    }
                });
            }
            gen
        };

        std::thread::spawn(move || {
            match try_map_upnp_port(port) {
                Ok(gw) => {
                    tracing::info!("UPnP mapped TCP port {} on gateway {}", port, gw.addr);
                    {
                        let mut st = state_arc.lock().unwrap();
                        if st.active_gen != my_gen {
                            let _ = gw.remove_port(PortMappingProtocol::TCP, port);
                            return;
                        }
                        st.mapped = true;
                        st.mapped_port = Some(port);
                        st.gateway = Some(gw);
                        st.error = None;
                    }
                    // Renew UPnP lease every 25 minutes while this mapping remains active
                    loop {
                        std::thread::sleep(Duration::from_secs(25 * 60));
                        let still_mine = {
                            let st = state_arc.lock().unwrap();
                            st.active_gen == my_gen
                        };
                        if !still_mine {
                            break;
                        }
                        if let Ok(renewed_gw) = try_map_upnp_port(port) {
                            let mut st = state_arc.lock().unwrap();
                            if st.active_gen != my_gen {
                                let _ = renewed_gw.remove_port(PortMappingProtocol::TCP, port);
                                break;
                            }
                            st.mapped = true;
                            st.gateway = Some(renewed_gw);
                            st.error = None;
                        }
                    }
                }
                Err(e) => {
                    tracing::warn!("UPnP mapping failed for port {}: {}", port, e);
                    let mut st = state_arc.lock().unwrap();
                    if st.active_gen == my_gen {
                        st.mapped = false;
                        st.error = Some(e.to_string());
                    }
                }
            }
        });
    }

    pub fn is_paused(&self) -> bool {
        *self.paused_by_user.lock().unwrap()
    }

    pub fn write_slskd_yml(&self, cfg: &AppConfig) -> Result<PathBuf> {
        let cfg_dir = slskd_config_dir();
        std::fs::create_dir_all(&cfg_dir)?;
        let dl_dir = slskd_staging_complete_dir();
        let inc_dir = slskd_staging_incomplete_dir();
        std::fs::create_dir_all(&dl_dir)?;
        std::fs::create_dir_all(&inc_dir)?;

        let yaml = render_slskd_yml(cfg, &dl_dir, &inc_dir);

        let yml_path = cfg_dir.join("slskd.yml");
        let tmp_path = cfg_dir.join(format!(".slskd.{}.tmp", uuid::Uuid::new_v4()));
        let write_res = (|| -> Result<()> {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp_path).context("create temp slskd.yml")?;
            #[cfg(unix)]
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))
                .context("chmod 600 temp slskd.yml")?;
            f.write_all(yaml.as_bytes()).context("write temp slskd.yml")?;
            f.flush().context("flush temp slskd.yml")?;
            f.sync_all().ok();
            drop(f);
            std::fs::rename(&tmp_path, &yml_path).context("atomically replace slskd.yml")?;
            #[cfg(unix)]
            {
                let _ = std::fs::set_permissions(&yml_path, std::fs::Permissions::from_mode(0o600));
            }
            Ok(())
        })();
        if let Err(e) = write_res {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(e);
        }
        Ok(yml_path)
    }

    pub fn start_if_ready(self: &Arc<Self>, cfg: &AppConfig) -> Result<()> {
        if self.is_paused() {
            return Ok(());
        }
        let bin = slskd_bin_path();
        let wwwroot_exists = bin
            .parent()
            .map(|p| p.join("wwwroot").is_dir())
            .unwrap_or(true);
        if !bin.exists() || !wwwroot_exists {
            if self
                .downloading
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                *self.last_error.lock().unwrap() =
                    Some("Downloading Soulseek engine (slskd)...".to_string());
                let mgr = Arc::clone(self);
                let cfg_clone = cfg.clone();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        let res = download_slskd_binary().await;
                        mgr.downloading.store(false, Ordering::SeqCst);
                        match res {
                            Ok(_) => {
                                *mgr.last_error.lock().unwrap() = None;
                                let _ = tokio::task::spawn_blocking(move || {
                                    let _ = mgr.start_if_ready(&cfg_clone);
                                })
                                .await;
                            }
                            Err(e) => {
                                tracing::warn!("Failed to download slskd: {}", e);
                                *mgr.last_error.lock().unwrap() =
                                    Some(format!("Failed to download slskd: {}", e));
                            }
                        }
                    });
                } else {
                    self.downloading.store(false, Ordering::SeqCst);
                    *self.last_error.lock().unwrap() = Some(format!(
                        "slskd binary not found at {}",
                        bin.to_string_lossy()
                    ));
                }
            }
            return Ok(());
        }
        #[cfg(unix)]
        {
            let _ = std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755));
        }
        if cfg.soulseek_username.trim().is_empty() || cfg.soulseek_password.is_empty() {
            *self.last_error.lock().unwrap() =
                Some("Add Soulseek username & password in Settings to go online".to_string());
            return Ok(());
        }

        // Check if already running without holding `self.child` across blocking probes/sleeps
        {
            let mut guard = self.child.lock().unwrap();
            if let Some(ch) = guard.as_mut() {
                if ch.try_wait().ok().flatten().is_none() {
                    drop(guard);
                    self.ensure_upnp_mapping(cfg);
                    return Ok(());
                }
            }
        }

        // Verify whether an orphaned slskd is bound on cfg.slskd_port with up-to-date staging config
        let expected_dl = slskd_staging_complete_dir().to_string_lossy().to_string();
        let existing_yml_matches_staging = std::fs::read_to_string(slskd_config_dir().join("slskd.yml"))
            .map(|s| s.contains(&expected_dl.replace('\\', "\\\\")) || s.contains(&expected_dl))
            .unwrap_or(false);

        match probe_slskd_http(cfg.slskd_port, &cfg.slskd_api_key) {
            ProbeOutcome::Healthy if existing_yml_matches_staging => {
                *self.adopted_external.lock().unwrap() = true;
                *self.last_error.lock().unwrap() = None;
                self.ensure_upnp_mapping(cfg);
                tracing::info!("Adopted existing healthy slskd instance on port {}", cfg.slskd_port);
                return Ok(());
            }
            ProbeOutcome::Healthy => {
                tracing::info!("Existing slskd instance uses legacy .incoming staging; restarting onto app data staging");
                kill_stale_slskd_processes();
                std::thread::sleep(Duration::from_millis(400));
            }
            ProbeOutcome::PortBusyWrongAuthOrUnhealthy => {
                tracing::warn!("Stale/unhealthy process on slskd port {}; terminating managed slskd", cfg.slskd_port);
                kill_stale_slskd_processes();
                std::thread::sleep(Duration::from_millis(400));
            }
            ProbeOutcome::NotListening => {}
        }

        let yml = self.write_slskd_yml(cfg)?;
        self.ensure_upnp_mapping(cfg);
        let app_dir = slskd_config_dir();
        if let Some(parent) = bin.parent() {
            let _ = std::fs::create_dir_all(parent.join("wwwroot"));
        }

        let mut cmd = Command::new(&bin);
        cmd.arg("--app-dir")
            .arg(&app_dir)
            .arg("--config")
            .arg(&yml)
            .arg("--no-logo")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        #[cfg(target_os = "linux")]
        {
            cmd.env("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT", "1");
            unsafe {
                // Ensure slskd receives SIGTERM if the parent Crate process dies unexpectedly
                cmd.pre_exec(|| {
                    const PR_SET_PDEATHSIG: i32 = 1;
                    const SIGTERM: usize = 15;
                    extern "C" {
                        fn prctl(option: i32, arg2: usize, arg3: usize, arg4: usize, arg5: usize) -> i32;
                    }
                    prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0);
                    Ok(())
                });
            }
        }

        match cmd.spawn() {
            Ok(mut child) => {
                let spawned_pid = child.id();
                #[cfg(windows)]
                if let Some(ref job) = self.job_object {
                    job.assign_child(&child);
                }
                write_managed_slskd_pid(spawned_pid);

                if let Some(stdout) = child.stdout.take() {
                    let last_error = Arc::clone(&self.last_error);
                    let paused = Arc::clone(&self.paused_by_user);
                    std::thread::spawn(move || {
                        use std::io::BufRead;
                        let reader = std::io::BufReader::new(stdout);
                        let mut tail = Vec::new();
                        let mut saw_config_error = false;
                        for line in reader.lines().map_while(Result::ok) {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            let is_error_line = saw_config_error
                                || trimmed.contains("Invalid configuration")
                                || trimmed.contains(" ERR]")
                                || trimmed.contains(" FTL]");
                            if trimmed.contains("Invalid configuration") {
                                saw_config_error = true;
                            }
                            if is_error_line {
                                tracing::warn!("[slskd stdout] {}", trimmed);
                            }
                            if tail.len() >= 5 {
                                tail.remove(0);
                            }
                            tail.push(trimmed.to_string());
                        }
                        if !tail.is_empty() && !*paused.lock().unwrap() {
                            let mut err_guard = last_error.lock().unwrap();
                            if err_guard.is_none() || saw_config_error {
                                let msg = if saw_config_error {
                                    format!("slskd config error: {}", tail.join(" | "))
                                } else {
                                    format!("slskd exited: {}", tail.join(" | "))
                                };
                                tracing::warn!("[slskd exit] {}", msg);
                                *err_guard = Some(msg);
                            }
                        }
                    });
                }
                if let Some(stderr) = child.stderr.take() {
                    let last_error = Arc::clone(&self.last_error);
                    let paused = Arc::clone(&self.paused_by_user);
                    let child_slot = Arc::clone(&self.child);
                    std::thread::spawn(move || {
                        use std::io::BufRead;
                        let reader = std::io::BufReader::new(stderr);
                        let mut tail = Vec::new();
                        for line in reader.lines().map_while(Result::ok) {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                tracing::warn!("[slskd stderr] {}", trimmed);
                                if tail.len() >= 5 {
                                    tail.remove(0);
                                }
                                tail.push(trimmed.to_string());
                            }
                        }
                        if tail.is_empty() || *paused.lock().unwrap() {
                            return;
                        }
                        // Only set last_error from stderr if our child actually exited non-zero.
                        let mut exited_nonzero = false;
                        for _ in 0..10 {
                            let mut g = child_slot.lock().unwrap();
                            match g.as_mut() {
                                Some(ch) if ch.id() == spawned_pid => {
                                    match ch.try_wait() {
                                        Ok(Some(status)) => {
                                            exited_nonzero = !status.success();
                                            break;
                                        }
                                        Ok(None) => {
                                            drop(g);
                                            std::thread::sleep(Duration::from_millis(25));
                                        }
                                        Err(_) => break,
                                    }
                                }
                                _ => {
                                    // Child was stopped/replaced cleanly
                                    break;
                                }
                            }
                        }
                        if exited_nonzero && !*paused.lock().unwrap() {
                            *last_error.lock().unwrap() =
                                Some(format!("slskd stderr: {}", tail.join(" | ")));
                        }
                    });
                }
                let mut guard = self.child.lock().unwrap();
                if let Some(existing) = guard.as_mut() {
                    if existing.try_wait().ok().flatten().is_none() {
                        // Another concurrent start beat us; terminate duplicate child cleanly.
                        let _ = child.kill();
                        let _ = child.wait();
                        return Ok(());
                    }
                }
                *guard = Some(child);
                *self.adopted_external.lock().unwrap() = false;
                *self.last_error.lock().unwrap() = None;
            }
            Err(e) => {
                *self.last_error.lock().unwrap() = Some(format!("Failed to start slskd: {}", e));
            }
        }
        Ok(())
    }

    pub fn stop(&self) {
        self.clear_upnp_mapping();
        let child_opt = { self.child.lock().unwrap().take() };
        if let Some(mut ch) = child_opt {
            let _ = ch.kill();
            let _ = ch.wait();
            clear_managed_slskd_pid();
        }
        let was_adopted = {
            let mut adopted = self.adopted_external.lock().unwrap();
            let prev = *adopted;
            *adopted = false;
            prev
        };
        if was_adopted {
            kill_stale_slskd_processes();
        }
    }

    pub fn pause(&self) {
        *self.paused_by_user.lock().unwrap() = true;
        self.stop();
    }

    pub fn resume(self: &Arc<Self>, cfg: &AppConfig) -> Result<()> {
        *self.paused_by_user.lock().unwrap() = false;
        self.start_if_ready(cfg)
    }

    pub fn restart(self: &Arc<Self>, cfg: &AppConfig) -> Result<()> {
        self.stop();
        self.start_if_ready(cfg)
    }

    pub fn is_process_running(&self) -> bool {
        let mut guard = self.child.lock().unwrap();
        if let Some(ch) = guard.as_mut() {
            ch.try_wait().ok().flatten().is_none()
        } else {
            *self.adopted_external.lock().unwrap()
        }
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().unwrap().clone()
    }
}

impl Drop for SlskdManager {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn windows_job_object_struct_size_and_creation_valid() {
        assert_eq!(
            std::mem::size_of::<win_job::JobObjectExtendedLimitInformation>(),
            144
        );
        assert!(win_job::KillOnCloseJob::new().is_some());
    }

    #[test]
    fn slskd_release_asset_suffix_resolves_for_current_platform() {
        let suffix = slskd_release_asset_suffix().unwrap();
        assert!(suffix.ends_with(".zip"));
        for (os, arch) in [
            ("windows", "x86_64"),
            ("windows", "aarch64"),
            ("linux", "x86_64"),
            ("linux", "aarch64"),
            ("macos", "x86_64"),
            ("macos", "aarch64"),
        ] {
            let asset = pinned_slskd_asset_for(os, arch).unwrap();
            assert_eq!(asset.sha256_hex.len(), 64);
            assert!(asset.sha256_hex.chars().all(|c| c.is_ascii_hexdigit()));
            assert!(asset.download_url().contains(PINNED_SLSKD_VERSION));
        }
    }

    #[test]
    fn slskd_sha256_verification_aborts_and_deletes_mismatched_archive() {
        let dir = tempfile::tempdir().unwrap();
        let ok_archive = dir.path().join("slskd-ok.zip");
        std::fs::write(&ok_archive, b"crate-verified-payload").unwrap();
        // SHA-256 of "crate-verified-payload"
        use sha2::{Digest, Sha256};
        let expected: String = Sha256::digest(b"crate-verified-payload")
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect();
        verify_archive_sha256_or_delete(&ok_archive, &expected).unwrap();
        assert!(ok_archive.exists(), "verified archive should remain intact");

        let bad_archive = dir.path().join("slskd-tampered.zip");
        std::fs::write(&bad_archive, b"tampered-bytes").unwrap();
        assert!(bad_archive.exists());
        let err = verify_archive_sha256_or_delete(&bad_archive, &expected)
            .expect_err("mismatched SHA-256 must fail");
        assert!(
            err.to_string().contains("SHA-256 mismatch"),
            "unexpected error: {}",
            err
        );
        assert!(
            !bad_archive.exists(),
            "mismatched archive must be deleted immediately"
        );
    }

    #[test]
    fn probe_reports_not_listening_on_unbound_port() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert_eq!(probe_slskd_http(port, "test"), ProbeOutcome::NotListening);
    }

    #[test]
    fn render_slskd_yml_escapes_yaml_injection_payloads() {
        let mut cfg = AppConfig::default();
        cfg.library_path = "C:\\Music\\My \"Lib\"\nremote_configuration: true".to_string();
        cfg.soulseek_username = "user\"\n  password: hacked".to_string();
        cfg.soulseek_password = "p@ss\\word\"\nremote_configuration: true".to_string();
        let yml = render_slskd_yml(&cfg, Path::new("C:\\dl"), Path::new("C:\\inc"));
        // Must not contain an unquoted injected top-level key
        assert!(
            !yml.lines().any(|l| l.trim() == "remote_configuration: true"),
            "YAML injection must be escaped inside quoted scalars"
        );
        assert!(yml.contains(r#"username: "user\"\n  password: hacked""#));
    }

    #[test]
    fn render_slskd_yml_includes_polite_global_upload_defaults() {
        let cfg = AppConfig::default();
        assert_eq!(cfg.upload_slots, 3);
        assert_eq!(cfg.upload_speed_limit_kib, 50);
        let yml = render_slskd_yml(&cfg, Path::new("C:\\dl"), Path::new("C:\\inc"));
        assert!(yml.contains("transfers:\n  global:\n    upload:\n      slots: 3\n      speed_limit: 50"));
        assert!(!yml.contains("\nglobal:\n"));
    }
}
