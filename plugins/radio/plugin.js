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
      addedAt: Number.isFinite(candidate.addedAt) ? Number(candidate.addedAt) : 0,
    }];
  });
};

const makeElement = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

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
        let playback = pluginApi.player.getPlayback();
        let query = '';
        let errorMessage = '';
        let loading = false;
        let searchInput;
        let list;
        let feedback;
        let importButton;
        let count;

        const isRussian = pluginApi.language === 'ru';
        const label = (ru, en) => isRussian ? ru : en;
        const styles = makeElement('style');
        styles.textContent = `
          .amp-radio{box-sizing:border-box;height:100%;display:flex;flex-direction:column;min-height:0;padding:22px 24px;color:var(--md-sys-color-on-surface,#f2f0f7);font:inherit}
          .amp-radio *{box-sizing:border-box}.amp-radio-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding-bottom:18px;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent)}
          .amp-radio-title{min-width:180px;flex:1}.amp-radio-title h2{margin:0;font-size:20px;font-weight:750}.amp-radio-title p{margin:5px 0 0;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:12px}
          .amp-radio-count{display:inline-flex;margin-left:8px;padding:2px 9px;border-radius:999px;background:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 15%,transparent);color:var(--md-sys-color-primary,#b9a0ff);font-size:11px;vertical-align:middle}
          .amp-radio-search{width:min(240px,45vw);height:38px;padding:0 12px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:999px;background:var(--md-sys-color-surface-container,#25232b);color:inherit;outline:none}
          .amp-radio-search:focus{border-color:var(--md-sys-color-primary,#b9a0ff)}.amp-radio-button{height:38px;padding:0 16px;border:0;border-radius:999px;background:var(--md-sys-color-primary,#b9a0ff);color:var(--md-sys-color-on-primary,#201632);font:inherit;font-size:12px;font-weight:700;cursor:pointer}
          .amp-radio-button:disabled{opacity:.55;cursor:wait}.amp-radio-feedback{margin:12px 0 0;padding:10px 12px;border-radius:12px;background:rgba(230,70,70,.12);color:#ff9999;font-size:12px}
          .amp-radio-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,330px),1fr));align-content:start;gap:12px;min-height:0;overflow:auto;padding:18px 2px 2px}
          .amp-radio-card{display:flex;align-items:center;gap:12px;min-width:0;padding:12px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:18px;background:var(--md-sys-color-surface-container-low,#201e25)}
          .amp-radio-card[data-active=true]{border-color:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 55%,transparent);background:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 8%,var(--md-sys-color-surface-container-low,#201e25))}
          .amp-radio-mark{display:grid;place-items:center;width:48px;height:48px;flex:none;border-radius:14px;background:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 16%,var(--md-sys-color-surface-container,#25232b));font-size:23px;color:var(--md-sys-color-primary,#b9a0ff)}
          .amp-radio-meta{min-width:0;flex:1}.amp-radio-meta strong,.amp-radio-meta small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.amp-radio-meta strong{font-size:13px}.amp-radio-meta small{margin-top:5px;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:10px}
          .amp-radio-actions{display:flex;gap:5px}.amp-radio-icon{display:grid;place-items:center;width:36px;height:36px;border:0;border-radius:50%;background:transparent;color:inherit;font:inherit;cursor:pointer}.amp-radio-play{background:var(--md-sys-color-primary,#b9a0ff);color:var(--md-sys-color-on-primary,#201632);font-size:15px}
          .amp-radio-empty{grid-column:1/-1;display:grid;place-content:center;min-height:220px;padding:24px;border:1px dashed color-mix(in srgb,currentColor 20%,transparent);border-radius:22px;text-align:center;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:12px}
          @media(max-width:600px){.amp-radio{padding:16px}.amp-radio-search{order:3;width:100%}.amp-radio-head{gap:9px}}
        `;
        const root = makeElement('section', 'amp-radio');
        const header = makeElement('header', 'amp-radio-head');
        const titleWrap = makeElement('div', 'amp-radio-title');
        const title = makeElement('h2', '', label('Интернет-радио', 'Internet radio'));
        count = makeElement('span', 'amp-radio-count', '0');
        title.append(count);
        titleWrap.append(title, makeElement('p', '', label('Станции из M3U, M3U8 и PLS', 'Stations from M3U, M3U8 and PLS')));
        searchInput = makeElement('input', 'amp-radio-search');
        searchInput.type = 'search';
        searchInput.placeholder = label('Поиск станций', 'Search stations');
        searchInput.setAttribute('aria-label', searchInput.placeholder);
        searchInput.addEventListener('input', () => { query = searchInput.value.trim().toLocaleLowerCase(); render(); });
        importButton = makeElement('button', 'amp-radio-button', label('Импортировать', 'Import stations'));
        importButton.type = 'button';
        importButton.addEventListener('click', () => { void importFiles(); });
        header.append(titleWrap, searchInput, importButton);
        feedback = makeElement('div', 'amp-radio-feedback');
        feedback.setAttribute('role', 'alert');
        feedback.hidden = true;
        list = makeElement('div', 'amp-radio-list');
        root.append(header, feedback, list);
        container.replaceChildren(styles, root);

        const setStations = next => {
          stations = next;
          pluginApi.storage.set('stations', next);
          render();
        };
        const showError = message => { errorMessage = message; render(); };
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
                title: station.name,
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
          setStations(stations.filter(station => station.id !== stationId));
        };
        async function importFiles() {
          errorMessage = '';
          loading = true;
          render();
          try {
            const files = await pluginApi.files.openTextFiles({ extensions: ['m3u', 'm3u8', 'pls'], multiple: true, maxFiles: 10, maxBytesPerFile: 2_000_000 });
            if (!files.length) return;
            if (files.length > 10) throw new Error(label('За один раз можно импортировать не более 10 файлов.', 'You can import up to 10 files at a time.'));
            let next = stations;
            for (const file of files) next = createRadioStations(parseRadioPlaylist(file.text, file.name), file.name, next);
            if (next.length === stations.length) throw new Error(label('В файлах не найдены новые прямые HTTP/HTTPS-ссылки на потоки.', 'No new direct HTTP/HTTPS stream links were found.'));
            setStations(next);
          } catch (error) {
            errorMessage = error instanceof Error ? error.message : String(error);
          } finally {
            loading = false;
            render();
          }
        }
        function render() {
          count.textContent = String(stations.length);
          importButton.disabled = loading;
          importButton.textContent = loading ? label('Импорт…', 'Importing…') : label('Импортировать', 'Import stations');
          feedback.textContent = errorMessage;
          feedback.hidden = !errorMessage;
          const filtered = stations.filter(station => !query || `${station.name} ${station.url} ${station.sourceFile}`.toLocaleLowerCase().includes(query));
          const cards = filtered.map(station => {
            const active = playback.pluginId === pluginApi.pluginId && playback.itemId === station.id;
            const card = makeElement('article', 'amp-radio-card');
            card.dataset.active = String(active);
            const mark = makeElement('div', 'amp-radio-mark', '◉');
            const meta = makeElement('div', 'amp-radio-meta');
            meta.append(makeElement('strong', '', station.name), makeElement('small', '', station.url), makeElement('small', '', `${label('Файл: ', 'File: ')}${station.sourceFile}`));
            const actions = makeElement('div', 'amp-radio-actions');
            const play = makeElement('button', 'amp-radio-icon amp-radio-play', active && playback.isPlaying ? 'Ⅱ' : '▶');
            play.type = 'button';
            play.title = active && playback.isPlaying ? label('Пауза', 'Pause') : label('Воспроизвести', 'Play');
            play.setAttribute('aria-label', `${play.title}: ${station.name}`);
            play.addEventListener('click', () => { void playStation(station); });
            const remove = makeElement('button', 'amp-radio-icon', '×');
            remove.type = 'button';
            remove.title = label('Удалить станцию', 'Remove station');
            remove.setAttribute('aria-label', `${remove.title}: ${station.name}`);
            remove.addEventListener('click', () => removeStation(station.id));
            actions.append(play, remove);
            card.append(mark, meta, actions);
            return card;
          });
          if (!cards.length) {
            const empty = makeElement('div', 'amp-radio-empty', stations.length
              ? label('Станции не найдены. Измените запрос.', 'No stations found. Try another search.')
              : label('Добавьте станции из M3U, M3U8 или PLS.', 'Import stations from an M3U, M3U8 or PLS file.'));
            list.replaceChildren(empty);
          } else list.replaceChildren(...cards);
        }
        const unsubscribe = pluginApi.player.subscribe(snapshot => {
          playback = snapshot;
          if (snapshot.pluginId === pluginApi.pluginId && snapshot.error) errorMessage = snapshot.error;
          render();
        });
        render();
        return () => { unsubscribe(); container.replaceChildren(); };
      },
    }],
  };
}
