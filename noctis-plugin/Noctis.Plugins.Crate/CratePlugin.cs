using Avalonia;
using Avalonia.Controls;
using Avalonia.Threading;
using Noctis.Plugins.Crate.Views;

namespace Noctis.Plugins.Crate;

public sealed record CrateFocusTarget(
    string? TrackId,
    string? AlbumId,
    string Artist,
    string Title,
    string Album,
    string? FilePath,
    string? ArtistFilter = null);

public sealed record RecentCrateImport(
    string? TrackId,
    string? AlbumId,
    string Artist,
    string Title,
    string Album,
    string FilePath,
    string Verdict,
    string QualityLabel,
    DateTimeOffset ImportedAt);

public sealed class CratePlugin : INoctisPlugin, IPluginViewProvider
{
    public const string PluginId = "dev.halilman.noctis.crate";
    public const string PluginName = "Crate";
    public const string PluginVersion = "1.0.0";
    public const string PluginAuthor = "HalilMan";
    public const string PluginDescription = "Connects Noctis to Crate for lossless checks and sync.";

    public const string SettingCrateUrl = "crateUrl";
    public const string SettingSyncScrobbles = "syncScrobbles";
    public const string SettingAutoImport = "autoImport";
    public const string SettingSyncFavorites = "syncFavorites";
    public const string SettingShowImportNotices = "showImportNotices";

    // Crisp 24x24 vinyl platter icon for the SongsPage toolbar button and menus.
    internal const string CrateVinylIconPath =
        "M 12,2 A 10,10 0 1 0 12,22 A 10,10 0 1 0 12,2 Z M 12,4 A 8,8 0 1 1 12,20 A 8,8 0 1 1 12,4 Z M 12,8.5 A 3.5,3.5 0 1 0 12,15.5 A 3.5,3.5 0 1 0 12,8.5 Z M 12,10.8 A 1.2,1.2 0 1 1 12,13.2 A 1.2,1.2 0 1 1 12,10.8 Z";
    private const string CertificateIconPath =
        "M 12,2 L 15,5 L 19,5 L 19,9 L 22,12 L 19,15 L 19,19 L 15,19 L 12,22 L 9,19 L 5,19 L 5,15 L 2,12 L 5,9 L 5,5 L 9,5 Z M 10.6,15.4 L 7.4,12.2 L 8.8,10.8 L 10.6,12.6 L 15.2,8 L 16.6,9.4 Z";
    private const string UpgradeIconPath =
        "M 12,3 L 6,9 L 9.5,9 L 9.5,16 L 14.5,16 L 14.5,9 L 18,9 Z M 5,18.5 L 19,18.5 L 19,20.5 L 5,20.5 Z";

    private const int MaxRecentImports = 50;

    private readonly object _stateGate = new();
    private readonly List<RecentCrateImport> _recentImports = new();

    private IPluginHost? _host;
    private CrateBridgeClient? _client;
    private CancellationTokenSource? _lifetime;
    private IDisposable? _viewReg;
    private IDisposable? _scrobbleReg;
    private IDisposable? _certCmdReg;
    private IDisposable? _upgradeCmdReg;
    private IDisposable? _artistCmdReg;
    private IDisposable? _songsCmdReg;
    private int _initialSyncDone;
    private int _syncInFlight;

    private CrateFocusTarget? _focusTarget;
    private string? _lastSyncSummary;

    public PluginInfo Info { get; } = new(PluginId, PluginName, PluginVersion, PluginAuthor, PluginDescription);

    public string Name => PluginName;
    public Size? PreferredWindowSize => new Size(540, 660);
    public Size? MinWindowSize => new Size(420, 500);

    internal event Action? StateChanged;
    internal event Action<BridgeWsJobEvent>? JobActivityReceived;

    internal bool IsConnected => _client?.IsConnected ?? false;
    internal BridgePingResponse? LastPing => _client?.LastPing;

