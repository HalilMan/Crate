export interface AuditAlbum {
  id: string;
  title: string;
  artist: string;
  year: number;
  seedHex: string;
  ambientRgb: string;
  isLightCover: boolean;
  coverSvg: string;
  liveCoverSvg: string;
  gradient: string;
  missingCount?: number;
  owned?: boolean;
  trackCount: number;
  codecSpec: string;
}

export interface AuditTrack {
  id: string;
  num: number;
  title: string;
  artist: string;
  album: string;
  duration: string;
  codec: 'FLAC' | 'MP3';
  bitSpec: string;
  bitrate: string;
  isHiRes?: boolean;
  status: 'verified' | 'upgrade' | 'suspect' | 'downloading';
  progress?: number;
  peer?: string;
  speed?: string;
  coverUrl: string;
}

export interface AuditSectionNav {
  id: string;
  label: string;
  icon: string;
}

export const SANDBOX_SECTIONS: AuditSectionNav[] = [
  { id: 'tokens', label: 'Tokens', icon: 'palette' },
  { id: 'controls', label: 'Controls', icon: 'tune' },
  { id: 'sliding-pills', label: 'Sliding Pills', icon: 'view_carousel' },
  { id: 'cards-rows', label: 'Cards & Rows', icon: 'dashboard' },
  { id: 'group-prototype', label: 'Group Prototype', icon: 'library_music' },
  { id: 'health-bar', label: 'M3E Health Bar', icon: 'graphic_eq' },
  { id: 'shell-layouts', label: 'Shell Layouts', icon: 'web_asset' },
  { id: 'overlays', label: 'Overlays', icon: 'layers' },
];

function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
}

function makeDarkPrismCover(
  bg1: string,
  bg2: string,
  accent: string,
  accent2: string,
  ringColor: string,
  animated = false,
): string {
  const animTag = animated
    ? `<animateTransform attributeName="transform" type="rotate" from="0 200 200" to="360 200 200" dur="14s" repeatCount="indefinite" />`
    : '';
  return svgToDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 400 400">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${bg1}"/>
          <stop offset="100%" stop-color="${bg2}"/>
        </linearGradient>
        <radialGradient id="glow" cx="50%" cy="46%" r="52%">
          <stop offset="0%" stop-color="${accent}" stop-opacity="0.72"/>
          <stop offset="60%" stop-color="${accent2}" stop-opacity="0.24"/>
          <stop offset="100%" stop-color="${bg2}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="400" height="400" fill="url(#g)"/>
      <rect width="400" height="400" fill="url(#glow)"/>
      <g>
        ${animTag}
        <circle cx="200" cy="200" r="136" fill="none" stroke="${ringColor}" stroke-opacity="0.3" stroke-width="2"/>
        <circle cx="200" cy="200" r="102" fill="none" stroke="${accent}" stroke-opacity="0.55" stroke-width="3" stroke-dasharray="16 10"/>
        <circle cx="200" cy="200" r="68" fill="${bg1}" fill-opacity="0.55" stroke="${accent2}" stroke-opacity="0.7" stroke-width="2"/>
        <circle cx="200" cy="200" r="24" fill="${accent}"/>
        <circle cx="200" cy="200" r="8" fill="${bg1}"/>
      </g>
      <path d="M0 328 Q 110 282 215 322 T 400 302 L 400 400 L 0 400 Z" fill="${accent}" fill-opacity="0.22"/>
    </svg>
  `);
}

function makeLightStudioCover(
  bg1: string,
  bg2: string,
  ribbon1: string,
  ribbon2: string,
  ribbon3: string,
  animated = false,
): string {
  const animTag = animated
    ? `<animateTransform attributeName="transform" type="rotate" from="0 200 200" to="-360 200 200" dur="18s" repeatCount="indefinite" />`
    : '';
  return svgToDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 400 400">
      <defs>
        <linearGradient id="lg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${bg1}"/>
          <stop offset="100%" stop-color="${bg2}"/>
        </linearGradient>
      </defs>
      <rect width="400" height="400" fill="url(#lg)"/>
      <g opacity="0.88">
        ${animTag}
        <circle cx="200" cy="200" r="142" fill="none" stroke="${ribbon1}" stroke-width="24" stroke-dasharray="140 80"/>
        <circle cx="200" cy="200" r="104" fill="none" stroke="${ribbon2}" stroke-width="18" stroke-dasharray="100 70"/>
        <circle cx="200" cy="200" r="68" fill="none" stroke="${ribbon3}" stroke-width="14" stroke-dasharray="85 45"/>
        <circle cx="200" cy="200" r="30" fill="${ribbon1}" fill-opacity="0.9"/>
      </g>
      <rect x="28" y="28" width="344" height="344" rx="20" fill="none" stroke="#18181B" stroke-opacity="0.12" stroke-width="2"/>
    </svg>
  `);
}

