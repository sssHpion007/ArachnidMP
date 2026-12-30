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
        let expandedMenus = new Set();
        let searchInput;
        let list;
        let feedback;
        let importButton;
        let createFolderButton;
        let createGroupButton;
        let count;
        let dialogHost;
        let pendingDialogFinish = null;
        let disposed = false;

        const isRussian = pluginApi.language === 'ru';
        const label = (ru, en) => isRussian ? ru : en;
        const styles = makeElement('style');
        styles.textContent = `
          .amp-radio{box-sizing:border-box;height:100%;display:flex;flex-direction:column;min-height:0;padding:22px 24px;color:var(--md-sys-color-on-surface,#f2f0f7);font:inherit}
          .amp-radio *{box-sizing:border-box}.amp-radio-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-bottom:18px;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent)}
          .amp-radio-title{min-width:180px;flex:1}.amp-radio-title h2{margin:0;font-size:20px;font-weight:750}.amp-radio-title p{margin:5px 0 0;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:12px}
          .amp-radio-count{display:inline-flex;margin-left:8px;padding:2px 9px;border-radius:999px;background:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 15%,transparent);color:var(--md-sys-color-primary,#b9a0ff);font-size:11px;vertical-align:middle}
          .amp-radio-search{width:min(220px,40vw);height:38px;padding:0 12px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:999px;background:var(--md-sys-color-surface-container,#25232b);color:inherit;outline:none}
          .amp-radio-search:focus{border-color:var(--md-sys-color-primary,#b9a0ff)}.amp-radio-button{height:38px;padding:0 14px;border:0;border-radius:999px;background:var(--md-sys-color-primary,#b9a0ff);color:var(--md-sys-color-on-primary,#201632);font:inherit;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap}
          .amp-radio-button.secondary{border:1px solid color-mix(in srgb,currentColor 15%,transparent);background:var(--md-sys-color-surface-container,#25232b);color:inherit}.amp-radio-button:disabled{opacity:.55;cursor:wait}
          .amp-radio-feedback{margin:12px 0 0;padding:10px 12px;border-radius:12px;background:rgba(230,70,70,.12);color:#ff9999;font-size:12px}
          .amp-radio-crumbs{display:flex;align-items:center;gap:7px;min-height:44px;overflow:auto;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:12px;white-space:nowrap}
          .amp-radio-crumb{padding:5px 9px;border:0;border-radius:999px;background:transparent;color:inherit;font:inherit;cursor:pointer}.amp-radio-crumb:hover,.amp-radio-crumb[aria-current=true]{background:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 12%,transparent);color:var(--md-sys-color-on-surface,#f2f0f7)}
          .amp-radio-section{margin:4px 0 16px}.amp-radio-section-head{display:flex;align-items:center;gap:9px;margin:8px 0 10px}.amp-radio-section-toggle{display:flex;align-items:center;gap:9px;min-width:0;flex:1;padding:5px 0;border:0;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer}.amp-radio-section-head strong{font-size:14px}.amp-radio-section-head small{color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:11px}.amp-radio-section-actions{display:flex;gap:3px}
          .amp-radio-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,310px),1fr));align-content:start;gap:12px;min-height:0}
          .amp-radio-card{position:relative;display:flex;align-items:center;gap:12px;min-width:0;padding:12px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:18px;background:var(--md-sys-color-surface-container-low,#201e25)}
          .amp-radio-card[data-active=true]{border-color:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 55%,transparent);background:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 8%,var(--md-sys-color-surface-container-low,#201e25))}
          .amp-radio-card.folder{min-height:86px;cursor:pointer}.amp-radio-card.folder:hover{border-color:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 45%,transparent)}
          .amp-radio-mark{display:grid;place-items:center;width:48px;height:48px;flex:none;border-radius:14px;background:color-mix(in srgb,var(--md-sys-color-primary,#b9a0ff) 16%,var(--md-sys-color-surface-container,#25232b));font-size:23px;color:var(--md-sys-color-primary,#b9a0ff)}
          .amp-radio-meta{min-width:0;flex:1}.amp-radio-meta strong,.amp-radio-meta small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.amp-radio-meta strong{font-size:13px}.amp-radio-meta small{margin-top:5px;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:10px}
          .amp-radio-actions{display:flex;align-items:center;gap:4px}.amp-radio-icon{display:grid;place-items:center;width:34px;height:34px;border:0;border-radius:50%;background:transparent;color:inherit;font:inherit;cursor:pointer}.amp-radio-icon:hover{background:color-mix(in srgb,currentColor 10%,transparent)}.amp-radio-icon:disabled{opacity:.35;cursor:default}.amp-radio-play{background:var(--md-sys-color-primary,#b9a0ff);color:var(--md-sys-color-on-primary,#201632);font-size:15px}.amp-radio-play:hover{background:var(--md-sys-color-primary,#b9a0ff)}
          .amp-radio-menu{position:absolute;z-index:3;right:8px;top:calc(100% - 4px);display:grid;gap:8px;width:min(270px,calc(100vw - 48px));padding:12px;border:1px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:14px;background:var(--md-sys-color-surface-container-high,#302d36);box-shadow:0 12px 32px #0005}.amp-radio-menu label{display:grid;gap:5px;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:10px}.amp-radio-menu select{width:100%;padding:8px;border:1px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:8px;background:var(--md-sys-color-surface-container,#25232b);color:inherit;font:inherit;font-size:11px}.amp-radio-menu-buttons{display:flex;justify-content:flex-end;gap:6px}.amp-radio-menu-buttons button{padding:6px 9px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:11px;cursor:pointer}.amp-radio-menu-buttons button:hover{background:color-mix(in srgb,currentColor 10%,transparent)}.amp-radio-menu-buttons .danger{color:#ff8888}
          .amp-radio-empty{grid-column:1/-1;display:grid;place-content:center;min-height:150px;padding:24px;border:1px dashed color-mix(in srgb,currentColor 20%,transparent);border-radius:22px;text-align:center;color:var(--md-sys-color-on-surface-variant,#b9b5c2);font-size:12px}
          .amp-radio-dialog-backdrop{position:fixed;inset:0;z-index:10000;display:grid;place-items:center;padding:20px;background:#0009}.amp-radio-dialog{width:min(420px,100%);padding:20px;border:1px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:20px;background:var(--md-sys-color-surface-container-high,#302d36);box-shadow:0 20px 60px #0008}.amp-radio-dialog h3{margin:0 0 14px;font-size:16px}.amp-radio-dialog input{width:100%;height:42px;padding:0 12px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:10px;background:var(--md-sys-color-surface-container,#25232b);color:inherit;font:inherit}.amp-radio-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}.amp-radio-dialog-actions button{height:36px;padding:0 14px;border:0;border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}.amp-radio-dialog-actions button[type=submit]{background:var(--md-sys-color-primary,#b9a0ff);color:var(--md-sys-color-on-primary,#201632)}
          @media(max-width:700px){.amp-radio{padding:16px}.amp-radio-search{order:4;width:100%}.amp-radio-head{gap:8px}.amp-radio-title{width:100%}}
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
        createFolderButton = makeElement('button', 'amp-radio-button secondary', label('＋ Папка', '＋ Folder'));
        createFolderButton.type = 'button';
        createFolderButton.addEventListener('click', () => { void createFolder(); });
        createGroupButton = makeElement('button', 'amp-radio-button secondary', label('＋ Группа', '＋ Group'));
        createGroupButton.type = 'button';
        createGroupButton.addEventListener('click', () => { void createGroup(); });
        header.append(titleWrap, searchInput, createFolderButton, createGroupButton, importButton);
        feedback = makeElement('div', 'amp-radio-feedback');
        feedback.setAttribute('role', 'alert');
        feedback.hidden = true;
        const crumbs = makeElement('nav', 'amp-radio-crumbs');
        crumbs.setAttribute('aria-label', label('Путь по папкам', 'Folder path'));
        list = makeElement('div');
        root.append(header, feedback, crumbs, list);
        container.replaceChildren(styles, root);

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
        const getFolderStationCount = folderId => {
          const ids = getDescendantFolderIds(folderId);
          return stations.filter(station => ids.has(station.folderId)).length;
        };
        const getFolderLabel = folder => getFolderPath(folder).map(item => item.name).join(' / ');
        const persist = () => {
          pluginApi.storage.set('stations', stations);
          pluginApi.storage.set('folders', folders);
          pluginApi.storage.set('groups', groups);
        };
        const setData = (nextStations = stations, nextFolders = folders, nextGroups = groups) => {
          stations = nextStations;
          folders = nextFolders;
          groups = nextGroups;
          persist();
          render();
        };
        const showError = message => { errorMessage = message; render(); };
        const closeMenus = () => { expandedMenus = new Set(); };
        const createNameDialog = (heading, initial = '') => new Promise(resolve => {
          const backdrop = makeElement('div', 'amp-radio-dialog-backdrop');
          const form = makeElement('form', 'amp-radio-dialog');
          const titleNode = makeElement('h3', '', heading);
          const input = makeElement('input');
          input.type = 'text';
          input.maxLength = 100;
          input.value = initial;
          input.setAttribute('aria-label', heading);
          const actions = makeElement('div', 'amp-radio-dialog-actions');
          const cancel = makeElement('button', '', label('Отмена', 'Cancel'));
          cancel.type = 'button';
          const save = makeElement('button', '', label('Сохранить', 'Save'));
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
          setData(stations.filter(station => station.id !== stationId));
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
            setData(next);
          } catch (error) {
            errorMessage = error instanceof Error ? error.message : String(error);
          } finally {
            loading = false;
            render();
          }
        }
        const createEmpty = message => {
          const empty = makeElement('div', 'amp-radio-empty', message);
          return empty;
        };
        const createMenu = (kind, item) => {
          const menu = makeElement('div', 'amp-radio-menu');
          const destinationLabel = makeElement('label', '', label('Переместить в', 'Move to'));
          const destination = makeElement('select');
          const addOption = (value, text, depth = 0) => {
            const option = makeElement('option', '', `${'　'.repeat(depth)}${text}`);
            option.value = value;
            destination.append(option);
          };
          if (kind === 'station') {
            addOption('', label('Все станции', 'All stations'));
            groups.forEach(group => addOption(`group:${group.id}`, `${label('Группа', 'Group')}: ${group.name}`));
            folders.forEach(folder => addOption(`folder:${folder.id}`, `${label('Папка', 'Folder')}: ${getFolderLabel(folder)}`));
            const currentValue = item.folderId ? `folder:${item.folderId}` : item.groupId ? `group:${item.groupId}` : '';
            destination.value = currentValue;
            destination.addEventListener('change', () => { setStationLocation(item.id, destination.value); });
          } else {
            const descendantIds = getDescendantFolderIds(item.id);
            addOption('', label('Корень без группы', 'Ungrouped root'));
            groups.forEach(group => addOption(`group:${group.id}`, `${label('Группа', 'Group')}: ${group.name}`));
            folders.filter(folder => !descendantIds.has(folder.id)).forEach(folder => {
              addOption(`folder:${folder.id}`, `${label('Папка', 'Folder')}: ${getFolderLabel(folder)}`);
            });
            destination.value = item.parentId ? `folder:${item.parentId}` : item.groupId ? `group:${item.groupId}` : '';
            destination.addEventListener('change', () => { moveFolder(item, destination.value); });
          }
          destinationLabel.append(destination);
          const buttons = makeElement('div', 'amp-radio-menu-buttons');
          const rename = makeElement('button', '', label('Переименовать', 'Rename'));
          rename.type = 'button';
          rename.addEventListener('click', () => {
            closeMenus();
            if (kind === 'folder') void renameFolder(item);
            else void renameStation(item);
          });
          buttons.append(rename);
          const remove = makeElement('button', 'danger', kind === 'folder' ? label('Удалить папку', 'Delete folder') : label('Удалить станцию', 'Remove station'));
          remove.type = 'button';
          remove.addEventListener('click', () => {
            closeMenus();
            if (kind === 'folder') deleteFolder(item);
            else removeStation(item.id);
          });
          buttons.append(remove);
          menu.append(destinationLabel, buttons);
          return menu;
        };
        const createStationCard = station => {
          const active = playback.pluginId === pluginApi.pluginId && playback.itemId === station.id;
          const card = makeElement('article', 'amp-radio-card');
          card.dataset.active = String(active);
          const mark = makeElement('div', 'amp-radio-mark', '◉');
          const meta = makeElement('div', 'amp-radio-meta');
          meta.append(makeElement('strong', '', station.name), makeElement('small', '', station.url));
          if (station.sourceFile) meta.append(makeElement('small', '', `${label('Источник: ', 'Source: ')}${station.sourceFile}`));
          const actions = makeElement('div', 'amp-radio-actions');
          const play = makeElement('button', 'amp-radio-icon amp-radio-play', active && playback.isPlaying ? 'Ⅱ' : '▶');
          play.type = 'button';
          play.title = active && playback.isPlaying ? label('Пауза', 'Pause') : label('Воспроизвести', 'Play');
          play.setAttribute('aria-label', `${play.title}: ${station.name}`);
          play.addEventListener('click', () => { void playStation(station); });
          const more = makeElement('button', 'amp-radio-icon', '⋯');
          more.type = 'button';
          more.title = label('Действия со станцией', 'Station actions');
          more.setAttribute('aria-label', `${more.title}: ${station.name}`);
          more.addEventListener('click', event => {
            event.stopPropagation();
            if (expandedMenus.has(station.id)) expandedMenus.delete(station.id);
            else expandedMenus = new Set([station.id]);
            render();
          });
          actions.append(play, more);
          card.append(mark, meta, actions);
          if (expandedMenus.has(station.id)) card.append(createMenu('station', station));
          return card;
        };
        const createFolderCard = folder => {
          const card = makeElement('article', 'amp-radio-card folder');
          const mark = makeElement('div', 'amp-radio-mark', '▰');
          const meta = makeElement('div', 'amp-radio-meta');
          meta.append(makeElement('strong', '', folder.name), makeElement('small', '', `${getFolderStationCount(folder.id)} ${label('станций', 'stations')}`));
          const actions = makeElement('div', 'amp-radio-actions');
          const open = makeElement('button', 'amp-radio-icon amp-radio-play', '→');
          open.type = 'button';
          open.title = label('Открыть папку', 'Open folder');
          open.setAttribute('aria-label', `${open.title}: ${folder.name}`);
          open.addEventListener('click', event => { event.stopPropagation(); selectedFolderId = folder.id; closeMenus(); render(); });
          const more = makeElement('button', 'amp-radio-icon', '⋯');
          more.type = 'button';
          more.title = label('Действия с папкой', 'Folder actions');
          more.setAttribute('aria-label', `${more.title}: ${folder.name}`);
          more.addEventListener('click', event => {
            event.stopPropagation();
            if (expandedMenus.has(folder.id)) expandedMenus.delete(folder.id);
            else expandedMenus = new Set([folder.id]);
            render();
          });
          actions.append(open, more);
          card.append(mark, meta, actions);
          card.addEventListener('click', event => {
            if (event.target instanceof Element && event.target.closest('button, select, .amp-radio-menu')) return;
            selectedFolderId = folder.id;
            closeMenus();
            render();
          });
          if (expandedMenus.has(folder.id)) card.append(createMenu('folder', folder));
          return card;
        };
        const createGroupSection = (group, groupFolders, groupStations) => {
          const section = makeElement('section', 'amp-radio-section');
          const orderedGroups = groups.slice().sort((a, b) => a.order - b.order);
          const groupIndex = orderedGroups.findIndex(item => item.id === group.id);
          const head = makeElement('header', 'amp-radio-section-head');
          const toggle = makeElement('button', 'amp-radio-section-toggle');
          toggle.type = 'button';
          toggle.setAttribute('aria-expanded', String(!group.isCollapsed));
          const groupStationCount = stations.filter(station => station.groupId === group.id).length;
          toggle.append(makeElement('span', '', group.isCollapsed ? '▸' : '▾'), makeElement('strong', '', group.name), makeElement('small', '', `${groupFolders.length} ${label('папок', 'folders')} · ${groupStationCount} ${label('станций', 'stations')}`));
          toggle.addEventListener('click', () => {
            setData(stations, folders, groups.map(item => item.id === group.id ? { ...item, isCollapsed: !item.isCollapsed } : item));
          });
          const actions = makeElement('div', 'amp-radio-section-actions');
          const moveGroup = delta => {
            const targetIndex = groupIndex + delta;
            if (targetIndex < 0 || targetIndex >= orderedGroups.length) return;
            const reordered = [...orderedGroups];
            [reordered[groupIndex], reordered[targetIndex]] = [reordered[targetIndex], reordered[groupIndex]];
            setData(stations, folders, reordered.map((item, index) => ({ ...item, order: index })));
          };
          const moveUp = makeElement('button', 'amp-radio-icon', '↑');
          moveUp.type = 'button';
          moveUp.disabled = groupIndex <= 0;
          moveUp.title = label('Переместить группу выше', 'Move group up');
          moveUp.addEventListener('click', () => moveGroup(-1));
          const moveDown = makeElement('button', 'amp-radio-icon', '↓');
          moveDown.type = 'button';
          moveDown.disabled = groupIndex >= orderedGroups.length - 1;
          moveDown.title = label('Переместить группу ниже', 'Move group down');
          moveDown.addEventListener('click', () => moveGroup(1));
          const addFolder = makeElement('button', 'amp-radio-icon', '+');
          addFolder.type = 'button';
          addFolder.title = label('Создать папку в группе', 'Create a folder in this group');
          addFolder.addEventListener('click', () => { void createFolder(null, group.id); });
          const rename = makeElement('button', 'amp-radio-icon', '✎');
          rename.type = 'button';
          rename.title = label('Переименовать группу', 'Rename group');
          rename.addEventListener('click', () => { void renameGroup(group); });
          const remove = makeElement('button', 'amp-radio-icon', '×');
          remove.type = 'button';
          remove.title = label('Удалить группу', 'Delete group');
          remove.addEventListener('click', () => deleteGroup(group));
          actions.append(moveUp, moveDown, addFolder, rename, remove);
          head.append(toggle, actions);
          section.append(head);
          if (!group.isCollapsed) {
            const grid = makeElement('div', 'amp-radio-grid');
            groupFolders.forEach(folder => grid.append(createFolderCard(folder)));
            groupStations.forEach(station => grid.append(createStationCard(station)));
            if (!groupFolders.length && !groupStations.length) grid.append(createEmpty(label('Группа пуста. Создайте папку или переместите сюда станции.', 'This group is empty. Create a folder or move stations here.')));
            section.append(grid);
          }
          return section;
        };
        function render() {
          if (disposed) return;
          count.textContent = String(stations.length);
          importButton.disabled = loading;
          importButton.textContent = loading ? label('Импорт…', 'Importing…') : label('Импортировать', 'Import stations');
          feedback.textContent = errorMessage;
          feedback.hidden = !errorMessage;
          createFolderButton.textContent = selectedFolderId ? label('＋ Подпапка', '＋ Subfolder') : label('＋ Папка', '＋ Folder');
          const selectedFolder = getFolder(selectedFolderId);
          if (selectedFolderId && !selectedFolder) selectedFolderId = null;
          const currentFolder = getFolder(selectedFolderId);
          const crumbs = [makeElement('button', 'amp-radio-crumb', label('Радио', 'Radio'))];
          crumbs[0].type = 'button';
          crumbs[0].addEventListener('click', () => { selectedFolderId = null; closeMenus(); render(); });
          if (currentFolder) {
            getFolderPath(currentFolder).forEach((folder, index, path) => {
              crumbs.push(makeElement('span', '', '›'));
              const button = makeElement('button', 'amp-radio-crumb', folder.name);
              button.type = 'button';
              if (index === path.length - 1) button.setAttribute('aria-current', 'true');
              button.addEventListener('click', () => { selectedFolderId = folder.id; closeMenus(); render(); });
              crumbs.push(button);
            });
          }
          createFolderButton.hidden = false;
          list.replaceChildren();
          if (query) {
            const results = stations.filter(station => `${station.name} ${station.url} ${station.sourceFile}`.toLocaleLowerCase().includes(query));
            const grid = makeElement('div', 'amp-radio-grid');
            results.forEach(station => grid.append(createStationCard(station)));
            if (!results.length) grid.append(createEmpty(label('Станции не найдены. Измените запрос.', 'No stations found. Try another search.')));
            list.append(grid);
            return;
          }
          if (currentFolder) {
            const childFolders = folders.filter(folder => folder.parentId === currentFolder.id).sort((a, b) => a.order - b.order);
            const directStations = stations.filter(station => station.folderId === currentFolder.id).sort((a, b) => a.name.localeCompare(b.name));
            const grid = makeElement('div', 'amp-radio-grid');
            childFolders.forEach(folder => grid.append(createFolderCard(folder)));
            directStations.forEach(station => grid.append(createStationCard(station)));
            if (!childFolders.length && !directStations.length) grid.append(createEmpty(label('Папка пока пуста. Импортируйте станции или создайте подпапку.', 'This folder is empty. Import stations or create a subfolder.')));
            list.append(grid);
            return;
          }
          const rootFolders = folders.filter(folder => !folder.parentId).sort((a, b) => a.order - b.order);
          const rootStations = stations.filter(station => !station.folderId).sort((a, b) => a.name.localeCompare(b.name));
          groups.slice().sort((a, b) => a.order - b.order).forEach(group => {
            const groupFolders = rootFolders.filter(folder => folder.groupId === group.id);
            const groupStations = rootStations.filter(station => station.groupId === group.id);
            list.append(createGroupSection(group, groupFolders, groupStations));
          });
          const ungroupedFolders = rootFolders.filter(folder => !folder.groupId);
          const ungroupedStations = rootStations.filter(station => !station.groupId);
          if (ungroupedFolders.length || ungroupedStations.length || !groups.length) {
            const section = makeElement('section', 'amp-radio-section');
            if (groups.length) section.append(makeElement('h3', 'amp-radio-section-head', label('Без группы', 'No group')));
            const grid = makeElement('div', 'amp-radio-grid');
            ungroupedFolders.forEach(folder => grid.append(createFolderCard(folder)));
            ungroupedStations.forEach(station => grid.append(createStationCard(station)));
            if (!ungroupedFolders.length && !ungroupedStations.length) grid.append(createEmpty(label('Станций пока нет. Импортируйте M3U, M3U8 или PLS.', 'No stations yet. Import an M3U, M3U8 or PLS file.')));
            section.append(grid);
            list.append(section);
          }
          if (groups.length && !rootFolders.length && !rootStations.length) list.append(createEmpty(label('Добавьте станции или создайте папку в группе.', 'Import stations or create a folder in a group.')));
        }
        const unsubscribe = pluginApi.player.subscribe(snapshot => {
          playback = snapshot;
          if (snapshot.pluginId === pluginApi.pluginId && snapshot.error) errorMessage = snapshot.error;
          render();
        });
        dialogHost = makeElement('div');
        root.append(dialogHost);
        render();
        return () => {
          disposed = true;
          unsubscribe();
          pendingDialogFinish?.();
          dialogHost.replaceChildren();
          container.replaceChildren();
        };
      },
    }],
  };
}