    internal CrateFocusTarget? FocusTarget
    {
        get { lock (_stateGate) return _focusTarget; }
    }

    internal string? LastSyncSummary
    {
        get { lock (_stateGate) return _lastSyncSummary; }
    }

    internal IReadOnlyList<RecentCrateImport> GetRecentImports()
    {
        lock (_stateGate)
            return _recentImports.ToArray();
    }

    public void Initialize(IPluginHost host)
    {
        _host = host;
        _lifetime = new CancellationTokenSource();

        _client = new CrateBridgeClient(GetCrateUrl, host.Log);
        _client.ConnectionChanged += OnConnectionChanged;
        _client.TrackImported += OnTrackImported;
        _client.JobActivity += OnJobActivity;

        try { host.Settings.Changed += OnSettingChanged; } catch { }

        _viewReg = host.RegisterView(this);

        _scrobbleReg = host.OnTrackScrobbled((track, startedAt) =>
        {
            if (!GetBoolSetting(SettingSyncScrobbles, fallback: true))
                return;
            var ct = _lifetime?.Token ?? CancellationToken.None;
            _ = SendScrobbleInBackgroundAsync(track, startedAt, ct);
        });

        _certCmdReg = host.RegisterTrackCommand(
            "Mastering Certificate (Crate)",
            CertificateIconPath,
            track =>
            {
                SetFocusTarget(new CrateFocusTarget(
                    track.Id,
                    track.AlbumId,
                    track.Artist,
                    track.Title,
                    track.Album,
                    track.FilePath));
                host.OpenView(this);
            });

        _upgradeCmdReg = host.RegisterTrackCommand(
            "Replace / Upgrade with Crate",
            UpgradeIconPath,
            track => RequestTrackUpgradeAsync(track.FilePath, track.Artist, track.Title, track.Album));

        _artistCmdReg = host.RegisterLibraryCommand(
            "Inspect Artist in Crate",
            CrateVinylIconPath,
            LibraryCommandPlaces.ArtistPage,
            ctx =>
            {
                var artist = ctx.Artist?.Trim();
                if (!string.IsNullOrEmpty(artist))
                {
                    FocusArtist(artist);
                }
                else
                {
                    SetFocusTarget(null);
                }
                host.OpenView(this);
            });

        _songsCmdReg = host.RegisterLibraryCommand(
            "Open Crate",
            CrateVinylIconPath,
            LibraryCommandPlaces.SongsPage,
            _ =>
            {
                SetFocusTarget(null);
                host.OpenView(this);
            });

        _client.StartWebSocket();
    }

    public Control CreateView()
    {
        if (_host is null || _client is null)
            throw new InvalidOperationException("Crate plugin is not initialized.");
        return new CrateHubView(this, _host, _client);
    }

    public void Shutdown()
    {
        if (_host is not null)
        {
            try { _host.Settings.Changed -= OnSettingChanged; } catch { }
        }

        SafeDispose(ref _songsCmdReg);
        SafeDispose(ref _artistCmdReg);
        SafeDispose(ref _upgradeCmdReg);
        SafeDispose(ref _certCmdReg);
        SafeDispose(ref _scrobbleReg);
        SafeDispose(ref _viewReg);

        if (_client is not null)
        {
            _client.ConnectionChanged -= OnConnectionChanged;
            _client.TrackImported -= OnTrackImported;
            _client.JobActivity -= OnJobActivity;
            try { _client.Dispose(); } catch { }
            _client = null;
        }

        try { _lifetime?.Cancel(); } catch { }
        try { _lifetime?.Dispose(); } catch { }
        _lifetime = null;
        _host = null;
    }

    internal void ClearFocusTarget() => SetFocusTarget(null);

    internal void SetFocusTarget(CrateFocusTarget? target)
    {
        lock (_stateGate)
            _focusTarget = target;
        RaiseStateChanged();
    }