function makeWaveCurrentsCover(animated = false): string {
  const animTag = animated
    ? `<animateTransform attributeName="transform" type="translate" values="0 0; 0 -10; 0 0" dur="4s" repeatCount="indefinite" />`
    : '';
  return svgToDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 400 400">
      <defs>
        <linearGradient id="cw" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#1E1038"/>
          <stop offset="52%" stop-color="#5B21B6"/>
          <stop offset="100%" stop-color="#EC4899"/>
        </linearGradient>
        <radialGradient id="orb" cx="42%" cy="34%" r="55%">
          <stop offset="0%" stop-color="#F8FAFC"/>
          <stop offset="55%" stop-color="#CBD5E1"/>
          <stop offset="100%" stop-color="#475569"/>
        </radialGradient>
      </defs>
      <rect width="400" height="400" fill="url(#cw)"/>
      <g stroke="#F8FAFC" stroke-opacity="0.42" fill="none" stroke-width="4">
        ${animTag}
        <path d="M-20 90 C 90 120, 170 210, 420 155"/>
        <path d="M-20 125 C 95 160, 175 235, 420 188"/>
        <path d="M-20 160 C 100 195, 185 260, 420 220"/>
        <path d="M-20 195 C 110 230, 195 288, 420 255"/>
        <path d="M-20 230 C 120 265, 205 316, 420 290"/>
        <path d="M-20 265 C 125 300, 215 345, 420 326"/>
      </g>
      <circle cx="212" cy="182" r="54" fill="url(#orb)"/>
      <path d="M168 192 Q 212 162 256 196" fill="none" stroke="#E84855" stroke-width="5" stroke-opacity="0.8"/>
    </svg>
  `);
}

function makeArtistPortraitSvg(bg1: string, bg2: string, accent: string, initials: string): string {
  return svgToDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 320 320">
      <defs>
        <linearGradient id="ag" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${bg1}"/>
          <stop offset="100%" stop-color="${bg2}"/>
        </linearGradient>
      </defs>
      <rect width="320" height="320" fill="url(#ag)"/>
      <circle cx="160" cy="126" r="52" fill="${accent}" fill-opacity="0.32"/>
      <path d="M72 288 C 72 222, 248 222, 248 288 Z" fill="${accent}" fill-opacity="0.28"/>
      <text x="160" y="176" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="68" fill="#FFFFFF" fill-opacity="0.92">${initials}</text>
    </svg>
  `);
}

