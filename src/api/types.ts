export type QualityTier =
  | 'hires_verified'
  | 'cd_verified'
  | 'lossy_upgradeable'
  | 'unverified'
  | 'suspect';

export type ReleaseType = 'album' | 'ep' | 'single' | 'compilation' | 'unknown';

export interface LibraryStats {
  total_artists: number;
  total_albums: number;
  total_tracks: number;
  flac_count: number;
  mp3_count: number;
  wav_count: number;
  other_count: number;
  hires_count: number;
  lossy_upgradeable_count: number;
  local_only_artists: number;
  tracked_discography_artists: number;
  library_path: string;
  total_size_bytes: number;
  last_scan_at: number | null;
}

export interface LocalArtist {
  id: number;
  folder_name: string;
  display_name: string;
  deezer_id: string | null;
  mbid: string | null;
  itunes_id: string | null;
  image_url: string | null;
  banner_path: string | null;
  track_discography: boolean;
  is_local_only: boolean;
  album_count: number;
  track_count: number;
  mp3_count: number;
}

export interface LocalAlbum {
  id: number;
  artist_id: number;
  artist_name: string;
  folder_path: string;
  title: string;
  catalog_provider: string | null;
  catalog_id: string | null;
  release_type: ReleaseType;
  release_year: number | null;
  release_date?: string | null;
  expected_tracks: number | null;
  owned_tracks: number;
  cover_path: string | null;
  cover_url: string | null;
  auto_fill: boolean;
  effective_owned_tracks?: number | null;
  paired_album_ids?: number[];
}

export interface LocalAlbumSummary {
  id: number;
  artist_id: number;
  artist_name: string;
  folder_path: string;
  title: string;
  catalog_provider: string | null;
  catalog_id: string | null;
  release_type: ReleaseType;
  release_year: number | null;
  release_date?: string | null;
  expected_tracks: number | null;
  owned_tracks: number;
  effective_owned_tracks: number;
  paired_album_ids: number[];
  cover_path: string | null;
  cover_url: string | null;
  auto_fill: boolean;
  artist_is_local_only: boolean;
  artist_track_discography: boolean;
  latest_mtime: number;
  flac_count: number;
  wav_count: number;
  mp3_count: number;
  hires_count: number;
  max_bit_depth: number | null;
  max_sample_rate: number | null;
  primary_codec: string;
  quality_summary: string;
  avg_dr14?: number | null;
  avg_lufs?: number | null;
  album_artist?: string | null;
  group_key?: string | null;
  grouped_album_ids?: number[];
}

export type LibraryTrackSort = 'title' | 'artist' | 'album' | 'recent' | 'duration';
export type SortDirection = 'asc' | 'desc';

export interface TrackPageResponse {
  items: LocalTrack[];
  next_cursor: string | null;
  total_count: number;
}

export interface OnThisDayAlbumItem {
  album_id: number;
  artist_id: number;
  title: string;
  artist_name: string;
  release_date: string;
  release_year: number;
  years_ago: number;
  exact_match: boolean;
  is_milestone: boolean;
  cover_path: string | null;
  cover_url: string | null;
  owned_tracks: number;
}

export interface RecentlyForgottenItem {
  album_id: number;
  artist_id: number;
  title: string;
  artist_name: string;
  cover_path: string | null;
  cover_url: string | null;
  release_year: number | null;
  play_count: number;
  last_played_at: number;
  days_since_played: number;
  sample_track_id: number | null;
  sample_track_title: string | null;
}

export interface MissingCoversSummary {
  count: number;
  album_ids: number[];
}

export interface LibraryShelvesResponse {
  on_this_day: OnThisDayAlbumItem[];
  recently_forgotten: RecentlyForgottenItem[];
  missing_covers: MissingCoversSummary;
}

export interface DuplicateTrackItem {
  track_id: number;
  album_id: number;
  artist_id: number;
  artist_name: string;
  album_title: string;
  title: string;
  file_path: string;
  filename: string;
  file_size: number;
  codec: string;
  bit_depth: number | null;
  sample_rate: number | null;
  bitrate_kbps: number | null;
  duration_ms: number | null;
  quality_tier: QualityTier | string;
  integrity_status?: IntegrityStatus | null;
  dr_score?: number | null;
  fake_24bit: boolean;
  upsampled: boolean;
  is_recommended_keeper: boolean;
}