    internal async Task<NoctisSyncResponse?> TriggerLibrarySyncAsync(bool notifyOnComplete = false)
    {
        var host = _host;
        var client = _client;
        var ct = _lifetime?.Token ?? CancellationToken.None;
        if (host is null || client is null || ct.IsCancellationRequested)
            return null;

        if (Interlocked.CompareExchange(ref _syncInFlight, 1, 0) != 0)
            return null;

        try
        {
            var syncFavorites = GetBoolSetting(SettingSyncFavorites, fallback: false);
            var appVersion = host.AppVersion;

            var payload = await Task.Run(() => BuildSyncPayload(host, appVersion, syncFavorites), ct).ConfigureAwait(false);
            if (payload is null)
                return null;

            var resp = await client.SyncLibraryAsync(payload, ct).ConfigureAwait(false);
            if (resp is { Ok: true })
            {
                var summary = $"Synced {resp.ArtworkHintsSynced} covers, {resp.PlaylistsSynced} playlists"
                    + (resp.FavoritesFollowed > 0 ? $", {resp.FavoritesFollowed} followed" : string.Empty);
                lock (_stateGate)
                    _lastSyncSummary = summary;
                RaiseStateChanged();

                if (notifyOnComplete)
                    PostNotify($"Crate: {summary}");
            }
            else if (notifyOnComplete)
            {
                PostNotify("Crate is offline. Start Crate to sync your library.");
            }
            return resp;
        }
        catch (OperationCanceledException)
        {
            return null;
        }
        catch (Exception ex)
        {
            host.Log($"Library sync failed: {ex.Message}");
            if (notifyOnComplete)
                PostNotify("Crate library sync failed.");
            return null;
        }
        finally
        {
            Interlocked.Exchange(ref _syncInFlight, 0);
        }
    }

    internal async Task<BridgeUpgradeTrackResponse?> RequestTrackUpgradeAsync(
        string? filePath,
        string artist,
        string title,
        string? album)
    {
        var client = _client;
        var ct = _lifetime?.Token ?? CancellationToken.None;
        if (client is null || ct.IsCancellationRequested)
            return null;

        var resp = await client.UpgradeTrackAsync(
            new BridgeUpgradeTrackRequest(filePath, artist, title, album),
            ct).ConfigureAwait(false);

        if (resp is null)
        {
            PostNotify("Crate is offline. Start Crate to upgrade tracks.");
            return null;
        }

        var label = string.IsNullOrWhiteSpace(artist) ? title : $"{artist} - {title}";
        if (resp.AlreadyActive)
            PostNotify($"Upgrade already active in Crate: {label}");
        else
            PostNotify($"Queued upgrade in Crate: {label}");

        return resp;
    }

