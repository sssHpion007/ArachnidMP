export interface ParsedRadioStreamTitle {
  title: string;
  artist: string;
}

export interface RadioNowPlayingInfo {
  title: string;
  artist: string;
  album: string;
  artworkUrl?: string;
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
      now_playing?: { song?: { title?: string; artist?: string; album?: string; art?: string; text?: string } };
    };
    const song = payload.now_playing?.song;
    if (!song) return null;
    const parsedText = parseRadioStreamTitle(song.text ?? '');
    const title = String(song.title ?? '').trim() || parsedText.title;
    const artist = String(song.artist ?? '').trim() || parsedText.artist;
    if (!title) return null;
    let artworkUrl: string | undefined;
    if (typeof song.art === 'string' && song.art.trim()) {
      try {
        const candidate = new URL(song.art, endpoint);
        if (candidate.protocol === 'https:' || candidate.protocol === 'http:') artworkUrl = candidate.href;
      } catch { /* Ignore an invalid station artwork URL. */ }
    }
    return {
      title,
      artist,
      album: String(song.album ?? '').trim(),
      artworkUrl,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
};