export interface DuplicateGroup {
  group_id: string;
  match_kind: 'acoustic' | 'metadata' | string;
  similarity: number;
  recommended_keeper_id: number;
  keeper_reason: string;
  reclaimable_bytes: number;
  tracks: DuplicateTrackItem[];
}

export interface DuplicateScanStatus {
  running: boolean;
  total: number;
  processed: number;
  cached_hits: number;
  fingerprinted: number;
  group_count: number;
  reclaimable_bytes: number;
  current_file: string | null;
  started_at: number | null;
  finished_at: number | null;
  last_error: string | null;
}

export interface DuplicatesResponse {
  status: DuplicateScanStatus;
  groups: DuplicateGroup[];
}

export interface DuplicateResolutionItem {
  keeper_track_id: number;
  remove_track_ids: number[];
}

export interface DuplicateResolveResult {
  dry_run: boolean;
  undo_id: string | null;
  moved_count: number;
  preserved_lyrics_count: number;
  freed_bytes: number;
  preview_files: string[];
  errors: string[];
}

export interface UndoResult {
  ok: boolean;
  undo_id: string;
  action_type: string;
  summary: string;
  restored_count: number;
  errors: string[];
}

export interface BatchTrashResponse {
  dry_run: boolean;
  undo_id: string | null;
  track_count: number;
  moved_count: number;
  freed_bytes: number;
  sample_titles: string[];
  errors: string[];
}

export interface BatchTagFileResult {
  track_id: number;
  title: string;
  ok: boolean;
  error: string | null;
}

export interface BatchTagsResponse {
  dry_run: boolean;
  track_count: number;
  updated_count: number;
  failed_count: number;
  fields: string[];
  sample_titles: string[];
  results: BatchTagFileResult[];
}

export interface PairedAlbumInfo {
  album_id: number;
  title: string;
  owned_tracks: number;
  is_auto: boolean;
}

export interface AlbumPairsResponse {
  pairs: PairedAlbumInfo[];
  candidates: LocalAlbum[];
}

export interface LocalTrack {
  id: number;
  album_id: number;
  artist_id: number;
  artist_name: string;
  album_title: string;
  file_path: string;
  filename: string;
  file_size: number;
  codec: string;
  bit_depth: number | null;
  sample_rate: number | null;
  bitrate_kbps: number | null;
  duration_ms: number | null;
  title: string;
  track_number: number | null;
  disc_number: number | null;
  isrc: string | null;
  quality_tier: QualityTier;
  audit_json: string | null;
  master_ceiling?: 'confirmed_best' | 'lossy_best' | 'cd_16' | string | null;
  master_ceiling_source?: string | null;
  integrity_status?: IntegrityStatus | null;
}

export type IntegrityStatus =
  | 'ok'
  | 'corrupt'
  | 'md5_mismatch'
  | 'truncated'
  | 'no_md5_crc_ok';

export interface ForensicsReport {
  verdict: 'Pass' | 'Fail' | 'Suspect';
  reason: string | null;
  codec: string;
  bit_depth: number | null;
  sample_rate: number | null;
  md5_valid: boolean | null;
  zero_padded_ratio: number | null;
  detected_cutoff_hz: number | null;
  cliff_drop_db: number | null;
  upper_floor_db: number | null;
  spectrum_bins_db: number[];
  max_freq_hz: number;
  integrity_status?: IntegrityStatus | null;
  lufs?: number | null;
  lra?: number | null;
  true_peak_db?: number | null;
  dr_score?: number | null;
  clipping_detected?: boolean | null;
  dc_offset?: number | null;
  fake_24bit?: boolean | null;
  upsampled?: boolean | null;
  soft_high_end?: boolean | null;
}

export interface IntegritySweepStatus {
  running: boolean;
  cancelled: boolean;
  total: number;
  processed: number;
  skipped: number;
  ok_count: number;
  no_md5_crc_ok_count: number;
  corrupt_count: number;
  md5_mismatch_count: number;
  truncated_count: number;
  current_file: string | null;
  started_at: number | null;
  finished_at: number | null;
}