    private void FocusArtist(string artist)
    {
        var host = _host;
        TrackInfo? firstMatch = null;
        if (host is not null)
        {
            try
            {
                var matches = host.Library.Search(artist, limit: 50);
                firstMatch = matches.FirstOrDefault(t =>
                    string.Equals(t.Artist, artist, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(t.AlbumArtist, artist, StringComparison.OrdinalIgnoreCase))
                    ?? matches.FirstOrDefault();
            }
            catch { }
        }

        if (firstMatch is not null)
        {
            SetFocusTarget(new CrateFocusTarget(
                firstMatch.Id,
                firstMatch.AlbumId,
                firstMatch.Artist,
                firstMatch.Title,
                firstMatch.Album,
                firstMatch.FilePath,
                ArtistFilter: artist));
        }
        else
        {
            SetFocusTarget(new CrateFocusTarget(
                null,
                null,
                artist,
                string.Empty,
                string.Empty,
                null,
                ArtistFilter: artist));
        }
    }

    private static NoctisSyncRequest? BuildSyncPayload(IPluginHost host, string appVersion, bool syncFavorites)
    {
        IReadOnlyList<TrackInfo> tracks;
        try
        {
            tracks = host.Library.GetAll();
        }
        catch
        {
            return null;
        }

        IReadOnlyList<PlaylistInfo> playlists;
        try
        {
            playlists = host.Library.GetPlaylists();
        }
        catch
        {
            playlists = Array.Empty<PlaylistInfo>();
        }

        var pathByTrackId = new Dictionary<string, string>(tracks.Count, StringComparer.Ordinal);
        var artworkHints = new List<NoctisArtworkHint>();
        var seenArtworkKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var favoriteArtists = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var track in tracks)
        {
            if (!string.IsNullOrWhiteSpace(track.Id) && !string.IsNullOrWhiteSpace(track.FilePath))
                pathByTrackId[track.Id] = track.FilePath;

            if (!string.IsNullOrWhiteSpace(track.ArtworkPath))
            {
                var key = !string.IsNullOrWhiteSpace(track.FilePath)
                    ? track.FilePath
                    : $"{track.Artist}|{track.Album}";
                if (seenArtworkKeys.Add(key))
                {
                    artworkHints.Add(new NoctisArtworkHint(
                        track.Artist,
                        track.Album,
                        track.Title,
                        string.IsNullOrWhiteSpace(track.FilePath) ? null : track.FilePath,
                        track.ArtworkPath));
                }
            }

            if (syncFavorites && track.IsFavorite)
            {
                var artistName = !string.IsNullOrWhiteSpace(track.AlbumArtist) ? track.AlbumArtist : track.Artist;
                if (!string.IsNullOrWhiteSpace(artistName))
                    favoriteArtists.Add(artistName.Trim());
            }
        }

        var playlistInputs = new List<NoctisPlaylistInput>(playlists.Count);
        foreach (var pl in playlists)
        {
            if (string.IsNullOrWhiteSpace(pl.Id) || string.IsNullOrWhiteSpace(pl.Name))
                continue;
            var trackPaths = new List<string>(pl.TrackIds.Count);
            foreach (var tid in pl.TrackIds)
            {
                if (pathByTrackId.TryGetValue(tid, out var path))
                    trackPaths.Add(path);
            }
            playlistInputs.Add(new NoctisPlaylistInput(pl.Id, pl.Name, trackPaths, null));
        }

        return new NoctisSyncRequest(
            favoriteArtists.OrderBy(a => a, StringComparer.OrdinalIgnoreCase).ToArray(),
            artworkHints,
            playlistInputs,
            appVersion,
            syncFavorites);
    }

    private async Task SendScrobbleInBackgroundAsync(TrackInfo track, DateTimeOffset startedAt, CancellationToken ct)
    {
        var client = _client;
        if (client is null || ct.IsCancellationRequested)
            return;

        if (string.IsNullOrWhiteSpace(track.Artist) || string.IsNullOrWhiteSpace(track.Title))
            return;

        try
        {
            var durationSecs = track.Duration.TotalSeconds > 0 ? track.Duration.TotalSeconds : (double?)null;
            var req = new BridgeScrobbleRequest(
                track.Artist,
                track.Title,
                string.IsNullOrWhiteSpace(track.Album) ? null : track.Album,
                string.IsNullOrWhiteSpace(track.FilePath) ? null : track.FilePath,
                durationSecs,
                durationSecs,
                track.IsFavorite,
                startedAt.ToUnixTimeSeconds());
            await client.ScrobbleAsync(req, ct).ConfigureAwait(false);
        }
        catch
        {
            // Swallow errors so scrobbling never affects Noctis playback.
        }
    }

    private void OnConnectionChanged(bool connected, BridgePingResponse? ping)
    {
        RaiseStateChanged();
        if (connected && Interlocked.CompareExchange(ref _initialSyncDone, 1, 0) == 0)
        {
            _ = TriggerLibrarySyncAsync(notifyOnComplete: false);
        }
    }

    private void OnJobActivity(BridgeWsJobEvent ev)
    {
        try { JobActivityReceived?.Invoke(ev); } catch { }
    }

