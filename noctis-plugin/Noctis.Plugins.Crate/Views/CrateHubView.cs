using System.Globalization;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Markup.Xaml.Styling;
using Avalonia.Media;
using Avalonia.Styling;
using Avalonia.Threading;

namespace Noctis.Plugins.Crate.Views;

public sealed class CrateHubView : UserControl
{
    private const string PillStylesUri = "avares://Noctis.UI/Assets/PillDialog.axaml";

    private static readonly IBrush ConnectedDotBrush = new SolidColorBrush(Color.FromRgb(0x34, 0xD3, 0x99));
    private static readonly IBrush OfflineDotBrush = new SolidColorBrush(Color.FromRgb(0x9C, 0xA3, 0xAF));
    private static readonly IBrush HiResBadgeBg = new SolidColorBrush(Color.FromArgb(0x2E, 0xD9, 0x77, 0x06));
    private static readonly IBrush HiResBadgeFg = new SolidColorBrush(Color.FromRgb(0xF5, 0x9E, 0x0B));
    private static readonly IBrush LosslessBadgeBg = new SolidColorBrush(Color.FromArgb(0x2E, 0x10, 0xB9, 0x81));
    private static readonly IBrush LosslessBadgeFg = new SolidColorBrush(Color.FromRgb(0x34, 0xD3, 0x99));
    private static readonly IBrush LossyBadgeBg = new SolidColorBrush(Color.FromArgb(0x2E, 0xF5, 0x9E, 0x0B));
    private static readonly IBrush LossyBadgeFg = new SolidColorBrush(Color.FromRgb(0xFB, 0xBF, 0x24));
    private static readonly IBrush SuspectBadgeBg = new SolidColorBrush(Color.FromArgb(0x30, 0xEF, 0x44, 0x44));
    private static readonly IBrush SuspectBadgeFg = new SolidColorBrush(Color.FromRgb(0xF8, 0x71, 0x71));
    private static readonly IBrush NeutralBadgeBg = new SolidColorBrush(Color.FromArgb(0x24, 0x80, 0x80, 0x80));

    private readonly CratePlugin _plugin;
    private readonly IPluginHost _host;
    private readonly CrateBridgeClient _client;

    private readonly Border _statusDot;
    private readonly TextBlock _statusText;
    private readonly TextBlock _syncSummaryText;
    private readonly Button _syncButton;

    private readonly Border _artistBanner;
    private readonly TextBlock _artistBannerText;
    private readonly TextBlock _trackTitleText;
    private readonly TextBlock _trackSubtitleText;
    private readonly Border _verdictBadge;
    private readonly TextBlock _verdictText;
    private readonly TextBlock _formatValueText;
    private readonly TextBlock _bitrateValueText;
    private readonly TextBlock _cutoffValueText;
    private readonly TextBlock _md5ValueText;
    private readonly TextBlock _verdictNoteText;
    private readonly Button _upgradeButton;
    private readonly Button _refreshButton;

    private readonly StackPanel _importsList;
    private readonly TextBlock _importsEmptyText;

    private CancellationTokenSource? _fetchCts;
    private CrateFocusTarget? _currentDisplayedTarget;
    private bool _detached;