export interface CatalogArtistResult {
  provider: string;
  id: string;
  name: string;
  image_url: string | null;
  local_artist_id: number | null;
  in_library: boolean;
  track_discography: boolean;
  nb_fan?: number | null;
}

export interface CatalogAlbumResult {
  provider: string;
  id: string;
  title: string;
  artist_id: string;
  artist_name: string;
  cover_url: string | null;
  release_type: ReleaseType;
  release_date: string | null;
  track_count: number | null;
  explicit: boolean;
  local_album_id: number | null;
  owned_tracks: number;
  itunes_collection_id?: string | null;
  apple_music_url?: string | null;
  deezer_id?: string | null;
  fans?: number | null;
}

export interface CatalogOverrideRequest {
  kind: 'artist' | 'album';
  artist: string;
  album?: string | null;
  apple_music_url?: string | null;
  itunes_id?: string | null;
  deezer_id?: string | null;
}

export interface CatalogOverrideResponse {
  ok: boolean;
  kind: 'artist' | 'album' | string;
  artist: string;
  album: string | null;
  apple_music_url: string | null;
  itunes_id: string | null;
  deezer_id: string | null;
  invalidated_media_entries: number;
}

export interface DeleteCatalogOverrideResponse {
  ok: boolean;
  removed: boolean;
  invalidated_media_entries: number;
}

export interface CatalogTrackResult {
  provider: string;
  id: string;
  title: string;
  artist_name: string;
  artists?: string[];
  album_id: string;
  album_title: string;
  cover_url: string | null;
  duration_ms: number;
  track_number: number;
  disc_number: number;
  isrc: string | null;
  preview_url: string | null;
  explicit: boolean;
  local_track_id: number | null;
  local_quality_tier: QualityTier | null;
  local_codec: string | null;
  shared_from_album_id?: number | null;
  shared_from_album_title?: string | null;
  rank?: number | null;
}

export type UrlIntentSource = 'apple_music' | 'deezer' | 'spotify';
export type UrlIntentKind = 'artist' | 'album' | 'track';

export interface UrlIntentResolution {
  source: UrlIntentSource;
  kind: UrlIntentKind;
  provider: string;
  id: string;
  title: string;
  subtitle?: string | null;
  image_url?: string | null;
  local_id?: number | null;
  album_id?: string | null;
}

export interface CatalogSearchResponse {
  query: string;
  corrected_query: string | null;
  artists: CatalogArtistResult[];
  albums: CatalogAlbumResult[];
  tracks: CatalogTrackResult[];
  url_intent?: UrlIntentResolution | null;
}

export interface SearchStreamChunk {
  stage: 'local' | 'deezer' | 'itunes' | 'url_intent' | string;
  query: string;
  corrected_query?: string | null;
  artists: CatalogArtistResult[];
  albums: CatalogAlbumResult[];
  tracks: CatalogTrackResult[];
  url_intent?: UrlIntentResolution | null;
  done: boolean;
  elapsed_ms: number;
}

export interface TopAffinityArtist {
  artist_key: string;
  artist_name: string;
  score: number;
  last_played_at: number | null;
  local_artist_id: number | null;
}

export interface SearchAffinityResponse {
  active_source: 'noctis' | 'crate' | 'library' | string;
  artist_scores: Record<string, number>;
  album_scores: Record<string, number>;
  top_artists: TopAffinityArtist[];
  computed_at: number;
}

export interface CatalogAlbumDetail {
  album: CatalogAlbumResult;
  tracks: CatalogTrackResult[];
}

export interface CatalogArtistDetail {
  artist: CatalogArtistResult;
  albums: CatalogAlbumResult[];
  eps: CatalogAlbumResult[];
  singles: CatalogAlbumResult[];
  extras: CatalogAlbumResult[];
  top_tracks?: CatalogTrackResult[];
  related_artists?: CatalogArtistResult[];
}

export interface ArtistStreamChunk {
  stage: 'cache' | 'local' | 'deezer' | 'itunes' | 'merged' | 'error' | string;
  detail?: CatalogArtistDetail | null;
  error?: string | null;
  done: boolean;
  elapsed_ms: number;
}

