import { invoke, isTauri } from '@tauri-apps/api/core';

export type PluginSettingType = 'text' | 'number' | 'boolean' | 'select';
export type ExternalPluginRuntimeKind = 'worker' | 'module';

export interface PluginSettingOption {
  label: string;
  value: string | number | boolean;
}

export interface ExternalPluginSetting {
  key: string;
  label: string;
  type: PluginSettingType;
  default: string | number | boolean | null;
  options: PluginSettingOption[];
}

export interface ExternalPluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  apiVersion: number;
  runtime: ExternalPluginRuntimeKind;
  entry: string;
  fingerprint: string;
  permissions: string[];
  settings: ExternalPluginSetting[];
}

export interface PluginPreference {
  enabled: boolean;
  trustedFingerprint: string | null;
  settings: Record<string, unknown>;
}

export interface PluginPreferencesFile {
  plugins: Record<string, PluginPreference>;
}

export interface PluginPlaybackSnapshot {
  track: {
    title: string;
    artist: string;
    album: string;
    duration: number;
  } | null;
  isPlaying: boolean;
  currentTime: number;
  pluginId?: string | null;
  itemId?: string | null;
  error?: string | null;
}

export interface PluginStreamRequest {
  url: string;
  title: string;
  artist?: string;
  album?: string;
  artwork?: string;
  itemId?: string;
}

export interface PluginStationNowPlaying {
  streamUrl: string;
  stationShortcode: string;
  songId: string;
  playedAt?: number;
  artworkUrl?: string;
}

export interface PluginTextFile {
  name: string;
  text: string;
}

export interface PluginModuleApi {
  readonly apiVersion: 2;
  readonly pluginId: string;
  readonly language: 'en' | 'ru';
  readonly settings: Readonly<Record<string, unknown>>;
  readonly player: {
    playStream(request: PluginStreamRequest): Promise<void>;
    getStationArtwork?(streamUrl: string): Promise<string | null>;
    getStationsNowPlaying?(streamUrls: string[]): Promise<PluginStationNowPlaying[]>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    stop(): void;
    getPlayback(): PluginPlaybackSnapshot;
    subscribe(listener: (snapshot: PluginPlaybackSnapshot) => void): () => void;
  };
  readonly files: {
    openTextFiles(options: { extensions: string[]; multiple?: boolean; maxFiles?: number; maxBytesPerFile?: number }): Promise<PluginTextFile[]>;
    readDataFile(relativePath: string): Promise<string | null>;
    writeDataFile(relativePath: string, content: string): Promise<void>;
  };
  readonly storage: {
    get<T>(key: string, fallback: T): T;
    set<T>(key: string, value: T): void;
  };
}

export type PluginModuleIcon = 'radio' | 'music' | 'list';

export interface PluginModuleViewDefinition {
  id: string;
  label: string | ((api: PluginModuleApi) => string);
  icon?: PluginModuleIcon;
  mount(container: HTMLElement, api: PluginModuleApi): void | (() => void);
}

export interface PluginModuleDefinition {
  views: PluginModuleViewDefinition[];
  onDisable?(): void | Promise<void>;
  onSettingsChanged?(settings: Readonly<Record<string, unknown>>): void | Promise<void>;
}

export interface RegisteredPluginModuleView extends Omit<PluginModuleViewDefinition, 'label'> {
  label: string;
  pluginId: string;
  tabId: `plugin:${string}`;
  api: PluginModuleApi;
}

export interface PluginModuleHostServices {
  language: 'en' | 'ru';
  playStream(pluginId: string, request: PluginStreamRequest): Promise<void>;
  getStationArtwork(streamUrl: string): Promise<string | null>;
  getStationsNowPlaying(streamUrls: string[]): Promise<PluginStationNowPlaying[]>;
  pause(pluginId: string): Promise<void>;
  resume(pluginId: string): Promise<void>;
  stop(pluginId: string): void;
  getPlayback(): PluginPlaybackSnapshot;
  subscribePlayback(listener: (snapshot: PluginPlaybackSnapshot) => void): () => void;
  openTextFiles(options: { extensions: string[]; multiple?: boolean; maxFiles?: number; maxBytesPerFile?: number }): Promise<PluginTextFile[]>;
  readPluginDataFile(pluginId: string, relativePath: string): Promise<string | null>;
  writePluginDataFile(pluginId: string, relativePath: string, content: string): Promise<void>;
  getStorageValue<T>(pluginId: string, key: string, fallback: T): T;
  setStorageValue<T>(pluginId: string, key: string, value: T): void;
}

