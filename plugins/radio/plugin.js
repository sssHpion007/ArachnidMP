export const parseRadioPlaylist = (content, fileName) => {
  if (typeof content !== 'string') throw new TypeError('Playlist content must be text.');
  if (content.length > 2_000_000) throw new Error('Playlist file is too large (maximum 2 MB).');

  const cleanUrl = value => {
    const candidate = String(value ?? '').trim();
    if (!candidate || candidate.length > 2048 || /[\u0000-\u0020\\]/.test(candidate)) return null;
    try {
      const parsed = new URL(candidate);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
      return parsed.href;
    } catch {
      return null;
    }
  };
  const defaultName = url => {
    try { return new URL(url).hostname; } catch { return url; }
  };
  const normalizeName = (name, url) => {
    const normalized = String(name ?? '').replace(/[\u0000-\u001f]/g, '').trim();
    return (normalized || defaultName(url)).slice(0, 160);
  };

  const parseM3u = text => {
    const result = [];
    let pendingName;
    for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^#EXTINF:/i.test(line)) {
        const comma = line.indexOf(',');
        pendingName = comma >= 0 ? line.slice(comma + 1).trim() : undefined;
        continue;
      }
      if (line.startsWith('#')) continue;
      const url = cleanUrl(line);
      if (url) result.push({ name: normalizeName(pendingName, url), url });
      pendingName = undefined;
    }
    return result;
  };

  const parsePls = text => {
    const entries = new Map();
    for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(';') || line.startsWith('#') || /^\[.*\]$/.test(line)) continue;
      const separator = line.indexOf('=');
      if (separator < 1) continue;
      const key = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim();
      const match = /^(file|title)(\d+)$/i.exec(key);
      if (!match) continue;
      const index = Number(match[2]);
      if (!Number.isSafeInteger(index) || index < 1) continue;
      const item = entries.get(index) ?? {};
      if (match[1].toLowerCase() === 'file') item.url = value;
      else item.name = value;
      entries.set(index, item);
    }
    return [...entries.entries()].sort(([a], [b]) => a - b).flatMap(([, item]) => {
      const url = cleanUrl(item.url);
      return url ? [{ name: normalizeName(item.name, url), url }] : [];
    });
  };

  const extension = String(fileName ?? '').toLowerCase().split('.').pop();
  const trimmed = content.replace(/^\uFEFF/, '').trimStart();
  const isPls = extension === 'pls' || /^\s*\[playlist\]/im.test(trimmed);
  const parsed = (isPls ? parsePls(content) : parseM3u(content)).slice(0, 500);
  const seen = new Set();
  return parsed.filter(station => {
    const key = station.url.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const normalizeRadioStations = value => {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.flatMap(candidate => {
    if (!candidate || typeof candidate !== 'object') return [];
    let url;
    try {
      const parsed = new URL(typeof candidate.url === 'string' ? candidate.url.trim() : '');
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return [];
      url = parsed.href;
    } catch { return []; }
    if (typeof candidate.id !== 'string' || !candidate.id || typeof candidate.name !== 'string') return [];
    const key = url.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    const cleanName = candidate.name.replace(/[\u0000-\u001f]/g, '').trim() || new URL(url).hostname;
    return [{
      id: candidate.id.slice(0, 160),
      name: cleanName.slice(0, 160),
      url,
      sourceFile: typeof candidate.sourceFile === 'string' ? candidate.sourceFile.slice(0, 260) : '',
      sourcePath: typeof candidate.sourcePath === 'string' ? candidate.sourcePath.slice(0, 240) : '',
      addedAt: Number.isFinite(candidate.addedAt) ? Number(candidate.addedAt) : 0,
      folderId: typeof candidate.folderId === 'string' ? candidate.folderId : null,
      groupId: typeof candidate.groupId === 'string' ? candidate.groupId : null,
    }];
  });
};

export const normalizeRadioFolders = value => {
  if (!Array.isArray(value)) return [];
  const ids = new Set();
  return value.flatMap((folder, index) => {
    if (!folder || typeof folder !== 'object' || typeof folder.id !== 'string' || !folder.id || ids.has(folder.id)) return [];
    const name = typeof folder.name === 'string' ? folder.name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 100) : '';
    if (!name) return [];
    ids.add(folder.id);
    return [{
      id: folder.id.slice(0, 160),
      name,
      parentId: typeof folder.parentId === 'string' ? folder.parentId : null,
      groupId: typeof folder.groupId === 'string' ? folder.groupId : null,
      order: Number.isFinite(folder.order) ? Number(folder.order) : index,
      createdAt: Number.isFinite(folder.createdAt) ? Number(folder.createdAt) : 0,
    }];
  });
};

export const normalizeRadioGroups = value => {
  if (!Array.isArray(value)) return [];
  const ids = new Set();
  return value.flatMap((group, index) => {
    if (!group || typeof group !== 'object' || typeof group.id !== 'string' || !group.id || ids.has(group.id)) return [];
    const name = typeof group.name === 'string' ? group.name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 100) : '';
    if (!name) return [];
    ids.add(group.id);
    return [{
      id: group.id.slice(0, 160),
      name,
      color: typeof group.color === 'string' ? group.color : '',
      isCollapsed: group.isCollapsed === true,
      order: Number.isFinite(group.order) ? Number(group.order) : index,
      createdAt: Number.isFinite(group.createdAt) ? Number(group.createdAt) : 0,
    }];
  });
};

const makeElement = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

const makeRadioId = prefix => `${prefix}_${Date.now()}_${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 10)}`;

export const createRadioStations = (parsed, sourceFile, existing, now = Date.now()) => {
  const urls = new Set(existing.map(station => station.url.toLowerCase()));
  const additions = [];
  for (const item of parsed) {
    const key = item.url.toLowerCase();
    if (urls.has(key)) continue;
    urls.add(key);
    const ordinal = additions.length;
    additions.push({
      id: `radio_${now}_${ordinal}_${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 10)}`,
      name: item.name,
      url: item.url,
      sourceFile,
      addedAt: now + ordinal,
      folderId: null,
      groupId: null,
    });
  }
  return [...existing, ...additions];
};

