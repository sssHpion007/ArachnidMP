export interface ParsedRadioStreamTitle {
  title: string;
  artist: string;
}

const artworkCache = new Map<string, string | null>();
const artworkRequests = new Map<string, Promise<string | null>>();

const normalizeText = (value: string) => value
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLocaleLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .trim();

export const parseRadioStreamTitle = (rawTitle: string): ParsedRadioStreamTitle => {
  const cleaned = String(rawTitle ?? '').replace(/[\u0000-\u001f]/g, '').trim();
  if (!cleaned) return { title: '', artist: '' };
  const separator = cleaned.match(/\s[-–—]\s/);
  if (!separator || separator.index === undefined) return { title: cleaned, artist: '' };
  const artist = cleaned.slice(0, separator.index).trim();
  const title = cleaned.slice(separator.index + separator[0].length).trim();
  return title ? { title, artist } : { title: cleaned, artist: '' };
};

const searchArtwork = async (artist: string, title: string): Promise<string | null> => {
  const query = [artist, title].filter(Boolean).join(' ').trim();
  if (!query) return null;
  const params = new URLSearchParams({ term: query, entity: 'song', limit: '12' });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6500);
  try {
    const response = await fetch(`https://itunes.apple.com/search?${params.toString()}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const payload = await response.json() as {
      results?: Array<{ trackName?: string; artistName?: string; artworkUrl100?: string }>;
    };
    const wantedTitle = normalizeText(title);
    const wantedArtist = normalizeText(artist);
    const candidates = (payload.results ?? []).flatMap(result => {
      const candidateTitle = normalizeText(result.trackName ?? '');
      const candidateArtist = normalizeText(result.artistName ?? '');
      const artwork = result.artworkUrl100;
      if (!artwork || !candidateTitle) return [];
      const titleMatches = candidateTitle === wantedTitle
        || (wantedTitle.length >= 5 && (candidateTitle.includes(wantedTitle) || wantedTitle.includes(candidateTitle)));
      const artistMatches = !wantedArtist
        || candidateArtist === wantedArtist
        || candidateArtist.includes(wantedArtist)
        || wantedArtist.includes(candidateArtist);
      if (!titleMatches || !artistMatches) return [];
      const score = (candidateTitle === wantedTitle ? 0 : 2) + (wantedArtist && candidateArtist === wantedArtist ? 0 : 1);
      return [{ artwork, score }];
    }).sort((left, right) => left.score - right.score);
    const best = candidates[0]?.artwork;
    return best ? best.replace(/100x100bb(?=\.)/i, '600x600bb') : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
};

export const lookupRadioStreamArtwork = (artist: string, title: string): Promise<string | null> => {
  const key = `${normalizeText(artist)}|${normalizeText(title)}`;
  if (artworkCache.has(key)) return Promise.resolve(artworkCache.get(key) ?? null);
  const active = artworkRequests.get(key);
  if (active) return active;
  const request = searchArtwork(artist, title).then(artwork => {
    artworkCache.set(key, artwork);
    if (artworkCache.size > 250) artworkCache.delete(artworkCache.keys().next().value!);
    return artwork;
  }).finally(() => artworkRequests.delete(key));
  artworkRequests.set(key, request);
  return request;
};