export const SAMPLE_ALBUMS: AuditAlbum[] = [
  {
    id: 'ram',
    title: 'Random Access Memories',
    artist: 'Daft Punk',
    year: 2013,
    seedHex: '#E69B35',
    ambientRgb: '217, 148, 52',
    isLightCover: false,
    coverSvg: makeDarkPrismCover('#0B0C10', '#1E1A16', '#F59E0B', '#FDE68A', '#FBBF24', false),
    liveCoverSvg: makeDarkPrismCover('#0B0C10', '#1E1A16', '#F59E0B', '#FDE68A', '#FBBF24', true),
    gradient: 'linear-gradient(155deg, #451A03 0%, #92400E 48%, #0E0D0C 100%)',
    owned: true,
    trackCount: 13,
    codecSpec: 'FLAC 24/88.2',
  },
  {
    id: 'in-rainbows',
    title: 'In Rainbows',
    artist: 'Radiohead',
    year: 2007,
    seedHex: '#E84855',
    ambientRgb: '232, 72, 85',
    isLightCover: true,
    coverSvg: makeLightStudioCover('#F9F5EB', '#EFE3CE', '#E84855', '#F59E0B', '#2563EB', false),
    liveCoverSvg: makeLightStudioCover('#F9F5EB', '#EFE3CE', '#E84855', '#F59E0B', '#2563EB', true),
    gradient: 'linear-gradient(155deg, #7F1D1D 0%, #B91C1C 45%, #160D0E 100%)',
    missingCount: 3,
    trackCount: 10,
    codecSpec: 'FLAC 16/44.1',
  },
  {
    id: 'kid-a-mnesia',
    title: 'KID A MNESIA',
    artist: 'Radiohead',
    year: 2021,
    seedHex: '#4F7DF3',
    ambientRgb: '79, 125, 243',
    isLightCover: false,
    coverSvg: makeDarkPrismCover('#0C111E', '#1E293B', '#38BDF8', '#E84855', '#94A3B8', false),
    liveCoverSvg: makeDarkPrismCover('#0C111E', '#1E293B', '#38BDF8', '#E84855', '#94A3B8', true),
    gradient: 'linear-gradient(155deg, #1E3A8A 0%, #1D4ED8 46%, #0B0F1A 100%)',
    owned: true,
    trackCount: 12,
    codecSpec: 'FLAC 24/96',
  },
  {
    id: 'currents',
    title: 'Currents',
    artist: 'Tame Impala',
    year: 2015,
    seedHex: '#8B5CF6',
    ambientRgb: '139, 92, 246',
    isLightCover: false,
    coverSvg: makeWaveCurrentsCover(false),
    liveCoverSvg: makeWaveCurrentsCover(true),
    gradient: 'linear-gradient(155deg, #3B0764 0%, #7E22CE 46%, #13091F 100%)',
    missingCount: 2,
    trackCount: 13,
    codecSpec: 'MP3 320k',
  },
  {
    id: 'blonde',
    title: 'Blonde',
    artist: 'Frank Ocean',
    year: 2016,
    seedHex: '#22B07D',
    ambientRgb: '34, 176, 125',
    isLightCover: true,
    coverSvg: makeLightStudioCover('#F5F7F4', '#DCE7DF', '#16A34A', '#0D9488', '#475569', false),
    liveCoverSvg: makeLightStudioCover('#F5F7F4', '#DCE7DF', '#16A34A', '#0D9488', '#475569', true),
    gradient: 'linear-gradient(155deg, #064E3B 0%, #059669 48%, #071510 100%)',
    owned: true,
    trackCount: 17,
    codecSpec: 'FLAC 16/44.1',
  },
];

export const SAMPLE_ARTISTS = [
  {
    id: 'daft-punk',
    name: 'Daft Punk',
    meta: '4 albums in library',
    following: true,
    ignored: false,
    avatar: makeArtistPortraitSvg('#1F1711', '#92400E', '#FBBF24', 'DP'),
  },
  {
    id: 'radiohead',
    name: 'Radiohead',
    meta: '9 albums in library',
    following: true,
    ignored: false,
    avatar: makeArtistPortraitSvg('#13192B', '#1D4ED8', '#60A5FA', 'RH'),
  },
  {
    id: 'tame-impala',
    name: 'Tame Impala',
    meta: '3 albums · 2 missing',
    following: false,
    ignored: false,
    avatar: makeArtistPortraitSvg('#2E1065', '#A21CAF', '#E879F9', 'TI'),
  },
];

export const SAMPLE_TRACKS: AuditTrack[] = [
  {
    id: 'tr-1',
    num: 1,
    title: 'Give Life Back to Music',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    duration: '4:35',
    codec: 'FLAC',
    bitSpec: '24/88.2',
    bitrate: '2,814 kbps',
    isHiRes: true,
    status: 'verified',
    coverUrl: SAMPLE_ALBUMS[0].coverSvg,
  },
  {
    id: 'tr-2',
    num: 2,
    title: 'Giorgio by Moroder',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    duration: '9:04',
    codec: 'FLAC',
    bitSpec: '24/88.2',
    bitrate: '2,940 kbps',
    isHiRes: true,
    status: 'verified',
    coverUrl: SAMPLE_ALBUMS[0].coverSvg,
  },
  {
    id: 'tr-3',
    num: 3,
    title: 'Instant Crush (feat. Julian Casablancas)',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    duration: '5:37',
    codec: 'MP3',
    bitSpec: '320k',
    bitrate: '320 kbps',
    status: 'upgrade',
    coverUrl: SAMPLE_ALBUMS[0].coverSvg,
  },
  {
    id: 'tr-4',
    num: 4,
    title: 'Touch (feat. Paul Williams)',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    duration: '8:18',
    codec: 'FLAC',
    bitSpec: '16/44.1',
    bitrate: '912 kbps',
    status: 'suspect',
    coverUrl: SAMPLE_ALBUMS[0].coverSvg,
  },
  {
    id: 'tr-5',
    num: 5,
    title: 'Get Lucky (feat. Pharrell Williams & Nile Rodgers)',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    duration: '6:09',
    codec: 'FLAC',
    bitSpec: '24/88.2',
    bitrate: '2,880 kbps',
    isHiRes: true,
    status: 'verified',
    coverUrl: SAMPLE_ALBUMS[0].coverSvg,
  },
];