export type PluginRuntimeState = 'stopped' | 'starting' | 'running' | 'error';
export interface PluginRuntimeEvent {
  pluginId: string;
  state: PluginRuntimeState;
  message?: string;
}

const EMPTY_PREFERENCES: PluginPreferencesFile = { plugins: {} };

export const listExternalPlugins = async (): Promise<ExternalPluginManifest[]> => {
  if (!isTauri()) return [];
  return invoke<ExternalPluginManifest[]>('list_external_plugins');
};

export const loadPluginPreferences = async (): Promise<PluginPreferencesFile> => {
  if (!isTauri()) return { ...EMPTY_PREFERENCES };
  const saved = await invoke<PluginPreferencesFile>('load_plugin_preferences');
  return saved && typeof saved.plugins === 'object' && saved.plugins !== null
    ? saved
    : { ...EMPTY_PREFERENCES };
};

export const savePluginPreferences = async (preferences: PluginPreferencesFile): Promise<void> => {
  if (!isTauri()) return;
  await invoke('save_plugin_preferences', { preferences });
};

export const openPluginsFolder = async (): Promise<void> => {
  if (!isTauri()) throw new Error('The plugins folder is available in the desktop app.');
  await invoke('open_plugins_folder');
};

export const openPluginTextFiles = (options: { extensions: string[]; multiple?: boolean; maxFiles?: number; maxBytesPerFile?: number }): Promise<PluginTextFile[]> =>
  new Promise((resolve, reject) => {
    const extensions = options.extensions
      .map(extension => extension.replace(/^\./, '').toLowerCase())
      .filter(extension => /^[a-z0-9]{1,12}$/.test(extension));
    if (!extensions.length) {
      reject(new Error('At least one valid file extension is required.'));
      return;
    }
    const requestedMaxFiles = Number.isFinite(options.maxFiles) ? Math.floor(options.maxFiles!) : 20;
    const requestedMaxBytes = Number.isFinite(options.maxBytesPerFile) ? Math.floor(options.maxBytesPerFile!) : 2 * 1024 * 1024;
    const maxFiles = Math.max(1, Math.min(50, requestedMaxFiles));
    const maxBytesPerFile = Math.max(1, Math.min(10 * 1024 * 1024, requestedMaxBytes));
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = options.multiple ?? false;
    input.accept = extensions.map(extension => `.${extension}`).join(',');
    input.onchange = async () => {
      try {
        const files = Array.from(input.files ?? []);
        if (files.length > maxFiles) throw new Error(`Choose no more than ${maxFiles} files at a time.`);
        if (files.some(file => file.size > maxBytesPerFile)) {
          throw new Error(`Each selected file must be at most ${Math.ceil(maxBytesPerFile / 1024 / 1024)} MB.`);
        }
        resolve(await Promise.all(files.map(async file => ({ name: file.name, text: await file.text() }))));
      } catch (error) {
        reject(error);
      }
    };
    input.oncancel = () => resolve([]);
    input.click();
  });

