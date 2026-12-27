using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Noctis.Plugins.Crate;

public sealed record BridgePingResponse(
    [property: JsonPropertyName("app")] string App,
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("library_path")] string? LibraryPath,
    [property: JsonPropertyName("active_downloads")] long ActiveDownloads,
    [property: JsonPropertyName("bridge_api_version")] int BridgeApiVersion);

public sealed record BridgeScrobbleRequest(
    [property: JsonPropertyName("artist")] string Artist,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("album")] string? Album,
    [property: JsonPropertyName("file_path")] string? FilePath,
    [property: JsonPropertyName("duration_secs")] double? DurationSecs,
    [property: JsonPropertyName("listened_secs")] double? ListenedSecs,
    [property: JsonPropertyName("is_favorite")] bool? IsFavorite,
    [property: JsonPropertyName("played_at")] long? PlayedAt);

public sealed record BridgeScrobbleResponse(
    [property: JsonPropertyName("ok")] bool Ok,
    [property: JsonPropertyName("id")] long? Id,
    [property: JsonPropertyName("recorded")] bool Recorded,
    [property: JsonPropertyName("deduplicated")] bool Deduplicated);

public sealed record NoctisArtworkHint(
    [property: JsonPropertyName("artist")] string Artist,
    [property: JsonPropertyName("album")] string Album,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("track_path")] string? TrackPath,
    [property: JsonPropertyName("artwork_path")] string ArtworkPath);

public sealed record NoctisPlaylistInput(
    [property: JsonPropertyName("playlist_id")] string PlaylistId,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("track_paths")] IReadOnlyList<string> TrackPaths,
    [property: JsonPropertyName("updated_at")] long? UpdatedAt);

public sealed record NoctisSyncRequest(
    [property: JsonPropertyName("favorite_artists")] IReadOnlyList<string> FavoriteArtists,
    [property: JsonPropertyName("artwork_hints")] IReadOnlyList<NoctisArtworkHint> ArtworkHints,
    [property: JsonPropertyName("playlists")] IReadOnlyList<NoctisPlaylistInput> Playlists,
    [property: JsonPropertyName("app_version")] string? AppVersion,
    [property: JsonPropertyName("sync_favorites")] bool SyncFavorites);

public sealed record NoctisSyncResponse(
    [property: JsonPropertyName("ok")] bool Ok,
    [property: JsonPropertyName("artwork_hints_synced")] int ArtworkHintsSynced,
    [property: JsonPropertyName("playlists_synced")] int PlaylistsSynced,
    [property: JsonPropertyName("favorites_followed")] int FavoritesFollowed,
    [property: JsonPropertyName("synced_at")] long SyncedAt);

public sealed record ActiveJobSummary(
    [property: JsonPropertyName("job_id")] string JobId,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("progress")] double Progress,
    [property: JsonPropertyName("speed_bps")] long SpeedBps,
    [property: JsonPropertyName("error_msg")] string? ErrorMsg);

public sealed record BridgeTrackStatusResponse(
    [property: JsonPropertyName("found")] bool Found,
    [property: JsonPropertyName("local_track_id")] long? LocalTrackId,
    [property: JsonPropertyName("album_id")] long? AlbumId,
    [property: JsonPropertyName("artist_id")] long? ArtistId,
    [property: JsonPropertyName("artist")] string? Artist,
    [property: JsonPropertyName("album")] string? Album,
    [property: JsonPropertyName("title")] string? Title,
    [property: JsonPropertyName("file_path")] string? FilePath,
    [property: JsonPropertyName("codec")] string? Codec,
    [property: JsonPropertyName("bit_depth")] long? BitDepth,
    [property: JsonPropertyName("sample_rate")] long? SampleRate,
    [property: JsonPropertyName("bitrate_kbps")] long? BitrateKbps,
    [property: JsonPropertyName("duration_ms")] long? DurationMs,
    [property: JsonPropertyName("quality_tier")] string? QualityTier,
    [property: JsonPropertyName("quality_label")] string? QualityLabel,
    [property: JsonPropertyName("spectral_cutoff_hz")] double? SpectralCutoffHz,
    [property: JsonPropertyName("md5_valid")] bool? Md5Valid,
    [property: JsonPropertyName("verdict")] string Verdict,
    [property: JsonPropertyName("verdict_reason")] string? VerdictReason,
    [property: JsonPropertyName("active_job")] ActiveJobSummary? ActiveJob);

public sealed record BridgeUpgradeTrackRequest(
    [property: JsonPropertyName("file_path")] string? FilePath,
    [property: JsonPropertyName("artist")] string Artist,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("album")] string? Album);