export interface MissingTrackItem {
  catalog_track_id: string;
  catalog_album_id: string;
  artist_name: string;
  album_title: string;
  release_type: ReleaseType;
  cover_url: string | null;
  title: string;
  track_number: number;
  disc_number: number;
  duration_ms: number;
  isrc: string | null;
  preview_url: string | null;
  reason: 'incomplete_album' | 'tracked_discography';
  local_album_id: number | null;
  replace_local_track_id: number | null;
}

export interface MissingAlbumGroup {
  catalog_album_id: string;
  artist_name: string;
  album_title: string;
  release_type: ReleaseType;
  release_date: string | null;
  cover_url: string | null;
  owned_count: number;
  total_count: number;
  reason: 'incomplete_album' | 'tracked_discography';
  local_album_id: number | null;
  auto_fill: boolean;
  tracks: MissingTrackItem[];
}

export interface MissingScanResponse {
  total_missing_tracks: number;
  groups: MissingAlbumGroup[];
}

export interface ClosestLocalCandidate {
  local_track_id: number;
  local_album_id: number;
  local_artist: string;
  local_album: string;
  local_title: string;
  track_number: number | null;
  duration_ms: number | null;
  duration_diff_ms: number | null;
  title_similarity: number;
  scope: string;
}

export interface MissingTrackDiagnostic {
  catalog_track_id: string;
  catalog_album_id: string;
  artist_name: string;
  album_title: string;
  track_number: number;
  title: string;
  duration_ms: number;
  local_album_id: number | null;
  local_album_title: string | null;
  reason_code: string;
  reason_detail: string;
  closest_local: ClosestLocalCandidate | null;
}

export interface MissingDiagnosticsResponse {
  generated_at: number;
  total_groups: number;
  total_missing_tracks: number;
  reason_counts: Record<string, number>;
  items: MissingTrackDiagnostic[];
  markdown: string;
}

export interface DownloadJob {
  id: string;
  target_artist: string;
  target_album: string;
  target_track: string;
  target_track_number: number | null;
  target_disc_number: number | null;
  target_duration_ms: number | null;
  catalog_album_id: string | null;
  catalog_track_id: string | null;
  cover_url: string | null;
  replace_local_track_id: number | null;
  quality_ceiling_json: string | null;
  status:
    | 'queued'
    | 'awaiting_selection'
    | 'searching'
    | 'downloading'
    | 'verifying'
    | 'importing'
    | 'completed'
    | 'failed'
    | 'needs_review';
  progress: number;
  speed_bps: number;
  chosen_peer: string | null;
  chosen_remote_path: string | null;
  forensics_json: string | null;
  candidates_json: string | null;
  attempts: number;
  error_msg: string | null;
  imported_path?: string | null;
  explicit_pick?: boolean;
  created_at: number;
  updated_at: number;
}

export interface SoulseekCandidate {
  username: string;
  filename: string;
  directory: string;
  size: number;
  codec: string;
  bit_depth: number | null;
  sample_rate: number | null;
  bitrate_kbps: number | null;
  duration_sec: number | null;
  has_free_slot: boolean;
  queue_length: number;
  upload_speed_bps: number;
  score: number;
  is_outlier_suspect: boolean;
  is_lossy: boolean;
  title_similarity?: number;
  duration_diff_sec?: number | null;
  is_fallback_match?: boolean;
  quality_tier?: number;
  peer_fake_count?: number;
  artist_match?: boolean;
  peer_reject_count?: number;
  peer_on_cooldown?: boolean;
  peer_unreliable?: boolean;
}

export interface JobCandidatesResponse {
  job_id: string;
  query_used: string;
  swarm_ceiling_label: string;
  candidates: SoulseekCandidate[];
  from_cache: boolean;
}

export interface SoulseekSearchResponse {
  query: string;
  swarm_ceiling_label: string;
  total_results: number;
  candidates: SoulseekCandidate[];
}