const workerBootstrap = String.raw`
let plugin = null;
let settings = {};
let api = null;
const send = (type, payload = {}) => self.postMessage({ type, ...payload });
const safeError = error => error instanceof Error ? error.message : String(error);
self.registerPlugin = candidate => {
  if (!candidate || typeof candidate !== 'object') throw new Error('registerPlugin expects an object');
  plugin = candidate;
};
const callHook = async (name, ...args) => {
  if (typeof plugin?.[name] !== 'function') return;
  try {
    await plugin[name](...args, api);
  } catch (error) {
    send('error', { message: name + ': ' + safeError(error) });
  }
};
self.onmessage = async event => {
  const message = event.data || {};
  if (message.type === 'init') {
    settings = message.settings && typeof message.settings === 'object' ? message.settings : {};
    api = Object.freeze({
      apiVersion: 1,
      getSettings: () => ({ ...settings }),
      log: (...values) => send('log', { message: values.map(value => String(value)).join(' ') }),
    });
    try {
      const sourceUrl = URL.createObjectURL(new Blob([message.source || ''], { type: 'text/javascript' }));
      try { importScripts(sourceUrl); } finally { URL.revokeObjectURL(sourceUrl); }
      if (!plugin) throw new Error('Plugin entry did not call registerPlugin(...)');
      if (typeof plugin.onEnable === 'function') await plugin.onEnable(api);
      send('ready');
    } catch (error) {
      send('error', { message: safeError(error) });
    }
    return;
  }
  if (message.type === 'playback') {
    await callHook('onPlaybackChanged', message.snapshot);
    return;
  }
  if (message.type === 'settings') {
    settings = message.settings && typeof message.settings === 'object' ? message.settings : {};
    await callHook('onSettingsChanged', { ...settings });
    return;
  }
  if (message.type === 'dispose') {
    await callHook('onDisable');
    send('disabled');
    self.close();
  }
};
`;

class ExternalPluginRuntime {
  private workers = new Map<string, { worker: Worker; manifest: ExternalPluginManifest; workerUrl: string | null }>();
  private modules = new Map<string, { manifest: ExternalPluginManifest; definition: PluginModuleDefinition; api: PluginModuleApi; updateSettings(settings: Record<string, unknown>): void }>();
  private listeners = new Set<(event: PluginRuntimeEvent) => void>();
  private viewListeners = new Set<(views: RegisteredPluginModuleView[]) => void>();
  private playbackListeners = new Set<(snapshot: PluginPlaybackSnapshot) => void>();
  private hostServices: PluginModuleHostServices | null = null;
  private playbackSnapshot: PluginPlaybackSnapshot = { track: null, isPlaying: false, currentTime: 0 };
  private lastPlaybackDispatchKey = '';
  private lastPlaybackDispatchAt = 0;

  configureHostServices(services: PluginModuleHostServices): void {
    const languageChanged = this.hostServices?.language !== services.language;
    this.hostServices = services;
    if (languageChanged && this.modules.size > 0) queueMicrotask(() => this.publishViews());
  }