public sealed record BridgeUpgradeTrackResponse(
    [property: JsonPropertyName("job_id")] string JobId,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("already_active")] bool AlreadyActive,
    [property: JsonPropertyName("replace_local_track_id")] long? ReplaceLocalTrackId);

public sealed record TrackImportedEvent(
    [property: JsonPropertyName("job_id")] string JobId,
    [property: JsonPropertyName("file_path")] string FilePath,
    [property: JsonPropertyName("artist")] string Artist,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("album")] string Album,
    [property: JsonPropertyName("verdict")] string Verdict,
    [property: JsonPropertyName("quality_label")] string QualityLabel,
    [property: JsonPropertyName("replaced_local_track_id")] long? ReplacedLocalTrackId);

public sealed record BridgeWsJobEvent(
    string EventType,
    string? JobId,
    string? Status,
    double? Progress,
    long? SpeedBps,
    int? Queued,
    string? Error);

internal sealed record ParsedWsMessage(
    string EventType,
    TrackImportedEvent? TrackImported,
    BridgeWsJobEvent? JobEvent);

public sealed class CrateBridgeClient : IDisposable
{
    public const string DefaultBaseUrl = "http://127.0.0.1:48120";
    private const int MaxWsMessageBytes = 1024 * 1024;

    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private readonly Func<string?> _getBaseUrl;
    private readonly Action<string>? _log;
    private readonly HttpClient _http;
    private readonly CancellationTokenSource _cts = new();
    private readonly object _wsGate = new();
    private CancellationTokenSource? _wsReconnectCts;
    private Task? _wsLoopTask;
    private bool _disposed;

    public event Action<bool, BridgePingResponse?>? ConnectionChanged;
    public event Action<TrackImportedEvent>? TrackImported;
    public event Action<BridgeWsJobEvent>? JobActivity;

    public bool IsConnected { get; private set; }
    public BridgePingResponse? LastPing { get; private set; }

    public CrateBridgeClient(
        Func<string?> getBaseUrl,
        Action<string>? log = null,
        HttpMessageHandler? handler = null,
        TimeSpan? timeout = null)
    {
        _getBaseUrl = getBaseUrl;
        _log = log;
        _http = handler is null
            ? new HttpClient()
            : new HttpClient(handler, disposeHandler: false);
        _http.Timeout = timeout ?? TimeSpan.FromSeconds(4);
    }

    internal static string NormalizeBaseUrl(string? raw)
    {
        var trimmed = raw?.Trim() ?? string.Empty;
        if (string.IsNullOrEmpty(trimmed))
            return DefaultBaseUrl;

        if (!trimmed.Contains("://", StringComparison.Ordinal))
            trimmed = "http://" + trimmed;

        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            return DefaultBaseUrl;
        }