export interface SlskdStatus {
  installed: boolean;
  running: boolean;
  paused_by_user: boolean;
  connected: boolean;
  logged_in: boolean;
  username_configured: boolean;
  listen_port: number;
  upnp_enabled: boolean;
  upnp_mapped: boolean;
  upnp_error: string | null;
  shared_directories: string[];
  error: string | null;
}

export interface AppSettings {
  library_path: string;
  server_port: number;
  soulseek_username: string;
  has_soulseek_password: boolean;
  listen_port: number;
  upnp_enabled: boolean;
  allow_lossy_fallback: boolean;
  prefer_hires_24bit: boolean;
  manual_source_selection: boolean;
  search_interval_ms: number;
  excluded_share_dirs: string[];
  local_only_folders: string[];
  launch_at_startup: boolean;
  minimize_to_tray_on_close: boolean;
  desktop_notifications_on_import: boolean;
  forensics_mode: 'smart' | 'strict';
  fetch_lyrics_on_import: boolean;
  max_concurrent_downloads: number;
  min_peer_speed_kbps: number;
  auto_clear_completed_mins: number;
  filename_template: string;
  remote_public_url: string;
  remote_access_enabled: boolean;
  custom_titlebar: boolean;
  app_icon: string;
  live_media_local_enabled: boolean;
  live_media_apple_enabled: boolean;
  live_media_ytdlp_enabled: boolean;
  trash_retention_days?: number;
}

export interface TrashStatsResponse {
  file_count: number;
  total_bytes: number;
  legacy_file_count: number;
  legacy_total_bytes: number;
  retention_days: number;
}

export interface EmptyTrashResponse {
  ok: boolean;
  removed_files: number;
  freed_bytes: number;
  legacy_removed_files: number;
  legacy_freed_bytes: number;
  cleared_undo_rows: number;
}

export type LiveMediaKind = 'video' | 'gif';
export type LiveMediaSource = 'local' | 'apple_music' | 'yt_dlp';

export interface ResolvedLiveMedia {
  available: boolean;
  url: string | null;
  mime: string | null;
  media_kind: LiveMediaKind | null;
  source: LiveMediaSource | null;
}

export interface ResolvedCatalogPreview {
  available: boolean;
  preview_url: string | null;
  source: string | null;
  expires_at: number | null;
  status: string;
}

export interface MediaCacheStats {
  file_count: number;
  total_bytes: number;
  miss_count: number;
  ytdlp_available: boolean;
}

export interface ClearMediaCacheResult {
  removed_files: number;
  freed_bytes: number;
}

export interface PeerReputationItem {
  username: string;
  avg_speed_bps: number;
  completed_count: number;
  failed_count?: number;
  stall_count: number;
  fake_count: number;
  fake_strikes?: number;
  reject_count: number;
  shadow_banned?: boolean;
  cooldown_until: number;
  is_cooled_down: boolean;
  last_seen: number;
}

export interface ShareHealthResponse {
  uploading_slots: number;
  upload_slots_limit: number;
  upload_speed_bps: number;
  upload_speed_limit_kib: number;
  shared_dirs_count: number;
  shared_files_count: number;
  files_uploaded_session: number;
  listen_port: number;
  upnp_ok: boolean;
  port_status: 'open' | 'closed' | 'manual' | 'offline' | string;
  status_label: string;
  hint: string | null;
}

export interface PlaylistTrackDiff {
  index: number;
  title: string;
  artist_name: string;
  album_title: string;
  cover_url: string | null;
  duration_ms: number;
  track_number: number;
  catalog_album_id: string | null;
  catalog_track_id: string | null;
  isrc: string | null;
  preview_url: string | null;
  local_track_id: number | null;
  local_quality_tier: QualityTier | null;
  local_codec: string | null;
}

export interface PlaylistImportResponse {
  source: string;
  playlist_name: string;
  cover_url: string | null;
  total_tracks: number;
  owned_count: number;
  missing_count: number;
  tracks: PlaylistTrackDiff[];
}

export interface RemotePairingInfo {
  url: string;
  token: string;
  remote_access_enabled: boolean;
  server_port: number;
}

export interface UpdaterCheckResponse {
  current_version: string;
  available: boolean;
  version: string | null;
  notes: string | null;
  pub_date: string | null;
  error: string | null;
}