    private void OnTrackImported(TrackImportedEvent ev)
    {
        var ct = _lifetime?.Token ?? CancellationToken.None;
        _ = HandleTrackImportedAsync(ev, ct);
    }

    private async Task HandleTrackImportedAsync(TrackImportedEvent ev, CancellationToken ct)
    {
        var host = _host;
        if (host is null || ct.IsCancellationRequested)
            return;

        if (!GetBoolSetting(SettingAutoImport, fallback: true))
            return;

        if (string.IsNullOrWhiteSpace(ev.FilePath) || !File.Exists(ev.FilePath))
            return;

        try
        {
            var imported = await host.LibraryImport.ImportFilesAsync(new[] { ev.FilePath }, ct).ConfigureAwait(false);
            var matched = imported.FirstOrDefault(t =>
                string.Equals(t.FilePath, ev.FilePath, StringComparison.OrdinalIgnoreCase))
                ?? imported.FirstOrDefault();

            var item = new RecentCrateImport(
                matched?.Id,
                matched?.AlbumId,
                string.IsNullOrWhiteSpace(ev.Artist) ? (matched?.Artist ?? "Unknown Artist") : ev.Artist,
                string.IsNullOrWhiteSpace(ev.Title) ? (matched?.Title ?? Path.GetFileNameWithoutExtension(ev.FilePath)) : ev.Title,
                string.IsNullOrWhiteSpace(ev.Album) ? (matched?.Album ?? string.Empty) : ev.Album,
                ev.FilePath,
                ev.Verdict,
                ev.QualityLabel,
                DateTimeOffset.Now);

            lock (_stateGate)
            {
                _recentImports.Insert(0, item);
                if (_recentImports.Count > MaxRecentImports)
                    _recentImports.RemoveRange(MaxRecentImports, _recentImports.Count - MaxRecentImports);
            }

            RaiseStateChanged();

            if (GetBoolSetting(SettingShowImportNotices, fallback: true))
            {
                var quality = string.IsNullOrWhiteSpace(item.QualityLabel) ? string.Empty : $" ({item.QualityLabel})";
                PostNotify($"Crate imported {item.Artist} - {item.Title}{quality}");
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception ex)
        {
            host.Log($"Auto-import failed for '{ev.FilePath}': {ex.Message}");
        }
    }

    private void OnSettingChanged(object? sender, string key)
    {
        if (string.Equals(key, SettingCrateUrl, StringComparison.Ordinal))
        {
            Interlocked.Exchange(ref _initialSyncDone, 0);
            _client?.ReconnectWebSocket();
        }
        else if (string.Equals(key, SettingSyncFavorites, StringComparison.Ordinal)
            && GetBoolSetting(SettingSyncFavorites, fallback: false)
            && IsConnected)
        {
            _ = TriggerLibrarySyncAsync(notifyOnComplete: false);
        }
    }

    private string? GetCrateUrl()
    {
        try { return _host?.Settings.GetString(SettingCrateUrl); }
        catch { return CrateBridgeClient.DefaultBaseUrl; }
    }

    private bool GetBoolSetting(string key, bool fallback)
    {
        try { return _host?.Settings.GetBool(key, fallback) ?? fallback; }
        catch { return fallback; }
    }

    private void PostNotify(string message)
    {
        var host = _host;
        if (host is null)
            return;

        if (Dispatcher.UIThread.CheckAccess())
        {
            try { host.Notify(message); } catch { }
        }
        else
        {
            Dispatcher.UIThread.Post(() =>
            {
                try { _host?.Notify(message); } catch { }
            });
        }
    }

    private void RaiseStateChanged()
    {
        try { StateChanged?.Invoke(); } catch { }
    }

    private static void SafeDispose(ref IDisposable? disposable)
    {
        var d = Interlocked.Exchange(ref disposable, null);
        if (d is not null)
        {
            try { d.Dispose(); } catch { }
        }
    }
}