    public CrateHubView(CratePlugin plugin, IPluginHost host, CrateBridgeClient client)
    {
        _plugin = plugin;
        _host = host;
        _client = client;

        TryAddPillStyles();

        // ── Top status header ──
        _statusDot = new Border
        {
            Width = 8,
            Height = 8,
            CornerRadius = new CornerRadius(4),
            VerticalAlignment = VerticalAlignment.Center,
            Background = OfflineDotBrush,
        };
        _statusText = new TextBlock
        {
            Text = "Crate offline",
            FontSize = 12.5,
            FontWeight = FontWeight.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        var statusPill = new Border
        {
            CornerRadius = new CornerRadius(999),
            Padding = new Thickness(12, 6),
            VerticalAlignment = VerticalAlignment.Center,
            Child = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Spacing = 8,
                Children = { _statusDot, _statusText },
            },
        };
        statusPill.Classes.Add("pill-well");

        _syncButton = new Button
        {
            Content = "Sync Library",
            MinHeight = 32,
            Padding = new Thickness(14, 0),
            FontSize = 12.5,
            VerticalAlignment = VerticalAlignment.Center,
        };
        _syncButton.Classes.Add("pill-secondary");
        _syncButton.Click += async (_, _) => await HandleSyncClickAsync();

        var headerRow = new DockPanel { LastChildFill = false };
        DockPanel.SetDock(statusPill, Dock.Left);
        DockPanel.SetDock(_syncButton, Dock.Right);
        headerRow.Children.Add(statusPill);
        headerRow.Children.Add(_syncButton);

        _syncSummaryText = new TextBlock
        {
            FontSize = 11.5,
            Opacity = 0.6,
            IsVisible = false,
            TextTrimming = TextTrimming.CharacterEllipsis,
            Margin = new Thickness(2, 4, 0, 0),
        };

        var topHeader = new StackPanel
        {
            Spacing = 2,
            Children = { headerRow, _syncSummaryText },
        };

        // ── Artist context banner (shown when opened from ArtistPage command) ──
        _artistBannerText = new TextBlock
        {
            FontSize = 12,
            FontWeight = FontWeight.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        var followNowPlayingBtn = new Button
        {
            Content = "Follow Now Playing",
            MinHeight = 26,
            Padding = new Thickness(10, 0),
            FontSize = 11.5,
        };
        followNowPlayingBtn.Classes.Add("pill-secondary");
        followNowPlayingBtn.Click += (_, _) => _plugin.ClearFocusTarget();

        var bannerDock = new DockPanel { LastChildFill = true };
        DockPanel.SetDock(followNowPlayingBtn, Dock.Right);
        bannerDock.Children.Add(followNowPlayingBtn);
        bannerDock.Children.Add(_artistBannerText);

        _artistBanner = new Border
        {
            Padding = new Thickness(14, 8),
            CornerRadius = new CornerRadius(14),
            IsVisible = false,
            Child = bannerDock,
        };
        _artistBanner.Classes.Add("pill-well");

        // ── Mastering Certificate card ──
        var certSectionLabel = new TextBlock
        {
            Text = "Mastering Certificate",
            FontSize = 12,
            FontWeight = FontWeight.SemiBold,
            Opacity = 0.65,
        };

        _verdictText = new TextBlock
        {
            Text = "Unscanned",
            FontSize = 11.5,
            FontWeight = FontWeight.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        };
        _verdictBadge = new Border
        {
            CornerRadius = new CornerRadius(999),
            Padding = new Thickness(10, 4),
            Background = NeutralBadgeBg,
            VerticalAlignment = VerticalAlignment.Center,
            Child = _verdictText,
        };

        var certHeaderRow = new DockPanel { LastChildFill = false };
        DockPanel.SetDock(certSectionLabel, Dock.Left);
        DockPanel.SetDock(_verdictBadge, Dock.Right);
        certHeaderRow.Children.Add(certSectionLabel);
        certHeaderRow.Children.Add(_verdictBadge);

        _trackTitleText = new TextBlock
        {
            Text = "No track selected",
            FontSize = 16,
            FontWeight = FontWeight.Bold,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        _trackSubtitleText = new TextBlock
        {
            Text = "Play a track in Noctis or right-click a song to inspect.",
            FontSize = 12.5,
            Opacity = 0.65,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };

        _formatValueText = CreateMetricValue("-");
        _bitrateValueText = CreateMetricValue("-");
        _cutoffValueText = CreateMetricValue("-");
        _md5ValueText = CreateMetricValue("-");

        var metricsGrid = new Grid
        {
            ColumnDefinitions = new ColumnDefinitions("*,*"),
            RowDefinitions = new RowDefinitions("Auto,Auto"),
            Margin = new Thickness(0, 8, 0, 4),
        };
        AddMetricCell(metricsGrid, 0, 0, "Format", _formatValueText);
        AddMetricCell(metricsGrid, 0, 1, "Bitrate", _bitrateValueText);
        AddMetricCell(metricsGrid, 1, 0, "Spectral Cutoff", _cutoffValueText);
        AddMetricCell(metricsGrid, 1, 1, "MD5 Check", _md5ValueText);

        _verdictNoteText = new TextBlock
        {
            FontSize = 12,
            Opacity = 0.72,
            TextWrapping = TextWrapping.Wrap,
            IsVisible = false,
            Margin = new Thickness(0, 4, 0, 0),
        };

        _upgradeButton = new Button
        {
            Content = "Upgrade / Replace with Crate",
            MinHeight = 36,
            Padding = new Thickness(16, 0),
            FontSize = 12.5,
            IsEnabled = false,
        };
        _upgradeButton.Classes.Add("pill-primary");
        _upgradeButton.Click += async (_, _) => await HandleUpgradeClickAsync();

        _refreshButton = new Button
        {
            Content = "Refresh",
            MinHeight = 36,
            Padding = new Thickness(14, 0),
            FontSize = 12.5,
        };
        _refreshButton.Classes.Add("pill-secondary");
        _refreshButton.Click += (_, _) => RefreshCertificate();

        var actionRow = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 8,
            Margin = new Thickness(0, 10, 0, 0),
            Children = { _upgradeButton, _refreshButton },
        };

        var certCard = new Border
        {
            Padding = new Thickness(18, 16),
            CornerRadius = new CornerRadius(20),
            Child = new StackPanel
            {
                Spacing = 6,
                Children =
                {
                    certHeaderRow,
                    _trackTitleText,
                    _trackSubtitleText,
                    metricsGrid,
                    _verdictNoteText,
                    actionRow,
                },
            },
        };
        certCard.Classes.Add("pill-well");

        // ── Recent Crate Imports feed ──
        var importsHeader = new TextBlock
        {
            Text = "Recent Crate Imports",
            FontSize = 13,
            FontWeight = FontWeight.SemiBold,
            Margin = new Thickness(2, 4, 0, 6),
        };

        _importsList = new StackPanel { Spacing = 8 };
        _importsEmptyText = new TextBlock
        {
            Text = "Verified Crate downloads imported this session will appear here.",
            FontSize = 12.5,
            Opacity = 0.55,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(2, 4, 0, 0),
        };

        var importsContainer = new StackPanel
        {
            Children = { _importsEmptyText, _importsList },
        };

        var importsScroll = new ScrollViewer
        {
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Content = importsContainer,
        };

        var importsSection = new Grid
        {
            RowDefinitions = new RowDefinitions("Auto,*"),
        };
        importsSection.Children.Add(importsHeader);
        Grid.SetRow(importsScroll, 1);
        importsSection.Children.Add(importsScroll);

        // ── Root layout ──
        var root = new Grid
        {
            RowDefinitions = new RowDefinitions("Auto,Auto,Auto,*"),
            Margin = new Thickness(22, 20, 22, 18),
        };
        root.Children.Add(topHeader);

        _artistBanner.Margin = new Thickness(0, 12, 0, 0);
        Grid.SetRow(_artistBanner, 1);
        root.Children.Add(_artistBanner);

        certCard.Margin = new Thickness(0, 14, 0, 0);
        Grid.SetRow(certCard, 2);
        root.Children.Add(certCard);

        importsSection.Margin = new Thickness(0, 16, 0, 0);
        Grid.SetRow(importsSection, 3);
        root.Children.Add(importsSection);

        Content = root;
        ActualThemeVariantChanged += (_, _) => ApplyBackground();
    }

    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e)
    {
        base.OnAttachedToVisualTree(e);
        _detached = false;
        ApplyBackground();

        _plugin.StateChanged += OnPluginStateChanged;
        _plugin.JobActivityReceived += OnJobActivityReceived;
        _host.NowPlaying.TrackChanged += OnNowPlayingTrackChanged;

        RefreshAll();
    }

    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e)
    {
        _detached = true;
        _plugin.StateChanged -= OnPluginStateChanged;
        _plugin.JobActivityReceived -= OnJobActivityReceived;
        _host.NowPlaying.TrackChanged -= OnNowPlayingTrackChanged;

        CancelPendingFetch();
        base.OnDetachedFromVisualTree(e);
    }

    protected override void OnKeyDown(KeyEventArgs e)
    {
        if (e.Key == Key.Escape && TopLevel.GetTopLevel(this) is Window window && ReferenceEquals(window.Content, this))
        {
            e.Handled = true;
            window.Close();
            return;
        }
        base.OnKeyDown(e);
    }

    private void OnPluginStateChanged()
    {
        if (_detached)
            return;
        Dispatcher.UIThread.Post(() =>
        {
            if (!_detached)
                RefreshAll();
        });
    }

    private void OnJobActivityReceived(BridgeWsJobEvent _)
    {
        if (_detached)
            return;
        Dispatcher.UIThread.Post(() =>
        {
            if (!_detached)
                RefreshCertificate();
        });
    }

    private void OnNowPlayingTrackChanged(object? sender, EventArgs e)
    {
        if (_detached)
            return;
        if (_plugin.FocusTarget is null)
            RefreshCertificate();
    }

    private void RefreshAll()
    {
        UpdateConnectionHeader();
        UpdateImportsFeed();
        RefreshCertificate();
    }

    private void UpdateConnectionHeader()
    {
        var connected = _plugin.IsConnected;
        var ping = _plugin.LastPing;
        _statusDot.Background = connected ? ConnectedDotBrush : OfflineDotBrush;
        _statusText.Text = connected
            ? (string.IsNullOrWhiteSpace(ping?.Version)
                ? "Connected · Crate"
                : $"Connected · Crate v{ping.Version}")
            : "Crate offline";
        _syncButton.IsEnabled = connected;

        var summary = _plugin.LastSyncSummary;
        if (!string.IsNullOrWhiteSpace(summary))
        {
            _syncSummaryText.Text = summary;
            _syncSummaryText.IsVisible = true;
        }
        else
        {
            _syncSummaryText.IsVisible = false;
        }
    }

    private void RefreshCertificate()
    {
        var target = ResolveTarget();
        _currentDisplayedTarget = target;

        if (!string.IsNullOrWhiteSpace(target?.ArtistFilter))
        {
            _artistBannerText.Text = $"Artist focus: {target.ArtistFilter}";
            _artistBanner.IsVisible = true;
        }
        else if (_plugin.FocusTarget is not null)
        {
            _artistBannerText.Text = "Inspecting selected track";
            _artistBanner.IsVisible = true;
        }
        else
        {
            _artistBanner.IsVisible = false;
        }

        if (target is null)
        {
            _trackTitleText.Text = "No track selected";
            _trackSubtitleText.Text = "Play a track in Noctis or right-click a song to inspect.";
            ApplyVerdictBadge("unscanned");
            _formatValueText.Text = "-";
            _bitrateValueText.Text = "-";
            _cutoffValueText.Text = "-";
            _md5ValueText.Text = "-";
            _verdictNoteText.IsVisible = false;
            _upgradeButton.IsEnabled = false;
            return;
        }

        _trackTitleText.Text = string.IsNullOrWhiteSpace(target.Title) ? target.Artist : target.Title;
        _trackSubtitleText.Text = string.IsNullOrWhiteSpace(target.Album)
            ? target.Artist
            : $"{target.Artist} · {target.Album}";
        _upgradeButton.IsEnabled = _plugin.IsConnected && !string.IsNullOrWhiteSpace(target.Title);

        CancelPendingFetch();
        var cts = new CancellationTokenSource();
        _fetchCts = cts;

        _ = FetchAndRenderStatusAsync(target, cts.Token);
    }

    private async Task FetchAndRenderStatusAsync(CrateFocusTarget target, CancellationToken ct)
    {
        var status = await _client.GetTrackStatusAsync(
            target.FilePath,
            target.Artist,
            target.Title,
            target.Album,
            ct).ConfigureAwait(false);

        if (ct.IsCancellationRequested || _detached)
            return;

        Dispatcher.UIThread.Post(() =>
        {
            if (ct.IsCancellationRequested || _detached)
                return;

            if (status is null)
            {
                ApplyVerdictBadge("unscanned");
                _formatValueText.Text = "Crate offline";
                _bitrateValueText.Text = "-";
                _cutoffValueText.Text = "-";
                _md5ValueText.Text = "-";
                _verdictNoteText.IsVisible = false;
                return;
            }

            ApplyVerdictBadge(status.Verdict);
            _formatValueText.Text = FormatQualitySummary(status);
            _bitrateValueText.Text = status.BitrateKbps is > 0 ? $"{status.BitrateKbps} kbps" : "-";
            _cutoffValueText.Text = FormatCutoff(status.SpectralCutoffHz);
            _md5ValueText.Text = status.Md5Valid switch
            {
                true => "Valid",
                false => "Failed",
                null => "N/A",
            };

            if (status.ActiveJob is { } job)
            {
                var pct = Math.Clamp(job.Progress, 0, 100);
                _verdictNoteText.Text = $"Crate job active: {job.Status} ({pct:0}%)";
                _verdictNoteText.IsVisible = true;
            }
            else if (!string.IsNullOrWhiteSpace(status.VerdictReason))
            {
                _verdictNoteText.Text = status.VerdictReason;
                _verdictNoteText.IsVisible = true;
            }
            else if (!status.Found)
            {
                _verdictNoteText.Text = "Not yet indexed in Crate's local library.";
                _verdictNoteText.IsVisible = true;
            }
            else
            {
                _verdictNoteText.IsVisible = false;
            }
        });
    }

    private CrateFocusTarget? ResolveTarget()
    {
        if (_plugin.FocusTarget is { } focused)
            return focused;

        var np = _host.NowPlaying.Track;
        if (np is null)
            return null;

        return new CrateFocusTarget(
            null,
            null,
            np.Artist,
            np.Title,
            np.Album,
            np.FilePath);
    }

    private void UpdateImportsFeed()
    {
        var items = _plugin.GetRecentImports();
        _importsList.Children.Clear();
        _importsEmptyText.IsVisible = items.Count == 0;

        foreach (var item in items)
        {
            var title = new TextBlock
            {
                Text = item.Title,
                FontSize = 13,
                FontWeight = FontWeight.SemiBold,
                TextTrimming = TextTrimming.CharacterEllipsis,
            };
            var metaParts = new List<string>(3);
            if (!string.IsNullOrWhiteSpace(item.Artist))
                metaParts.Add(item.Artist);
            if (!string.IsNullOrWhiteSpace(item.QualityLabel))
                metaParts.Add(item.QualityLabel);
            else if (!string.IsNullOrWhiteSpace(item.Verdict))
                metaParts.Add(FormatVerdictLabel(item.Verdict));

            var subtitle = new TextBlock
            {
                Text = string.Join(" · ", metaParts),
                FontSize = 11.5,
                Opacity = 0.65,
                TextTrimming = TextTrimming.CharacterEllipsis,
            };

            var showBtn = new Button
            {
                Content = "Show in Noctis",
                MinHeight = 30,
                Padding = new Thickness(12, 0),
                FontSize = 12,
                VerticalAlignment = VerticalAlignment.Center,
                IsEnabled = !string.IsNullOrWhiteSpace(item.TrackId) || !string.IsNullOrWhiteSpace(item.AlbumId),
            };
            showBtn.Classes.Add("pill-secondary");
            var captured = item;
            showBtn.Click += (_, _) => ShowImportedInNoctis(captured);

            var dock = new DockPanel { LastChildFill = true };
            DockPanel.SetDock(showBtn, Dock.Right);
            dock.Children.Add(showBtn);
            dock.Children.Add(new StackPanel
            {
                Spacing = 2,
                Margin = new Thickness(0, 0, 12, 0),
                VerticalAlignment = VerticalAlignment.Center,
                Children = { title, subtitle },
            });

            var rowCard = new Border
            {
                Padding = new Thickness(14, 10),
                CornerRadius = new CornerRadius(14),
                Child = dock,
            };
            rowCard.Classes.Add("pill-well");
            _importsList.Children.Add(rowCard);
        }
    }

    private void ShowImportedInNoctis(RecentCrateImport item)
    {
        var shown = false;
        if (!string.IsNullOrWhiteSpace(item.TrackId))
        {
            try { shown = _host.ShowTrack(item.TrackId); }
            catch { shown = false; }
        }

        if (!shown && !string.IsNullOrWhiteSpace(item.AlbumId))
        {
            try { _host.ShowAlbum(item.AlbumId); }
            catch { }
        }
    }

    private async Task HandleSyncClickAsync()
    {
        _syncButton.IsEnabled = false;
        _syncButton.Content = "Syncing...";
        try
        {
            await _plugin.TriggerLibrarySyncAsync(notifyOnComplete: true);
        }
        finally
        {
            if (!_detached)
            {
                _syncButton.Content = "Sync Library";
                _syncButton.IsEnabled = _plugin.IsConnected;
            }
        }
    }

    private async Task HandleUpgradeClickAsync()
    {
        var target = _currentDisplayedTarget;
        if (target is null || string.IsNullOrWhiteSpace(target.Title))
            return;

        _upgradeButton.IsEnabled = false;
        try
        {
            await _plugin.RequestTrackUpgradeAsync(target.FilePath, target.Artist, target.Title, target.Album);
            if (!_detached)
                RefreshCertificate();
        }
        finally
        {
            if (!_detached)
                _upgradeButton.IsEnabled = _plugin.IsConnected;
        }
    }

    private void ApplyVerdictBadge(string? verdict)
    {
        var key = verdict?.Trim().ToLowerInvariant() ?? "unscanned";
        _verdictText.Text = FormatVerdictLabel(key);
        switch (key)
        {
            case "hires":
                _verdictBadge.Background = HiResBadgeBg;
                _verdictText.Foreground = HiResBadgeFg;
                break;
            case "lossless":
                _verdictBadge.Background = LosslessBadgeBg;
                _verdictText.Foreground = LosslessBadgeFg;
                break;
            case "lossy":
                _verdictBadge.Background = LossyBadgeBg;
                _verdictText.Foreground = LossyBadgeFg;
                break;
            case "suspect":
                _verdictBadge.Background = SuspectBadgeBg;
                _verdictText.Foreground = SuspectBadgeFg;
                break;
            default:
                _verdictBadge.Background = NeutralBadgeBg;
                _verdictText.ClearValue(TextBlock.ForegroundProperty);
                break;
        }
    }

    internal static string FormatVerdictLabel(string? verdict) => (verdict?.Trim().ToLowerInvariant()) switch
    {
        "hires" => "Hi-Res",
        "lossless" => "Verified Lossless",
        "lossy" => "Lossy",
        "suspect" => "Suspect",
        _ => "Unscanned",
    };

    internal static string FormatQualitySummary(BridgeTrackStatusResponse status)
    {
        if (!string.IsNullOrWhiteSpace(status.QualityLabel))
            return status.QualityLabel;
        if (!string.IsNullOrWhiteSpace(status.Codec))
        {
            var codec = status.Codec.ToUpperInvariant();
            if (status.BitDepth is > 0 && status.SampleRate is > 0)
            {
                var khz = status.SampleRate.Value % 1000 == 0
                    ? (status.SampleRate.Value / 1000).ToString(CultureInfo.InvariantCulture)
                    : (status.SampleRate.Value / 1000.0).ToString("0.0", CultureInfo.InvariantCulture);
                return $"{status.BitDepth}-bit / {khz} kHz {codec}";
            }
            return codec;
        }
        return "-";
    }

    internal static string FormatCutoff(double? cutoffHz)
    {
        if (cutoffHz is not > 0)
            return "-";
        var hz = cutoffHz.Value;
        return hz >= 1000.0
            ? string.Create(CultureInfo.InvariantCulture, $"{hz / 1000.0:0.0} kHz ({hz:0} Hz)")
            : string.Create(CultureInfo.InvariantCulture, $"{hz:0} Hz");
    }

    private static TextBlock CreateMetricValue(string text) => new()
    {
        Text = text,
        FontSize = 13,
        FontWeight = FontWeight.SemiBold,
        TextTrimming = TextTrimming.CharacterEllipsis,
    };

    private static void AddMetricCell(Grid grid, int row, int col, string label, TextBlock valueBlock)
    {
        var cell = new StackPanel
        {
            Spacing = 2,
            Margin = new Thickness(col == 1 ? 12 : 0, row == 1 ? 10 : 0, 0, 0),
            Children =
            {
                new TextBlock { Text = label, FontSize = 11, Opacity = 0.55 },
                valueBlock,
            },
        };
        Grid.SetRow(cell, row);
        Grid.SetColumn(cell, col);
        grid.Children.Add(cell);
    }

    private void CancelPendingFetch()
    {
        var prev = Interlocked.Exchange(ref _fetchCts, null);
        if (prev is not null)
        {
            try { prev.Cancel(); } catch { }
            try { prev.Dispose(); } catch { }
        }
    }

    private void ApplyBackground()
    {
        var variant = ActualThemeVariant;
        var dark = variant != ThemeVariant.Light;
        var page = this.TryFindResource("AppMainBackgroundColor", variant, out var p) && p is Color c
            ? c
            : dark ? Color.FromRgb(0x1C, 0x1C, 0x1F) : Color.FromRgb(0xF2, 0xF2, 0xF5);
        Background = new SolidColorBrush(page);
    }

    private void TryAddPillStyles()
    {
        try
        {
            var include = new StyleInclude(new Uri("avares://Noctis.Plugins.Crate/")) { Source = new Uri(PillStylesUri) };
            _ = include.Loaded;
            Styles.Add(include);
        }
        catch
        {
            // Fallback gracefully if PillDialog.axaml is not available (e.g. headless tests).
        }
    }
}
