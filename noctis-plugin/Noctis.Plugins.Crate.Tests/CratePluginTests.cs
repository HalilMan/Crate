using System.Buffers.Binary;
using System.Net;
using System.Text;
using System.Text.Json;
using Noctis.Plugins.Crate.Views;
using Xunit;

namespace Noctis.Plugins.Crate.Tests;

public sealed class CratePluginTests
{
    private static string PluginDir =>
        Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "Noctis.Plugins.Crate"));

    [Fact]
    public void Manifest_MeetsNoctisSubmissionRules()
    {
        var manifestPath = Path.Combine(PluginDir, "plugin.json");
        Assert.True(File.Exists(manifestPath), $"Missing plugin.json at {manifestPath}");

        using var doc = JsonDocument.Parse(File.ReadAllText(manifestPath));
        var root = doc.RootElement;

        Assert.Equal("dev.halilman.noctis.crate", root.GetProperty("id").GetString());
        Assert.Equal("Crate", root.GetProperty("name").GetString());
        Assert.Equal("1.0.0", root.GetProperty("version").GetString());
        Assert.Equal("HalilMan", root.GetProperty("author").GetString());
        Assert.Equal("dotnet", root.GetProperty("type").GetString());
        Assert.Equal("Noctis.Plugins.Crate.dll", root.GetProperty("entry").GetString());
        Assert.Equal("1.10", root.GetProperty("apiVersion").GetString());
        Assert.Equal("1.7.4", root.GetProperty("minAppVersion").GetString());
        Assert.Equal("icon.png", root.GetProperty("icon").GetString());
        Assert.Equal("https://github.com/HalilMan/crate", root.GetProperty("homepage").GetString());

        var desc = root.GetProperty("description").GetString() ?? string.Empty;
        Assert.InRange(desc.Length, 1, 56);
        Assert.DoesNotContain("\u2014", desc, StringComparison.Ordinal);
        Assert.DoesNotContain("\u2013", desc, StringComparison.Ordinal);
        Assert.DoesNotContain(" by ", desc, StringComparison.OrdinalIgnoreCase);

        var perms = root.GetProperty("permissions").EnumerateArray().Select(e => e.GetString()).ToHashSet();
        Assert.Contains("library.read", perms);
        Assert.Contains("library.import", perms);
        Assert.Contains("menu.commands", perms);
        Assert.Contains("notifications", perms);
        Assert.Contains("network", perms);

        var settings = root.GetProperty("settings").EnumerateArray()
            .ToDictionary(e => e.GetProperty("key").GetString()!, e => e);
        Assert.Equal(5, settings.Count);
        Assert.Equal("http://127.0.0.1:48120", settings["crateUrl"].GetProperty("default").GetString());
        Assert.True(settings["syncScrobbles"].GetProperty("default").GetBoolean());
        Assert.True(settings["autoImport"].GetProperty("default").GetBoolean());
        Assert.False(settings["syncFavorites"].GetProperty("default").GetBoolean());
        Assert.True(settings["showImportNotices"].GetProperty("default").GetBoolean());

        // Verify icon.png is a valid 256x256 PNG via IHDR header
        var iconPath = Path.Combine(PluginDir, "icon.png");
        Assert.True(File.Exists(iconPath), $"Missing icon.png at {iconPath}");
        var bytes = File.ReadAllBytes(iconPath);
        Assert.True(bytes.Length > 24);
        Assert.Equal(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }, bytes[..8]);
        var width = BinaryPrimitives.ReadInt32BigEndian(bytes.AsSpan(16, 4));
        var height = BinaryPrimitives.ReadInt32BigEndian(bytes.AsSpan(20, 4));
        Assert.Equal(256, width);
        Assert.Equal(256, height);
    }

    [Fact]
    public void ParseWsMessage_ParsesTrackImportedEvent()
    {
        const string json = """
        {
          "type": "track_imported",
          "data": {
            "job_id": "job-123",
            "file_path": "D:\\TestLibrary\\Four Tet\\Rounds\\01 Hands.flac",
            "artist": "Four Tet",
            "title": "Hands",
            "album": "Rounds",
            "verdict": "lossless",
            "quality_label": "16-bit / 44.1 kHz FLAC",
            "replaced_local_track_id": 42
          }
        }
        """;

        var parsed = CrateBridgeClient.ParseWsMessage(json);
        Assert.NotNull(parsed);
        Assert.Equal("track_imported", parsed.EventType);
        Assert.NotNull(parsed.TrackImported);
        Assert.Equal("job-123", parsed.TrackImported.JobId);
        Assert.Equal(@"D:\TestLibrary\Four Tet\Rounds\01 Hands.flac", parsed.TrackImported.FilePath);
        Assert.Equal("Four Tet", parsed.TrackImported.Artist);
        Assert.Equal("Hands", parsed.TrackImported.Title);
        Assert.Equal("Rounds", parsed.TrackImported.Album);
        Assert.Equal("lossless", parsed.TrackImported.Verdict);
        Assert.Equal("16-bit / 44.1 kHz FLAC", parsed.TrackImported.QualityLabel);
        Assert.Equal(42, parsed.TrackImported.ReplacedLocalTrackId);
    }

    [Fact]
    public void ParseWsMessage_ParsesJobProgressAndHandlesInvalidJson()
    {
        var job = CrateBridgeClient.ParseWsMessage(
            """{"type":"download_progress","data":{"job_id":"j1","status":"downloading","progress":64.5,"speed_bps":512000}}""");
        Assert.NotNull(job);
        Assert.NotNull(job.JobEvent);
        Assert.Equal("j1", job.JobEvent.JobId);
        Assert.Equal("downloading", job.JobEvent.Status);
        Assert.Equal(64.5, job.JobEvent.Progress);
        Assert.Equal(512000, job.JobEvent.SpeedBps);

        var updated = CrateBridgeClient.ParseWsMessage("""{"type":"job_updated","data":{"queued":1}}""");
        Assert.NotNull(updated?.JobEvent);
        Assert.Equal(1, updated.JobEvent.Queued);

        Assert.Null(CrateBridgeClient.ParseWsMessage(""));
        Assert.Null(CrateBridgeClient.ParseWsMessage("{not json"));
        Assert.Null(CrateBridgeClient.ParseWsMessage("""{"type":"track_imported","data":{"job_id":"j1"}}"""));
    }

    [Fact]
    public void BridgeClient_NormalizesUrlsAndDerivesWebSocketUri()
    {
        Assert.Equal("http://127.0.0.1:48120", CrateBridgeClient.NormalizeBaseUrl(null));
        Assert.Equal("http://127.0.0.1:48120", CrateBridgeClient.NormalizeBaseUrl("   "));
        Assert.Equal("http://127.0.0.1:48120", CrateBridgeClient.NormalizeBaseUrl("http://127.0.0.1:48120/"));
        Assert.Equal("http://127.0.0.1:48120", CrateBridgeClient.NormalizeBaseUrl("127.0.0.1:48120"));

        Assert.Equal("ws://127.0.0.1:48120/ws", CrateBridgeClient.BuildWebSocketUri("http://127.0.0.1:48120/").ToString());
        Assert.Equal("wss://127.0.0.1:48120/ws", CrateBridgeClient.BuildWebSocketUri("https://127.0.0.1:48120").ToString());
    }

    [Fact]
    public async Task BridgeClient_ParsesHttpContractsAndSwallowsNetworkErrors()
    {
        using var handler = new StubHttpHandler(req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            return path switch
            {
                "/api/v1/bridge/ping" => JsonResponse("""{"app":"crate","version":"2.3.0","library_path":"D:\\Music","active_downloads":2,"bridge_api_version":1}"""),
                "/api/v1/bridge/track-status" => JsonResponse("""{"found":true,"local_track_id":7,"artist":"Daft Punk","title":"RAM","codec":"flac","bit_depth":24,"sample_rate":96000,"bitrate_kbps":3100,"quality_label":"24-bit / 96 kHz FLAC","spectral_cutoff_hz":42100.0,"md5_valid":true,"verdict":"hires"}"""),
                "/api/v1/bridge/upgrade-track" => JsonResponse("""{"job_id":"job-99","status":"queued","already_active":false,"replace_local_track_id":7}"""),
                "/api/v1/bridge/scrobble" => JsonResponse("""{"ok":true,"id":12,"recorded":true,"deduplicated":false}"""),
                "/api/v1/bridge/noctis-sync" => JsonResponse("""{"ok":true,"artwork_hints_synced":3,"playlists_synced":1,"favorites_followed":0,"synced_at":1700000000}"""),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound),
            };
        });

        using var client = new CrateBridgeClient(() => "http://127.0.0.1:48120", handler: handler);

        var ping = await client.PingAsync(TestContext.Current.CancellationToken);
        Assert.NotNull(ping);
        Assert.Equal("2.3.0", ping.Version);
        Assert.Equal(2, ping.ActiveDownloads);

        var status = await client.GetTrackStatusAsync("D:\\Music\\test.flac", "Daft Punk", "RAM", ct: TestContext.Current.CancellationToken);
        Assert.NotNull(status);
        Assert.True(status.Found);
        Assert.Equal("hires", status.Verdict);
        Assert.Equal(42100.0, status.SpectralCutoffHz);
        Assert.True(status.Md5Valid);

        var upgrade = await client.UpgradeTrackAsync(new BridgeUpgradeTrackRequest(null, "Daft Punk", "RAM", null), TestContext.Current.CancellationToken);
        Assert.NotNull(upgrade);
        Assert.Equal("job-99", upgrade.JobId);
        Assert.False(upgrade.AlreadyActive);

        var scrobble = await client.ScrobbleAsync(new BridgeScrobbleRequest("Daft Punk", "RAM", null, null, 200, 180, false, 1700000000), TestContext.Current.CancellationToken);
        Assert.NotNull(scrobble);
        Assert.True(scrobble.Recorded);

        var sync = await client.SyncLibraryAsync(new NoctisSyncRequest([], [], [], "1.9.2", false), TestContext.Current.CancellationToken);
        Assert.NotNull(sync);
        Assert.Equal(3, sync.ArtworkHintsSynced);

        // Offline handler must never throw
        using var offlineHandler = new StubHttpHandler(_ => throw new HttpRequestException("Connection refused"));
        using var offlineClient = new CrateBridgeClient(() => "http://127.0.0.1:48120", handler: offlineHandler);
        Assert.Null(await offlineClient.PingAsync(TestContext.Current.CancellationToken));
        Assert.Null(await offlineClient.GetTrackStatusAsync(null, "A", "B", ct: TestContext.Current.CancellationToken));
        Assert.Null(await offlineClient.UpgradeTrackAsync(new BridgeUpgradeTrackRequest(null, "A", "B", null), TestContext.Current.CancellationToken));
    }

    [Fact]
    public void HubFormatting_MapsVerdictsAndCutoffCleanly()
    {
        Assert.Equal("Hi-Res", CrateHubView.FormatVerdictLabel("hires"));
        Assert.Equal("Verified Lossless", CrateHubView.FormatVerdictLabel("lossless"));
        Assert.Equal("Lossy", CrateHubView.FormatVerdictLabel("lossy"));
        Assert.Equal("Suspect", CrateHubView.FormatVerdictLabel("suspect"));
        Assert.Equal("Unscanned", CrateHubView.FormatVerdictLabel("unscanned"));
        Assert.Equal("Unscanned", CrateHubView.FormatVerdictLabel(null));
        Assert.Equal("21.4 kHz (21400 Hz)", CrateHubView.FormatCutoff(21400));
        Assert.Equal("-", CrateHubView.FormatCutoff(null));
    }

    private static HttpResponseMessage JsonResponse(string json) =>
        new(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private sealed class StubHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(responder(request));
    }
}