export function activate(api) {
  return {
    views: [{
      id: 'stations',
      label: pluginApi => pluginApi.language === 'ru' ? 'Радио' : 'Radio',
      icon: 'radio',
      mount(container, pluginApi) {
        let stations = normalizeRadioStations(pluginApi.storage.get('stations', []));
        let folders = normalizeRadioFolders(pluginApi.storage.get('folders', []));
        let groups = normalizeRadioGroups(pluginApi.storage.get('groups', []));
        let playback = pluginApi.player.getPlayback();
        let query = '';
        let errorMessage = '';
        let loading = false;
        let selectedFolderId = null;
        let searchInput;
        let list;
        let feedback;
        let importButton;
        let dialogHost;
        let actionMenu = null;
        let actionMenuPointerHandler = null;
        let actionMenuViewportHandler = null;
        let pendingDialogFinish = null;
        let disposed = false;
        let treeReady = false;
        let dataRevision = 0;
        let fileWriteQueue = Promise.resolve();
        let artworkObserver = null;
        let artworkPollTimer = null;
        let artworkPollInFlight = false;
        let artworkPollQueued = false;
        let playbackRenderKey = '';
        const artworkCache = new Map();
        const artworkRequests = new Map();
        const artworkTargets = new WeakMap();
        const visibleArtworkCards = new Map();
        const nowPlayingSignatures = new Map();
        const displayedArtworkUrls = new Map();

        const isRussian = pluginApi.language === 'ru';
        const label = (ru, en) => isRussian ? ru : en;
        const getStationNowPlayingUrl = streamUrl => {
          try {
            const stream = new URL(streamUrl);
            const segments = stream.pathname.split('/').filter(Boolean);
            const listenIndex = segments.findIndex(segment => segment.toLowerCase() === 'listen');
            const station = listenIndex >= 0 ? segments[listenIndex + 1] : '';
            if (!station) return null;
            return `${stream.origin}/api/nowplaying/${encodeURIComponent(decodeURIComponent(station))}`;
          } catch {
            return null;
          }
        };
        const fetchStationArtwork = (streamUrl, force = false) => {
          const endpoint = getStationNowPlayingUrl(streamUrl);
          if (!endpoint) return Promise.resolve(null);
          if (!force && artworkCache.has(streamUrl)) return Promise.resolve(artworkCache.get(streamUrl) ?? null);
          const existing = artworkRequests.get(streamUrl);
          if (existing) return existing;
          const requestArtworkFromApi = () => fetch(endpoint, { cache: 'no-cache', headers: { Accept: 'application/json' } })
            .then(response => {
              if (!response.ok) throw new Error(`Now-playing API returned HTTP ${response.status}`);
              return response.json();
            })
            .then(payload => payload?.now_playing?.song?.art ?? null);
          const artworkRequest = (async () => {
            if (typeof pluginApi.player.getStationArtwork === 'function') {
              try {
                const nativeArtwork = await pluginApi.player.getStationArtwork(streamUrl);
                if (typeof nativeArtwork === 'string' && nativeArtwork.trim()) return nativeArtwork;
              } catch { /* Fall back to the public API where browser CORS permits it. */ }
            }
            return requestArtworkFromApi();
          })();
          const request = Promise.resolve(artworkRequest)
            .then(rawArtwork => {
              if (typeof rawArtwork !== 'string' || !rawArtwork.trim()) return null;
              if (rawArtwork.length <= 12_000_000 && /^data:image\/(?:jpeg|png|webp|gif);base64,[a-z0-9+/]+=*$/i.test(rawArtwork)) {
                artworkCache.set(streamUrl, rawArtwork);
                return rawArtwork;
              }
              try {
                const artwork = new URL(rawArtwork);
                if (artwork.protocol !== 'https:' && artwork.protocol !== 'http:') return null;
                artworkCache.set(streamUrl, artwork.href);
                return artwork.href;
              } catch {
                return null;
              }
            })
            .catch(error => {
              console.warn('[Radio] Station artwork request failed:', error);
              return null;
            })
            .finally(() => artworkRequests.delete(streamUrl));
          artworkRequests.set(streamUrl, request);
          return request;
        };
        const fetchStationNowPlayingBatch = async streamUrls => {
          const urls = [...new Set(streamUrls)];
          if (!urls.length) return [];
          if (typeof pluginApi.player.getStationsNowPlaying === 'function') {
            try { return await pluginApi.player.getStationsNowPlaying(urls); }
            catch (error) { console.warn('[Radio] Station now-playing poll failed:', error); return []; }
          }
          const groups = new Map();
          urls.forEach(streamUrl => {
            const stationEndpoint = getStationNowPlayingUrl(streamUrl);
            if (!stationEndpoint) return;
            const endpointUrl = new URL(stationEndpoint);
            const shortcode = endpointUrl.pathname.split('/').pop();
            if (!shortcode) return;
            const origin = endpointUrl.origin;
            const group = groups.get(origin) || { shortcodes: new Map() };
            const matchingStreams = group.shortcodes.get(shortcode) || [];
            matchingStreams.push(streamUrl);
            group.shortcodes.set(shortcode, matchingStreams);
            groups.set(origin, group);
          });
          const results = await Promise.all([...groups].map(async ([origin, group]) => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 6500);
            try {
              const response = await fetch(`${origin}/api/nowplaying`, {
                signal: controller.signal,
                cache: 'no-cache',
                headers: { Accept: 'application/json' },
              });
              if (!response.ok) throw new Error(`Now-playing API returned HTTP ${response.status}`);
              const rows = await response.json();
              if (!Array.isArray(rows)) return [];
              const byShortcode = new Map(rows.map(row => [String(row?.station?.shortcode ?? ''), row]));
              const updates = [];
              for (const [shortcode, matchingStreams] of group.shortcodes) {
                const row = byShortcode.get(shortcode);
                const nowPlaying = row?.now_playing;
                const song = nowPlaying?.song;
                if (!song) continue;
                let artworkUrl;
                if (typeof song.art === 'string' && song.art.trim()) {
                  try {
                    const candidate = new URL(song.art, origin);
                    if (candidate.protocol === 'https:' || candidate.protocol === 'http:') artworkUrl = candidate.href;
                  } catch { /* Ignore invalid artwork URLs. */ }
                }
                matchingStreams.forEach(streamUrl => updates.push({
                  streamUrl,
                  stationShortcode: shortcode,
                  songId: String(song.id ?? ''),
                  playedAt: Number.isFinite(Number(nowPlaying.played_at)) ? Number(nowPlaying.played_at) : undefined,
                  artworkUrl,
                }));
              }
              return updates;
            } catch (error) {
              console.warn('[Radio] Station now-playing poll failed:', error);
              return [];
            } finally {
              clearTimeout(timeout);
            }
          }));
          return results.flat();
        };
        const applyStationArtwork = (card, target, artworkSource, apiArtworkUrl) => {
          if (!artworkSource) return;
          if (target.currentCoverSource === artworkSource) {
            if (apiArtworkUrl) displayedArtworkUrls.set(target.station.url, apiArtworkUrl);
            return;
          }
          const artworkVersion = (target.artworkVersion || 0) + 1;
          target.artworkVersion = artworkVersion;
          const cover = makeElement('img', 'absolute inset-0 z-[11] h-full w-full object-cover opacity-0');
          cover.dataset.stationArtwork = 'true';
          cover.alt = target.station.name;
          cover.decoding = 'async';
          cover.style.transition = 'opacity 700ms ease';
          cover.style.opacity = '0';
          const previousCover = target.currentCover;
          cover.addEventListener('load', () => {
            if (!card.isConnected || target.artworkVersion !== artworkVersion) { cover.remove(); return; }
            cover.style.opacity = '1';
            target.mark.remove();
            target.currentCover = cover;
            target.currentCoverSource = artworkSource;
            if (apiArtworkUrl) displayedArtworkUrls.set(target.station.url, apiArtworkUrl);
            if (previousCover && previousCover !== cover) {
              previousCover.style.opacity = '0';
              window.setTimeout(() => previousCover.remove(), 750);
            }
          }, { once: true });
          cover.addEventListener('error', () => {
            if (target.artworkVersion !== artworkVersion) { cover.remove(); return; }
            console.warn('[Radio] Station artwork image could not be displayed:', artworkSource);
            cover.remove();
            artworkCache.delete(target.station.url);
            displayedArtworkUrls.delete(target.station.url);
            nowPlayingSignatures.delete(target.station.url);
          }, { once: true });
          target.art.insertBefore(cover, target.art.firstChild);
          cover.src = artworkSource;
          if (cover.complete && cover.naturalWidth > 0) {
            cover.style.opacity = '1';
            target.mark.remove();
            target.currentCover = cover;
            target.currentCoverSource = artworkSource;
            if (apiArtworkUrl) displayedArtworkUrls.set(target.station.url, apiArtworkUrl);
            if (previousCover && previousCover !== cover) {
              previousCover.style.opacity = '0';
              window.setTimeout(() => previousCover.remove(), 750);
            }
          }
        };
        const fadeStationArtworkToFallback = (card, target) => {
          const previousCover = target.currentCover;
          if (!previousCover) return;
          target.currentCover = null;
          target.currentCoverSource = '';
          target.mark.style.opacity = '0';
          target.mark.style.transition = 'opacity 700ms ease';
          target.art.append(target.mark);
          requestAnimationFrame(() => { target.mark.style.opacity = '1'; });
          previousCover.style.opacity = '0';
          window.setTimeout(() => previousCover.remove(), 750);
        };
        const refreshVisibleStationArt = async () => {
          if (disposed || visibleArtworkCards.size === 0) return;
          if (artworkPollInFlight) {
            artworkPollQueued = true;
            return;
          }
          artworkPollInFlight = true;
          try {
            const targetByStream = new Map();
            for (const [card, target] of visibleArtworkCards) {
              if (!card.isConnected) {
                visibleArtworkCards.delete(card);
                continue;
              }
              const streamUrl = target.station.url;
              const cards = targetByStream.get(streamUrl) || [];
              cards.push({ card, target });
              targetByStream.set(streamUrl, cards);
            }
            const updates = await fetchStationNowPlayingBatch([...targetByStream.keys()]);
            const updateByStream = new Map(updates.map(update => [update.streamUrl, update]));
            const changedStreams = [];
            for (const [streamUrl, cards] of targetByStream) {
              const update = updateByStream.get(streamUrl);
              if (!update) continue;
              const signature = `${update.playedAt ?? ''}|${update.songId}|${update.artworkUrl ?? ''}`;
              if (nowPlayingSignatures.get(streamUrl) === signature) continue;
              nowPlayingSignatures.set(streamUrl, signature);
              if (!update.artworkUrl) {
                displayedArtworkUrls.delete(streamUrl);
                artworkCache.delete(streamUrl);
                cards.forEach(({ card, target }) => fadeStationArtworkToFallback(card, target));
                continue;
              }
              if (displayedArtworkUrls.get(streamUrl) === update.artworkUrl && artworkCache.has(streamUrl)) continue;
              changedStreams.push({ streamUrl, artworkUrl: update.artworkUrl, cards });
            }
            await Promise.all(changedStreams.map(async ({ streamUrl, artworkUrl, cards }) => {
              const source = await fetchStationArtwork(streamUrl, true);
              if (!source) {
                nowPlayingSignatures.delete(streamUrl);
                return;
              }
              cards.forEach(({ card, target }) => applyStationArtwork(card, target, source, artworkUrl));
            }));
          } finally {
            artworkPollInFlight = false;
            if (artworkPollQueued && visibleArtworkCards.size > 0 && !disposed) {
              artworkPollQueued = false;
              window.setTimeout(() => { void refreshVisibleStationArt(); }, 250);
            }
          }
        };
        const updateArtworkPolling = () => {
          if (visibleArtworkCards.size > 0) {
            if (artworkPollTimer === null) artworkPollTimer = window.setInterval(() => { void refreshVisibleStationArt(); }, 15_000);
            void refreshVisibleStationArt();
          } else if (artworkPollTimer !== null) {
            window.clearInterval(artworkPollTimer);
            artworkPollTimer = null;
          }
        };
        const observeStationCard = card => {
          requestAnimationFrame(() => {
            if (!disposed && card.isConnected) artworkObserver.observe(card);
          });
        };
        const root = makeElement('section', 'flex-1 flex flex-col h-full min-h-0 bg-md3-surface p-6 overflow-y-auto custom-scrollbar select-none');
        if (typeof IntersectionObserver !== 'undefined') {
          artworkObserver = new IntersectionObserver(entries => {
            entries.forEach(entry => {
              const card = entry.target;
              const target = artworkTargets.get(card);
              if (!target) return;
              if (entry.isIntersecting) {
                visibleArtworkCards.set(card, target);
                const cached = artworkCache.get(target.station.url);
                if (cached) applyStationArtwork(card, target, cached, displayedArtworkUrls.get(target.station.url));
                else fetchStationArtwork(target.station.url).then(source => {
                  if (source && visibleArtworkCards.has(card)) applyStationArtwork(card, target, source, displayedArtworkUrls.get(target.station.url));
                });
                updateArtworkPolling();
              } else {
                visibleArtworkCards.delete(card);
                updateArtworkPolling();
              }
            });
          }, { root, rootMargin: '120px' });
        }
        const header = makeElement('div', 'flex flex-wrap items-center justify-between mb-6 pb-4 border-b border-md3-outline-variant/15 gap-4');
        const titleWrap = makeElement('div', 'min-w-0 flex-1');
        const title = makeElement('h2', 'text-xl font-bold text-md3-on-surface', label('Радио', 'Radio'));
        titleWrap.append(title);
        searchInput = makeElement('input', 'h-9 w-56 rounded-full border border-md3-outline-variant/25 bg-md3-surface-container px-3 text-xs text-md3-on-surface placeholder:text-md3-on-surface-variant/70 outline-none focus:border-md3-primary');
        searchInput.type = 'search';
        searchInput.placeholder = label('Поиск станций…', 'Search stations…');
        searchInput.setAttribute('aria-label', searchInput.placeholder);
        searchInput.addEventListener('input', () => { query = searchInput.value.trim().toLocaleLowerCase(); render(); });
        const toolbar = makeElement('div', 'flex items-center gap-2 sm:gap-3 shrink-0 ml-auto');
        const importGroup = makeElement('div', 'flex items-center gap-1 p-1 rounded-full bg-md3-surface-container/70 border border-md3-outline-variant/20 shadow-xs');
        importButton = makeElement('button', 'flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-full text-md3-on-surface-variant hover:text-md3-on-surface hover:bg-md3-surface-container-high text-xs font-semibold transition-all cursor-pointer', label('Импорт', 'Import'));
        importButton.type = 'button';
        importButton.addEventListener('click', () => {
          const folder = getFolder(selectedFolderId);
          void importFiles(folder?.id ?? null, folder ? getFolderGroupId(folder) : null);
        });
        importGroup.append(importButton);
        const divider = makeElement('div', 'h-5 w-px bg-md3-outline-variant/30 hidden sm:block');
        const createButton = makeElement('button', 'flex h-9 items-center justify-center gap-2 rounded-full bg-md3-primary px-4 text-xs font-semibold text-md3-on-primary shadow-md transition-all hover:opacity-90 cursor-pointer', `＋ ${label('Создать', 'Create')}`);
        createButton.type = 'button';
        createButton.setAttribute('aria-haspopup', 'menu');
        createButton.addEventListener('click', () => openCreationMenu(createButton));
        toolbar.append(importGroup, divider, createButton);
        header.append(titleWrap, searchInput, toolbar);
        feedback = makeElement('div', 'mt-3 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400');
        feedback.setAttribute('role', 'alert');
        feedback.hidden = true;
        const crumbs = makeElement('nav', 'flex items-center gap-2 mb-5 text-xs text-md3-on-surface-variant');
        crumbs.setAttribute('aria-label', label('Путь по папкам', 'Folder path'));
        list = makeElement('div', 'flex flex-col gap-6 mb-8');
        dialogHost = makeElement('div');
        root.append(header, feedback, crumbs, list, dialogHost);
        container.replaceChildren(root);
        const getFolder = id => folders.find(folder => folder.id === id) ?? null;
        const getGroup = id => groups.find(group => group.id === id) ?? null;
        const getFolderPath = folder => {
          const path = [];
          const seen = new Set();
          let current = folder;
          while (current && !seen.has(current.id)) {
            seen.add(current.id);
            path.unshift(current);
            current = current.parentId ? getFolder(current.parentId) : null;
          }
          return path;
        };
        const getFolderGroupId = folder => getFolderPath(folder).find(item => item.groupId)?.groupId ?? folder.groupId ?? null;
        const getDescendantFolderIds = folderId => {
          const result = new Set([folderId]);
          let changed = true;
          while (changed) {
            changed = false;
            for (const folder of folders) {
              if (folder.parentId && result.has(folder.parentId) && !result.has(folder.id)) {
                result.add(folder.id);
                changed = true;
              }
            }
          }
          return result;
        };
        const getFolderLabel = folder => getFolderPath(folder).map(item => item.name).join(' / ');
        const persist = () => {
          try {
            pluginApi.storage.set('stations', stations);
            pluginApi.storage.set('folders', folders);
            pluginApi.storage.set('groups', groups);
          } catch (error) {
            if (!treeReady) errorMessage = error instanceof Error ? error.message : String(error);
          }
          if (!treeReady) return;
          const snapshot = JSON.stringify({ version: 1, stations, folders, groups }, null, 2);
          fileWriteQueue = fileWriteQueue.catch(() => {}).then(() => pluginApi.files.writeDataFile('stations/tree.json', snapshot)).catch(error => {
            if (disposed) return;
            errorMessage = error instanceof Error ? error.message : String(error);
            render();
          });
        };
        const setData = (nextStations = stations, nextFolders = folders, nextGroups = groups) => {
          stations = nextStations;
          folders = nextFolders;
          groups = nextGroups;
          dataRevision += 1;
          persist();
          render();
        };
        const loadTreeFile = async () => {
          const revisionAtStart = dataRevision;
          try {
            const content = await pluginApi.files.readDataFile('stations/tree.json');
            if (disposed) return;
            if (revisionAtStart === dataRevision && content) {
              const saved = JSON.parse(content);
              if (!saved || typeof saved !== 'object' || !Array.isArray(saved.stations) || !Array.isArray(saved.folders) || !Array.isArray(saved.groups)) {
                throw new Error(label('Файл дерева радиостанций повреждён.', 'The radio station tree file is invalid.'));
              }
              stations = normalizeRadioStations(saved.stations);
              folders = normalizeRadioFolders(saved.folders);
              groups = normalizeRadioGroups(saved.groups);
            }
          } catch (error) {
            if (!disposed) errorMessage = error instanceof Error ? error.message : String(error);
          }
          if (disposed) return;
          treeReady = true;
          persist();
          render();
        };
        const showError = message => { errorMessage = message; render(); };
        const closeMenus = () => closeActionMenu();
        const createNameDialog = (heading, initial = '') => new Promise(resolve => {
          const backdrop = makeElement('div', 'fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4');
          const form = makeElement('form', 'w-full max-w-md rounded-2xl border border-md3-outline-variant/20 bg-md3-surface-container p-5 shadow-2xl');
          const titleNode = makeElement('h3', 'text-sm font-bold text-md3-on-surface', heading);
          const input = makeElement('input', 'mt-4 w-full rounded-xl border border-md3-outline-variant/25 bg-md3-surface px-3 py-2.5 text-sm text-md3-on-surface outline-none focus:border-md3-primary');
          input.type = 'text';
          input.maxLength = 100;
          input.value = initial;
          input.setAttribute('aria-label', heading);
          const actions = makeElement('div', 'mt-5 flex justify-end gap-2');
          const cancel = makeElement('button', 'rounded-full px-4 py-2 text-xs font-semibold text-md3-on-surface-variant hover:bg-md3-surface-container-high', label('Отмена', 'Cancel'));
          cancel.type = 'button';
          const save = makeElement('button', 'rounded-full bg-md3-primary px-4 py-2 text-xs font-semibold text-md3-on-primary hover:opacity-90', label('Сохранить', 'Save'));
          save.type = 'submit';
          actions.append(cancel, save);
          form.append(titleNode, input, actions);
          backdrop.append(form);
          dialogHost.replaceChildren(backdrop);
          let settled = false;
          const finish = value => {
            if (settled) return;
            settled = true;
            backdrop.remove();
            if (pendingDialogFinish === finish) pendingDialogFinish = null;
            resolve(value);
          };
          pendingDialogFinish = () => finish(null);
          cancel.addEventListener('click', () => finish(null));
          backdrop.addEventListener('pointerdown', event => { if (event.target === backdrop) finish(null); });
          form.addEventListener('submit', event => {
            event.preventDefault();
            const value = input.value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 100);
            if (value) finish(value);
            else input.focus();
          });
          const onKeyDown = event => {
            if (event.key === 'Escape') finish(null);
          };
          backdrop.addEventListener('keydown', onKeyDown);
          queueMicrotask(() => input.focus());
        });
        const createGroup = async () => {
          const name = await createNameDialog(label('Новая группа', 'New group'));
          if (!name || disposed) return;
          if (groups.some(group => group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
            showError(label('Группа с таким названием уже есть.', 'A group with that name already exists.'));
            return;
          }
          const group = { id: makeRadioId('radio_group'), name, color: '', isCollapsed: false, order: groups.length, createdAt: Date.now() };
          setData(stations, folders, [...groups, group]);
        };
        const createFolder = async (parent = null, groupId = null) => {
          const name = await createNameDialog(label('Новая папка', 'New folder'));
          if (!name || disposed) return;
          const parentFolder = parent ? getFolder(parent) : null;
          const inheritedGroupId = parentFolder ? getFolderGroupId(parentFolder) : groupId;
          if (folders.some(folder => folder.parentId === (parentFolder?.id ?? null)
            && folder.groupId === inheritedGroupId
            && folder.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
            showError(label('В этом разделе уже есть папка с таким названием.', 'A folder with that name already exists here.'));
            return;
          }
          const folder = { id: makeRadioId('radio_folder'), name, parentId: parentFolder?.id ?? null, groupId: inheritedGroupId, order: folders.length, createdAt: Date.now() };
          setData(stations, [...folders, folder], groups);
        };
        const renameFolder = async folder => {
          const name = await createNameDialog(label('Переименовать папку', 'Rename folder'), folder.name);
          if (!name || disposed) return;
          setData(stations, folders.map(item => item.id === folder.id ? { ...item, name } : item), groups);
        };
        const renameStation = async station => {
          const name = await createNameDialog(label('Переименовать станцию', 'Rename station'), station.name);
          if (!name || disposed) return;
          setData(stations.map(item => item.id === station.id ? { ...item, name } : item));
        };
        const renameGroup = async group => {
          const name = await createNameDialog(label('Переименовать группу', 'Rename group'), group.name);
          if (!name || disposed) return;
          setData(stations, folders, groups.map(item => item.id === group.id ? { ...item, name } : item));
        };
        const deleteFolder = folder => {
          const removedIds = getDescendantFolderIds(folder.id);
          const groupId = getFolderGroupId(folder);
          const nextFolders = folders.filter(item => !removedIds.has(item.id));
          const nextStations = stations.map(station => removedIds.has(station.folderId)
            ? { ...station, folderId: null, groupId }
            : station);
          if (removedIds.has(selectedFolderId)) selectedFolderId = null;
          setData(nextStations, nextFolders, groups);
        };
        const deleteGroup = group => {
          setData(
            stations.map(station => station.groupId === group.id ? { ...station, groupId: null } : station),
            folders.map(folder => folder.groupId === group.id ? { ...folder, groupId: null } : folder),
            groups.filter(item => item.id !== group.id),
          );
        };
        const setStationLocation = (stationId, destination) => {
          const station = stations.find(item => item.id === stationId);
          if (!station) return;
          if (!destination) {
            setData(stations.map(item => item.id === stationId ? { ...item, folderId: null, groupId: null } : item));
            return;
          }
          const [type, id] = destination.split(':', 2);
          if (type === 'group' && getGroup(id)) {
            setData(stations.map(item => item.id === stationId ? { ...item, folderId: null, groupId: id } : item));
          } else if (type === 'folder' && getFolder(id)) {
            const folder = getFolder(id);
            setData(stations.map(item => item.id === stationId ? { ...item, folderId: id, groupId: getFolderGroupId(folder) } : item));
          }
        };
        const moveFolder = (folder, destination) => {
          const folderIds = getDescendantFolderIds(folder.id);
          let parentId = null;
          let groupId = null;
          if (destination.startsWith('group:')) {
            groupId = destination.slice('group:'.length) || null;
          } else if (destination.startsWith('folder:')) {
            parentId = destination.slice('folder:'.length) || null;
            const parent = parentId ? getFolder(parentId) : null;
            if (!parent || folderIds.has(parent.id)) return;
            groupId = getFolderGroupId(parent);
          }
          setData(
            stations.map(station => folderIds.has(station.folderId) ? { ...station, groupId } : station),
            folders.map(item => folderIds.has(item.id)
              ? { ...item, parentId: item.id === folder.id ? parentId : item.parentId, groupId }
              : item),
            groups,
          );
        };
        const playStation = async station => {
          errorMessage = '';
          try {
            const current = playback.pluginId === pluginApi.pluginId && playback.itemId === station.id;
            if (current) {
              if (playback.isPlaying) await pluginApi.player.pause();
              else await pluginApi.player.resume();
            } else {
              await pluginApi.player.playStream({
                url: station.url,
                title: station.name.trim() || new URL(station.url).hostname,
                artist: label('Интернет-радио', 'Internet radio'),
                album: label('Радиостанции', 'Radio stations'),
                itemId: station.id,
              });
            }
          } catch (error) {
            showError(error instanceof Error ? error.message : String(error));
          }
        };
        const removeStation = stationId => {
          if (playback.pluginId === pluginApi.pluginId && playback.itemId === stationId) pluginApi.player.stop();
          setData(stations.filter(station => station.id !== stationId));
        };
        async function importFiles(targetFolderId = null, targetGroupId = null) {
          errorMessage = '';
          loading = true;
          render();
          try {
            const files = await pluginApi.files.openTextFiles({ extensions: ['m3u', 'm3u8', 'pls'], multiple: true, maxFiles: 10, maxBytesPerFile: 2_000_000 });
            if (!files.length) return;
            if (files.length > 10) throw new Error(label('За один раз можно импортировать не более 10 файлов.', 'You can import up to 10 files at a time.'));
            let next = stations;
            const sourceFiles = [];
            for (const file of files) {
              const sourceName = String(file.name || 'radio-playlist.m3u').split(/[\\/]/).pop() || 'radio-playlist.m3u';
              const beforeCount = next.length;
              const candidate = createRadioStations(parseRadioPlaylist(file.text, sourceName), sourceName, next);
              const newStations = candidate.slice(beforeCount);
              if (!newStations.length) continue;
              const safeName = sourceName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60) || 'radio-playlist.m3u';
              const sourcePath = `stations/imports/${makeRadioId('source')}-${safeName}`;
              sourceFiles.push({ path: sourcePath, content: file.text });
              next = [...candidate.slice(0, beforeCount), ...newStations.map(station => ({
                ...station,
                folderId: targetFolderId,
                groupId: targetGroupId,
                sourcePath,
              }))];
            }
            if (next.length === stations.length) throw new Error(label('В файлах не найдены новые прямые HTTP/HTTPS-ссылки на потоки.', 'No new direct HTTP/HTTPS stream links were found.'));
            for (const source of sourceFiles) await pluginApi.files.writeDataFile(source.path, source.content);
            setData(next);
          } catch (error) {
            errorMessage = error instanceof Error ? error.message : String(error);
          } finally {
            loading = false;
            render();
          }
        }
        const appendIcon = (parent, name, className = 'h-4 w-4') => {
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          svg.setAttribute('viewBox', '0 0 24 24');
          svg.setAttribute('fill', 'none');
          svg.setAttribute('stroke', 'currentColor');
          svg.setAttribute('stroke-width', '1.8');
          svg.setAttribute('stroke-linecap', 'round');
          svg.setAttribute('stroke-linejoin', 'round');
          svg.setAttribute('aria-hidden', 'true');
          svg.setAttribute('class', className);
          const paths = {
            radio: [['circle', 'cx', '12', 'cy', '12', 'r', '2'], ['path', 'd', 'M5.6 5.6a9 9 0 0 0 0 12.8'], ['path', 'd', 'M18.4 5.6a9 9 0 0 1 0 12.8'], ['path', 'd', 'M2.8 2.8a13 13 0 0 0 0 18.4'], ['path', 'd', 'M21.2 2.8a13 13 0 0 1 0 18.4']],
            folder: [['path', 'd', 'M3 6.5A1.5 1.5 0 0 1 4.5 5H10l2 2h7.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z']],
            layers: [['path', 'd', 'm12 3 9 5-9 5-9-5z'], ['path', 'd', 'm3 12 9 5 9-5'], ['path', 'd', 'm3 16 9 5 9-5']],
            play: [['path', 'd', 'm8 5 11 7-11 7z']],
            pause: [['path', 'd', 'M8 5v14'], ['path', 'd', 'M16 5v14']],
            plus: [['path', 'd', 'M12 5v14'], ['path', 'd', 'M5 12h14']],
            pencil: [['path', 'd', 'm16 4 4 4L8 20l-5 1 1-5z'], ['path', 'd', 'm14 6 4 4']],
            trash: [['path', 'd', 'M3 6h18'], ['path', 'd', 'M8 6V4h8v2'], ['path', 'd', 'm19 6-1 14H6L5 6'], ['path', 'd', 'M10 11v5'], ['path', 'd', 'M14 11v5']],
            chevron: [['path', 'd', 'm7 10 5 5 5-5']],
            arrowUp: [['path', 'd', 'm6 12 6-6 6 6'], ['path', 'd', 'M12 6v13']],
            arrowDown: [['path', 'd', 'm6 12 6 6 6-6'], ['path', 'd', 'M12 18V5']],
            import: [['path', 'd', 'M12 3v12'], ['path', 'd', 'm7 10 5 5 5-5'], ['path', 'd', 'M5 21h14']],
            more: [['circle', 'cx', '5', 'cy', '12', 'r', '1'], ['circle', 'cx', '12', 'cy', '12', 'r', '1'], ['circle', 'cx', '19', 'cy', '12', 'r', '1']],
          }[name] ?? [];
          for (const [tag, ...pairs] of paths) {
            const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
            for (let index = 0; index < pairs.length; index += 2) node.setAttribute(pairs[index], pairs[index + 1]);
            svg.append(node);
          }
          parent.append(svg);
          return svg;
        };
        const closeActionMenu = () => {
          if (actionMenuPointerHandler) document.removeEventListener('pointerdown', actionMenuPointerHandler, true);
          if (actionMenuViewportHandler) {
            window.removeEventListener('resize', actionMenuViewportHandler);
            window.removeEventListener('scroll', actionMenuViewportHandler, true);
          }
          actionMenuPointerHandler = null;
          actionMenuViewportHandler = null;
          actionMenu?.remove();
          actionMenu = null;
        };
        const openActionMenu = (anchor, options, pointer = null) => {
          closeActionMenu();
          const menu = makeElement('div', 'fixed z-[100] min-w-[13rem] max-w-[calc(100vw-24px)] max-h-[calc(100vh-24px)] overflow-y-auto rounded-2xl border border-md3-outline-variant/25 bg-md3-surface-container/95 p-1.5 shadow-2xl backdrop-blur-xl');
          menu.setAttribute('role', 'menu');
          menu.style.width = 'min(16rem, calc(100vw - 24px))';
          menu.style.visibility = 'hidden';
          document.body.append(menu);
          actionMenu = menu;
          for (const option of options) {
            if (option.kind === 'separator') {
              menu.append(makeElement('div', 'my-1.5 h-px bg-md3-outline-variant/20'));
              continue;
            }
            if (option.kind === 'heading') {
              menu.append(makeElement('div', 'px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-wider text-md3-on-surface-variant/70', option.label));
              continue;
            }
            const button = makeElement('button', `flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition-colors ${option.danger ? 'text-red-400 hover:bg-red-500/10' : 'text-md3-on-surface hover:bg-md3-surface-container-high'}`);
            button.type = 'button';
            button.setAttribute('role', 'menuitem');
            button.title = option.title ?? option.label;
            const iconBox = makeElement('span', `flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${option.danger ? 'bg-red-500/10 text-red-400' : 'bg-md3-surface-container-high text-md3-primary'}`);
            if (option.icon === 'folder') appendIcon(iconBox, 'folder', 'h-4 w-4');
            else if (option.icon === 'group') appendIcon(iconBox, 'layers', 'h-4 w-4');
            else if (option.icon === 'import') appendIcon(iconBox, 'import', 'h-4 w-4');
            else if (option.icon === 'rename') appendIcon(iconBox, 'pencil', 'h-4 w-4');
            else if (option.icon === 'delete') appendIcon(iconBox, 'trash', 'h-4 w-4');
            else if (option.icon === 'play') appendIcon(iconBox, 'play', 'h-4 w-4');
            else if (option.icon === 'radio') appendIcon(iconBox, 'radio', 'h-4 w-4');
            else iconBox.textContent = option.icon ?? '•';
            const text = makeElement('span', 'min-w-0 flex-1 truncate', option.label);
            button.append(iconBox, text);
            button.addEventListener('click', () => {
              closeActionMenu();
              option.onSelect?.();
            });
            menu.append(button);
          }
          const anchorRect = pointer
            ? { left: pointer.x, right: pointer.x, top: pointer.y, bottom: pointer.y }
            : anchor.getBoundingClientRect();
          const menuRect = menu.getBoundingClientRect();
          const left = Math.min(Math.max(12, anchorRect.right - menuRect.width), window.innerWidth - menuRect.width - 12);
          const topBelow = anchorRect.bottom + 8;
          const top = topBelow + menuRect.height <= window.innerHeight - 12
            ? topBelow
            : Math.max(12, anchorRect.top - menuRect.height - 8);
          menu.style.left = `${left}px`;
          menu.style.top = `${top}px`;
          menu.style.visibility = 'visible';
          actionMenuPointerHandler = event => {
            if (!menu.contains(event.target) && !(anchor?.contains?.(event.target))) closeActionMenu();
          };
          actionMenuViewportHandler = () => closeActionMenu();
          document.addEventListener('pointerdown', actionMenuPointerHandler, true);
          window.addEventListener('resize', actionMenuViewportHandler);
          window.addEventListener('scroll', actionMenuViewportHandler, true);
        };
        const openCreationMenu = anchor => {
          const folder = getFolder(selectedFolderId);
          const options = folder
            ? [
              { label: label('Подпапку', 'Subfolder'), icon: 'folder', onSelect: () => { void createFolder(folder.id, getFolderGroupId(folder)); } },
              { label: label('Импортировать сюда', 'Import into this folder'), icon: 'import', onSelect: () => { void importFiles(folder.id, getFolderGroupId(folder)); } },
            ]
            : [
              { label: label('Папку', 'Folder'), icon: 'folder', onSelect: () => { void createFolder(null, null); } },
              { label: label('Группу', 'Group'), icon: 'group', onSelect: () => { void createGroup(); } },
            ];
          openActionMenu(anchor, options);
        };
        const createEmpty = (message, withCreate = false) => {
          const empty = makeElement('div', 'flex flex-col items-center justify-center rounded-3xl border-2 border-dashed border-md3-outline-variant/20 px-8 py-12 text-center');
          appendIcon(empty, 'radio', 'mb-3 h-12 w-12 text-md3-on-surface-variant/30');
          empty.append(makeElement('p', 'mb-1 text-sm font-semibold text-md3-on-surface', message));
          if (withCreate) {
            const create = makeElement('button', 'mt-4 flex h-9 items-center justify-center gap-2 rounded-full bg-md3-primary px-4 text-xs font-semibold text-md3-on-primary shadow-md transition-all hover:opacity-90 cursor-pointer', `＋ ${label('Создать', 'Create')}`);
            create.type = 'button';
            create.addEventListener('click', () => openCreationMenu(create));
            empty.append(create);
          }
          return empty;
        };
        const openStationMenu = (station, anchor, pointer = null) => {
          const options = [
            { label: label('Переименовать станцию', 'Rename station'), icon: 'rename', onSelect: () => { void renameStation(station); } },
            { kind: 'separator' },
            { kind: 'heading', label: label('Переместить в', 'Move to') },
            { label: label('Общие станции', 'Ungrouped stations'), icon: 'radio', onSelect: () => setStationLocation(station.id, '') },
            ...groups.map(group => ({ label: `${label('Группа', 'Group')}: ${group.name}`, icon: 'group', onSelect: () => setStationLocation(station.id, `group:${group.id}`) })),
            ...folders.map(folder => ({ label: `${label('Папка', 'Folder')}: ${getFolderLabel(folder)}`, icon: 'folder', title: getFolderLabel(folder), onSelect: () => setStationLocation(station.id, `folder:${folder.id}`) })),
            { kind: 'separator' },
            { label: label('Удалить станцию', 'Remove station'), icon: 'delete', danger: true, onSelect: () => removeStation(station.id) },
          ];
          openActionMenu(anchor, options, pointer);
        };
        const openFolderMenu = (folder, anchor, pointer = null) => {
          const descendantIds = getDescendantFolderIds(folder.id);
          const options = [
            { label: label('Переименовать папку', 'Rename folder'), icon: 'rename', onSelect: () => { void renameFolder(folder); } },
            { kind: 'separator' },
            { kind: 'heading', label: label('Переместить папку в', 'Move folder to') },
            { label: label('Корень без группы', 'Ungrouped root'), icon: 'folder', onSelect: () => moveFolder(folder, '') },
            ...groups.map(group => ({ label: `${label('Группа', 'Group')}: ${group.name}`, icon: 'group', onSelect: () => moveFolder(folder, `group:${group.id}`) })),
            ...folders.filter(target => !descendantIds.has(target.id)).map(target => ({
              label: `${label('Папка', 'Folder')}: ${getFolderLabel(target)}`,
              icon: 'folder',
              title: getFolderLabel(target),
              onSelect: () => moveFolder(folder, `folder:${target.id}`),
            })),
            { kind: 'separator' },
            { label: label('Удалить папку', 'Delete folder'), icon: 'delete', danger: true, onSelect: () => deleteFolder(folder) },
          ];
          openActionMenu(anchor, options, pointer);
        };
        const createStationCard = station => {
          const active = playback.pluginId === pluginApi.pluginId && playback.itemId === station.id;
          const card = makeElement('article', 'group relative flex flex-col p-3 rounded-3xl transition-colors duration-150 cursor-pointer select-none border touch-none bg-md3-surface-container-low hover:bg-md3-surface-container border-md3-outline-variant/15 hover:border-md3-primary/40 shadow-sm hover:shadow-md');
          const art = makeElement('div', 'relative aspect-square w-full rounded-2xl overflow-hidden bg-md3-surface-container-highest mb-3 shadow-inner pointer-events-none transition-all duration-300 border border-md3-outline-variant/20');
          art.style.background = 'radial-gradient(circle at 50% 45%, rgb(var(--md-sys-color-primary-rgb) / .24), transparent 42%), linear-gradient(145deg, rgb(var(--md-sys-color-primary-rgb) / .13), rgb(var(--md-sys-color-surface-container-highest-rgb) / .95))';
          const mark = makeElement('div', 'pointer-events-none absolute inset-0 z-10 flex items-center justify-center transition-transform duration-300 group-hover:scale-105');
          appendIcon(mark, 'radio', 'h-16 w-16 text-md3-primary drop-shadow-md transition-all duration-300');
          art.append(mark);
          if (active) art.append(makeElement('span', 'absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-semibold text-white/90 backdrop-blur-xs z-20', label('В эфире', 'On air')));
          const actions = makeElement('div', 'pointer-events-auto absolute right-2 top-2 z-20 flex gap-1');
          const menuButton = makeElement('button', 'flex h-9 w-9 items-center justify-center rounded-full bg-black/40 text-white shadow-lg backdrop-blur-sm opacity-100 sm:opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity');
          menuButton.type = 'button';
          menuButton.title = label('Действия со станцией', 'Station actions');
          menuButton.setAttribute('aria-label', `${menuButton.title}: ${station.name}`);
          appendIcon(menuButton, 'more', 'h-4 w-4');
          menuButton.addEventListener('click', event => {
            event.stopPropagation();
            openStationMenu(station, menuButton);
          });
          actions.append(menuButton);
          const play = makeElement('button', 'pointer-events-auto absolute bottom-2.5 right-2.5 w-11 h-11 rounded-full text-md3-on-primary flex items-center justify-center shadow-xl opacity-0 group-hover:opacity-100 hover:scale-110 active:scale-95 transition-all duration-200 z-20 cursor-pointer');
          play.style.backgroundColor = 'rgb(var(--md-sys-color-primary-rgb))';
          play.type = 'button';
          play.title = active && playback.isPlaying ? label('Пауза', 'Pause') : label('Воспроизвести станцию', 'Play station');
          play.setAttribute('aria-label', `${play.title}: ${station.name}`);
          appendIcon(play, active && playback.isPlaying ? 'pause' : 'play', 'ml-0.5 h-5 w-5 fill-current');
          play.addEventListener('click', event => { event.stopPropagation(); void playStation(station); });
          art.append(actions, play);
          const meta = makeElement('div', 'min-w-0 pointer-events-none');
          meta.append(makeElement('h3', 'font-bold text-sm text-md3-on-surface truncate transition-colors group-hover:text-md3-primary', station.name));
          meta.append(makeElement('p', 'text-xs text-md3-on-surface-variant/80 truncate mt-0.5 font-medium', station.url));
          card.append(art, meta);
          card.addEventListener('click', () => { void playStation(station); });
          card.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            openStationMenu(station, card, { x: event.clientX, y: event.clientY });
          });
          const artworkTarget = { station, art, mark, currentCover: null, currentCoverSource: '' };
          artworkTargets.set(card, artworkTarget);
          if (artworkCache.has(station.url)) applyStationArtwork(card, artworkTarget, artworkCache.get(station.url), displayedArtworkUrls.get(station.url));
          observeStationCard(card);
          return card;
        };
        const createFolderCard = folder => {
          const card = makeElement('article', 'group relative flex flex-col p-3 rounded-3xl transition-colors duration-150 cursor-pointer select-none border touch-none bg-md3-surface-container-low hover:bg-md3-surface-container border-md3-outline-variant/15 hover:border-md3-primary/40 shadow-sm hover:shadow-md');
          const art = makeElement('div', 'relative aspect-square w-full rounded-2xl overflow-hidden bg-md3-surface-container-highest mb-3 shadow-inner pointer-events-none transition-all duration-300 border border-md3-outline-variant/20');
          art.style.background = 'linear-gradient(145deg, rgb(var(--md-sys-color-primary-rgb) / .22), rgb(var(--md-sys-color-primary-rgb) / .08))';
          const mark = makeElement('div', 'pointer-events-none absolute inset-0 z-10 flex items-center justify-center transition-transform duration-300 group-hover:scale-105');
          appendIcon(mark, 'folder', 'h-16 w-16 text-md3-primary drop-shadow-md transition-all duration-300');
          art.append(mark);
          const actions = makeElement('div', 'pointer-events-auto absolute right-2 top-2 z-20');
          const menuButton = makeElement('button', 'flex h-9 w-9 items-center justify-center rounded-full bg-black/40 text-white shadow-lg backdrop-blur-sm opacity-100 sm:opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity');
          menuButton.type = 'button';
          menuButton.title = label('Действия с папкой', 'Folder actions');
          menuButton.setAttribute('aria-label', `${menuButton.title}: ${folder.name}`);
          appendIcon(menuButton, 'more', 'h-4 w-4');
          menuButton.addEventListener('click', event => {
            event.stopPropagation();
            openFolderMenu(folder, menuButton);
          });
          actions.append(menuButton);
          art.append(actions);
          const meta = makeElement('div', 'min-w-0 pointer-events-none');
          meta.append(makeElement('h3', 'font-bold text-sm text-md3-on-surface truncate transition-colors group-hover:text-md3-primary', folder.name));
          meta.append(makeElement('p', 'text-xs text-md3-on-surface-variant/80 truncate mt-0.5 font-medium', label('Папка', 'Folder')));
          card.append(art, meta);
          card.addEventListener('click', () => { selectedFolderId = folder.id; closeMenus(); render(); });
          card.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            openFolderMenu(folder, card, { x: event.clientX, y: event.clientY });
          });
          return card;
        };
        const createItemGrid = (foldersInView, stationsInView) => {
          const grid = makeElement('div', 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4');
          foldersInView.forEach(folder => grid.append(createFolderCard(folder)));
          stationsInView.forEach(station => grid.append(createStationCard(station)));
          return grid;
        };
        const createGroupSection = (group, groupFolders, groupStations, groupIndex, groupCount) => {
          const section = makeElement('section', 'relative rounded-3xl border transition-all duration-150 overflow-hidden border-md3-outline-variant/20 bg-md3-surface-container-lowest/50');
          const headerRow = makeElement('div', 'w-full flex items-center justify-between px-4 py-3 bg-md3-surface-container/60 hover:bg-md3-surface-container cursor-pointer transition-colors');
          const toggle = makeElement('button', 'flex min-w-0 flex-1 items-center gap-2.5 text-left text-sm font-bold text-md3-on-surface');
          toggle.type = 'button';
          toggle.setAttribute('aria-expanded', String(!group.isCollapsed));
          appendIcon(toggle, 'chevron', `h-4 w-4 shrink-0 text-md3-primary transition-transform ${group.isCollapsed ? '-rotate-90' : ''}`);
          const grip = makeElement('span', 'text-sm text-md3-on-surface-variant/40', '⋮⋮');
          toggle.append(grip);
          appendIcon(toggle, 'layers', 'h-4 w-4 shrink-0 text-md3-primary');
          toggle.append(makeElement('span', 'truncate', group.name));
          toggle.addEventListener('click', () => setData(stations, folders, groups.map(item => item.id === group.id ? { ...item, isCollapsed: !item.isCollapsed } : item)));
          const controls = makeElement('div', 'flex items-center gap-1 shrink-0');
          controls.addEventListener('click', event => event.stopPropagation());
          const reorder = makeElement('div', 'flex items-center rounded-full border border-md3-outline-variant/20 bg-md3-surface-container-lowest/70 p-0.5');
          const moveGroup = delta => {
            const targetIndex = groupIndex + delta;
            if (targetIndex < 0 || targetIndex >= groupCount) return;
            const ordered = groups.slice().sort((a, b) => a.order - b.order);
            [ordered[groupIndex], ordered[targetIndex]] = [ordered[targetIndex], ordered[groupIndex]];
            setData(stations, folders, ordered.map((item, index) => ({ ...item, order: index })));
          };
          const up = makeElement('button', 'rounded-full p-1 text-md3-primary hover:bg-md3-primary/10 disabled:pointer-events-none disabled:opacity-25');
          up.type = 'button';
          up.disabled = groupIndex === 0;
          up.title = label('Переместить группу выше', 'Move group up');
          appendIcon(up, 'arrowUp', 'h-3.5 w-3.5');
          up.addEventListener('click', () => moveGroup(-1));
          const down = makeElement('button', 'rounded-full p-1 text-md3-primary hover:bg-md3-primary/10 disabled:pointer-events-none disabled:opacity-25');
          down.type = 'button';
          down.disabled = groupIndex === groupCount - 1;
          down.title = label('Переместить группу ниже', 'Move group down');
          appendIcon(down, 'arrowDown', 'h-3.5 w-3.5');
          down.addEventListener('click', () => moveGroup(1));
          reorder.append(up, down);
          const add = makeElement('button', 'rounded-full p-1.5 text-md3-primary hover:bg-md3-primary/10 transition-colors');
          add.type = 'button';
          add.title = label('Добавить в группу', 'Add to group');
          appendIcon(add, 'plus', 'h-3.5 w-3.5');
          add.addEventListener('click', () => openActionMenu(add, [
            { label: label('Папку', 'Folder'), icon: 'folder', onSelect: () => { void createFolder(null, group.id); } },
            { label: label('Импортировать станции', 'Import stations'), icon: 'import', onSelect: () => { void importFiles(null, group.id); } },
          ]));
          const edit = makeElement('button', 'rounded-full p-1.5 text-md3-on-surface-variant hover:bg-md3-surface-container-high hover:text-md3-primary transition-colors');
          edit.type = 'button';
          edit.title = label('Переименовать группу', 'Rename group');
          appendIcon(edit, 'pencil', 'h-3.5 w-3.5');
          edit.addEventListener('click', () => { void renameGroup(group); });
          const remove = makeElement('button', 'rounded-full p-1.5 text-md3-on-surface-variant hover:bg-red-500/10 hover:text-red-400 transition-colors');
          remove.type = 'button';
          remove.title = label('Удалить группу (элементы сохранятся)', 'Delete group (items will be kept)');
          appendIcon(remove, 'trash', 'h-3.5 w-3.5');
          remove.addEventListener('click', () => deleteGroup(group));
          controls.append(reorder, add, edit, remove);
          headerRow.append(toggle, controls);
          section.append(headerRow);
          if (!group.isCollapsed) {
            const contents = makeElement('div', 'overflow-hidden border-t border-md3-outline-variant/15');
            const inner = makeElement('div', 'p-4');
            if (!groupFolders.length && !groupStations.length) {
              const empty = makeElement('div', 'rounded-2xl border border-dashed border-md3-outline-variant/20 py-6 text-center text-xs text-md3-on-surface-variant/70');
              empty.textContent = label('Переместите сюда станции или создайте папку через «+».', 'Move stations here or create a folder with “+”.');
              inner.append(empty);
            } else inner.append(createItemGrid(groupFolders, groupStations));
            contents.append(inner);
            section.append(contents);
          }
          return section;
        };
        function render() {
          if (disposed) return;
          const currentFolder = getFolder(selectedFolderId);
          if (selectedFolderId && !currentFolder) selectedFolderId = null;
          const folder = getFolder(selectedFolderId);
          title.textContent = folder?.name ?? label('Радио', 'Radio');
          importButton.disabled = loading;
          importButton.textContent = loading ? label('Импорт…', 'Importing…') : label('Импорт', 'Import');
          feedback.textContent = errorMessage;
          feedback.hidden = !errorMessage;
          crumbs.replaceChildren();
          if (folder) {
            const rootCrumb = makeElement('button', 'rounded-full px-2.5 py-1 text-xs font-medium text-md3-on-surface-variant hover:bg-md3-surface-container-high hover:text-md3-on-surface transition-colors', label('Радио', 'Radio'));
            rootCrumb.type = 'button';
            rootCrumb.addEventListener('click', () => { selectedFolderId = null; closeMenus(); render(); });
            crumbs.append(rootCrumb);
            for (const part of getFolderPath(folder)) {
              const arrow = makeElement('span', 'text-md3-on-surface-variant/40', '›');
              const crumb = makeElement('button', 'rounded-full px-2.5 py-1 text-xs font-medium text-md3-on-surface-variant hover:bg-md3-surface-container-high hover:text-md3-on-surface transition-colors', part.name);
              crumb.type = 'button';
              if (part.id === folder.id) crumb.className = 'rounded-full bg-md3-primary/10 px-2.5 py-1 text-xs font-semibold text-md3-primary';
              crumb.addEventListener('click', () => { selectedFolderId = part.id; closeMenus(); render(); });
              crumbs.append(arrow, crumb);
            }
          }
          list.replaceChildren();
          if (query) {
            const matches = stations.filter(station => `${station.name} ${station.url} ${station.sourceFile}`.toLocaleLowerCase().includes(query));
            if (matches.length) list.append(createItemGrid([], matches));
            else list.append(createEmpty(label('Радиостанции не найдены', 'No stations found')));
            return;
          }
          if (folder) {
            const folderActions = makeElement('div', 'mb-4 flex items-center justify-between gap-3');
            const folderHeading = makeElement('div', 'min-w-0');
            folderHeading.append(makeElement('h3', 'text-base font-bold text-md3-on-surface', folder.name));
            folderActions.append(folderHeading);
            const createInFolder = makeElement('button', 'flex h-9 shrink-0 items-center justify-center gap-2 rounded-full bg-md3-primary px-4 text-xs font-semibold text-md3-on-primary shadow-md transition-all hover:opacity-90 cursor-pointer', `＋ ${label('Создать', 'Create')}`);
            createInFolder.type = 'button';
            createInFolder.addEventListener('click', () => openActionMenu(createInFolder, [
              { label: label('Подпапку', 'Subfolder'), icon: 'folder', onSelect: () => { void createFolder(folder.id, getFolderGroupId(folder)); } },
              { label: label('Импортировать сюда', 'Import here'), icon: 'import', onSelect: () => { void importFiles(folder.id, getFolderGroupId(folder)); } },
            ]));
            folderActions.append(createInFolder);
            list.append(folderActions);
            const childFolders = folders.filter(item => item.parentId === folder.id).sort((a, b) => a.order - b.order);
            const directStations = stations.filter(item => item.folderId === folder.id).sort((a, b) => a.name.localeCompare(b.name));
            if (!childFolders.length && !directStations.length) list.append(createEmpty(label('В этой папке пока нет станций', 'There are no stations in this folder yet'), true));
            else list.append(createItemGrid(childFolders, directStations));
            return;
          }
          const rootFolders = folders.filter(item => !item.parentId).sort((a, b) => a.order - b.order);
          const rootStations = stations.filter(item => !item.folderId).sort((a, b) => a.name.localeCompare(b.name));
          const orderedGroups = groups.slice().sort((a, b) => a.order - b.order);
          orderedGroups.forEach((group, index) => {
            const groupFolders = rootFolders.filter(item => item.groupId === group.id);
            const groupStations = rootStations.filter(item => item.groupId === group.id);
            list.append(createGroupSection(group, groupFolders, groupStations, index, orderedGroups.length));
          });
          const ungroupedFolders = rootFolders.filter(item => !item.groupId);
          const ungroupedStations = rootStations.filter(item => !item.groupId);
          if (ungroupedFolders.length || ungroupedStations.length || !groups.length) {
            if (groups.length) list.append(makeElement('h3', 'text-xs font-bold uppercase tracking-wider text-md3-on-surface-variant/70', label('Общие станции и папки', 'General stations and folders')));
            if (!ungroupedFolders.length && !ungroupedStations.length) list.append(createEmpty(label('Радиостанций пока нет', 'No stations yet'), true));
            else list.append(createItemGrid(ungroupedFolders, ungroupedStations));
          }
        }
        const getPlaybackRenderKey = snapshot => JSON.stringify([
          snapshot.pluginId ?? null,
          snapshot.itemId ?? null,
          snapshot.isPlaying,
          snapshot.error ?? null,
          snapshot.track?.title ?? '',
          snapshot.track?.artist ?? '',
          snapshot.track?.album ?? '',
        ]);
        playbackRenderKey = getPlaybackRenderKey(playback);
        const unsubscribe = pluginApi.player.subscribe(snapshot => {
          const nextRenderKey = getPlaybackRenderKey(snapshot);
          const shouldRender = nextRenderKey !== playbackRenderKey;
          playback = snapshot;
          playbackRenderKey = nextRenderKey;
          if (snapshot.pluginId === pluginApi.pluginId && snapshot.error) errorMessage = snapshot.error;
          if (shouldRender) render();
        });
        render();
        void loadTreeFile();
        return () => {
          disposed = true;
          unsubscribe();
          artworkObserver?.disconnect();
          if (artworkPollTimer !== null) window.clearInterval(artworkPollTimer);
          artworkPollTimer = null;
          visibleArtworkCards.clear();
          closeActionMenu();
          pendingDialogFinish?.();
          dialogHost.replaceChildren();
          container.replaceChildren();
        };
      },
    }],
  };
}