export const KID_A_DOWNLOAD_TRACKS = [
  {
    id: 'ka-1',
    num: 1,
    title: 'Everything in Its Right Place',
    duration: '4:11',
    statusLabel: 'Completed',
    statusTone: 'ok' as const,
    statusIcon: 'check_circle',
    telemetry: 'FLAC 24/96 · 4.8 MB/s',
    primaryActionIcon: 'verified',
    primaryActionLabel: 'Inspect Mastering Certificate',
  },
  {
    id: 'ka-2',
    num: 2,
    title: 'Kid A',
    duration: '4:44',
    statusLabel: 'Completed',
    statusTone: 'ok' as const,
    statusIcon: 'check_circle',
    telemetry: 'FLAC 24/96 · 5.1 MB/s',
    primaryActionIcon: 'verified',
    primaryActionLabel: 'Inspect Mastering Certificate',
  },
  {
    id: 'ka-3',
    num: 3,
    title: 'The National Anthem',
    duration: '5:51',
    statusLabel: 'Completed',
    statusTone: 'ok' as const,
    statusIcon: 'check_circle',
    telemetry: 'FLAC 24/96 · 6.2 MB/s',
    primaryActionIcon: 'verified',
    primaryActionLabel: 'Inspect Mastering Certificate',
  },
  {
    id: 'ka-4',
    num: 4,
    title: 'How to Disappear Completely',
    duration: '5:56',
    statusLabel: 'Completed',
    statusTone: 'ok' as const,
    statusIcon: 'check_circle',
    telemetry: 'FLAC 24/96 · 4.4 MB/s',
    primaryActionIcon: 'verified',
    primaryActionLabel: 'Inspect Mastering Certificate',
  },
];

export const IN_RAINBOWS_MASTERING_TRACKS = [
  {
    id: 'ir-1',
    num: 1,
    title: '15 Step',
    duration: '3:57',
    statusLabel: 'Suspect',
    statusTone: 'err' as const,
    statusIcon: 'warning',
    telemetry: 'Cutoff 16.2 kHz · Transcode',
    primaryActionIcon: 'graphic_eq',
    primaryActionLabel: 'Open Spectrogram Certificate',
  },
  {
    id: 'ir-2',
    num: 4,
    title: 'Weird Fishes / Arpeggi',
    duration: '5:18',
    statusLabel: 'Suspect',
    statusTone: 'err' as const,
    statusIcon: 'warning',
    telemetry: 'Cutoff 15.8 kHz · Upsampled',
    primaryActionIcon: 'graphic_eq',
    primaryActionLabel: 'Open Spectrogram Certificate',
  },
  {
    id: 'ir-3',
    num: 7,
    title: 'Reckoner',
    duration: '4:50',
    statusLabel: 'Suspect',
    statusTone: 'err' as const,
    statusIcon: 'warning',
    telemetry: 'Cutoff 16.4 kHz · Review',
    primaryActionIcon: 'graphic_eq',
    primaryActionLabel: 'Open Spectrogram Certificate',
  },
];

export const SHELL_QUEUE_TRACKS = [
  {
    id: 'q-1',
    title: 'Giorgio by Moroder',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    duration: '9:04',
    cover: SAMPLE_ALBUMS[0].coverSvg,
  },
  {
    id: 'q-2',
    title: 'Weird Fishes / Arpeggi',
    artist: 'Radiohead',
    album: 'In Rainbows',
    duration: '5:18',
    cover: SAMPLE_ALBUMS[1].coverSvg,
  },
  {
    id: 'q-3',
    title: 'Everything in Its Right Place',
    artist: 'Radiohead',
    album: 'KID A MNESIA',
    duration: '4:11',
    cover: SAMPLE_ALBUMS[2].coverSvg,
  },
  {
    id: 'q-4',
    title: 'Let It Happen',
    artist: 'Tame Impala',
    album: 'Currents',
    duration: '7:46',
    cover: SAMPLE_ALBUMS[3].coverSvg,
  },
  {
    id: 'q-5',
    title: 'Nights',
    artist: 'Frank Ocean',
    album: 'Blonde',
    duration: '5:07',
    cover: SAMPLE_ALBUMS[4].coverSvg,
  },
];