  subscribe(listener: (event: PluginRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeViews(listener: (views: RegisteredPluginModuleView[]) => void): () => void {
    this.viewListeners.add(listener);
    listener(this.getModuleViews());
    return () => this.viewListeners.delete(listener);
  }

  getPlaybackSnapshot(): PluginPlaybackSnapshot {
    return this.playbackSnapshot;
  }

  getModuleViews(): RegisteredPluginModuleView[] {
    return [...this.modules.values()].flatMap(({ manifest, definition, api }) =>
      definition.views.map(view => {
        let label = manifest.name;
        try {
          const candidate = typeof view.label === 'function' ? view.label(api) : view.label;
          if (typeof candidate === 'string' && candidate.trim()) label = candidate.trim().slice(0, 100);
        } catch (error) {
          console.error(`[Arachnid plugin: ${manifest.id}] view label failed`, error);
        }
        return {
          ...view,
          label,
          pluginId: manifest.id,
          tabId: `plugin:${manifest.id}/${view.id}` as `plugin:${string}`,
          api,
        };
      }),
    );
  }

  private publishViews(): void {
    const views = this.getModuleViews();
    this.viewListeners.forEach(listener => {
      try { listener(views); } catch (error) { console.error('Plugin view listener failed:', error); }
    });
  }

  reportModuleError(pluginId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.notify({ pluginId, state: 'error', message });
  }

  private notify(event: PluginRuntimeEvent): void {
    this.listeners.forEach(listener => {
      try { listener(event); } catch (error) { console.error('Plugin runtime listener failed:', error); }
    });
  }

  private workerPlaybackSnapshot(snapshot: PluginPlaybackSnapshot): PluginPlaybackSnapshot {
    return {
      track: snapshot.track ? {
        title: snapshot.track.title,
        artist: snapshot.track.artist,
        album: snapshot.track.album,
        duration: snapshot.track.duration,
      } : null,
      isPlaying: snapshot.isPlaying,
      currentTime: snapshot.currentTime,
    };
  }

  async start(manifest: ExternalPluginManifest, settings: Record<string, unknown>): Promise<void> {
    await this.stop(manifest.id);
    if (!isTauri()) throw new Error('External plugins can only run in the desktop app.');
    this.notify({ pluginId: manifest.id, state: 'starting' });
    let workerUrl: string | null = null;
    try {
      const source = await invoke<string>('read_external_plugin_source', {
        pluginId: manifest.id,
        expectedFingerprint: manifest.fingerprint,
      });
      if (manifest.runtime === 'module') {
        await this.startModule(manifest, settings, source);
        return;
      }
      workerUrl = URL.createObjectURL(new Blob([workerBootstrap], { type: 'text/javascript' }));
      const worker = new Worker(workerUrl, { name: `Arachnid plugin: ${manifest.id}` });
      const instance = { worker, manifest, workerUrl };
      this.workers.set(manifest.id, instance);
      workerUrl = null;
      const releaseWorkerUrl = () => {
        if (instance.workerUrl) {
          URL.revokeObjectURL(instance.workerUrl);
          instance.workerUrl = null;
        }
      };
      worker.onmessage = event => {
        const message = event.data as { type?: string; message?: string };
        if (message.type === 'ready') {
          releaseWorkerUrl();
          this.notify({ pluginId: manifest.id, state: 'running' });
          if (manifest.permissions.includes('playback.read')) {
            worker.postMessage({ type: 'playback', snapshot: this.workerPlaybackSnapshot(this.playbackSnapshot) });
          }
        } else if (message.type === 'error') {
          releaseWorkerUrl();
          this.notify({ pluginId: manifest.id, state: 'error', message: message.message || 'Plugin error' });
        } else if (message.type === 'log') {
          console.info(`[Arachnid plugin: ${manifest.id}]`, message.message || '');
          this.notify({ pluginId: manifest.id, state: 'running', message: message.message || '' });
        } else if (message.type === 'disabled') {
          this.notify({ pluginId: manifest.id, state: 'stopped' });
        }
      };
      worker.onerror = event => {
        releaseWorkerUrl();
        this.notify({ pluginId: manifest.id, state: 'error', message: event.message || 'Plugin worker failed' });
      };
      worker.postMessage({ type: 'init', source, settings });
    } catch (error) {
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      const message = error instanceof Error ? error.message : String(error);
      this.notify({ pluginId: manifest.id, state: 'error', message });
      throw error;
    }
  }

  private async startModule(manifest: ExternalPluginManifest, settings: Record<string, unknown>, source: string): Promise<void> {
    if (!this.hostServices) throw new Error('Plugin module host API is not initialized.');
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
      const loaded = await import(/* @vite-ignore */ url) as { activate?: (api: PluginModuleApi) => PluginModuleDefinition | Promise<PluginModuleDefinition> };
      if (typeof loaded.activate !== 'function') throw new Error('Module entry must export activate(api).');
      const services = this.hostServices;
      const permissions = new Set(manifest.permissions);
      const requirePermission = (permission: string) => {
        if (!permissions.has(permission)) throw new Error(`Plugin permission '${permission}' was not granted.`);
      };
      const validateStorageKey = (key: string) => {
        if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
          throw new Error('Plugin storage keys must be 1–64 ASCII letters, digits, hyphens or underscores.');
        }
      };
      const validatePluginDataPath = (relativePath: string) => {
        if (typeof relativePath !== 'string' || relativePath.length > 240 || relativePath.includes('\\')
          || relativePath.startsWith('/') || relativePath.split('/').some(part => !part || part === '.' || part === '..' || part.length > 120 || /[\u0000-\u001f:]/.test(part))) {
          throw new Error('Plugin data paths must be safe relative paths under 240 characters.');
        }
      };
      let currentSettings: Readonly<Record<string, unknown>> = Object.freeze({ ...settings });
      const runtime = this;
      const apiValue: Record<string, unknown> = {
        apiVersion: 2 as const,
        pluginId: manifest.id,
        player: Object.freeze({
          playStream: (request: PluginStreamRequest) => {
            requirePermission('player.stream');
            if (!request || typeof request !== 'object' || typeof request.url !== 'string' || request.url.length > 2048
              || /[\u0000-\u0020\\]/.test(request.url)) {
              throw new Error('A stream request must contain a valid URL no longer than 2048 characters.');
            }
            let url: URL;
            try { url = new URL(request.url); } catch { throw new Error('The stream URL is invalid.'); }
            if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
              throw new Error('Only direct HTTP/HTTPS stream URLs without embedded credentials are supported.');
            }
            if (typeof request.title !== 'string' || !request.title.trim() || request.title.length > 160) {
              throw new Error('A stream title must contain 1–160 characters.');
            }
            for (const field of [request.artist, request.album, request.itemId]) {
              if (field !== undefined && (typeof field !== 'string' || field.length > 160)) {
                throw new Error('Stream metadata fields must be strings no longer than 160 characters.');
              }
            }
            if (request.artwork !== undefined && (typeof request.artwork !== 'string' || request.artwork.length > 8192)) {
              throw new Error('Stream artwork must be a string no longer than 8192 characters.');
            }
            return services.playStream(manifest.id, { ...request, url: url.href, title: request.title.trim() });
          },
          getStationArtwork: streamUrl => {
            requirePermission('player.stream');
            if (typeof streamUrl !== 'string' || streamUrl.length > 2048) return Promise.resolve(null);
            let url: URL;
            try { url = new URL(streamUrl); } catch { return Promise.resolve(null); }
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return Promise.resolve(null);
            return services.getStationArtwork(url.href);
          },
          getStationsNowPlaying: streamUrls => {
            requirePermission('player.stream');
            if (!Array.isArray(streamUrls)) return Promise.resolve([]);
            const validUrls = [...new Set(streamUrls.filter((streamUrl): streamUrl is string => {
              if (typeof streamUrl !== 'string' || streamUrl.length > 2048) return false;
              try {
                const url = new URL(streamUrl);
                return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
              } catch { return false; }
            }))].slice(0, 64);
            return services.getStationsNowPlaying(validUrls);
          },
          pause: () => { requirePermission('player.control'); return services.pause(manifest.id); },
          resume: () => { requirePermission('player.control'); return services.resume(manifest.id); },
          stop: () => { requirePermission('player.control'); services.stop(manifest.id); },
          getPlayback: () => {
            requirePermission('playback.read');
            return services.getPlayback();
          },
          subscribe: (listener: (snapshot: PluginPlaybackSnapshot) => void) => {
            requirePermission('playback.read');
            return services.subscribePlayback(listener);
          },
        }),
        files: Object.freeze({
          openTextFiles: options => {
            requirePermission('files.openTextFiles');
            return services.openTextFiles(options);
          },
          readDataFile: relativePath => {
            requirePermission('files.pluginData');
            validatePluginDataPath(relativePath);
            return services.readPluginDataFile(manifest.id, relativePath);
          },
          writeDataFile: (relativePath, content) => {
            requirePermission('files.pluginData');
            validatePluginDataPath(relativePath);
            if (typeof content !== 'string' || new TextEncoder().encode(content).byteLength > 2_000_000) {
              throw new Error('Plugin data files must contain text no larger than 2 MB.');
            }
            return services.writePluginDataFile(manifest.id, relativePath, content);
          },
        }),
        storage: Object.freeze({
          get: <T,>(key: string, fallback: T): T => {
            requirePermission('storage');
            validateStorageKey(key);
            return services.getStorageValue(manifest.id, key, fallback);
          },
          set: <T,>(key: string, value: T): void => {
            requirePermission('storage');
            validateStorageKey(key);
            let serialized: string | undefined;
            try { serialized = JSON.stringify(value); } catch { throw new Error('Plugin storage values must be JSON-serializable.'); }
            if (serialized === undefined || serialized.length > 1_000_000) {
              throw new Error('Plugin storage values must be JSON-serializable and no larger than 1 MB.');
            }
            services.setStorageValue(manifest.id, key, JSON.parse(serialized) as T);
          },
        }),
      };
      Object.defineProperties(apiValue, {
        language: { enumerable: true, get: () => runtime.hostServices?.language ?? services.language },
        settings: { enumerable: true, get: () => currentSettings },
      });
      const api = Object.freeze(apiValue) as unknown as PluginModuleApi;
      const definition = await loaded.activate(api);
      if (!definition || !Array.isArray(definition.views) || definition.views.length === 0 || definition.views.length > 16) {
        throw new Error('Plugin activate(api) must return between 1 and 16 views.');
      }
      const viewIds = new Set<string>();
      for (const view of definition.views) {
        if (!view || typeof view.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(view.id)
          || viewIds.has(view.id)
          || !(typeof view.label === 'string' || typeof view.label === 'function')
          || (typeof view.label === 'string' && (!view.label.trim() || view.label.length > 100))
          || (view.icon !== undefined && !['radio', 'music', 'list'].includes(view.icon))
          || typeof view.mount !== 'function') {
          throw new Error('Plugin view definition is invalid.');
        }
        viewIds.add(view.id);
      }
      const updateSettings = (nextSettings: Record<string, unknown>) => {
        currentSettings = Object.freeze({ ...nextSettings });
        void Promise.resolve(definition.onSettingsChanged?.(currentSettings)).catch(error => {
          this.reportModuleError(manifest.id, error);
        });
      };
      this.modules.set(manifest.id, { manifest, definition, api, updateSettings });
      this.publishViews();
      this.notify({ pluginId: manifest.id, state: 'running' });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async stop(pluginId: string): Promise<void> {
    const module = this.modules.get(pluginId);
    if (module) {
      this.modules.delete(pluginId);
      this.publishViews();
      this.hostServices?.stop(pluginId);
      try {
        await module.definition.onDisable?.();
      } catch (error) {
        console.error(`[Arachnid plugin: ${pluginId}] onDisable failed`, error);
      }
      this.notify({ pluginId, state: 'stopped' });
    }
    const instance = this.workers.get(pluginId);
    if (!instance) {
      if (!module) this.notify({ pluginId, state: 'stopped' });
      return;
    }
    this.workers.delete(pluginId);
    await new Promise<void>(resolve => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (instance.workerUrl) {
          URL.revokeObjectURL(instance.workerUrl);
          instance.workerUrl = null;
        }
        instance.worker.terminate();
        resolve();
      };
      const timeout = window.setTimeout(cleanup, 300);
      instance.worker.addEventListener('message', event => {
        if ((event.data as { type?: string }).type !== 'disabled') return;
        window.clearTimeout(timeout);
        cleanup();
      });
      instance.worker.postMessage({ type: 'dispose' });
    });
    this.notify({ pluginId, state: 'stopped' });
  }

  updatePlayback(snapshot: PluginPlaybackSnapshot) {
    this.playbackSnapshot = snapshot;
    this.playbackListeners.forEach(listener => {
      try { listener(snapshot); } catch (error) { console.error('Plugin playback listener failed:', error); }
    });
    const track = snapshot.track;
    const dispatchKey = JSON.stringify([
      track?.title ?? '',
      track?.artist ?? '',
      track?.album ?? '',
      track?.duration ?? 0,
      snapshot.isPlaying,
      snapshot.pluginId ?? null,
      snapshot.itemId ?? null,
    ]);
    const now = Date.now();
    if (dispatchKey === this.lastPlaybackDispatchKey && now - this.lastPlaybackDispatchAt < 5000) return;
    this.lastPlaybackDispatchKey = dispatchKey;
    this.lastPlaybackDispatchAt = now;
    this.workers.forEach(({ worker, manifest }) => {
      if (manifest.permissions.includes('playback.read')) {
        worker.postMessage({ type: 'playback', snapshot: this.workerPlaybackSnapshot(snapshot) });
      }
    });
  }

  subscribePlayback(listener: (snapshot: PluginPlaybackSnapshot) => void): () => void {
    this.playbackListeners.add(listener);
    listener(this.playbackSnapshot);
    return () => this.playbackListeners.delete(listener);
  }

  updateSettings(pluginId: string, settings: Record<string, unknown>) {
    this.workers.get(pluginId)?.worker.postMessage({ type: 'settings', settings });
    const module = this.modules.get(pluginId);
    if (module) module.updateSettings(settings);
  }

  async stopAll() {
    await Promise.all([...this.workers.keys(), ...this.modules.keys()].map(pluginId => this.stop(pluginId)));
  }
}

export const externalPluginRuntime = new ExternalPluginRuntime();