export interface AuditSummary {
  total_tracks: number;
  mp3_tracks: LocalTrack[];
  lossy_tracks: LocalTrack[];
  wav_tracks: LocalTrack[];
  corrupted_count?: number;
  corrupted_tracks?: LocalTrack[];
  suspect_tracks: LocalTrack[];
  verified_hires_count: number;
  verified_cd_count: number;
  unverified_flac_count: number;
  best_available_count?: number;
  best_available_tracks?: LocalTrack[];
}

export interface RadarRelease {
  provider: string;
  id: string;
  title: string;
  artist_id: string;
  artist_name: string;
  local_artist_id: number;
  cover_url: string | null;
  release_type: string;
  release_date: string;
  days_ago: number;
  track_count: number | null;
  explicit: boolean;
}

export interface RadarResponse {
  generated_at: number;
  followed_artists: number;
  releases: RadarRelease[];
}

export interface HomeRecommendationItem {
  provider: string;
  id: string;
  title: string;
  artist_id: string;
  artist_name: string;
  cover_url: string | null;
  release_type: ReleaseType;
  release_date: string | null;
  track_count: number | null;
  explicit: boolean;
  reason: string;
}

export interface HomeRecommendationsResponse {
  generated_at: number;
  recommended: HomeRecommendationItem[];
  discography_gaps: HomeRecommendationItem[];
}

export interface ExploreArtistItem {
  provider: string;
  id: string;
  name: string;
  image_url: string | null;
  reason: string;
  local_artist_id: number | null;
  in_library: boolean;
  track_discography: boolean;
}

export interface ExploreResponse {
  generated_at: number;
  albums_for_you: HomeRecommendationItem[];
  artists_to_explore: ExploreArtistItem[];
  new_releases: HomeRecommendationItem[];
  heavy_rotation: HomeRecommendationItem[];
  discography_gaps: HomeRecommendationItem[];
  seed_artists: string[];
}

export interface PlayEventPayload {
  track_title: string;
  artist_name: string;
  album_title?: string | null;
  local_track_id?: number | null;
  local_album_id?: number | null;
  local_artist_id?: number | null;
  catalog_provider?: string | null;
  catalog_album_id?: string | null;
  catalog_artist_id?: string | null;
  duration_listened_ms: number;
  track_duration_ms?: number | null;
  source?: 'local' | 'preview' | string;
  incognito?: boolean;
  played_at?: number;
}

export type RemoteDeviceKind = 'desktop' | 'mobile';

export type RemotePlayerCommandName =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'seek'
  | 'next'
  | 'prev'
  | 'stop'
  | 'handoff_to_desktop'
  | 'handoff_to_mobile';

export interface RemotePlayerTrack {
  title: string;
  artist: string;
  album?: string;
  coverUrl?: string | null;
  srcUrl: string;
  isPreview?: boolean;
  localTrackId?: number | null;
  localAlbumId?: number | null;
  catalogProvider?: string | null;
  catalogId?: string | null;
  localArtistId?: number | null;
  catalogArtistProvider?: string | null;
  catalogArtistId?: string | null;
}

export interface RemotePlayerState {
  track: RemotePlayerTrack | null;
  queue: RemotePlayerTrack[];
  queue_index: number;
  position_ms: number;
  duration_ms: number;
  playing: boolean;
  active_device: RemoteDeviceKind | null;
  updated_at: number;
  server_now_ms?: number;
  mobile_connected?: boolean;
}

export interface RemotePlayerReportPayload {
  device: RemoteDeviceKind;
  track: RemotePlayerTrack | null;
  queue?: RemotePlayerTrack[];
  queue_index?: number;
  position_ms?: number;
  duration_ms?: number;
  playing: boolean;
  force_takeover?: boolean;
}

export interface RemotePlayerCommandPayload {
  command: RemotePlayerCommandName;
  target_device?: RemoteDeviceKind;
  source_device?: RemoteDeviceKind;
  position_ms?: number;
  duration_ms?: number;
  track?: RemotePlayerTrack | null;
  queue?: RemotePlayerTrack[];
  queue_index?: number;
  playing?: boolean;
}

export interface RemotePlayerCommandEvent extends RemotePlayerCommandPayload {
  issued_at: number;
}