        return uri.GetLeftPart(UriPartial.Authority).TrimEnd('/');
    }

    internal static Uri BuildWebSocketUri(string? rawBaseUrl)
    {
        var baseUri = new Uri(NormalizeBaseUrl(rawBaseUrl));
        var scheme = baseUri.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
            ? "wss"
            : "ws";
        var builder = new UriBuilder(baseUri)
        {
            Scheme = scheme,
            Path = "/ws",
            Query = string.Empty,
        };
        return builder.Uri;
    }

    private string BaseUrl => NormalizeBaseUrl(_getBaseUrl());

    public void StartWebSocket()
    {
        lock (_wsGate)
        {
            if (_disposed || _wsLoopTask is not null)
                return;
            _wsLoopTask = Task.Run(() => RunWebSocketLoopAsync(_cts.Token));
        }
    }

    public void ReconnectWebSocket()
    {
        lock (_wsGate)
        {
            if (_disposed)
                return;
            try { _wsReconnectCts?.Cancel(); } catch { }
        }
    }

    public async Task<BridgePingResponse?> PingAsync(CancellationToken ct = default)
    {
        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token, ct);
            using var resp = await _http.GetAsync($"{BaseUrl}/api/v1/bridge/ping", linked.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
                return null;
            var ping = await resp.Content.ReadFromJsonAsync<BridgePingResponse>(JsonOptions, linked.Token).ConfigureAwait(false);
            if (ping is not null)
                LastPing = ping;
            return ping;
        }
        catch
        {
            return null;
        }
    }

    public async Task<BridgeScrobbleResponse?> ScrobbleAsync(BridgeScrobbleRequest request, CancellationToken ct = default)
    {
        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token, ct);
            using var resp = await _http.PostAsJsonAsync($"{BaseUrl}/api/v1/bridge/scrobble", request, JsonOptions, linked.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
                return null;
            return await resp.Content.ReadFromJsonAsync<BridgeScrobbleResponse>(JsonOptions, linked.Token).ConfigureAwait(false);
        }
        catch
        {
            return null;
        }
    }

    public async Task<NoctisSyncResponse?> SyncLibraryAsync(NoctisSyncRequest request, CancellationToken ct = default)
    {
        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token, ct);
            using var resp = await _http.PostAsJsonAsync($"{BaseUrl}/api/v1/bridge/noctis-sync", request, JsonOptions, linked.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
                return null;
            return await resp.Content.ReadFromJsonAsync<NoctisSyncResponse>(JsonOptions, linked.Token).ConfigureAwait(false);
        }
        catch
        {
            return null;
        }
    }

    public async Task<BridgeTrackStatusResponse?> GetTrackStatusAsync(
        string? filePath,
        string? artist,
        string? title,
        string? album = null,
        CancellationToken ct = default)
    {
        try
        {
            var queryParts = new List<string>(4);
            if (!string.IsNullOrWhiteSpace(filePath))
                queryParts.Add("path=" + Uri.EscapeDataString(filePath));
            if (!string.IsNullOrWhiteSpace(artist))
                queryParts.Add("artist=" + Uri.EscapeDataString(artist));
            if (!string.IsNullOrWhiteSpace(title))
                queryParts.Add("title=" + Uri.EscapeDataString(title));
            if (!string.IsNullOrWhiteSpace(album))
                queryParts.Add("album=" + Uri.EscapeDataString(album));

            var url = $"{BaseUrl}/api/v1/bridge/track-status"
                + (queryParts.Count > 0 ? "?" + string.Join("&", queryParts) : string.Empty);

            using var linked = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token, ct);
            using var resp = await _http.GetAsync(url, linked.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
                return null;
            return await resp.Content.ReadFromJsonAsync<BridgeTrackStatusResponse>(JsonOptions, linked.Token).ConfigureAwait(false);
        }
        catch
        {
            return null;
        }
    }

    public async Task<BridgeUpgradeTrackResponse?> UpgradeTrackAsync(BridgeUpgradeTrackRequest request, CancellationToken ct = default)
    {
        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token, ct);
            using var resp = await _http.PostAsJsonAsync($"{BaseUrl}/api/v1/bridge/upgrade-track", request, JsonOptions, linked.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
                return null;
            return await resp.Content.ReadFromJsonAsync<BridgeUpgradeTrackResponse>(JsonOptions, linked.Token).ConfigureAwait(false);
        }
        catch
        {
            return null;
        }
    }

    internal static ParsedWsMessage? ParseWsMessage(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return null;

        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return null;
            if (!doc.RootElement.TryGetProperty("type", out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
                return null;

            var eventType = typeProp.GetString() ?? string.Empty;
            if (eventType.Length == 0)
                return null;

            var hasData = doc.RootElement.TryGetProperty("data", out var dataProp)
                && dataProp.ValueKind == JsonValueKind.Object;

            if (eventType.Equals("track_imported", StringComparison.OrdinalIgnoreCase))
            {
                if (!hasData)
                    return null;
                var ev = dataProp.Deserialize<TrackImportedEvent>(JsonOptions);
                if (ev is null || string.IsNullOrWhiteSpace(ev.FilePath))
                    return null;
                return new ParsedWsMessage(eventType, ev, null);
            }

            if (eventType.Equals("job_updated", StringComparison.OrdinalIgnoreCase)
                || eventType.Equals("download_progress", StringComparison.OrdinalIgnoreCase)
                || eventType.Equals("import_complete", StringComparison.OrdinalIgnoreCase))
            {
                string? jobId = null;
                string? status = null;
                double? progress = null;
                long? speedBps = null;
                int? queued = null;
                string? error = null;

                if (hasData)
                {
                    if (TryGetString(dataProp, "job_id", out var jid) || TryGetString(dataProp, "id", out jid))
                        jobId = jid;
                    if (TryGetString(dataProp, "status", out var st))
                        status = st;
                    if (TryGetDouble(dataProp, "progress", out var prog))
                        progress = prog;
                    if (TryGetInt64(dataProp, "speed_bps", out var speed))
                        speedBps = speed;
                    if (TryGetInt32(dataProp, "queued", out var q))
                        queued = q;
                    if (TryGetString(dataProp, "error", out var err) || TryGetString(dataProp, "error_msg", out err))
                        error = err;
                }

                return new ParsedWsMessage(
                    eventType,
                    null,
                    new BridgeWsJobEvent(eventType, jobId, status, progress, speedBps, queued, error));
            }

            return new ParsedWsMessage(eventType, null, null);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool TryGetString(JsonElement obj, string name, out string? value)
    {
        if (obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String)
        {
            value = prop.GetString();
            return true;
        }
        value = null;
        return false;
    }

    private static bool TryGetDouble(JsonElement obj, string name, out double value)
    {
        if (obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetDouble(out value))
            return true;
        value = 0;
        return false;
    }

    private static bool TryGetInt64(JsonElement obj, string name, out long value)
    {
        if (obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out value))
            return true;
        value = 0;
        return false;
    }

    private static bool TryGetInt32(JsonElement obj, string name, out int value)
    {
        if (obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt32(out value))
            return true;
        value = 0;
        return false;
    }

    private async Task RunWebSocketLoopAsync(CancellationToken ct)
    {
        var backoffSeconds = 2;

        while (!ct.IsCancellationRequested)
        {
            CancellationTokenSource? sessionCts = null;
            try
            {
                sessionCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                lock (_wsGate)
                {
                    _wsReconnectCts = sessionCts;
                }

                var wsUri = BuildWebSocketUri(_getBaseUrl());
                using var ws = new ClientWebSocket();
                ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);

                using var connectCts = CancellationTokenSource.CreateLinkedTokenSource(sessionCts.Token);
                connectCts.CancelAfter(TimeSpan.FromSeconds(4));
                await ws.ConnectAsync(wsUri, connectCts.Token).ConfigureAwait(false);

                backoffSeconds = 2;
                var ping = await PingAsync(sessionCts.Token).ConfigureAwait(false);
                SetConnectionState(true, ping);

                await ReceiveLoopAsync(ws, sessionCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                break;
            }
            catch
            {
                // Crate offline or socket dropped; retry with exponential backoff.
            }
            finally
            {
                lock (_wsGate)
                {
                    if (ReferenceEquals(_wsReconnectCts, sessionCts))
                        _wsReconnectCts = null;
                }
                sessionCts?.Dispose();
            }

            if (ct.IsCancellationRequested)
                break;

            SetConnectionState(false, null);

            try
            {
                await Task.Delay(TimeSpan.FromSeconds(backoffSeconds), ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }

            backoffSeconds = Math.Min(backoffSeconds * 2, 30);
        }

        SetConnectionState(false, null);
    }

    private async Task ReceiveLoopAsync(ClientWebSocket ws, CancellationToken ct)
    {
        var buffer = new byte[8192];
        using var ms = new MemoryStream();

        while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
        {
            ms.SetLength(0);
            WebSocketReceiveResult result;
            var overflow = false;

            do
            {
                result = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), ct).ConfigureAwait(false);
                if (result.MessageType == WebSocketMessageType.Close)
                {
                    try
                    {
                        await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "closing", CancellationToken.None).ConfigureAwait(false);
                    }
                    catch { }
                    return;
                }

                if (result.MessageType == WebSocketMessageType.Text && !overflow)
                {
                    if (ms.Length + result.Count > MaxWsMessageBytes)
                        overflow = true;
                    else
                        ms.Write(buffer, 0, result.Count);
                }
            }
            while (!result.EndOfMessage);

            if (overflow || result.MessageType != WebSocketMessageType.Text || ms.Length == 0)
                continue;

            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            var parsed = ParseWsMessage(text);
            if (parsed is null)
                continue;

            if (parsed.TrackImported is not null)
            {
                try { TrackImported?.Invoke(parsed.TrackImported); }
                catch (Exception ex) { _log?.Invoke($"TrackImported handler error: {ex.Message}"); }
            }
            else if (parsed.JobEvent is not null)
            {
                try { JobActivity?.Invoke(parsed.JobEvent); }
                catch (Exception ex) { _log?.Invoke($"JobActivity handler error: {ex.Message}"); }
            }
        }
    }

    private void SetConnectionState(bool connected, BridgePingResponse? ping)
    {
        var changed = IsConnected != connected
            || (connected && !string.Equals(LastPing?.Version, ping?.Version, StringComparison.Ordinal));
        IsConnected = connected;
        if (connected && ping is not null)
            LastPing = ping;
        else if (!connected)
            LastPing = null;

        if (changed)
        {
            try { ConnectionChanged?.Invoke(connected, LastPing); }
            catch { }
        }
    }

    public void Dispose()
    {
        lock (_wsGate)
        {
            if (_disposed)
                return;
            _disposed = true;
            try { _wsReconnectCts?.Cancel(); } catch { }
        }

        try { _cts.Cancel(); } catch { }
        _cts.Dispose();
        _http.Dispose();
    }
}
