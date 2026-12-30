export interface ParsedRadioStreamTitle {
  title: string;
  artist: string;
}

export interface RadioNowPlayingInfo {
  title: string;
  artist: string;
  album: string;
  artworkUrl?: string;
  stationShortcode?: string;
  songId?: string;
  playedAt?: number;
  streamUrl?: string;
}

export const parseRadioStreamTitle = (rawTitle: string): ParsedRadioStreamTitle => {
  const cleaned = String(rawTitle ?? '').replace(/[\u0000-\u001f]/g, '').trim();
  if (!cleaned) return { title: '', artist: '' };
  const separator = cleaned.match(/\s[-–—]\s/);
  if (!separator || separator.index === undefined) return { title: cleaned, artist: '' };
  const artist = cleaned.slice(0, separator.index).trim();
  const title = cleaned.slice(separator.index + separator[0].length).trim();
  return title ? { title, artist } : { title: cleaned, artist: '' };
};

/** AzuraCast exposes station art and the current song through one public Now Playing endpoint. */
export const getAzuraCastNowPlayingUrl = (streamUrl: string): string | null => {
  try {
    const stream = new URL(streamUrl);
    const match = stream.pathname.match(/\/listen\/([^/]+)(?:\/|$)/i);
    if (!match) return null;
    return `${stream.origin}/api/nowplaying/${encodeURIComponent(decodeURIComponent(match[1]))}`;
  } catch {
    return null;
  }
};

const normalizeArtworkUrl = (rawArtwork: unknown, baseUrl: string): string | undefined => {
  if (typeof rawArtwork !== 'string' || !rawArtwork.trim()) return undefined;
  try {
    const candidate = new URL(rawArtwork, baseUrl);
    return candidate.protocol === 'https:' || candidate.protocol === 'http:' ? candidate.href : undefined;
  } catch {
    return undefined;
  }
};

export const fetchAzuraCastNowPlaying = async (streamUrl: string): Promise<RadioNowPlayingInfo | null> => {
  const endpoint = getAzuraCastNowPlayingUrl(streamUrl);
  if (!endpoint) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6500);
  try {
    const response = await fetch(endpoint, {
      signal: controller.signal,
      cache: 'no-cache',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const payload = await response.json() as {
      station?: { shortcode?: string };
      now_playing?: { played_at?: number; song?: { id?: string; title?: string; artist?: string; album?: string; art?: string; text?: string } };
    };
    const song = payload.now_playing?.song;
    if (!song) return null;
    const parsedText = parseRadioStreamTitle(song.text ?? '');
    const title = String(song.title ?? '').trim() || parsedText.title;
    const artist = String(song.artist ?? '').trim() || parsedText.artist;
    if (!title) return null;
    return {
      title,
      artist,
      album: String(song.album ?? '').trim(),
      artworkUrl: normalizeArtworkUrl(song.art, endpoint),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
};

/** Fetches all public stations once per AzuraCast origin and keeps only requested stations. */
export const fetchAzuraCastNowPlayingBatch = async (streamUrls: string[]): Promise<RadioNowPlayingInfo[]> => {
  const requested = new Map<string, { endpoint: string; streamUrls: string[] }>();
  for (const streamUrl of [...new Set(streamUrls)]) {
    const stationEndpoint = getAzuraCastNowPlayingUrl(streamUrl);
    if (!stationEndpoint) continue;
    const endpointUrl = new URL(stationEndpoint);
    const shortcode = endpointUrl.pathname.split('/').pop() ?? '';
    if (!shortcode) continue;
    const key = `${endpointUrl.origin}|${shortcode}`;
    const entry = requested.get(key) ?? { endpoint: `${endpointUrl.origin}/api/nowplaying`, streamUrls: [] };
    entry.streamUrls.push(streamUrl);
    requested.set(key, entry);
  }
  const origins = new Map<string, { endpoint: string; stations: Map<string, string[]> }>();
  for (const [key, entry] of requested) {
    const separator = key.lastIndexOf('|');
    const origin = key.slice(0, separator);
    const shortcode = key.slice(separator + 1);
    const group = origins.get(origin) ?? { endpoint: entry.endpoint, stations: new Map<string, string[]>() };
    group.stations.set(shortcode, entry.streamUrls);
    origins.set(origin, group);
  }
  const results = await Promise.all([...origins.values()].map(async group => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6500);
    try {
      const response = await fetch(group.endpoint, {
        signal: controller.signal,
        cache: 'no-cache',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return [] as RadioNowPlayingInfo[];
      const payload = await response.json() as Array<{
        station?: { shortcode?: string };
        now_playing?: { played_at?: number; song?: { id?: string; title?: string; artist?: string; album?: string; art?: string; text?: string } };
      }>;
      const byShortcode = new Map(payload.map(item => [String(item.station?.shortcode ?? ''), item]));
      const nowPlaying: RadioNowPlayingInfo[] = [];
      for (const [shortcode, matchingStreams] of group.stations) {
        const item = byShortcode.get(shortcode);
        const song = item?.now_playing?.song;
        if (!item || !song) continue;
        const parsedText = parseRadioStreamTitle(song.text ?? '');
        const title = String(song.title ?? '').trim() || parsedText.title;
        if (!title) continue;
        const info: RadioNowPlayingInfo = {
          title,
          artist: String(song.artist ?? '').trim() || parsedText.artist,
          album: String(song.album ?? '').trim(),
          artworkUrl: normalizeArtworkUrl(song.art, group.endpoint),
          stationShortcode: shortcode,
          songId: String(song.id ?? ''),
          playedAt: Number.isFinite(Number(item.now_playing?.played_at))
            ? Number(item.now_playing?.played_at)
            : undefined,
        };
        matchingStreams.forEach(streamUrl => nowPlaying.push({ ...info, streamUrl }));
      }
      return nowPlaying;
    } catch {
      return [] as RadioNowPlayingInfo[];
    } finally {
      clearTimeout(timeout);
    }
  }));
  return results.flat();
};