// --- Collector's Stats & Telemetry (v2.4.9 / v2.5.0) ---

export type StatsRange = '7d' | '30d' | 'year' | 'all';

export interface TopArtistStat {
  artist_key: string;
  artist_name: string;
  artist: string;
  local_artist_id: number | null;
  play_count: number;
  recorded_plays: number;
  external_plays: number;
  total_duration_ms: number;
  total_minutes: number;
}

export interface TopAlbumStat {
  album_key: string;
  album_title: string;
  artist_name: string;
  artist: string;
  album_id: number | null;
  cover_url?: string | null;
  play_count: number;
  recorded_plays: number;
  external_plays: number;
  total_duration_ms: number;
  total_minutes: number;
}

export interface TopTrackStat {
  track_title: string;
  artist_name: string;
  artist: string;
  album_title: string;
  track_id: number | null;
  album_id: number | null;
  cover_url?: string | null;
  play_count: number;
  recorded_plays: number;
  external_plays: number;
  total_duration_ms: number;
  total_minutes: number;
}

export interface ListeningHourBucket {
  hour: number;
  plays: number;
  total_duration_ms: number;
  total_minutes: number;
}

export interface ListeningDowBucket {
  dow: number;
  label: string;
  plays: number;
  total_duration_ms: number;
  total_minutes: number;
}

export interface RisingObsessionStat {
  artist_key: string;
  artist_name: string;
  artist: string;
  local_artist_id: number | null;
  plays_14d: number;
  plays_90d: number;
  baseline_14d_avg: number;
  velocity_pct: number;
}

export interface RecentlyForgottenStat {
  artist_key: string;
  artist_name: string;
  artist: string;
  local_artist_id: number | null;
  total_plays: number;
  last_played_at: number;
  days_since_last_play: number;
}

export interface AlbumVsTrackRatio {
  full_album_sessions: number;
  track_jumper_sessions: number;
  total_sessions: number;
  full_album_ratio_pct: number;
  track_jumper_ratio_pct: number;
  classification: string;
}

export interface MonthlyTopArtistStat {
  month: string;
  artist_key: string;
  artist_name: string;
  artist: string;
  local_artist_id: number | null;
  play_count: number;
  total_duration_ms: number;
}

export interface ListeningStats {
  total_plays: number;
  recorded_plays: number;
  external_plays: number;
  all_time_external_plays: number;
  total_duration_ms: number;
  total_listening_minutes: number;
  unique_artists: number;
  unique_albums: number;
  unique_tracks: number;
  top_artists: TopArtistStat[];
  top_albums: TopAlbumStat[];
  top_tracks: TopTrackStat[];
  hours: ListeningHourBucket[];
  dow: ListeningDowBucket[];
  rising_obsessions: RisingObsessionStat[];
  recently_forgotten: RecentlyForgottenStat[];
  album_vs_track_ratio: AlbumVsTrackRatio;
  monthly_top_artists: MonthlyTopArtistStat[];
}

export interface MonthlyGrowthPoint {
  month: string;
  tracks_added: number;
  cumulative_tracks: number;
  bytes_added: number;
}

export interface LibraryGrowthStats {
  total_artists: number;
  total_albums: number;
  total_tracks: number;
  total_size_bytes: number;
  monthly_additions: MonthlyGrowthPoint[];
}

export interface MonthlyCountPoint {
  month: string;
  count: number;
}

export interface UpgradeLedgerEntry {
  job_id: string;
  artist: string;
  album: string;
  title: string;
  imported_path: string | null;
  imported_at: number;
  codec: string | null;
  quality_tier: string | null;
  bit_depth: number | null;
  sample_rate: number | null;
  album_id: number | null;
}

export interface UpgradesCompletedStats {
  total_upgrades: number;
  timeline: MonthlyCountPoint[];
  recent_ledger: UpgradeLedgerEntry[];
}

export interface FakesBlockedStats {
  total_fakes_blocked: number;
  rejected_hashes_count: number;
  peer_fake_strikes_total: number;
  peer_fake_count_total: number;
  shadow_banned_peers: number;
}

export interface CorruptedHealedStats {
  healed_count: number;
  currently_corrupted_count: number;
  verified_ok_count: number;
}

export interface SonicAveragesStats {
  avg_dr14: number | null;
  avg_lufs: number | null;
  avg_true_peak_db: number | null;
  hires_pct: number;
  lossless_pct: number;
  hires_tracks: number;
  lossless_tracks: number;
  measured_dr_tracks: number;
  measured_lufs_tracks: number;
}

export interface EraDecadeStat {
  decade: number;
  label: string;
  album_count: number;
  track_count: number;
  play_count: number;
}

export interface GenreStat {
  genre: string;
  track_count: number;
  album_count: number;
  play_count: number;
  raw_variants: string[];
}

export interface CollaboratorMvpStat {
  artist: string;
  artist_key: string;
  local_artist_id: number | null;
  image_url?: string | null;
  collaboration_tracks: number;
  total_plays: number;
  co_credited_with: string[];
}

export interface BpmHourStat {
  hour: number;
  avg_bpm: number | null;
  min_bpm: number | null;
  max_bpm: number | null;
  sample_count: number;
  dominant_key: string | null;
}

export interface CollectorStats {
  library_growth: LibraryGrowthStats;
  upgrades_completed: UpgradesCompletedStats;
  fakes_blocked: FakesBlockedStats;
  corrupted_files_healed: CorruptedHealedStats;
  sonic_averages: SonicAveragesStats;
  era_curve: EraDecadeStat[];
  top_genres: GenreStat[];
  collaborator_mvp: CollaboratorMvpStat[];
  bpm_energy_by_hour: BpmHourStat[];
  has_bpm_data: boolean;
}

export interface StatsOverviewResponse {
  range: StatsRange | string;
  generated_at: number;
  listening: ListeningStats;
  collector: CollectorStats;
}

export interface QuickDigSuggestion {
  title: string;
  subtitle: string;
  kind: 'time_of_day' | 'rising_obsession' | 'top_artist' | 'library_vault' | string;
  vibe_label: string;
  query: string;
  artist: string | null;
  artist_id: number | null;
  album_id: number | null;
  genre: string | null;
}

export interface QuickDigResponse {
  hour: number;
  vibe_label: string;
  suggestions: QuickDigSuggestion[];
}

export interface GenreAliasEntry {
  raw_genre: string;
  canonical_genre: string;
}

export type StatsExportFormat = 'listenbrainz_json' | 'csv';

// Settings Backend & Security Foundation (BYOK, Diagnostics, Backup, Onboarding)
export type ByokProviderId = 'fanart_tv' | 'lastfm' | 'genius' | 'listenbrainz';

export interface ByokProviderStatus {
  provider: ByokProviderId | string;
  enabled: boolean;
  has_key: boolean;
  masked_hint: string | null;
}

export interface ByokListResponse {
  providers: ByokProviderStatus[];
}

export interface ByokTestResult {
  ok: boolean;
  message: string;
}

export interface DiagnosticDbStats {
  file_size_bytes: number;
  journal_mode: string;
  wal_mode: boolean;
}

export interface DiagnosticLibraryStats {
  artists: number;
  albums: number;
  tracks: number;
  corrupted_count: number;
  suspect_count: number;
}

export interface DiagnosticSoulseekStats {
  port: number;
  upnp_ok: boolean;
  share_health_label: string;
}

export interface DiagnosticData {
  generated_at: string;
  os: string;
  arch: string;
  crate_version: string;
  rust_version: string;
  tauri_version: string;
  tray_backend: string;
  db: DiagnosticDbStats;
  library: DiagnosticLibraryStats;
  soulseek: DiagnosticSoulseekStats;
  byok_enabled_providers: string[];
}

export interface DiagnosticReportResponse {
  markdown: string;
  data: DiagnosticData;
}

export interface RestoreBackupResponse {
  ok: boolean;
  restored_tables: string[];
  requires_restart: boolean;
}

export interface OnboardingDetectResponse {
  detected_music_dir: string | null;
  detected_track_count: number;
  track_count_capped: boolean;
  noctis_detected: boolean;
  soulseek_port_ok: boolean;
  upnp_ok: boolean;
}
