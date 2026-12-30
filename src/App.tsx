import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, startTransition } from 'react';
import { Track, TrackDetails, TrackSummary, Playlist, PlaylistFolder, PlaylistGroup, ThemeMode, FadeMode, FolderCoverType, DiscordCoverHost, DiscordFallbackIcon } from './types/music';
import { TitleBar } from './components/TitleBar';
import { TopBar, MainViewType } from './components/TopBar';
import { TrackTable } from './components/TrackTable';
import { NowPlayingBar } from './components/NowPlayingBar';
import { PlaylistsGridView } from './components/PlaylistsGridView';
import { PlaylistDetailCover } from './components/PlaylistDetailCover';
import { AlbumsGridView } from './components/AlbumsGridView';
import { ArtistsGridView } from './components/ArtistsGridView';
import { GenresGridView } from './components/GenresGridView';
import { QueueDrawer } from './components/QueueDrawer';
import { BatchTagEditorModal } from './components/BatchTagEditorModal';
import { EqualizerModal } from './components/EqualizerModal';
import { SettingsModal, ColorSchemeMode } from './components/SettingsModal';
import { DragDropOverlay } from './components/DragDropOverlay';
import { ContextMenu } from './components/ContextMenu';
import { PlaylistContextMenu } from './components/PlaylistContextMenu';
import { FolderContextMenu } from './components/FolderContextMenu';
import { CreatePlaylistModal } from './components/CreatePlaylistModal';
import { CreateFolderModal } from './components/CreateFolderModal';
import { CreateGroupModal } from './components/CreateGroupModal';
import { RenamePlaylistModal } from './components/RenamePlaylistModal';
import { RenameItemModal } from './components/RenameItemModal';
import { ConfirmationModal } from './components/ConfirmationModal';
import { TrackDetailsModal } from './components/TrackDetailsModal';
import { LyricsModal } from './components/LyricsModal';
import { MissingTracksModal } from './components/MissingTracksModal';
import { audioEngine } from './services/audioEngine';
import { fetchAzuraCastNowPlaying, fetchAzuraCastNowPlayingBatch, getAzuraCastNowPlayingUrl, parseRadioStreamTitle } from './services/radioStreamMetadata';
import { hydrateTrackDetails, libraryRepository } from './services/libraryRepository';
import type { LibraryCollectionGroup, LibraryCollectionKind } from './services/libraryCollectionIndex';
import { discordRpc } from './services/discordRpc';
import { getAudioFormatFromPath, parseAudioFile } from './services/tagEditor';
import { 
  DEFAULT_SEED_COLOR, 
  generateM3Palette, 
  generateCustomOrBuiltinPalette,
  applyM3ThemeToDOM, 
  extractDominantColor,
  getWindowsAccentColor,
  injectCustomThemeCss,
  applyCustomPaletteToDOM,
  applyCustomTogglesToDOM,
  clearCustomThemeClasses
} from './theme/material3';
import { CustomThemeInfo, ThemeContent } from './types/theme';
import { AppLanguage, detectSystemLanguage } from './i18n';
import { isNewerVersion, CURRENT_APP_VERSION } from './utils/version';
import { getFolderIconComponent } from './theme/folderIcons';
import { getFolderTrackIds } from './services/folderPlayback';
import { BoundedIndexedCache } from './services/boundedIndexedCache';
import { logger } from './services/logger';
import { coverVariantUrl, isCachedCoverUrl } from './utils/coverArt';
import { buildLibraryScanPathPlan } from './services/libraryScanPaths';
import { getTrackTableRangeForViewport, preserveTrackTableScrollAfterDelete } from './utils/trackTableScroll';
import { arePlaylistDurationMapsEqual } from './utils/playlistDurations';
import { externalPluginRuntime, openPluginTextFiles } from './services/pluginManager';
import type { PluginModuleHostServices, PluginStationNowPlaying, PluginStreamRequest, RegisteredPluginModuleView } from './services/pluginManager';
import { PluginModuleHostView } from './components/PluginModuleHostView';
import { DEFAULT_KEYBOARD_SHORTCUTS, KeyboardShortcuts, matchesShortcut, normalizeKeyboardShortcuts } from './services/keyboardShortcuts';
import { isTauri, convertFileSrc, invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { LYRICS_WINDOW_EVENTS } from './utils/lyricsWindowEvents';
import type { LyricsWindowAction, LyricsWindowPayload, LyricsWindowProgress } from './utils/lyricsWindowEvents';
import { TRACK_DETAILS_WINDOW_EVENTS } from './utils/trackDetailsWindowEvents';
import type { TrackDetailsWindowAction, TrackDetailsWindowPayload } from './utils/trackDetailsWindowEvents';
import { EQUALIZER_WINDOW_EVENTS } from './utils/equalizerWindowEvents';
import type { EqualizerWindowAction, EqualizerWindowPayload } from './utils/equalizerWindowEvents';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { currentMonitor } from '@tauri-apps/api/window';
import { LogicalSize, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/dpi';
import { MiniPlayer } from './components/MiniPlayer';
import type { MiniLyricsTrack } from './components/MiniLyricsPane';
import { ArrowLeft, Play, Disc3, Mic2, Tag, Trash2, ListMusic, Radio, Music } from 'lucide-react';

const MINI_WINDOW_WIDTH = 320;
const MINI_WINDOW_HEIGHT = 560;
const MINI_WINDOW_WITH_LYRICS_WIDTH = 620;
const WINDOW_MODE_FADE_MS = 150;
const WINDOW_MODE_RESIZE_MS = 220;

type NativeLibraryScanResult = {
  scanned: number;
  replacements: Array<{ importedId: string; retainedId: string }>;
};

const waitForDelay = (duration: number) => new Promise<void>(resolve => window.setTimeout(resolve, duration));

const waitForAnimationFrames = async (count: number) => {
  for (let frame = 0; frame < count; frame += 1) {
    await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
  }
};

const waitForWindowModeFade = async () => {
  // Let React commit and the browser start the CSS transition before the matching timer.
  await waitForAnimationFrames(2);
  await waitForDelay(WINDOW_MODE_FADE_MS);
};

const getCenteredBounds = async (width: number, height: number) => {
  const monitor = await currentMonitor().catch(() => null);
  if (!monitor) return null;

  const size = new PhysicalSize(
    Math.round(width * monitor.scaleFactor),
    Math.round(height * monitor.scaleFactor),
  );
  const workArea = monitor.workArea;
  const position = new PhysicalPosition(
    workArea.position.x + Math.max(0, Math.round((workArea.size.width - size.width) / 2)),
    workArea.position.y + Math.max(0, Math.round((workArea.size.height - size.height) / 2)),
  );
  return { size, position };
};

const animateWindowBounds = async (
  win: ReturnType<typeof getCurrentWebviewWindow>,
  targetSize: PhysicalSize,
  targetPosition: PhysicalPosition,
  duration = WINDOW_MODE_RESIZE_MS,
) => {
  const [startSize, startPosition] = await Promise.all([win.innerSize(), win.outerPosition()]);
  const startedAt = performance.now();
  let progress = 0;

  while (progress < 1) {
    await waitForAnimationFrames(1);
    progress = Math.min(1, (performance.now() - startedAt) / duration);
    const eased = progress < 0.5
      ? 4 * progress * progress * progress
      : 1 - Math.pow(-2 * progress + 2, 3) / 2;
    const size = new PhysicalSize(
      Math.round(startSize.width + (targetSize.width - startSize.width) * eased),
      Math.round(startSize.height + (targetSize.height - startSize.height) * eased),
    );
    const position = new PhysicalPosition(
      Math.round(startPosition.x + (targetPosition.x - startPosition.x) * eased),
      Math.round(startPosition.y + (targetPosition.y - startPosition.y) * eased),
    );
    await Promise.all([win.setSize(size), win.setPosition(position)]);
  }
};

const INITIAL_PLAYLISTS: Playlist[] = [
  {
    id: 'pl_favorites',
    name: 'Избранное',
    description: 'Треки, отмеченные сердечком',
    icon: 'heart',
    trackIds: [],
    isSystem: true,
  },
];

const DEFAULT_NAVIGATION_TAB_ORDER: MainViewType[] = ['tracks', 'playlists', 'albums', 'artists', 'favorites', 'genres'];
const isMainViewType = (id: string): id is MainViewType => DEFAULT_NAVIGATION_TAB_ORDER.includes(id as MainViewType);
const isPluginViewId = (id: string): boolean => id.startsWith('plugin:');

const normalizeNavigationTabOrder = (value: unknown): string[] => {
  const ids = Array.isArray(value)
    ? Array.from(new Set(value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
    : [...DEFAULT_NAVIGATION_TAB_ORDER];
  if (ids.length === 0) return [...DEFAULT_NAVIGATION_TAB_ORDER];
  if (!ids.some(isMainViewType)) ids.unshift('tracks');
  return ids;
};

interface StoredThemeCache {
  themeMode?: ThemeMode;
  colorSchemeMode?: ColorSchemeMode;
  seedColor?: string;
  secondarySeedColor?: string;
  appTheme?: string;
  language?: AppLanguage;
}

const getStoredThemeCache = (): StoredThemeCache => {
  try {
    const raw = localStorage.getItem('arachnid_theme_cache');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.appTheme === 'discord' || parsed.appTheme === 'telegram' || parsed.appTheme === 'cyberpunk') {
        parsed.appTheme = 'default';
      }
      return parsed;
    }
  } catch (_) {}
  return {};
};

const initialThemeCache = getStoredThemeCache();

export const normalizeTrackPath = (p?: string | null): string => {
  if (!p) return '';
  return p.trim().replace(/\\/g, '/').toLowerCase();
};

const isPathWithinRoot = (path?: string | null, root?: string | null): boolean => {
  const normalizedPath = normalizeTrackPath(path).replace(/\/+$/, '');
  const normalizedRoot = normalizeTrackPath(root).replace(/\/+$/, '');
  return Boolean(normalizedRoot) && (normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`));
};

const isPersistedTrackEqual = (left: Track, right: Track): boolean => {
  const fields: Array<keyof Track> = [
    'path', 'title', 'artist', 'album', 'duration', 'coverArt', 'genre', 'year',
    'trackNumber', 'trackTotal', 'bitrate', 'format', 'fileSize', 'dateAdded',
    'playCount', 'isFavorite', 'isMissing',
  ];
  return fields.every(field => left[field] === right[field]);
};

const hydrateNativeSummaryRows = (rows: TrackSummary[]): Track[] => rows.map(row => {
  const coverArt = row.coverArt && !row.coverArt.startsWith('http') && !row.coverArt.startsWith('data:') && !isCachedCoverUrl(row.coverArt)
    ? convertFileSrc(row.coverArt)
    : row.coverArt;
  return {
    ...row,
    src: row.path ? convertFileSrc(row.path) : row.src,
    coverArt,
    format: row.format || getAudioFormatFromPath(row.path || row.src),
  };
});

const toTrackSummary = (track: Track): TrackSummary => {
  const {
    lyrics: _lyrics,
    isInstrumental: _isInstrumental,
    localFile: _localFile,
    composer: _composer,
    contentGroup: _contentGroup,
    comment: _comment,
    conductor: _conductor,
    lyricist: _lyricist,
    customTags: _customTags,
    ...summary
  } = track;
  return summary;
};

export const appendUniqueTracks = (existingList: Track[], incoming: Track[]): Track[] => {
  if (!incoming || incoming.length === 0) return existingList;
  const existingPaths = new Set(existingList.map(t => normalizeTrackPath(t.path)).filter(Boolean));
  const existingIds = new Set(existingList.map(t => t.id));
  const existingKeys = new Set(existingList.map(t => `${t.title.trim().toLowerCase()}|||${t.artist.trim().toLowerCase()}`));

  const toAppend: Track[] = [];
  for (const t of incoming) {
    const norm = normalizeTrackPath(t.path);
    const key = `${t.title.trim().toLowerCase()}|||${t.artist.trim().toLowerCase()}`;
    if (existingIds.has(t.id)) continue;
    if (norm && existingPaths.has(norm)) continue;
    if (key !== '|||' && key !== 'unknown|||unknown artist' && existingKeys.has(key)) continue;

    if (norm) existingPaths.add(norm);
    if (t.id) existingIds.add(t.id);
    if (key !== '|||' && key !== 'unknown|||unknown artist') existingKeys.add(key);
    toAppend.push(t);
  }
  if (toAppend.length === 0) return existingList;
  return [...existingList, ...toAppend];
};

export const App: React.FC = () => {
  // Library & Content State (No dummy stubs)
  const [tracks, setTracks] = useState<TrackSummary[]>([]);
  const [nativeTrackTotal, setNativeTrackTotal] = useState(0);
  const [nativeCatalogRevision, setNativeCatalogRevision] = useState(0);
  const [nativeTrackIndices, setNativeTrackIndices] = useState<number[]>([]);
  const [nativePlaylistCovers, setNativePlaylistCovers] = useState<Record<string, string[]>>({});
  const [nativePlaylistDurations, setNativePlaylistDurations] = useState<Record<string, number>>({});
  const [nativePlaylistCoverResolution, setNativePlaylistCoverResolution] = useState<{ key: string; loaded: boolean; error?: boolean } | null>(null);
  const [nativeFavoriteOrderIds, setNativeFavoriteOrderIds] = useState<string[] | null>(null);
  const [filteredOrderedTrackIds, setFilteredOrderedTrackIds] = useState<{
    source: string[];
    query: string;
    sortBy: string;
    descending: boolean;
    catalogRevision: number;
    ids: string[];
  } | null>(null);
  const [nativePageLoading, setNativePageLoading] = useState(false);
  const [nativeTrackPageLoaded, setNativeTrackPageLoaded] = useState(false);
  const [databaseCollectionGroups, setDatabaseCollectionGroups] = useState<LibraryCollectionGroup[] | null>(null);
  const [databaseCollectionGroupsError, setDatabaseCollectionGroupsError] = useState(false);
  const [databaseCollectionGroupsKey, setDatabaseCollectionGroupsKey] = useState<{
    kind: LibraryCollectionKind;
    language: string;
    searchQuery: string;
    isolatedTrackIds: Set<string>;
  } | null>(null);
  const nativePageOffsetRef = useRef(0);
  const nativePageGenerationRef = useRef(0);
  const nativeRangeRequestRef = useRef(0);
  const nativeTrackRangeCacheRef = useRef(new BoundedIndexedCache<TrackSummary>({ maxItems: 128 }));
  const nativeTrackTotalRef = useRef(0);
  const nativeTrackTotalGenerationRef = useRef(-1);
  const nativeTrackTotalRequestGenerationRef = useRef(-1);
  const loadNativeTracksPageRef = useRef<((reset?: boolean, preserveViewport?: boolean) => Promise<void>) | null>(null);
  const loadNativeTracksRangeRef = useRef<((startIndex: number, endIndex: number, reset?: boolean, preserveViewport?: boolean) => Promise<void>) | null>(null);
  const skipNextNativePageResetRef = useRef(false);
  const preserveViewportOnNextNativeResetRef = useRef(false);
  const nativeCatalogRefreshPendingRef = useRef(false);
  const missingCheckRunningRef = useRef(false);
  const [playlists, setPlaylists] = useState<Playlist[]>(INITIAL_PLAYLISTS);
  const [pluginData, setPluginData] = useState<Record<string, Record<string, unknown>>>({});
  const pluginDataRef = useRef(pluginData);
  pluginDataRef.current = pluginData;
  const [pluginPlaybackError, setPluginPlaybackError] = useState<string | null>(null);
  const [modulePluginViews, setModulePluginViews] = useState<RegisteredPluginModuleView[]>(() => externalPluginRuntime.getModuleViews());
  const pluginViewIdsRef = useRef(new Set<string>());
  useEffect(() => externalPluginRuntime.subscribeViews(setModulePluginViews), []);
  const nativePlaylistCoverRequests = useMemo(() => playlists
    .filter(playlist => playlist.trackIds.length > 0)
    .map(playlist => ({ playlistId: playlist.id, trackIds: playlist.trackIds, limit: 8 }))
    .sort((left, right) => left.playlistId.localeCompare(right.playlistId)), [playlists]);
  const nativePlaylistCoverRequestKey = useMemo(() => JSON.stringify(nativePlaylistCoverRequests), [nativePlaylistCoverRequests]);
  const nativePlaylistCoversLoaded = nativePlaylistCoverResolution?.key === nativePlaylistCoverRequestKey
    && nativePlaylistCoverResolution.loaded;
  const nativePlaylistDurationsLoaded = nativePlaylistCoversLoaded && !nativePlaylistCoverResolution?.error;
  const systemFavoritesPlaylist = useMemo(() => playlists.find(playlist => playlist.id === 'pl_favorites'), [playlists]);
  const [playlistFolders, setPlaylistFolders] = useState<PlaylistFolder[]>([]);
  const [playlistGroups, setPlaylistGroups] = useState<PlaylistGroup[]>([]);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [selectedAlbum, setSelectedAlbum] = useState<string | null>(null);
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);
  const [selectedGenre, setSelectedGenre] = useState<string | null>(null);
  const [detailNavDirection, setDetailNavDirection] = useState<'forward' | 'backward'>('forward');
  const [currentView, setCurrentView] = useState<MainViewType>('tracks');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<string>('title');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [playlistReorderScrollPreserveToken, setPlaylistReorderScrollPreserveToken] = useState(0);
  const optimisticReorderedPlaylistIdsRef = useRef<string[] | null>(null);
  const optimisticReorderedCatalogRevisionRef = useRef<number | null>(null);
  const orderedNativeTrackIds = useMemo(() => {
    if (selectedPlaylistId) return playlists.find(playlist => playlist.id === selectedPlaylistId)?.trackIds ?? [];
    if (currentView === 'favorites' && sortBy === 'custom') return systemFavoritesPlaylist?.trackIds ?? [];
    return null;
  }, [selectedPlaylistId, playlists, currentView, sortBy, systemFavoritesPlaylist]);
  const readyOrderedNativeTrackIds = useMemo(() => {
    if (orderedNativeTrackIds === null) return null;
    if (filteredOrderedTrackIds?.source !== orderedNativeTrackIds
      || filteredOrderedTrackIds.query !== searchQuery.trim()
      || filteredOrderedTrackIds.sortBy !== sortBy
      || filteredOrderedTrackIds.descending !== (sortOrder === 'desc')
      || filteredOrderedTrackIds.catalogRevision !== nativeCatalogRevision) return null;
    return filteredOrderedTrackIds.ids;
  }, [orderedNativeTrackIds, filteredOrderedTrackIds, searchQuery, sortBy, sortOrder, nativeCatalogRevision]);

  // Responsive layout state
  const [windowWidth, setWindowWidth] = useState<number>(window.innerWidth);
  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  const isCompact = windowWidth < 780;

  // Multi-Selection State
  const [selectedTrackIds, setSelectedTrackIds] = useState<Set<string>>(new Set());
  const [selectedTracksList, setSelectedTracksList] = useState<Track[]>([]);
  const [pendingKeyboardTrackIndex, setPendingKeyboardTrackIndex] = useState<number | null>(null);
  const pendingKeyboardTrackIndexRef = useRef<number | null>(null);
  const pendingKeyboardScrollIndexRef = useRef<number | null>(null);
  const keyboardScrollFrameRef = useRef<number | null>(null);
  const [lastSelectedIndex, setLastSelectedIndex] = useState<number | null>(null);
  const lastSelectedIndexRef = useRef<number | null>(null);
  const selectedTrackIdsRef = useRef<Set<string>>(selectedTrackIds);
  useEffect(() => {
    selectedTrackIdsRef.current = selectedTrackIds;
  }, [selectedTrackIds]);
  useEffect(() => {
    lastSelectedIndexRef.current = lastSelectedIndex;
  }, [lastSelectedIndex]);

  const filteredTracksRef = useRef<Track[]>([]);

  // Player & Queue State
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [volume, setVolume] = useState<number>(0.85);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const volumeRef = useRef<number>(0.85);
  const isMutedRef = useRef<boolean>(false);
  const lastNonZeroVolumeRef = useRef<number>(0.85);
  const [repeatMode, setRepeatMode] = useState<'off' | 'all' | 'one'>('all');
  const [isShuffled, setIsShuffled] = useState<boolean>(false);
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueIndex, setQueueIndex] = useState<number>(0);
  const [isMiniMode, setIsMiniMode] = useState(false);
  const [closeBehavior, setCloseBehavior] = useState<'exit' | 'tray'>('exit');
  const [startupInterface, setStartupInterface] = useState<'full' | 'mini'>('full');
  const [startupDataLoaded, setStartupDataLoaded] = useState(false);
  const startupInterfaceAppliedRef = useRef(false);
  const [isWindowModeTransitioning, setIsWindowModeTransitioning] = useState(false);
  const windowModeTransitionRef = useRef(false);
  const [miniLyricsMode, setMiniLyricsMode] = useState<'closed' | 'attached' | 'detached'>('closed');
  const miniWindowRestoreRef = useRef<{ wasMaximized: boolean; width: number; height: number; x: number; y: number } | null>(null);
  const equalizerPopupRef = useRef<Window | null>(null);
  const miniLyricsChannelRef = useRef<BroadcastChannel | null>(null);
  const miniLyricsSeekHandlerRef = useRef<(time: number) => void>(() => {});
  const miniLyricsSaveHandlerRef = useRef<(trackId: string, lyrics: string, isInstrumental: boolean, lyricist?: string) => void>(() => {});
  const miniLyricsReloadHandlerRef = useRef<(trackId: string) => void>(() => {});

  // Audio output and fading settings
  const [outputDeviceId, setOutputDeviceId] = useState('default');
  const [fadeMode, setFadeMode] = useState<FadeMode>('track_change_and_pause');
  const [fadeDuration, setFadeDuration] = useState<number>(2.0);

  // Theming & M3 State
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => initialThemeCache.themeMode || 'dark');
  const [colorSchemeMode, setColorSchemeMode] = useState<ColorSchemeMode>(() => initialThemeCache.colorSchemeMode || 'dynamic');
  const [seedColor, setSeedColor] = useState<string>(() => initialThemeCache.seedColor || DEFAULT_SEED_COLOR);
  const [secondarySeedColor, setSecondarySeedColor] = useState<string>(() => initialThemeCache.secondarySeedColor || '#f72585');
  const [appTheme, setAppTheme] = useState<string>(() => initialThemeCache.appTheme || 'default');
  const [customThemesList, setCustomThemesList] = useState<CustomThemeInfo[]>([]);
  const [themePaletteColors, setThemePaletteColors] = useState<Record<string, string>>(() => {
    if (initialThemeCache.appTheme?.startsWith('custom:')) {
      const tid = initialThemeCache.appTheme.replace('custom:', '');
      try {
        const raw = localStorage.getItem(`arachnid_theme_palette_${tid}`);
        return raw ? JSON.parse(raw) : {};
      } catch (_) {}
    }
    return {};
  });
  const [themeToggles, setThemeToggles] = useState<Record<string, boolean>>(() => {
    if (initialThemeCache.appTheme?.startsWith('custom:')) {
      const tid = initialThemeCache.appTheme.replace('custom:', '');
      try {
        const raw = localStorage.getItem(`arachnid_theme_toggles_${tid}`);
        return raw ? JSON.parse(raw) : {};
      } catch (_) {}
    }
    return {};
  });

  // Language & Localization (auto-detects system language on first launch)
  const [language, setLanguage] = useState<AppLanguage>(() => initialThemeCache.language || detectSystemLanguage());
  const equalizerWindowPayloadRef = useRef<EqualizerWindowPayload>({ language });
  equalizerWindowPayloadRef.current = { language };

  // Modals & Menus
  const [isEQOpen, setIsEQOpen] = useState<boolean>(false);
  const [isEQWindowOpen, setIsEQWindowOpen] = useState<boolean>(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [hasUpdate, setHasUpdate] = useState<boolean>(false);
  const [cachedReleaseData, setCachedReleaseData] = useState<any>(null);
  const handleTrackEndedRef = useRef<() => void>(() => {});
  const [isBatchTagEditorOpen, setIsBatchTagEditorOpen] = useState<boolean>(false);
  const [isCreatePlaylistOpen, setIsCreatePlaylistOpen] = useState<boolean>(false);
  const [editingPlaylistTarget, setEditingPlaylistTarget] = useState<Playlist | null>(null);
  const [isCreateFolderOpen, setIsCreateFolderOpen] = useState<boolean>(false);
  const [editingFolderTarget, setEditingFolderTarget] = useState<PlaylistFolder | null>(null);
  const [isCreateGroupOpen, setIsCreateGroupOpen] = useState<boolean>(false);
  const [editingGroupTarget, setEditingGroupTarget] = useState<PlaylistGroup | null>(null);
  const [playlistCreationTarget, setPlaylistCreationTarget] = useState<{ folderId?: string | null; groupId?: string | null; initialTrackIds?: string[] } | null>(null);
  const [folderCreationTarget, setFolderCreationTarget] = useState<{ parentId?: string | null; groupId?: string | null } | null>(null);
  const [deleteFolderTarget, setDeleteFolderTarget] = useState<PlaylistFolder | null>(null);
  const [renameItemTarget, setRenameItemTarget] = useState<{
    isOpen: boolean;
    type: 'playlist' | 'folder' | 'group';
    item: any;
  } | null>(null);
  const [renamePlaylistTarget, setRenamePlaylistTarget] = useState<Playlist | null>(null);
  const [clearPlaylistTarget, setClearPlaylistTarget] = useState<Playlist | null>(null);
  const [deletePlaylistTarget, setDeletePlaylistTarget] = useState<Playlist | null>(null);
  const [deleteTracksTarget, setDeleteTracksTarget] = useState<string[] | null>(null);
  const [deleteFromDiskTarget, setDeleteFromDiskTarget] = useState<string[] | null>(null);
  const [trackDetailsTarget, setTrackDetailsTarget] = useState<Track | null>(null);
  const trackDetailsWindowPayloadRef = useRef<TrackDetailsWindowPayload>({ track: null, language });
  trackDetailsWindowPayloadRef.current = {
    track: trackDetailsTarget ? { ...trackDetailsTarget, localFile: undefined } : null,
    language,
  };
  const [isLyricsOpen, setIsLyricsOpen] = useState<boolean>(false);
  const [isQueueOpen, setIsQueueOpen] = useState<boolean>(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; track: Track } | null>(null);
  const [playlistContextMenu, setPlaylistContextMenu] = useState<{ x: number; y: number; playlist: Playlist } | null>(null);
  const [folderContextMenu, setFolderContextMenu] = useState<{ x: number; y: number; folder: PlaylistFolder } | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false);
  const [discordEnabled, setDiscordEnabled] = useState<boolean>(true);
  const [discordPluginEnabled, setDiscordPluginEnabled] = useState<boolean>(true);
  const [keyboardShortcuts, setKeyboardShortcuts] = useState<KeyboardShortcuts>(DEFAULT_KEYBOARD_SHORTCUTS);
  const [showDiscordButton, setShowDiscordButton] = useState<boolean>(true);
  const [discordShowPlayIcon, setDiscordShowPlayIcon] = useState<boolean>(true);
  const [discordShowPauseIcon, setDiscordShowPauseIcon] = useState<boolean>(true);
  const [discordFallbackIcon, setDiscordFallbackIcon] = useState<DiscordFallbackIcon>('disc');
  const [discordStatusMode, setDiscordStatusMode] = useState<'listening' | 'listening_app'>('listening_app');
  const [discordCustomClientId, setDiscordCustomClientId] = useState<string>('');
  const [discordCoverHost, setDiscordCoverHost] = useState<DiscordCoverHost>('auto');
  const [navigationTabOrder, setNavigationTabOrder] = useState<string[]>(DEFAULT_NAVIGATION_TAB_ORDER);
  const [hiddenPluginTabIds, setHiddenPluginTabIds] = useState<string[]>([]);
  const visibleTabs = useMemo<Record<string, boolean>>(() => ({
    tracks: navigationTabOrder.includes('tracks'),
    playlists: navigationTabOrder.includes('playlists'),
    albums: navigationTabOrder.includes('albums'),
    artists: navigationTabOrder.includes('artists'),
    favorites: navigationTabOrder.includes('favorites'),
    genres: navigationTabOrder.includes('genres'),
  }), [navigationTabOrder]);
  useEffect(() => {
    if ((isMainViewType(currentView) && navigationTabOrder.includes(currentView))
      || (pluginViewIdsRef.current.has(currentView) && !hiddenPluginTabIds.includes(currentView))) return;
    const firstAvailable = navigationTabOrder.find(isMainViewType) || 'tracks';
    setCurrentView(firstAvailable);
    setSelectedPlaylistId(null);
    setSelectedAlbum(null);
    setSelectedArtist(null);
    setSelectedGenre(null);
  }, [navigationTabOrder, currentView, hiddenPluginTabIds]);
  const [watchedFolders, setWatchedFolders] = useState<string[]>([]);
  const [libraryFolderTrackCounts, setLibraryFolderTrackCounts] = useState<{
    portable: number;
    watched: Record<string, number>;
  } | null>(null);
  const libraryFolderCountRequestRef = useRef(0);
  const [autoScanOnStartup, setAutoScanOnStartup] = useState<boolean>(true);
  const [isMissingTracksModalOpen, setIsMissingTracksModalOpen] = useState<boolean>(false);
  const [missingTracksForModal, setMissingTracksForModal] = useState<Track[]>([]);
  const hasCheckedMissingOnStartupRef = useRef<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef<number>(0);
  const isLoadedRef = useRef<boolean>(false);
  const selectedPlaylistIdRef = useRef<string | null>(null);
  const tracksRef = useRef<Track[]>(tracks);
  const previousTracksForDbRef = useRef<Track[]>([]);
  const libraryWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const currentTrackRef = useRef<Track | null>(currentTrack);
  const languageRef = useRef<AppLanguage>(language);
  const discordEnabledRef = useRef<boolean>(discordEnabled);
  const discordPluginEnabledRef = useRef<boolean>(discordPluginEnabled);
  const discordShowPlayIconRef = useRef<boolean>(discordShowPlayIcon);
  const discordShowPauseIconRef = useRef<boolean>(discordShowPauseIcon);
  const discordFallbackIconRef = useRef<DiscordFallbackIcon>(discordFallbackIcon);
  const discordStatusModeRef = useRef<'listening' | 'listening_app'>(discordStatusMode);
  const discordCustomClientIdRef = useRef<string>(discordCustomClientId);
  const discordCoverHostRef = useRef<DiscordCoverHost>(discordCoverHost);
  const lastDiscordTrackIdRef = useRef<string | null>(null);
  const lastPrevPressRef = useRef<number>(0);
  const lastTabSwitchTimeRef = useRef<number>(0);
  const pendingSeekTimeRef = useRef<number | null>(null);
  const seekDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasPlayingBeforeArrowRef = useRef<boolean>(false);

  const miniLyricsPayloadRef = useRef<LyricsWindowPayload>({
    track: currentTrack ? {
      id: currentTrack.id,
      title: currentTrack.title,
      artist: currentTrack.artist,
      lyrics: currentTrack.lyrics,
      isInstrumental: currentTrack.isInstrumental,
      lyricist: currentTrack.lyricist,
    } : null,
    currentTime,
    isPlaying,
    language,
    isMiniMode,
  });
  miniLyricsPayloadRef.current = {
    track: currentTrack ? {
      id: currentTrack.id,
      title: currentTrack.title,
      artist: currentTrack.artist,
      lyrics: currentTrack.lyrics,
      isInstrumental: currentTrack.isInstrumental,
      lyricist: currentTrack.lyricist,
    } : null,
    currentTime,
    isPlaying,
    language,
    isMiniMode,
  };

  const resizeMiniWindow = useCallback(async (width: number): Promise<boolean> => {
    if (!isTauri()) return true;
    try {
      const win = getCurrentWebviewWindow();
      await win.setResizable(false);
      await win.setSize(new LogicalSize(width, MINI_WINDOW_HEIGHT));
      return true;
    } catch (error) {
      console.warn('Unable to resize mini-player window:', error);
      return false;
    }
  }, []);

  const enterMiniMode = useCallback(async () => {
    if (isMiniMode || windowModeTransitionRef.current) return;
    if (isTauri()) {
      await invoke('sample_memory_diagnostics', { reason: 'mode-enter-mini-before' }).catch(() => {});
    }
    windowModeTransitionRef.current = true;
    setIsWindowModeTransitioning(true);
    await waitForWindowModeFade();

    if (isTauri()) {
      try {
        const win = getCurrentWebviewWindow();
        const wasMaximized = await win.isMaximized().catch(() => false);
        const [size, position] = await Promise.all([
          win.outerSize().catch(() => new PhysicalSize(1280, 820)),
          win.outerPosition().catch(() => new PhysicalPosition(0, 0)),
        ]);
        miniWindowRestoreRef.current = { wasMaximized, width: size.width, height: size.height, x: position.x, y: position.y };
        if (wasMaximized) await win.unmaximize();
        await win.setMinSize(new LogicalSize(MINI_WINDOW_WIDTH, MINI_WINDOW_HEIGHT));
        await win.setResizable(false);

        const miniWidth = miniLyricsMode === 'attached' ? MINI_WINDOW_WITH_LYRICS_WIDTH : MINI_WINDOW_WIDTH;
        const targetBounds = await getCenteredBounds(miniWidth, MINI_WINDOW_HEIGHT);
        if (targetBounds) {
          try {
            await animateWindowBounds(win, targetBounds.size, targetBounds.position);
          } catch (error) {
            console.warn('Mini-player resize animation failed; applying the target bounds directly:', error);
          }
          // Always enforce the final dimensions; intermediate animation frames are best-effort.
          await win.setSize(new LogicalSize(miniWidth, MINI_WINDOW_HEIGHT));
          await win.center();
        } else {
          await win.setSize(new LogicalSize(miniWidth, MINI_WINDOW_HEIGHT));
          await win.center();
        }
      } catch (error) {
        console.warn('Unable to animate window into mini-player mode:', error);
      }
    }

    setIsQueueOpen(false);
    setIsLyricsOpen(false);
    setIsEQOpen(false);
    setIsMiniMode(true);
    await waitForAnimationFrames(2);
    if (isTauri()) {
      try {
        await invoke('set_webview_memory_target', { lowMemory: true });
      } catch (error) {
        console.warn('Unable to lower the WebView memory target in mini-player mode:', error);
      }
    }
    setIsWindowModeTransitioning(false);
    await waitForWindowModeFade();
    windowModeTransitionRef.current = false;
    if (isTauri()) {
      await invoke('sample_memory_diagnostics', { reason: 'mode-mini-settled' }).catch(() => {});
    }
  }, [isMiniMode, miniLyricsMode]);

  const exitMiniMode = useCallback(async () => {
    if (windowModeTransitionRef.current) return;
    if (isTauri()) {
      await invoke('sample_memory_diagnostics', { reason: 'mode-exit-mini-before' }).catch(() => {});
    }
    windowModeTransitionRef.current = true;
    setIsWindowModeTransitioning(true);
    if (isTauri()) {
      try {
        await invoke('set_webview_memory_target', { lowMemory: false });
      } catch (error) {
        console.warn('Unable to restore the normal WebView memory target:', error);
      }
    }
    await waitForWindowModeFade();

    if (isTauri()) {
      try {
        const win = getCurrentWebviewWindow();
        const previous = miniWindowRestoreRef.current;
        await win.setMinSize(new LogicalSize(480, 400));
        await win.setResizable(true);

        if (previous?.wasMaximized) {
          const monitor = await currentMonitor().catch(() => null);
          if (monitor) {
            try {
              await animateWindowBounds(win, monitor.workArea.size, monitor.workArea.position);
            } catch (error) {
              console.warn('Window restore animation failed; maximizing directly:', error);
            }
          }
          // Do not let a failed tween strand the app at mini-player dimensions.
          await win.maximize();
        } else if (previous) {
          try {
            await animateWindowBounds(
              win,
              new PhysicalSize(previous.width, previous.height),
              new PhysicalPosition(previous.x, previous.y),
            );
          } catch (error) {
            console.warn('Window restore animation failed; applying the saved bounds directly:', error);
          }
          await win.setSize(new PhysicalSize(previous.width, previous.height));
          await win.setPosition(new PhysicalPosition(previous.x, previous.y));
        }
      } catch (error) {
        console.warn('Unable to animate window back to standard mode:', error);
      }
    }

    setTrackDetailsTarget(null);
    if (isTauri()) {
      try {
        await invoke('hide_track_details_window');
      } catch (error) {
        console.warn('Unable to close the track details window while leaving mini mode:', error);
      }
      try {
        await invoke('hide_equalizer_window');
      } catch (error) {
        console.warn('Unable to close the equalizer window while leaving mini mode:', error);
      }
    } else {
      if (equalizerPopupRef.current && !equalizerPopupRef.current.closed) {
        equalizerPopupRef.current.close();
      }
      equalizerPopupRef.current = null;
    }
    setIsEQWindowOpen(false);
    setIsEQOpen(false);
    setIsMiniMode(false);
    miniWindowRestoreRef.current = null;
    await waitForAnimationFrames(2);
    setIsWindowModeTransitioning(false);
    await waitForWindowModeFade();
    windowModeTransitionRef.current = false;
    if (isTauri()) {
      await invoke('sample_memory_diagnostics', { reason: 'mode-full-settled' }).catch(() => {});
    }
  }, []);

  const toggleMiniMode = useCallback(() => {
    if (isMiniMode) void exitMiniMode();
    else void enterMiniMode();
  }, [enterMiniMode, exitMiniMode, isMiniMode]);

  const attachMiniLyrics = useCallback(async () => {
    if (isTauri()) {
      try { await invoke('hide_lyrics_window'); } catch (error) {
        console.warn('Unable to hide detached lyrics window:', error);
        return;
      }
    }
    if (isMiniMode && !(await resizeMiniWindow(MINI_WINDOW_WITH_LYRICS_WIDTH))) return;
    setMiniLyricsMode('attached');
  }, [isMiniMode, resizeMiniWindow]);

  const closeMiniLyrics = useCallback(async () => {
    if (isTauri()) {
      try { await invoke('hide_lyrics_window'); } catch (error) {
        console.warn('Unable to hide detached lyrics window:', error);
        return;
      }
    }
    if (isMiniMode && !(await resizeMiniWindow(MINI_WINDOW_WIDTH))) return;
    setMiniLyricsMode('closed');
  }, [isMiniMode, resizeMiniWindow]);

  const getTrackWithDetails = useCallback(async (track: Track): Promise<Track> => {
    if (!isTauri()) return track;
    try {
      return await hydrateTrackDetails(track);
    } catch (error) {
      console.warn('Unable to load track details from SQLite:', error);
      return track;
    }
  }, []);

  const openTrackDetails = useCallback(async (track: Track) => {
    setTrackDetailsTarget(await getTrackWithDetails(track));
  }, [getTrackWithDetails]);

  const openMiniTrackDetails = useCallback(async (track: Track) => {
    setTrackDetailsTarget(await getTrackWithDetails(track));
    if (!isTauri()) return;
    try {
      await invoke('show_track_details_window');
    } catch (error) {
      console.error('Unable to open the separate track details window:', error);
    }
  }, [getTrackWithDetails]);

  const openMiniEqualizer = useCallback(async () => {
    setIsEQOpen(false);
    setIsEQWindowOpen(true);

    if (isTauri()) {
      try {
        await invoke('show_equalizer_window');
      } catch (error) {
        setIsEQWindowOpen(false);
        setIsEQOpen(true);
        console.error('Unable to open the separate equalizer window:', error);
      }
      return;
    }

    const popup = window.open(
      `${window.location.pathname}?equalizerWindow=1`,
      'arachnid-equalizer-window',
      'popup=yes,width=560,height=460,resizable=yes'
    );
    if (!popup) {
      setIsEQWindowOpen(false);
      setIsEQOpen(true);
      return;
    }
    equalizerPopupRef.current = popup;
    popup.addEventListener('beforeunload', () => {
      if (equalizerPopupRef.current === popup) equalizerPopupRef.current = null;
      setIsEQWindowOpen(false);
    }, { once: true });
  }, []);

  const openLyricsWindow = useCallback(async () => {
    const previousLyricsMode = miniLyricsMode;
    setIsLyricsOpen(false);
    setIsQueueOpen(false);
    if (isMiniMode) {
      setMiniLyricsMode('detached');
      await resizeMiniWindow(MINI_WINDOW_WIDTH);
    }

    try {
      if (isTauri()) {
        await invoke('show_lyrics_window');
      } else {
        const popup = window.open(
          `${window.location.pathname}?lyricsWindow=1`,
          'arachnid-lyrics-window',
          'popup=yes,width=440,height=700,resizable=yes'
        );
        if (!popup) throw new Error('The browser blocked the lyrics popup.');
      }
    } catch (error) {
      if (isMiniMode) {
        const fallbackMode = previousLyricsMode === 'closed' ? 'attached' : previousLyricsMode;
        setMiniLyricsMode(fallbackMode);
        if (fallbackMode === 'attached') {
          await resizeMiniWindow(MINI_WINDOW_WITH_LYRICS_WIDTH);
        }
      } else {
        setIsLyricsOpen(true);
      }
      console.error('Unable to open the separate lyrics window:', error);
    }
  }, [isMiniMode, miniLyricsMode, resizeMiniWindow]);


  useEffect(() => {
    let disposed = false;
    let unlistenReady: (() => void) | undefined;
    let unlistenAction: (() => void) | undefined;

    const sendCurrentState = () => {
      void emitTo('lyrics', LYRICS_WINDOW_EVENTS.state, miniLyricsPayloadRef.current).catch(error => {
        console.warn('Unable to synchronize the lyrics window:', error);
      });
    };

    if (isTauri()) {
      void listen<null>(LYRICS_WINDOW_EVENTS.ready, () => sendCurrentState()).then(unlisten => {
        if (disposed) unlisten();
        else unlistenReady = unlisten;
      }).catch(error => console.error('Unable to listen for the lyrics window:', error));

      void listen<LyricsWindowAction>(LYRICS_WINDOW_EVENTS.action, event => {
        const action = event.payload;
        if (action.type === 'attach') {
          void attachMiniLyrics();
        } else if (action.type === 'close') {
          void closeMiniLyrics();
        } else if (action.type === 'seek' && Number.isFinite(action.time) && action.time >= 0) {
          miniLyricsSeekHandlerRef.current(action.time);
        } else if (action.type === 'save-lyrics') {
          miniLyricsSaveHandlerRef.current(action.trackId, action.lyrics, action.isInstrumental, action.lyricist);
        } else if (action.type === 'reload-lyrics') {
          miniLyricsReloadHandlerRef.current(action.trackId);
        } else if (action.type === 'keyboard') {
          document.body.dispatchEvent(new KeyboardEvent('keydown', {
            key: action.key,
            code: action.code,
            shiftKey: action.shiftKey,
            ctrlKey: action.ctrlKey,
            metaKey: action.metaKey,
            altKey: action.altKey,
            bubbles: true,
            cancelable: true,
          }));
        }
      }).then(unlisten => {
        if (disposed) unlisten();
        else unlistenAction = unlisten;
      }).catch(error => console.error('Unable to listen for lyrics window actions:', error));

      return () => {
        disposed = true;
        unlistenReady?.();
        unlistenAction?.();
      };
    }

    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('arachnid-mini-player-lyrics');
    miniLyricsChannelRef.current = channel;
    channel.onmessage = event => {
      if (event.data?.type === 'lyrics-window-ready') {
        channel.postMessage({ type: 'state', payload: miniLyricsPayloadRef.current });
      } else if (event.data?.type === 'attach-lyrics') {
        void attachMiniLyrics();
      } else if (event.data?.type === 'close-lyrics') {
        void closeMiniLyrics();
      } else if (event.data?.type === 'seek-lyrics') {
        const time = Number(event.data.time);
        if (Number.isFinite(time) && time >= 0) miniLyricsSeekHandlerRef.current(time);
      } else if (event.data?.type === 'save-lyrics' && typeof event.data.trackId === 'string') {
        miniLyricsSaveHandlerRef.current(event.data.trackId, String(event.data.lyrics || ''), !!event.data.isInstrumental, typeof event.data.lyricist === 'string' ? event.data.lyricist : undefined);
      } else if (event.data?.type === 'reload-lyrics' && typeof event.data.trackId === 'string') {
        miniLyricsReloadHandlerRef.current(event.data.trackId);
      } else if (event.data?.type === 'lyrics-keyboard') {
        document.body.dispatchEvent(new KeyboardEvent('keydown', {
          key: event.data.key,
          code: event.data.code,
          shiftKey: !!event.data.shiftKey,
          ctrlKey: !!event.data.ctrlKey,
          metaKey: !!event.data.metaKey,
          altKey: !!event.data.altKey,
          bubbles: true,
          cancelable: true,
        }));
      }
    };
    return () => {
      channel.close();
      miniLyricsChannelRef.current = null;
    };
  }, [attachMiniLyrics, closeMiniLyrics]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlistenReady: (() => void) | undefined;
    let unlistenAction: (() => void) | undefined;

    const sendCurrentState = () => {
      void emitTo('track-details', TRACK_DETAILS_WINDOW_EVENTS.state, trackDetailsWindowPayloadRef.current).catch(() => {});
    };

    void listen<null>(TRACK_DETAILS_WINDOW_EVENTS.ready, sendCurrentState).then(unlisten => {
      if (disposed) unlisten();
      else unlistenReady = unlisten;
    }).catch(error => console.error('Unable to listen for track details window:', error));

    void listen<TrackDetailsWindowAction>(TRACK_DETAILS_WINDOW_EVENTS.action, event => {
      if (event.payload.type === 'close') {
        setTrackDetailsTarget(null);
        void invoke('hide_track_details_window').catch(error => {
          console.warn('Unable to hide track details window:', error);
        });
      }
    }).then(unlisten => {
      if (disposed) unlisten();
      else unlistenAction = unlisten;
    }).catch(error => console.error('Unable to listen for track details window actions:', error));

    return () => {
      disposed = true;
      unlistenReady?.();
      unlistenAction?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    void emitTo('track-details', TRACK_DETAILS_WINDOW_EVENTS.state, trackDetailsWindowPayloadRef.current).catch(() => {});
  }, [trackDetailsTarget, language]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlistenReady: (() => void) | undefined;
    let unlistenAction: (() => void) | undefined;

    const sendCurrentState = () => {
      void emitTo('equalizer', EQUALIZER_WINDOW_EVENTS.state, equalizerWindowPayloadRef.current).catch(() => {});
    };

    void listen<null>(EQUALIZER_WINDOW_EVENTS.ready, sendCurrentState).then(unlisten => {
      if (disposed) unlisten();
      else unlistenReady = unlisten;
    }).catch(error => console.error('Unable to listen for equalizer window:', error));

    void listen<EqualizerWindowAction>(EQUALIZER_WINDOW_EVENTS.action, event => {
      if (event.payload.type === 'close') {
        setIsEQWindowOpen(false);
        void invoke('hide_equalizer_window').catch(error => {
          console.warn('Unable to hide equalizer window:', error);
        });
      }
    }).then(unlisten => {
      if (disposed) unlisten();
      else unlistenAction = unlisten;
    }).catch(error => console.error('Unable to listen for equalizer window actions:', error));

    return () => {
      disposed = true;
      unlistenReady?.();
      unlistenAction?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    void emitTo('equalizer', EQUALIZER_WINDOW_EVENTS.state, equalizerWindowPayloadRef.current).catch(() => {});
  }, [isEQWindowOpen, language]);

  useEffect(() => {
    if (isTauri()) {
      void emitTo('lyrics', LYRICS_WINDOW_EVENTS.state, miniLyricsPayloadRef.current).catch(() => {});
    } else {
      miniLyricsChannelRef.current?.postMessage({ type: 'state', payload: miniLyricsPayloadRef.current });
    }
  }, [currentTrack, language, isMiniMode, miniLyricsMode]);

  useEffect(() => {
    const progress: LyricsWindowProgress = {
      trackId: currentTrack?.id ?? null,
      currentTime,
      isPlaying,
    };
    if (isTauri()) {
      void emitTo('lyrics', LYRICS_WINDOW_EVENTS.progress, progress).catch(() => {});
    } else {
      miniLyricsChannelRef.current?.postMessage({ type: 'progress', payload: progress });
    }
  }, [currentTrack?.id, currentTime, isPlaying]);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    discordEnabledRef.current = discordEnabled;
    discordPluginEnabledRef.current = discordPluginEnabled;
    discordShowPlayIconRef.current = discordShowPlayIcon;
    discordShowPauseIconRef.current = discordShowPauseIcon;
    discordFallbackIconRef.current = discordFallbackIcon;
    discordStatusModeRef.current = discordStatusMode;
    discordCustomClientIdRef.current = discordCustomClientId;
    discordCoverHostRef.current = discordCoverHost;
  }, [discordEnabled, discordPluginEnabled, discordShowPlayIcon, discordShowPauseIcon, discordFallbackIcon, discordStatusMode, discordCustomClientId, discordCoverHost]);

  useEffect(() => {
    selectedPlaylistIdRef.current = selectedPlaylistId;
  }, [selectedPlaylistId]);

  // Set of group IDs that are configured as isolated containers
  const isolatedGroupIds = useMemo(() => {
    return new Set(playlistGroups.filter(g => g.isIsolated).map(g => g.id));
  }, [playlistGroups]);

  // Set of folder IDs that reside inside isolated groups (direct or nested)
  const isolatedFolderIds = useMemo(() => {
    if (isolatedGroupIds.size === 0) return new Set<string>();
    const set = new Set<string>();
    playlistFolders.forEach(f => {
      if (f.groupId && isolatedGroupIds.has(f.groupId)) {
        set.add(f.id);
      }
    });
    let changed = true;
    while (changed) {
      changed = false;
      playlistFolders.forEach(f => {
        if (!set.has(f.id) && f.parentId && set.has(f.parentId)) {
          set.add(f.id);
          changed = true;
        }
      });
    }
    return set;
  }, [playlistGroups, playlistFolders, isolatedGroupIds]);

  // Set of playlist IDs belonging to isolated groups
  const isolatedPlaylistIds = useMemo(() => {
    if (isolatedGroupIds.size === 0) return new Set<string>();
    const set = new Set<string>();
    playlists.forEach(p => {
      if (p.groupId && isolatedGroupIds.has(p.groupId)) {
        set.add(p.id);
      } else if (p.folderId && isolatedFolderIds.has(p.folderId)) {
        set.add(p.id);
      }
    });
    return set;
  }, [playlists, isolatedGroupIds, isolatedFolderIds]);

  // Track IDs that belong to isolated playlists
  const isolatedTrackIds = useMemo(() => {
    if (isolatedPlaylistIds.size === 0) return new Set<string>();
    const set = new Set<string>();
    playlists.forEach(p => {
      if (isolatedPlaylistIds.has(p.id)) {
        p.trackIds.forEach(id => set.add(id));
      }
    });
    return set;
  }, [playlists, isolatedPlaylistIds]);

  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);

  const isNativeBoundedTrackView = isTauri();

  const loadNativeTracksRange = useCallback(async (startIndex: number, endIndex: number, reset = false, preserveViewport = false) => {
    if (!isTauri() || !startupDataLoaded || !isNativeBoundedTrackView) return;

    const generation = reset ? ++nativePageGenerationRef.current : nativePageGenerationRef.current;
    const requestId = ++nativeRangeRequestRef.current;
    const rangeStart = Math.max(0, Math.trunc(startIndex));
    const rangeEnd = Math.max(rangeStart, Math.trunc(endIndex));
    if (reset) {
      nativeTrackRangeCacheRef.current.clear();
      nativePageOffsetRef.current = 0;
      lastSelectedIndexRef.current = null;
      setLastSelectedIndex(null);
      pendingKeyboardTrackIndexRef.current = null;
      setPendingKeyboardTrackIndex(null);
      nativeTrackTotalGenerationRef.current = -1;
      nativeTrackTotalRequestGenerationRef.current = -1;
      if (!preserveViewport) {
        setTracks([]);
        setNativeTrackIndices([]);
        setNativeTrackTotal(0);
        nativeTrackTotalRef.current = 0;
        setNativeTrackPageLoaded(false);
        tracksRef.current = [];
      }
      // Keep the existing virtual spacer while refreshing an ordered view in place.
      // Collapsing it would clamp the viewport before the new range arrives.
      setNativePageLoading(true);
    }
    if (rangeEnd <= rangeStart) {
      if (reset && generation === nativePageGenerationRef.current) setNativePageLoading(false);
      return;
    }

    const search = searchQuery.trim();
    const descending = sortOrder === 'desc';
    const orderedTrackIds = orderedNativeTrackIds === null
      ? undefined
      : filteredOrderedTrackIds?.source === orderedNativeTrackIds
        && filteredOrderedTrackIds.query === search
        && filteredOrderedTrackIds.sortBy === sortBy
        && filteredOrderedTrackIds.descending === descending
        && filteredOrderedTrackIds.catalogRevision === nativeCatalogRevision
        ? filteredOrderedTrackIds.ids
        : undefined;
    if (orderedNativeTrackIds !== null && orderedTrackIds === undefined) {
      if (requestId === nativeRangeRequestRef.current) setNativePageLoading(false);
      return;
    }

    try {
      if (orderedTrackIds) {
        nativeTrackTotalRef.current = orderedTrackIds.length;
        nativeTrackTotalGenerationRef.current = generation;
        setNativeTrackTotal(orderedTrackIds.length);
      }

      await nativeTrackRangeCacheRef.current.loadRange(rangeStart, rangeEnd, async (offset, limit) => {
        if (orderedTrackIds) {
          return hydrateNativeSummaryRows(await libraryRepository.byIdsPage(orderedTrackIds, offset, limit));
        }

        const filterKind = selectedAlbum ? 'album' : selectedArtist ? 'artist' : selectedGenre ? 'genre' : undefined;
        const noAlbumLabel = language === 'ru' ? 'Без альбома' : 'No Album';
        const unknownArtistLabel = language === 'ru' ? 'Неизвестный исполнитель' : 'Unknown Artist';
        const noGenreLabel = language === 'ru' ? 'Без жанра' : 'No Genre';
        let filterValue = selectedAlbum || selectedArtist || selectedGenre || '';
        if ((filterKind === 'album' && filterValue === noAlbumLabel)
          || (filterKind === 'artist' && filterValue === unknownArtistLabel)
          || (filterKind === 'genre' && filterValue === noGenreLabel)) filterValue = '';
        const includeTotal = nativeTrackTotalGenerationRef.current !== generation
          && nativeTrackTotalRequestGenerationRef.current !== generation;
        if (includeTotal) nativeTrackTotalRequestGenerationRef.current = generation;
        let page: Awaited<ReturnType<typeof libraryRepository.page>>;
        try {
          page = await libraryRepository.page({
            search: searchQuery,
            sortBy: sortBy === 'custom' ? 'title' : sortBy,
            descending: sortOrder === 'desc',
            offset,
            limit,
            filterKind,
            filterValue,
            favoriteOnly: currentView === 'favorites',
            excludedIds: [...isolatedTrackIds],
            includeTotal,
          });
        } catch (error) {
          if (includeTotal && nativeTrackTotalRequestGenerationRef.current === generation) {
            nativeTrackTotalRequestGenerationRef.current = -1;
          }
          throw error;
        }
        if (includeTotal && generation === nativePageGenerationRef.current) {
          nativeTrackTotalRef.current = page.total;
          nativeTrackTotalGenerationRef.current = generation;
          setNativeTrackTotal(page.total);
        }
        return hydrateNativeSummaryRows(page.items);
      });

      if (generation !== nativePageGenerationRef.current || requestId !== nativeRangeRequestRef.current) return;
      nativeTrackRangeCacheRef.current.retainRange(rangeStart, rangeEnd);
      const { items: nextRows, indices: nextIndices } = nativeTrackRangeCacheRef.current.getIndexedRows(rangeStart, rangeEnd);
      tracksRef.current = nextRows;
      previousTracksForDbRef.current = nextRows;
      setTracks(nextRows);
      setNativeTrackIndices(nextIndices);
      setNativeTrackPageLoaded(true);
      nativePageOffsetRef.current = Math.min(nativeTrackTotalRef.current, rangeEnd);
      if (reset && orderedNativeTrackIds !== null) {
        logger.info('PLAYLIST_VIEW', `Reloaded ordered view range=${rangeStart}-${rangeEnd} rows=${nextRows.length} total=${nativeTrackTotalRef.current} generation=${generation}`);
      }
    } catch (error) {
      console.warn('Unable to load a SQLite track range:', error);
      if (orderedNativeTrackIds !== null) {
        logger.warn('PLAYLIST_VIEW', `Unable to load ordered range=${rangeStart}-${rangeEnd}: ${String(error)}`);
      }
    } finally {
      if (generation === nativePageGenerationRef.current && requestId === nativeRangeRequestRef.current) {
        setNativePageLoading(false);
      }
    }
  }, [startupDataLoaded, isNativeBoundedTrackView, selectedAlbum, selectedArtist, selectedGenre, language, searchQuery, sortBy, sortOrder, currentView, isolatedTrackIds, orderedNativeTrackIds, filteredOrderedTrackIds, nativeCatalogRevision]);

  const loadNativeTracksPage = useCallback(async (reset = false, preserveViewport = false) => {
    if (!isTauri() || !startupDataLoaded || !isNativeBoundedTrackView) return;
    if (reset && preserveViewport) {
      const container = document.querySelector('[data-track-table-scroll]') as HTMLDivElement | null;
      const range = getTrackTableRangeForViewport(
        container?.scrollTop ?? 0,
        container?.clientHeight ?? 600,
        isCompact ? 60 : 54,
      );
      await loadNativeTracksRange(range.start, range.end, true, true);
    } else if (reset) {
      await loadNativeTracksRange(0, 1, true, false);
    } else {
      await loadNativeTracksRange(nativePageOffsetRef.current, nativePageOffsetRef.current + 1);
    }
  }, [startupDataLoaded, isNativeBoundedTrackView, isCompact, loadNativeTracksRange]);

  loadNativeTracksPageRef.current = loadNativeTracksPage;
  loadNativeTracksRangeRef.current = loadNativeTracksRange;

  const refreshNativeCatalogView = useCallback(() => {
    // Re-query ordered playlist IDs after catalog writes, then reload the visible range in place.
    nativeCatalogRefreshPendingRef.current = true;
    preserveViewportOnNextNativeResetRef.current = true;
    setNativeCatalogRevision(revision => revision + 1);
  }, []);

  useEffect(() => {
    if (!isTauri() || orderedNativeTrackIds === null) {
      optimisticReorderedPlaylistIdsRef.current = null;
      optimisticReorderedCatalogRevisionRef.current = null;
      setFilteredOrderedTrackIds(null);
      return;
    }
    const query = searchQuery.trim();
    const descending = sortOrder === 'desc';
    const catalogRevision = nativeCatalogRevision;
    if (optimisticReorderedPlaylistIdsRef.current === orderedNativeTrackIds
      && optimisticReorderedCatalogRevisionRef.current === catalogRevision
      && !query
      && sortBy === 'custom'
      && !descending) {
      optimisticReorderedPlaylistIdsRef.current = null;
      optimisticReorderedCatalogRevisionRef.current = null;
      return;
    }
    optimisticReorderedPlaylistIdsRef.current = null;
    optimisticReorderedCatalogRevisionRef.current = null;
    let active = true;
    setFilteredOrderedTrackIds(null);
    void libraryRepository.orderedSubsetIds(orderedNativeTrackIds, query, sortBy, descending)
      .then(ids => {
        if (active) setFilteredOrderedTrackIds({ source: orderedNativeTrackIds, query, sortBy, descending, catalogRevision, ids });
      })
      .catch(error => {
        console.warn('Unable to filter and order SQLite track IDs:', error);
        if (active) setFilteredOrderedTrackIds({ source: orderedNativeTrackIds, query, sortBy, descending, catalogRevision, ids: [] });
      });
    return () => { active = false; };
  }, [orderedNativeTrackIds, searchQuery, sortBy, sortOrder, nativeCatalogRevision]);

  useEffect(() => {
    if (!isTauri() || !startupDataLoaded || currentView !== 'favorites' || searchQuery.trim() || sortBy === 'custom') {
      setNativeFavoriteOrderIds(null);
      return;
    }
    let active = true;
    setNativeFavoriteOrderIds(null);
    void libraryRepository.orderedIds(sortBy, sortOrder === 'desc', true)
      .then(ids => { if (active) setNativeFavoriteOrderIds(ids); })
      .catch(error => {
        console.warn('Unable to load favorite reorder IDs:', error);
        if (active) setNativeFavoriteOrderIds(null);
      });
    return () => { active = false; };
  }, [startupDataLoaded, currentView, searchQuery, sortBy, sortOrder, systemFavoritesPlaylist?.trackIds]);

  const selectNativeTrackAtIndex = useCallback(async (index: number) => {
    if (!isNativeBoundedTrackView || index < 0 || index >= nativeTrackTotal) return;
    lastSelectedIndexRef.current = index;
    setLastSelectedIndex(index);
    pendingKeyboardTrackIndexRef.current = index;
    setPendingKeyboardTrackIndex(index);
    selectedTrackIdsRef.current = new Set();
    setSelectedTrackIds(new Set());
    const rangeStart = Math.max(0, index - 12);
    const rangeEnd = Math.min(nativeTrackTotal, index + 13);
    try {
      await loadNativeTracksRange(rangeStart, rangeEnd);
      if (pendingKeyboardTrackIndexRef.current !== index) return;
      const track = nativeTrackRangeCacheRef.current.get(index);
      if (!track) return;
      const nextSelection = new Set([track.id]);
      selectedTrackIdsRef.current = nextSelection;
      setSelectedTrackIds(nextSelection);
      requestAnimationFrame(() => {
        const container = document.querySelector('[data-track-table-scroll]') as HTMLDivElement | null;
        if (!container) return;
        const renderedRow = container.querySelector(`[data-track-row-index="${index}"]`)
          || container.querySelector('[data-track-row-index]');
        const rowHeight = Number.parseFloat((renderedRow as HTMLElement | null)?.style.height ?? '') || 54;
        const rowTop = index * rowHeight;
        const rowBottom = rowTop + rowHeight;
        const viewportTop = container.scrollTop;
        const viewportBottom = viewportTop + container.clientHeight;
        if (rowTop < viewportTop) container.scrollTop = rowTop;
        else if (rowBottom > viewportBottom) container.scrollTop = rowBottom - container.clientHeight;
      });
    } finally {
      if (pendingKeyboardTrackIndexRef.current === index) {
        pendingKeyboardTrackIndexRef.current = null;
        setPendingKeyboardTrackIndex(null);
      }
    }
  }, [isNativeBoundedTrackView, nativeTrackTotal, loadNativeTracksRange]);

  // Invalidate/reload the native range cache before TrackTable's passive range effect runs.
  // Otherwise that child can read the old order, then this reset clears its just-loaded range.
  useLayoutEffect(() => {
    if (!isTauri() || !startupDataLoaded || !isNativeBoundedTrackView) return;
    if (orderedNativeTrackIds !== null && readyOrderedNativeTrackIds === null) return;
    if (skipNextNativePageResetRef.current && !nativeCatalogRefreshPendingRef.current) {
      skipNextNativePageResetRef.current = false;
      return;
    }
    if (nativeCatalogRefreshPendingRef.current) {
      nativeCatalogRefreshPendingRef.current = false;
      skipNextNativePageResetRef.current = false;
    }
    const preserveViewport = preserveViewportOnNextNativeResetRef.current;
    preserveViewportOnNextNativeResetRef.current = false;
    void loadNativeTracksPageRef.current?.(true, preserveViewport);
  }, [
    startupDataLoaded,
    isNativeBoundedTrackView,
    currentView,
    selectedPlaylistId,
    selectedAlbum,
    selectedArtist,
    selectedGenre,
    language,
    searchQuery,
    sortBy,
    sortOrder,
    orderedNativeTrackIds,
    readyOrderedNativeTrackIds,
    isolatedTrackIds,
    nativeCatalogRevision,
  ]);


  useEffect(() => {
    currentTrackRef.current = currentTrack;
  }, [currentTrack]);

  // If active track is cleared or stopped, close lyrics modal so it doesn't pop up on next track
  useEffect(() => {
    if (!currentTrack && isLyricsOpen) {
      setIsLyricsOpen(false);
    }
  }, [currentTrack, isLyricsOpen]);

  const verifyTracksExistence = useCallback(async (tracksToCheck: Track[], isInitialStartup = false) => {
    if (!isTauri() || tracksToCheck.length === 0) return;
    const paths = tracksToCheck.map(t => t.path).filter((p): p is string => Boolean(p));
    if (paths.length === 0) return;
    try {
      const results = await invoke<Record<string, boolean>>('batch_check_files_exist', { paths });
      const missingList: Track[] = [];

      for (const t of tracksToCheck) {
        if (t.path && results[t.path] === false) {
          missingList.push({ ...t, isMissing: true });
        }
      }

      setTracks(prev => {
        let changed = false;
        const updated = prev.map(t => {
          if (t.path && results[t.path] !== undefined) {
            const missing = !results[t.path];
            if (t.isMissing !== missing) {
              changed = true;
              return { ...t, isMissing: missing };
            }
          }
          return t;
        });
        return changed ? updated : prev;
      });

      if (missingList.length > 0) {
        setMissingTracksForModal(missingList);
      }

      if (isInitialStartup && missingList.length > 0 && !hasCheckedMissingOnStartupRef.current) {
        hasCheckedMissingOnStartupRef.current = true;
        setMissingTracksForModal(missingList);
        setIsMissingTracksModalOpen(true);
      }
    } catch (e) {
      console.warn('Failed to verify tracks existence:', e);
    }
  }, []);

  const verifyNativeLibraryExistence = useCallback(async (isInitialStartup = false) => {
    if (!isTauri() || missingCheckRunningRef.current) return;
    missingCheckRunningRef.current = true;
    const missingRows: TrackSummary[] = [];

    try {
      const pageSize = 500;
      const firstPage = await libraryRepository.page({
        sortBy: 'title',
        descending: false,
        offset: 0,
        limit: pageSize,
      });

      for (let offset = 0; offset < firstPage.total; offset += pageSize) {
        const page = offset === 0 ? firstPage : await libraryRepository.page({
          sortBy: 'title',
          descending: false,
          offset,
          limit: pageSize,
        });
        const paths = page.items.map(track => track.path).filter((path): path is string => Boolean(path));
        const results = paths.length > 0
          ? await invoke<Record<string, boolean>>('batch_check_files_exist', { paths })
          : {};
        const updates = new Map<string, boolean>();

        for (const track of page.items) {
          if (!track.path || typeof results[track.path] !== 'boolean') continue;
          const missing = !results[track.path];
          if (track.isMissing !== missing) updates.set(track.id, missing);
          if (missing) missingRows.push({ ...track, isMissing: true });
        }

        if (updates.size === 0) continue;
        const missingIds: string[] = [];
        const restoredIds: string[] = [];
        updates.forEach((missing, id) => (missing ? missingIds : restoredIds).push(id));
        const persistMissingStatus = (trackIds: string[], missing: boolean) => {
          if (trackIds.length === 0) return Promise.resolve();
          const write = libraryWriteQueueRef.current.catch(() => {}).then(() => libraryRepository.setMissing(trackIds, missing));
          libraryWriteQueueRef.current = write.catch(error => {
            console.warn('Unable to persist file existence status:', error);
          });
          return write;
        };
        try {
          await Promise.all([
            persistMissingStatus(missingIds, true),
            persistMissingStatus(restoredIds, false),
          ]);
        } catch (error) {
          console.warn('Unable to persist file existence status:', error);
        }

        nativeTrackRangeCacheRef.current.updateItems(track => {
          const missing = updates.get(track.id);
          return missing === undefined ? track : { ...track, isMissing: missing };
        });
        setTracks(previous => {
          let changed = false;
          const updated = previous.map(track => {
            const missing = updates.get(track.id);
            if (missing === undefined || track.isMissing === missing) return track;
            changed = true;
            return { ...track, isMissing: missing };
          });
          return changed ? updated : previous;
        });
        setCurrentTrack(previous => {
          if (!previous || !updates.has(previous.id)) return previous;
          return { ...previous, isMissing: updates.get(previous.id) };
        });
        setQueue(previous => previous.map(track => {
          const missing = updates.get(track.id);
          return missing === undefined || track.isMissing === missing ? track : { ...track, isMissing: missing };
        }));
      }

      const missingTracks = hydrateNativeSummaryRows(missingRows);
      setMissingTracksForModal(missingTracks);
      if (missingTracks.length === 0) setIsMissingTracksModalOpen(false);
      if (isInitialStartup && missingTracks.length > 0 && !hasCheckedMissingOnStartupRef.current) {
        hasCheckedMissingOnStartupRef.current = true;
        setIsMissingTracksModalOpen(true);
      }
    } catch (error) {
      console.warn('Failed to verify native library file existence:', error);
    } finally {
      missingCheckRunningRef.current = false;
    }
  }, []);

  // Load playlist and preference data; SQLite remains the native media catalog.
  useEffect(() => {
    const loadData = async () => {
      try {
        let rawJson: string | null = null;
        if (isTauri()) {
          const res = await invoke<string | null>('load_portable_data');
          rawJson = res || '{}';
        } else {
          rawJson = localStorage.getItem('arachnid_portable_data');
        }

        if (rawJson) {
          const parsed = JSON.parse(rawJson);
          const validIdMap = new Map<string, string>();
          if (isTauri()) {
            const playlistTracks: any[] = Array.isArray(parsed.tracks) ? parsed.tracks : [];
            const playlistTrackIds = new Set<string>(
              (Array.isArray(parsed.playlists) ? parsed.playlists : [])
                .flatMap((playlist: any) => Array.isArray(playlist?.trackIds) ? playlist.trackIds : [])
                .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0),
            );
            // The playlist files are the only source for playlist ID/path references.
            // SQLite remains the sole track catalog; no legacy library index is loaded.
            const playlistReferences = playlistTracks
              .filter(track => playlistTrackIds.has(track?.id)
                && typeof track?.id === 'string' && track.id && typeof track?.path === 'string' && track.path)
              .map(track => ({
                id: track.id,
                path: track.path,
                isFavorite: Boolean(track.isFavorite),
                playCount: Number.isFinite(track.playCount) ? track.playCount : 0,
                dateAdded: Number.isFinite(track.dateAdded) ? track.dateAdded : 0,
              }));
            if (playlistReferences.length > 0) {
              await invoke<number>('library_db_seed_playlist_track_references', { references: playlistReferences });
            }
            const catalogWasEmpty = await libraryRepository.count() === 0;

            const loadNativeCatalog = async (): Promise<Track[]> => {
              const page = await libraryRepository.page({ sortBy: 'title', descending: false, offset: 0, limit: 1 });
              setNativeTrackTotal(page.total);
              nativeTrackTotalRef.current = page.total;
              nativePageOffsetRef.current = page.items.length;
              return hydrateNativeSummaryRows(page.items);
            };

            const existingCount = await libraryRepository.count();
            const getScanPathPlan = async () => {
              const portableMusicPath = await invoke<string>('get_portable_music_path');
              const scanRoots = [portableMusicPath, ...(Array.isArray(parsed.watchedFolders) ? parsed.watchedFolders : [])];
              return buildLibraryScanPathPlan(scanRoots, playlistReferences.map(track => track.path));
            };
            const getScanPaths = async (): Promise<string[]> => (await getScanPathPlan()).scanPaths;
            const initialScanPathPlan = await getScanPathPlan();
            if (catalogWasEmpty) {
              // The first catalog must be populated even if future startup scans are disabled.
              const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: initialScanPathPlan.scanPaths });
              scanResult.replacements.forEach(({ importedId, retainedId }) => validIdMap.set(importedId, retainedId));
            } else if (parsed.autoScanOnStartup === false && initialScanPathPlan.uncoveredPlaylistPaths.length > 0) {
              // Index M3U files outside watched roots when automatic startup scans are disabled.
              const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: initialScanPathPlan.uncoveredPlaylistPaths });
              scanResult.replacements.forEach(({ importedId, retainedId }) => validIdMap.set(importedId, retainedId));
            }

            const hydrated = await loadNativeCatalog();
            setTracks(hydrated);
            tracksRef.current = hydrated;
            previousTracksForDbRef.current = hydrated;

            const scanBeforeStartupMissingCheck = existingCount > 0 && parsed.autoScanOnStartup !== false;
            if (!scanBeforeStartupMissingCheck) {
              // Verify only after any synchronous first-run/uncovered-path scan has finished.
              void verifyNativeLibraryExistence(true);
            } else {
              // Let the startup scan settle and reconcile moved tracks before presenting a
              // missing-files warning; otherwise stale DB paths can be reported as missing.
              window.setTimeout(async () => {
                try {
                  const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: await getScanPaths() });
                  applyNativeTrackIdReplacements(scanResult.replacements);
                  // Invalidate ordered IDs after the scan; the catalog revision waits for a fresh
                  // playlist query before the viewport-preserving table refresh runs.
                  refreshNativeCatalogView();
                  await verifyNativeLibraryExistence(true);
                } catch (error) {
                  console.warn('Startup library scan error:', error);
                }
              }, 600);
            }
          } else if (parsed.tracks && Array.isArray(parsed.tracks)) {
            // Browser fallback retains its existing local-storage schema and hydration behavior.
            const seenPaths = new Map<string, string>();
            const seenKeys = new Map<string, string>();
            const seenIds = new Set<string>();
            const cleanTracks: Track[] = [];
            for (const track of parsed.tracks) {
              const normPath = normalizeTrackPath(track.path);
              const key = `${(track.title || '').trim().toLowerCase()}|||${(track.artist || '').trim().toLowerCase()}`;
              if (normPath && seenPaths.has(normPath)) {
                validIdMap.set(track.id, seenPaths.get(normPath)!);
                continue;
              }
              if (key !== '|||' && key !== 'unknown|||unknown artist' && seenKeys.has(key)) {
                validIdMap.set(track.id, seenKeys.get(key)!);
                continue;
              }
              if (seenIds.has(track.id)) continue;
              if (normPath) seenPaths.set(normPath, track.id);
              if (key !== '|||' && key !== 'unknown|||unknown artist') seenKeys.set(key, track.id);
              seenIds.add(track.id);
              cleanTracks.push(track);
            }
            setTracks(cleanTracks);
            tracksRef.current = cleanTracks;
          }
          if (parsed.playlists && Array.isArray(parsed.playlists) && parsed.playlists.length > 0) {
            setPlaylists(parsed.playlists.map((p: Playlist) => {
              let coverArt = p.coverArt;
              if (coverArt && !coverArt.startsWith('http') && !coverArt.startsWith('data:') && !isCachedCoverUrl(coverArt) && isTauri()) {
                coverArt = convertFileSrc(coverArt);
              }
              const remapped = (p.trackIds || []).map(id => validIdMap.get(id) || id);
              const uniqueTrackIds = Array.from(new Set(remapped));
              if (p.id === 'pl_favorites') {
                return { ...p, name: 'Избранное', icon: p.icon || 'heart', coverArt, trackIds: uniqueTrackIds };
              }
              return { ...p, coverArt, trackIds: uniqueTrackIds };
            }));
          }
          if (parsed.playlistFolders && Array.isArray(parsed.playlistFolders)) {
            setPlaylistFolders(parsed.playlistFolders);
          }
          if (parsed.playlistGroups && Array.isArray(parsed.playlistGroups)) {
            setPlaylistGroups(parsed.playlistGroups);
          }
          const restoredPluginData = parsed.pluginData && typeof parsed.pluginData === 'object' && !Array.isArray(parsed.pluginData)
            ? parsed.pluginData as Record<string, Record<string, unknown>>
            : {};
          if (Array.isArray(parsed.radioStations) && !Array.isArray(restoredPluginData.radio?.stations)) {
            setPluginData({ ...restoredPluginData, radio: { ...(restoredPluginData.radio ?? {}), stations: parsed.radioStations } });
          } else {
            setPluginData(restoredPluginData);
          }
          if (parsed.themeMode) setThemeMode(parsed.themeMode);
          if (parsed.seedColor) setSeedColor(parsed.seedColor);
          if (parsed.secondarySeedColor) setSecondarySeedColor(parsed.secondarySeedColor);
          if (parsed.appTheme) setAppTheme(parsed.appTheme);
          if (parsed.language) {
            setLanguage(parsed.language);
          } else {
            setLanguage(detectSystemLanguage());
          }
          if (typeof parsed.discordEnabled === 'boolean') setDiscordEnabled(parsed.discordEnabled);
          if (typeof parsed.discordPluginEnabled === 'boolean') setDiscordPluginEnabled(parsed.discordPluginEnabled);
          if (parsed.keyboardShortcuts) setKeyboardShortcuts(normalizeKeyboardShortcuts(parsed.keyboardShortcuts));
          if (typeof parsed.showDiscordButton === 'boolean') setShowDiscordButton(parsed.showDiscordButton);
          if (typeof parsed.discordShowPlayIcon === 'boolean') setDiscordShowPlayIcon(parsed.discordShowPlayIcon);
          if (typeof parsed.discordShowPauseIcon === 'boolean') setDiscordShowPauseIcon(parsed.discordShowPauseIcon);
          if (parsed.discordFallbackIcon === 'note' || parsed.discordFallbackIcon === 'disc') setDiscordFallbackIcon(parsed.discordFallbackIcon);
          if (parsed.discordStatusMode === 'listening' || parsed.discordStatusMode === 'listening_app') {
            setDiscordStatusMode(parsed.discordStatusMode);
          }
          if (typeof parsed.discordCustomClientId === 'string') setDiscordCustomClientId(parsed.discordCustomClientId);
          if (['auto', 'img24', 'uguu', 'catbox', 'imgdb'].includes(parsed.discordCoverHost)) {
            setDiscordCoverHost(parsed.discordCoverHost as DiscordCoverHost);
          }
          if (Array.isArray(parsed.navigationTabOrder)) {
            const savedOrder = normalizeNavigationTabOrder(parsed.navigationTabOrder);
            setNavigationTabOrder(savedOrder.map(id => id === 'radio' ? 'plugin:radio/stations' : id));
          } else if (parsed.visibleTabs && typeof parsed.visibleTabs === 'object') {
            const legacyVisibleTabs = parsed.visibleTabs as Record<string, unknown>;
            const migratedOrder = [
              ...DEFAULT_NAVIGATION_TAB_ORDER.filter(id => legacyVisibleTabs[id] ?? true),
              ...Object.entries(legacyVisibleTabs)
                .filter(([id, visible]) => !isMainViewType(id) && visible === true)
                .map(([id]) => id),
            ];
            setNavigationTabOrder(normalizeNavigationTabOrder(migratedOrder));
          }
          if (Array.isArray(parsed.hiddenPluginTabIds)) {
            setHiddenPluginTabIds(Array.from(new Set(parsed.hiddenPluginTabIds.filter(
              (id: unknown): id is string => typeof id === 'string' && id.startsWith('plugin:'),
            ))));
          }
          if (parsed.colorSchemeMode) {
            setColorSchemeMode(parsed.colorSchemeMode);
          } else if (typeof parsed.isDynamicColor === 'boolean') {
            setColorSchemeMode(parsed.isDynamicColor ? 'dynamic' : 'custom');
          }
          if (typeof parsed.outputDeviceId === 'string' && parsed.outputDeviceId.length > 0) setOutputDeviceId(parsed.outputDeviceId);
          if (parsed.fadeMode) setFadeMode(parsed.fadeMode);
          if (typeof parsed.fadeDuration === 'number') setFadeDuration(parsed.fadeDuration);
          if (Array.isArray(parsed.watchedFolders)) setWatchedFolders(parsed.watchedFolders);
          if (typeof parsed.autoScanOnStartup === 'boolean') setAutoScanOnStartup(parsed.autoScanOnStartup);
          if (parsed.closeBehavior === 'exit' || parsed.closeBehavior === 'tray') {
            setCloseBehavior(parsed.closeBehavior);
            if (isTauri()) {
              await invoke('set_close_to_tray', { enabled: parsed.closeBehavior === 'tray' }).catch(error => {
                console.warn('Failed to sync close behavior with native window:', error);
              });
            }
          }
          if (parsed.startupInterface === 'full' || parsed.startupInterface === 'mini') {
            setStartupInterface(parsed.startupInterface);
          }
        }
      } catch (err) {
        console.warn('Could not load portable data:', err);
      } finally {
        isLoadedRef.current = true;
        setStartupDataLoaded(true);
      }
    };

    loadData();
  }, []);

  useEffect(() => {
    if (!isTauri() || !startupDataLoaded) return;
    invoke('set_tray_language', { language }).catch(error => {
      console.warn('Failed to update system tray language:', error);
    });
  }, [language, startupDataLoaded]);

  // Persist artwork display preferences separately so settings-only changes do not serialize the library.
  useEffect(() => {
    if (!isLoadedRef.current) return;
    try {
      localStorage.setItem('arachnid_theme_cache', JSON.stringify({
        themeMode,
        seedColor,
        secondarySeedColor,
        appTheme,
        language,
        colorSchemeMode,
      }));
    } catch (_) {}
  }, [themeMode, seedColor, secondarySeedColor, appTheme, language, colorSchemeMode]);

  // Persist only changed track rows to SQLite. Unchanged row objects are reused by state updates,
  // so one favorite/tag/metadata edit never serializes the full catalog.
  useEffect(() => {
    if (!isTauri() || !startupDataLoaded) return;
    const previous = previousTracksForDbRef.current;
    if (previous === tracks) return;
    const previousById = new Map(previous.map(track => [track.id, track]));
    const upserts: Track[] = [];
    for (const track of tracks) {
      const prior = previousById.get(track.id);
      if (!prior || !isPersistedTrackEqual(prior, track)) upserts.push(track);
    }
    // A paged or filtered React collection is only a window into SQLite. Its missing rows
    // are not deletions; explicit delete actions issue bounded repository deletes instead.
    previousTracksForDbRef.current = tracks;
    if (upserts.length === 0) return;

    const write = libraryWriteQueueRef.current.catch(() => {}).then(async () => {
      await libraryRepository.upsertBatch(upserts);
    });
    libraryWriteQueueRef.current = write.catch(error => {
      console.warn('Failed to persist library changes to SQLite:', error);
    });
  }, [tracks, startupDataLoaded]);

  // Desktop playlist/settings persistence deliberately excludes the track catalog.
  useEffect(() => {
    if (!isTauri() || !isLoadedRef.current) return;
    const dataToSave = JSON.stringify({ playlists, playlistFolders, playlistGroups });
    void libraryWriteQueueRef.current.then(() => invoke('save_portable_data', { data: dataToSave })).catch(error => {
      console.warn('Failed to save playlists:', error);
    });
  }, [playlists, playlistFolders, playlistGroups, startupDataLoaded]);

  // Settings have a separate file and command, avoiding a stringify/copy of all tracks on preference changes.
  useEffect(() => {
    if (!isTauri() || !isLoadedRef.current) return;
    const settings = {
      themeMode,
      seedColor,
      secondarySeedColor,
      appTheme,
      language,
      discordEnabled,
      discordPluginEnabled,
      keyboardShortcuts,
      showDiscordButton,
      discordShowPlayIcon,
      discordShowPauseIcon,
      discordFallbackIcon,
      discordStatusMode,
      discordCustomClientId,
      discordCoverHost,
      visibleTabs,
      navigationTabOrder,
      hiddenPluginTabIds,
      colorSchemeMode,
      isDynamicColor: colorSchemeMode === 'dynamic',
      outputDeviceId,
      fadeMode,
      fadeDuration,
      watchedFolders,
      autoScanOnStartup,
      closeBehavior,
      startupInterface,
      pluginData,
    };
    invoke('save_portable_settings', { data: JSON.stringify(settings) }).catch(error => {
      console.warn('Failed to save settings:', error);
    });
  }, [themeMode, seedColor, secondarySeedColor, appTheme, language, discordEnabled, discordPluginEnabled, keyboardShortcuts, showDiscordButton, discordShowPlayIcon, discordShowPauseIcon, discordFallbackIcon, discordStatusMode, discordCustomClientId, discordCoverHost, visibleTabs, navigationTabOrder, hiddenPluginTabIds, colorSchemeMode, outputDeviceId, fadeMode, fadeDuration, watchedFolders, autoScanOnStartup, closeBehavior, startupInterface, pluginData, startupDataLoaded]);

  // Browser-only fallback retains its existing single localStorage document format.
  useEffect(() => {
    if (isTauri() || !isLoadedRef.current) return;
    const dataToSave = JSON.stringify({
      tracks,
      playlists,
      playlistFolders,
      playlistGroups,
      themeMode,
      seedColor,
      secondarySeedColor,
      appTheme,
      language,
      discordEnabled,
      discordPluginEnabled,
      keyboardShortcuts,
      showDiscordButton,
      discordShowPlayIcon,
      discordShowPauseIcon,
      discordFallbackIcon,
      discordStatusMode,
      discordCustomClientId,
      discordCoverHost,
      visibleTabs,
      navigationTabOrder,
      hiddenPluginTabIds,
      colorSchemeMode,
      isDynamicColor: colorSchemeMode === 'dynamic',
      outputDeviceId,
      fadeMode,
      fadeDuration,
      watchedFolders,
      autoScanOnStartup,
      closeBehavior,
      startupInterface,
      pluginData,
    });
    try {
      localStorage.setItem('arachnid_portable_data', dataToSave);
    } catch (error) {
      console.warn('Failed to save browser library data:', error);
    }
  }, [tracks, playlists, playlistFolders, playlistGroups, themeMode, seedColor, secondarySeedColor, appTheme, language, discordEnabled, discordPluginEnabled, keyboardShortcuts, showDiscordButton, discordShowPlayIcon, discordShowPauseIcon, discordFallbackIcon, discordStatusMode, discordCustomClientId, discordCoverHost, visibleTabs, navigationTabOrder, hiddenPluginTabIds, colorSchemeMode, outputDeviceId, fadeMode, fadeDuration, watchedFolders, autoScanOnStartup, closeBehavior, startupInterface, pluginData]);

  // Reveal the native window only after portable preferences have loaded, so the
  // selected startup layout is already active when the user sees it.
  useEffect(() => {
    if (!startupDataLoaded || startupInterfaceAppliedRef.current) return;
    startupInterfaceAppliedRef.current = true;

    const revealWindow = async () => {
      const logStartup = (message: string) => invoke('client_log', {
        level: 'INFO',
        tag: 'WINDOW_STARTUP',
        message,
      }).catch(() => {});
      await logStartup(`Applying ${startupInterface} startup interface.`);
      if (startupInterface === 'mini') {
        await enterMiniMode();
        await logStartup('Mini interface layout applied.');
      }

      if (isTauri()) {
        const win = getCurrentWebviewWindow();
        if (startupInterface === 'full' && !(await win.isMaximized().catch(() => false))) {
          await win.maximize().catch(() => {});
        }
        await logStartup('Showing the main window.');
        await win.show();
        await logStartup('Main window shown; waiting for its native surface to settle.');
        await waitForDelay(120);
        await win.setFocus();
        await logStartup('Native window focus restored; setting WebView focus.');
        await getCurrentWebview().setFocus();
        await logStartup('Main window and WebView focus restored after startup layout was applied.');
      }
    };

    void revealWindow().catch(error => {
      console.warn('Could not apply startup interface:', error);
      void invoke('client_log', {
        level: 'ERROR',
        tag: 'WINDOW_STARTUP',
        message: `Could not apply startup interface: ${String(error)}`,
      }).catch(() => {});
      if (isTauri()) {
        const win = getCurrentWebviewWindow();
        void invoke('show_window').then(async () => {
          await win.setFocus();
          await getCurrentWebview().setFocus();
        }).catch(() => {});
      }
    });
  }, [startupDataLoaded, startupInterface, enterMiniMode]);

  // Prevent default browser right-click menu
  useEffect(() => {
    const handleGlobalContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') {
        e.preventDefault();
      }
    };
    window.addEventListener('contextmenu', handleGlobalContextMenu);
    return () => window.removeEventListener('contextmenu', handleGlobalContextMenu);
  }, []);

  // Audio Engine callbacks (initialized once on mount)
  useEffect(() => {
    audioEngine.setCallbacks({
      onTimeUpdate: (time) => {
        if (!isNaN(time) && isFinite(time) && time >= 0) {
          setCurrentTime(time);
        }
      },
      onDuration: (dur) => {
        if (!isNaN(dur) && isFinite(dur) && dur > 0) {
          setDuration(dur);
        }
      },
      onEnded: () => handleTrackEndedRef.current(),
      // Discord presence is published by the React effect below after currentTrack and
      // isPlaying have committed together. Do not publish here: native play/pause can
      // fire before currentTrackRef catches up, which may resend the previous track.
      onPlay: () => {
        setIsPlaying(true);
        setPluginPlaybackError(null);
      },
      onPause: () => {
        setIsPlaying(false);
      },
      onStreamMetadata: (streamUrl, streamTitle) => {
        const playingTrack = currentTrackRef.current;
        if (!playingTrack?.id.startsWith('host-plugin:') || playingTrack.src !== streamUrl) return;
        const metadata = parseRadioStreamTitle(streamTitle);
        if (!metadata.title) return;
        const trackId = playingTrack.id;
        setCurrentTrack(previous => previous?.id === trackId ? {
          ...previous,
          title: metadata.title,
          artist: metadata.artist || previous.artist,
        } : previous);
      },
      onLoopRepeat: () => {
        const cur = currentTrackRef.current;
        if (discordEnabledRef.current && discordPluginEnabledRef.current && cur) {
          discordRpc.updatePresence({
            enabled: true,
            trackName: cur.title,
            artist: cur.artist,
            album: cur.album,
            duration: cur.duration || audioEngine.getDuration() || 0,
            currentTime: 0,
            isPlaying: true,
            coverArt: cur.coverArt,
            fallbackIcon: discordFallbackIconRef.current,
            coverHost: discordCoverHostRef.current,
            showPlayIcon: discordShowPlayIconRef.current,
            showPauseIcon: discordShowPauseIconRef.current,
            statusMode: discordStatusModeRef.current,
            customClientId: discordCustomClientIdRef.current,
            language: languageRef.current,
          });
        }
      },
      onError: async (err) => {
        console.warn('AudioEngine playback error:', err);
        const cur = currentTrackRef.current;
        if (cur?.id.startsWith('host-plugin:')) {
          setPluginPlaybackError(err instanceof Error ? err.message : String(err));
        }
        if (cur?.path && isTauri()) {
          try {
            const exists = await invoke<boolean>('check_file_exists', { path: cur.path });
            if (!exists) {
              setTracks(prev => prev.map(t => t.id === cur.id ? { ...t, isMissing: true } : t));
              setCurrentTrack(prev => prev && prev.id === cur.id ? { ...prev, isMissing: true } : prev);
            }
          } catch (_) {}
        }
      },
    });
  }, []);

  // AzuraCast exposes the current song and its real station-managed artwork as one public API.
  // ICY StreamTitle remains the generic fallback for stations without that API.
  useEffect(() => {
    const track = currentTrack;
    if (!isPlaying || !track?.id.startsWith('host-plugin:') || !track.src
      || !getAzuraCastNowPlayingUrl(track.src)) return;
    let cancelled = false;
    let requestInFlight = false;
    let lastSignature = '';
    const trackId = track.id;
    const streamUrl = track.src;
    const updateNowPlaying = async () => {
      if (cancelled || requestInFlight) return;
      requestInFlight = true;
      try {
        const metadata = isTauri()
          ? null
          : await fetchAzuraCastNowPlaying(streamUrl);
        const nativeArtwork = isTauri()
          ? await invoke<string | null>('fetch_radio_station_artwork', { streamUrl }).catch(() => null)
          : null;
        const artworkUrl = nativeArtwork || metadata?.artworkUrl;
        if (cancelled || (!metadata && !artworkUrl)) return;
        const signature = JSON.stringify({ metadata, artworkUrl });
        if (signature === lastSignature) return;
        lastSignature = signature;
        setCurrentTrack(previous => previous?.id === trackId && previous.src === streamUrl ? {
          ...previous,
          title: metadata?.title || previous.title,
          artist: metadata?.artist || previous.artist,
          album: metadata?.album || previous.album,
          coverArt: artworkUrl || previous.coverArt,
        } : previous);
      } finally {
        requestInFlight = false;
      }
    };
    void updateNowPlaying();
    const interval = window.setInterval(() => { void updateNowPlaying(); }, 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [currentTrack?.id, currentTrack?.src, isPlaying]);

  // Sync Audio Engine Volume only when volume actually changes
  useEffect(() => {
    audioEngine.setVolume(volume);
  }, [volume]);

  // Sync native audio output selection after saved preferences have loaded.
  useEffect(() => {
    if (!startupDataLoaded || !isTauri()) return;
    void audioEngine.setOutputDevice(outputDeviceId).catch(error => {
      console.warn('Failed to apply audio output device:', error);
    });
  }, [outputDeviceId, startupDataLoaded]);

  // Sync Audio Engine Fade Configuration
  useEffect(() => {
    audioEngine.setFadeConfig(fadeMode, fadeDuration);
  }, [fadeMode, fadeDuration]);

  // Sync Audio Engine Repeat Mode
  useEffect(() => {
    audioEngine.setRepeatMode(repeatMode);
  }, [repeatMode]);

  // Verify the full SQLite catalog through bounded pages; browser mode checks its local array.
  useEffect(() => {
    if (!startupDataLoaded) return;
    const verify = () => {
      if (isTauri()) void verifyNativeLibraryExistence();
      else if (tracksRef.current.length > 0) void verifyTracksExistence(tracksRef.current);
    };
    // Native startup performs its first check explicitly after the initial scan; avoid a
    // competing pre-scan check that could mark stale paths missing while discovery runs.
    if (!isTauri()) verify();
    const timer = setInterval(verify, 300000);
    return () => clearInterval(timer);
  }, [startupDataLoaded, verifyNativeLibraryExistence, verifyTracksExistence]);

  const refreshCustomThemes = async () => {
    if (isTauri()) {
      try {
        const list = await invoke<CustomThemeInfo[]>('list_custom_themes');
        setCustomThemesList(list || []);
        return list;
      } catch (e) {
        console.warn('Failed to load custom themes:', e);
      }
    }
    return [];
  };

  useEffect(() => {
    refreshCustomThemes();
  }, []);

  // Sync palette and toggles state when active custom theme changes
  useEffect(() => {
    if (appTheme.startsWith('custom:')) {
      const themeId = appTheme.replace('custom:', '');
      try {
        const rawPalette = localStorage.getItem(`arachnid_theme_palette_${themeId}`);
        setThemePaletteColors(rawPalette ? JSON.parse(rawPalette) : {});
      } catch (_) {
        setThemePaletteColors({});
      }
      try {
        const rawToggles = localStorage.getItem(`arachnid_theme_toggles_${themeId}`);
        setThemeToggles(rawToggles ? JSON.parse(rawToggles) : {});
      } catch (_) {
        setThemeToggles({});
      }
    }
  }, [appTheme]);

  const handleUpdateThemePaletteColor = (itemId: string, hex: string) => {
    if (!appTheme.startsWith('custom:')) return;
    const themeId = appTheme.replace('custom:', '');
    const updated = { ...themePaletteColors, [itemId]: hex };
    setThemePaletteColors(updated);
    localStorage.setItem(`arachnid_theme_palette_${themeId}`, JSON.stringify(updated));

    const activeTheme = customThemesList.find(t => t.id === themeId || t.css_filename === themeId);
    if (activeTheme?.palette) {
      applyCustomPaletteToDOM(activeTheme.palette, updated);
    }
  };

  const handleResetThemePalette = () => {
    if (!appTheme.startsWith('custom:')) return;
    const themeId = appTheme.replace('custom:', '');
    const activeTheme = customThemesList.find(t => t.id === themeId || t.css_filename === themeId);
    const resetColors: Record<string, string> = {};
    if (activeTheme?.palette) {
      for (const item of activeTheme.palette) {
        resetColors[item.id] = item.default;
      }
    }
    setThemePaletteColors(resetColors);
    localStorage.setItem(`arachnid_theme_palette_${themeId}`, JSON.stringify(resetColors));
    if (activeTheme?.palette) {
      applyCustomPaletteToDOM(activeTheme.palette, resetColors);
    }
  };

  const handleToggleThemeOption = (toggleId: string, val: boolean) => {
    if (!appTheme.startsWith('custom:')) return;
    const themeId = appTheme.replace('custom:', '');
    const updated = { ...themeToggles, [toggleId]: val };
    setThemeToggles(updated);
    localStorage.setItem(`arachnid_theme_toggles_${themeId}`, JSON.stringify(updated));

    const activeTheme = customThemesList.find(t => t.id === themeId || t.css_filename === themeId);
    if (activeTheme?.toggles) {
      applyCustomTogglesToDOM(activeTheme.toggles, updated);
    }
  };

  const handleDeleteCustomTheme = async (themeId: string) => {
    if (themeId === 'default') return;
    if (isTauri()) {
      try {
        await invoke('delete_custom_theme', { themeId });
        if (appTheme === `custom:${themeId}` || appTheme === `custom:folder:${themeId}` || appTheme === `custom:file:${themeId}`) {
          setAppTheme('default');
          injectCustomThemeCss(null);
        }
        await refreshCustomThemes();
      } catch (e) {
        console.warn('Failed to delete custom theme:', e);
      }
    }
  };

  // Dynamic M3 & Custom CSS Theme Palette
  useEffect(() => {
    const updateTheme = async () => {
      // Handle custom CSS themes loaded from themes/ folder
      if (appTheme.startsWith('custom:')) {
        const themeId = appTheme.replace('custom:', '');
        if (isTauri()) {
          try {
            const content = await invoke<ThemeContent>('read_custom_theme', { themeId });
            if (content && content.css) {
              let finalCss = content.css;
              if (content.base_path) {
                finalCss = finalCss.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (match, quote, urlPath) => {
                  const clean = urlPath.trim();
                  if (clean.startsWith('http://') || clean.startsWith('https://') || clean.startsWith('data:') || clean.startsWith('blob:') || clean.startsWith('#') || clean.startsWith('asset:')) {
                    return match;
                  }
                  const fullPath = `${content.base_path}/${clean.replace(/^\.?\//, '')}`;
                  return `url("${convertFileSrc(fullPath)}")`;
                });
              }
              injectCustomThemeCss(finalCss);
            }
          } catch (e) {
            console.warn('Failed to load custom theme CSS, falling back to default:', e);
            injectCustomThemeCss(null);
          }
        }

        // Apply custom theme palette and toggles if defined
        const activeTheme = customThemesList.find(t => t.id === themeId || t.css_filename === themeId);
        if (activeTheme?.palette && activeTheme.palette.length > 0) {
          applyCustomPaletteToDOM(activeTheme.palette, themePaletteColors);
        }
        if (activeTheme?.toggles && activeTheme.toggles.length > 0) {
          applyCustomTogglesToDOM(activeTheme.toggles, themeToggles);
        }
      } else {
        injectCustomThemeCss(null);

        // Clear any custom toggle classes
        const allKnownClasses = customThemesList.flatMap(t => (t.toggles || []).map(tg => tg.cssClass || '')).filter(Boolean);
        clearCustomThemeClasses(allKnownClasses);

        let activeColor = DEFAULT_SEED_COLOR;
        if (colorSchemeMode === 'dynamic') {
          if (currentTrack?.coverArt) {
            activeColor = await extractDominantColor(coverVariantUrl(currentTrack.coverArt, 256) || currentTrack.coverArt);
          } else {
            activeColor = await getWindowsAccentColor();
          }
        } else if (colorSchemeMode === 'system') {
          activeColor = await getWindowsAccentColor();
        } else if (colorSchemeMode === 'custom') {
          activeColor = seedColor;
        }

        const palette = generateCustomOrBuiltinPalette(appTheme, activeColor, secondarySeedColor, themeMode);
        applyM3ThemeToDOM(palette, themeMode);
      }
    };

    updateTheme();
  }, [currentTrack?.coverArt, colorSchemeMode, seedColor, secondarySeedColor, appTheme, themeMode, themePaletteColors, themeToggles, customThemesList]);

  // Discord Rich Presence update (triggers on track changes, play/pause, seek, or setting updates)
  useEffect(() => {
    if (currentTrack) {
      const isNewTrack = lastDiscordTrackIdRef.current !== currentTrack.id;
      lastDiscordTrackIdRef.current = currentTrack.id;
      const curTime = isNewTrack ? 0 : (audioEngine.getCurrentTime() || 0);

      discordRpc.updatePresence({
        enabled: discordEnabled && discordPluginEnabled,
        trackName: currentTrack.title,
        artist: currentTrack.artist,
        album: currentTrack.album,
        duration: currentTrack.duration || audioEngine.getDuration() || 0,
        currentTime: curTime,
        isPlaying: isPlaying,
        coverArt: currentTrack.coverArt,
        fallbackIcon: discordFallbackIcon,
        coverHost: discordCoverHost,
        showPlayIcon: discordShowPlayIcon,
        showPauseIcon: discordShowPauseIcon,
        statusMode: discordStatusMode,
        customClientId: discordCustomClientId,
        language: language,
      });
    } else {
      lastDiscordTrackIdRef.current = null;
      discordRpc.updatePresence({
        enabled: false,
        trackName: '',
        artist: '',
        album: '',
        duration: 0,
        currentTime: 0,
        isPlaying: false,
        showPlayIcon: discordShowPlayIcon,
        showPauseIcon: discordShowPauseIcon,
        statusMode: discordStatusMode,
        customClientId: discordCustomClientId,
        language: language,
      });
    }
  }, [
    currentTrack?.id,
    currentTrack?.title,
    currentTrack?.artist,
    currentTrack?.album,
    currentTrack?.coverArt,
    discordFallbackIcon,
    isPlaying,
    discordEnabled,
    discordPluginEnabled,
    discordShowPlayIcon,
    discordShowPauseIcon,
    discordStatusMode,
    discordCustomClientId,
    discordCoverHost,
    language,
  ]);

  // Auto-update checker preferences
  const [autoUpdateEnabled, setAutoUpdateEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('arachnid_auto_update_enabled');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });

  const [autoUpdateInterval, setAutoUpdateInterval] = useState<'startup' | '30m' | '1h'>(() => {
    try {
      const saved = localStorage.getItem('arachnid_auto_update_interval');
      if (saved === 'startup' || saved === '30m' || saved === '1h') return saved;
      return '1h';
    } catch {
      return '1h';
    }
  });

  const handleSetAutoUpdateEnabled = (enabled: boolean) => {
    setAutoUpdateEnabled(enabled);
    try {
      localStorage.setItem('arachnid_auto_update_enabled', String(enabled));
    } catch {}
  };

  const handleSetAutoUpdateInterval = (interval: 'startup' | '30m' | '1h') => {
    setAutoUpdateInterval(interval);
    try {
      localStorage.setItem('arachnid_auto_update_interval', interval);
    } catch {}
  };

  // Check for updates (startup & periodic based on user settings)
  useEffect(() => {
    if (!autoUpdateEnabled) return;

    const checkUpdates = async () => {
      try {
        const res = await fetch('https://api.github.com/repos/sssHpion007/ArachnidMP/releases/latest', {
          cache: 'no-store',
          headers: { Accept: 'application/vnd.github+json' },
        });
        if (res.ok) {
          const data = await res.json();
          const latestTag = data.tag_name || '';
          let currentVer = CURRENT_APP_VERSION;
          if (isTauri()) {
            try {
              const v = await invoke<string>('get_app_version');
              if (v) currentVer = v;
            } catch (_) {}
          }
          if (isNewerVersion(currentVer, latestTag)) {
            setHasUpdate(true);
            setCachedReleaseData(data);
          }
        }
      } catch (_) {}
    };

    const timer = setTimeout(checkUpdates, 2000);

    let intervalId: any = null;
    if (autoUpdateInterval === '30m') {
      intervalId = setInterval(checkUpdates, 30 * 60 * 1000);
    } else if (autoUpdateInterval === '1h') {
      intervalId = setInterval(checkUpdates, 60 * 60 * 1000);
    }

    return () => {
      clearTimeout(timer);
      if (intervalId) clearInterval(intervalId);
    };
  }, [autoUpdateEnabled, autoUpdateInterval]);

  // Native Tauri Desktop Drag-and-Drop
  useEffect(() => {
    let unlisten: (() => void) | undefined;

    if (isTauri()) {
      try {
        const appWindow = getCurrentWebviewWindow();
        appWindow.onDragDropEvent((event) => {
          if ((window as any).__isInternalDragging) {
            setIsDraggingFile(false);
            return;
          }
          if (event.payload.type === 'over' || event.payload.type === 'enter') {
            setIsDraggingFile(true);
          } else if (event.payload.type === 'drop') {
            setIsDraggingFile(false);
            const paths = event.payload.paths;
            if (paths && paths.length > 0) {
              importTauriPaths(paths);
            }
          } else if (event.payload.type === 'leave') {
            setIsDraggingFile(false);
          }
        }).then((fn) => {
          unlisten = fn;
        });
      } catch (err) {
        console.warn('Tauri onDragDropEvent registration error:', err);
      }
    }

    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Web Browser Drag and Drop fallback
  useEffect(() => {
    const handleDragEnter = (e: DragEvent) => {
      e.preventDefault();
      if ((window as any).__isInternalDragging) {
        setIsDraggingFile(false);
        return;
      }
      dragCounterRef.current++;
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        setIsDraggingFile(true);
      }
    };

    const handleDragLeave = (e: DragEvent) => {
      e.preventDefault();
      if ((window as any).__isInternalDragging) {
        setIsDraggingFile(false);
        dragCounterRef.current = 0;
        return;
      }
      dragCounterRef.current--;
      if (dragCounterRef.current <= 0) {
        setIsDraggingFile(false);
        dragCounterRef.current = 0;
      }
    };

    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
      if ((window as any).__isInternalDragging) {
        setIsDraggingFile(false);
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = 'move';
        }
        return;
      }
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleDrop = async (e: DragEvent) => {
      if ((window as any).__isInternalDragging) {
        setIsDraggingFile(false);
        dragCounterRef.current = 0;
        return;
      }
      e.preventDefault();
      dragCounterRef.current = 0;
      setIsDraggingFile(false);

      // In Tauri desktop, native onDragDropEvent already handles external file drops.
      // Running both causes duplicate processing, 2x track copies, and system stutter.
      if (isTauri()) {
        return;
      }

      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        const droppedFiles = Array.from(e.dataTransfer.files);
        await importFiles(droppedFiles);
      }
    };

    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('drop', handleDrop);

    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('drop', handleDrop);
    };
  }, [tracks, queue]);

  // Non-isolated tracks (for 'Все треки', 'Альбомы', 'Исполнители', 'Жанры')
  const nonIsolatedTracks = useMemo(() => {
    if (isolatedTrackIds.size === 0) return tracks;
    return tracks.filter(t => !isolatedTrackIds.has(t.id));
  }, [tracks, isolatedTrackIds]);

  const currentCollectionKind: LibraryCollectionKind | null = currentView === 'albums'
    ? 'albums'
    : currentView === 'artists'
      ? 'artists'
      : currentView === 'genres'
        ? 'genres'
        : null;
  const currentCollectionQueryMatches = Boolean(currentCollectionKind && databaseCollectionGroupsKey
    && databaseCollectionGroupsKey.kind === currentCollectionKind
    && databaseCollectionGroupsKey.language === language
    && databaseCollectionGroupsKey.searchQuery === searchQuery
    && databaseCollectionGroupsKey.isolatedTrackIds === isolatedTrackIds);
  const currentCollectionQueryFailed = currentCollectionQueryMatches && databaseCollectionGroupsError;

  useEffect(() => {
    const kind = currentCollectionKind;
    if (!isTauri() || !startupDataLoaded || !kind) {
      setDatabaseCollectionGroups(null);
      setDatabaseCollectionGroupsError(false);
      setDatabaseCollectionGroupsKey(null);
      return;
    }
    if (selectedAlbum || selectedArtist || selectedGenre) {
      setDatabaseCollectionGroups(previous => previous?.map(group => ({
        ...group,
        trackCount: group.trackCount ?? group.trackIds.length,
        trackIds: [],
      })) ?? null);
      setDatabaseCollectionGroupsError(false);
      setDatabaseCollectionGroupsKey(null);
      return;
    }
    let active = true;
    setDatabaseCollectionGroups(null);
    setDatabaseCollectionGroupsError(false);
    setDatabaseCollectionGroupsKey(null);
    void libraryRepository.collectionGroups(kind, language, searchQuery, [...isolatedTrackIds]).then(groups => {
      if (!active) return;
      setDatabaseCollectionGroups(groups.map(group => ({
        ...group,
        coverArt: group.coverArt && !group.coverArt.startsWith('http') && !group.coverArt.startsWith('data:') && !isCachedCoverUrl(group.coverArt)
          ? convertFileSrc(group.coverArt)
          : group.coverArt,
      })));
      setDatabaseCollectionGroupsError(false);
      setDatabaseCollectionGroupsKey({ kind, language, searchQuery, isolatedTrackIds });
    }).catch(error => {
      console.warn(`Failed to load ${kind} from SQLite:`, error);
      if (active) {
        setDatabaseCollectionGroups(null);
        setDatabaseCollectionGroupsError(true);
        setDatabaseCollectionGroupsKey({ kind, language, searchQuery, isolatedTrackIds });
      }
    });
    return () => { active = false; };
  }, [currentCollectionKind, startupDataLoaded, selectedAlbum, selectedArtist, selectedGenre, language, searchQuery, isolatedTrackIds]);


  // Filtered and Sorted Tracks
  const filteredTracks = useMemo(() => {
    // Native pages are already filtered and sorted by SQLite; keep their sparse cache positions.
    if (isNativeBoundedTrackView) return tracks;
    let result = [...tracks];

    if (selectedPlaylistId) {
      const pl = playlists.find(p => p.id === selectedPlaylistId);
      if (pl) {
        const trackMap = new Map(tracks.map(t => [t.id, t]));
        result = pl.trackIds.map(id => trackMap.get(id)).filter((t): t is Track => Boolean(t));
      }
    } else {
      // For any view that is not a specific playlist (All Tracks, Albums, Artists, Genres):
      // Filter out isolated tracks!
      if (isolatedTrackIds.size > 0) {
        result = result.filter(t => !isolatedTrackIds.has(t.id));
      }

      if (selectedAlbum) {
        const noAlbumLabel = language === 'ru' ? 'Без альбома' : 'No Album';
        result = result.filter(t => (t.album?.trim() || noAlbumLabel) === selectedAlbum);
      } else if (selectedArtist) {
        const unknownArtistLabel = language === 'ru' ? 'Неизвестный исполнитель' : 'Unknown Artist';
        result = result.filter(t => (t.artist?.trim() || unknownArtistLabel) === selectedArtist);
      } else if (selectedGenre) {
        const noGenreLabel = language === 'ru' ? 'Без жанра' : 'No Genre';
        result = result.filter(t => {
          const list = t.genre?.split(/[,/;\\]+/).map(g => g.trim()).filter(Boolean) || [];
          return list.length > 0 ? list.includes(selectedGenre) : selectedGenre === noGenreLabel;
        });
      } else if (currentView === 'favorites') {
        const plFav = playlists.find(p => p.id === 'pl_favorites');
        const trackMap = new Map(result.map(t => [t.id, t]));
        if (plFav && plFav.trackIds.length > 0) {
          const ordered = plFav.trackIds.map(id => trackMap.get(id)).filter((t): t is Track => Boolean(t && t.isFavorite));
          const orderedSet = new Set(ordered.map(t => t.id));
          const remaining = result.filter(t => t.isFavorite && !orderedSet.has(t.id));
          result = [...ordered, ...remaining];
        } else {
          result = result.filter(t => t.isFavorite);
        }
      }
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      result = result.filter(t =>
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        t.album.toLowerCase().includes(q) ||
        (t.genre && t.genre.toLowerCase().includes(q))
      );
    }

    const isGridViewActive = !selectedPlaylistId && !selectedAlbum && !selectedArtist && !selectedGenre && (currentView === 'albums' || currentView === 'artists' || currentView === 'genres' || currentView === 'playlists');
    if (isGridViewActive) {
      // Fast path: avoid expensive full-library Intl.Collator sort during tab navigation to grid views
      return result;
    }

    if (sortBy === 'custom') {
      if (sortOrder === 'desc') {
        result.reverse();
      }
    } else if (sortBy && sortBy !== 'index') {
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      result.sort((a, b) => {
        let valA: any = a[sortBy as keyof Track] || '';
        let valB: any = b[sortBy as keyof Track] || '';
        if (typeof valA === 'string' && typeof valB === 'string') {
          const cmp = collator.compare(valA, valB);
          return sortOrder === 'asc' ? cmp : -cmp;
        }
        return sortOrder === 'asc' ? (valA > valB ? 1 : -1) : (valA < valB ? 1 : -1);
      });
    }

    return result;
  }, [tracks, isNativeBoundedTrackView, selectedPlaylistId, selectedAlbum, selectedArtist, selectedGenre, currentView, searchQuery, sortBy, sortOrder, playlists, isolatedTrackIds, language]);

  useEffect(() => {
    filteredTracksRef.current = filteredTracks;
  }, [filteredTracks]);

  // Information about current active detail view (if drilling into Album, Artist, Genre, or Playlist)
  const currentDetail = useMemo(() => {
    const formatDurationText = (sec: number) => {
      if (!sec || sec <= 0) return '';
      const hours = Math.floor(sec / 3600);
      const minutes = Math.floor((sec % 3600) / 60);
      const seconds = Math.floor(sec % 60);
      if (hours > 0) {
        return language === 'ru' ? `${hours} ч ${minutes} мин` : `${hours}h ${minutes}m`;
      }
      if (minutes > 0) {
        return language === 'ru' ? `${minutes} мин ${seconds} сек` : `${minutes}m ${seconds}s`;
      }
      return language === 'ru' ? `${seconds} сек` : `${seconds}s`;
    };

    if (selectedPlaylistId) {
      const pl = playlists.find(p => p.id === selectedPlaylistId);
      if (!pl) return null;
      const count = pl.trackIds.length;
      let firstCover: string | undefined = pl.coverArt;
      let totalDuration = 0;
      const isPlaylistCoverPending = isTauri() && currentView === 'playlists' && !nativePlaylistCoversLoaded;
      if (isTauri() && currentView === 'playlists') {
        if (nativePlaylistCoversLoaded && !firstCover) firstCover = nativePlaylistCovers[pl.id]?.[0];
        totalDuration = nativePlaylistDurations[pl.id] ?? 0;
      } else {
        const trackMap = new Map(tracks.map(t => [t.id, t]));
        for (const tid of pl.trackIds) {
          const t = trackMap.get(tid);
          if (t) {
            if (!firstCover && t.coverArt) firstCover = t.coverArt;
            if (t.duration && Number.isFinite(t.duration)) totalDuration += t.duration;
          }
        }
      }

      const countText = language === 'ru' 
        ? `${count} трек${count % 10 === 1 && count % 100 !== 11 ? '' : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20) ? 'а' : 'ов'}`
        : `${count} ${count === 1 ? 'track' : 'tracks'}`;
      const durText = formatDurationText(totalDuration);
      const stats = durText ? `${countText} • ${durText}` : countText;

      const PlaylistIconComp = pl.icon ? getFolderIconComponent(pl.icon) : ListMusic;

      return {
        type: 'playlist' as const,
        title: pl.name,
        subtitle: pl.description ? `${stats} — ${pl.description}` : stats,
        coverArt: firstCover,
        coverArtPending: isPlaylistCoverPending,
        icon: <PlaylistIconComp className="w-8 h-8" />,
        playlist: pl,
      };
    }
    if (selectedAlbum) {
      const unknownAlbumLabel = language === 'ru' ? 'Без альбома' : 'No Album';
      const albumTracks = nonIsolatedTracks.filter(t => (t.album?.trim() || unknownAlbumLabel) === selectedAlbum);
      const albumGroup = databaseCollectionGroups?.find(group => group.name === selectedAlbum);
      const firstCover = albumGroup?.coverArt || albumTracks.find(t => t.coverArt)?.coverArt;
      const artist = albumGroup?.artist || albumTracks[0]?.artist?.trim() || (language === 'ru' ? 'Неизвестный исполнитель' : 'Unknown Artist');
      const trackCount = albumGroup?.trackCount ?? albumGroup?.trackIds.length ?? albumTracks.length;
      const totalDur = albumGroup?.totalDuration ?? albumTracks.reduce((acc, t) => acc + (t.duration && !isNaN(t.duration) ? t.duration : 0), 0);
      const durText = formatDurationText(totalDur);
      return {
        type: 'album' as const,
        title: selectedAlbum,
        subtitle: `${artist} • ${trackCount} ${language === 'ru' ? 'трек(ов)' : 'tracks'}${durText ? ` • ${durText}` : ''}`,
        coverArt: firstCover,
        icon: <Disc3 className="w-8 h-8" />,
      };
    }
    if (selectedArtist) {
      const unknownArtistLabel = language === 'ru' ? 'Неизвестный исполнитель' : 'Unknown Artist';
      const artistTracks = nonIsolatedTracks.filter(t => (t.artist?.trim() || unknownArtistLabel) === selectedArtist);
      const artistGroup = databaseCollectionGroups?.find(group => group.name === selectedArtist);
      const firstCover = artistGroup?.coverArt || artistTracks.find(t => t.coverArt)?.coverArt;
      const trackCount = artistGroup?.trackCount ?? artistGroup?.trackIds.length ?? artistTracks.length;
      const totalDur = artistGroup?.totalDuration ?? artistTracks.reduce((acc, t) => acc + (t.duration && !isNaN(t.duration) ? t.duration : 0), 0);
      const durText = formatDurationText(totalDur);
      return {
        type: 'artist' as const,
        title: selectedArtist,
        subtitle: `${trackCount} ${language === 'ru' ? 'трек(ов)' : 'tracks'}${durText ? ` • ${durText}` : ''}`,
        coverArt: firstCover,
        icon: <Mic2 className="w-8 h-8" />,
      };
    }
    if (selectedGenre) {
      const unknownGenreLabel = language === 'ru' ? 'Без жанра' : 'No Genre';
      const genreTracks = nonIsolatedTracks.filter(t => {
        if (!t.genre) return selectedGenre === unknownGenreLabel;
        const list = t.genre.split(/[,/;\\]+/).map(g => g.trim()).filter(Boolean);
        return list.length > 0 ? list.includes(selectedGenre) : selectedGenre === unknownGenreLabel;
      });
      const genreGroup = databaseCollectionGroups?.find(group => group.name === selectedGenre);
      const firstCover = genreGroup?.coverArt || genreTracks.find(t => t.coverArt)?.coverArt;
      const trackCount = genreGroup?.trackCount ?? genreGroup?.trackIds.length ?? genreTracks.length;
      const totalDur = genreGroup?.totalDuration ?? genreTracks.reduce((acc, t) => acc + (t.duration && !isNaN(t.duration) ? t.duration : 0), 0);
      const durText = formatDurationText(totalDur);
      return {
        type: 'genre' as const,
        title: selectedGenre,
        subtitle: `${trackCount} ${language === 'ru' ? 'трек(ов)' : 'tracks'}${durText ? ` • ${durText}` : ''}`,
        coverArt: firstCover,
        icon: <Tag className="w-8 h-8" />,
      };
    }
    return null;
  }, [selectedPlaylistId, selectedAlbum, selectedArtist, selectedGenre, playlists, tracks, nonIsolatedTracks, language, databaseCollectionGroups, currentView, nativePlaylistCoversLoaded, nativePlaylistDurationsLoaded, nativePlaylistDurations, nativePlaylistCovers]);

  const searchPlaceholder = useMemo(() => {
    if (currentDetail) {
      return language === 'ru'
        ? `Поиск в «${currentDetail.title}»...`
        : `Search in "${currentDetail.title}"...`;
    }
    if (isPluginViewId(currentView)) {
      return language === 'ru' ? 'Поиск по разделу плагина...' : 'Search plugin view...';
    }
    switch (currentView) {
      case 'playlists':
        return language === 'ru' ? 'Поиск по плейлистам и папкам...' : 'Search playlists and folders...';
      case 'albums':
        return language === 'ru' ? 'Поиск по альбомам...' : 'Search albums...';
      case 'artists':
        return language === 'ru' ? 'Поиск по исполнителям...' : 'Search artists...';
      case 'genres':
        return language === 'ru' ? 'Поиск по жанрам...' : 'Search genres...';
      case 'favorites':
        return language === 'ru' ? 'Поиск в избранном...' : 'Search favorites...';
      case 'tracks':
      default:
        const trackCount = isTauri() ? nativeTrackTotal : nonIsolatedTracks.length;
        return language === 'ru'
          ? `Поиск среди треков (${trackCount})...`
          : `Search all tracks (${trackCount})...`;
    }
  }, [currentDetail, currentView, nativeTrackTotal, nonIsolatedTracks.length, language]);

  const handleBackToGrid = () => {
    setDetailNavDirection('backward');
    selectedPlaylistIdRef.current = null;
    setSelectedPlaylistId(null);
    setSelectedAlbum(null);
    setSelectedArtist(null);
    setSelectedGenre(null);
    if (sortBy === 'custom') {
      setSortBy('title');
      setSortOrder('asc');
    }
  };

  const handleSelectView = (view: MainViewType) => {
    startTransition(() => {
      setCurrentView(view);
      handleBackToGrid();
    });
  };

  const scrollKeyboardSelectedTrackIntoView = useCallback((index: number) => {
    pendingKeyboardScrollIndexRef.current = index;
    if (keyboardScrollFrameRef.current !== null) return;
    keyboardScrollFrameRef.current = requestAnimationFrame(() => {
      keyboardScrollFrameRef.current = null;
      const targetIndex = pendingKeyboardScrollIndexRef.current;
      pendingKeyboardScrollIndexRef.current = null;
      if (targetIndex === null) return;
      const container = document.querySelector('[data-track-table-scroll]') as HTMLDivElement | null;
      if (!container) return;
      const row = (container.querySelector(`[data-track-row-index="${targetIndex}"]`)
        || container.querySelector('[data-track-row-index]')) as HTMLElement | null;
      const rowHeight = Number.parseFloat(row?.style.height ?? '') || 54;
      const rowTop = targetIndex * rowHeight;
      const rowBottom = rowTop + rowHeight;
      const viewportTop = container.scrollTop;
      const viewportBottom = viewportTop + container.clientHeight;
      if (rowTop < viewportTop) container.scrollTop = rowTop;
      else if (rowBottom > viewportBottom) container.scrollTop = rowBottom - container.clientHeight;
    });
  }, []);

  useEffect(() => () => {
    if (keyboardScrollFrameRef.current !== null) cancelAnimationFrame(keyboardScrollFrameRef.current);
  }, []);

  // Prevent buttons from retaining focus on click so keyboard shortcuts never highlight or re-trigger them
  useEffect(() => {
    const handleGlobalMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('button')) {
        setTimeout(() => {
          if (document.activeElement && document.activeElement instanceof HTMLElement && document.activeElement.tagName === 'BUTTON') {
            document.activeElement.blur();
          }
        }, 0);
      }
    };
    window.addEventListener('mousedown', handleGlobalMouseDown, true);
    return () => window.removeEventListener('mousedown', handleGlobalMouseDown, true);
  }, []);

  // Global Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((document.activeElement as HTMLElement | null)?.closest('[data-shortcut-recorder="true"]')) {
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape' && e.target instanceof Element && e.target.closest('[data-cover-color-picker], [data-hex-color-picker]')) return;
      const keyboardTarget = e.target as HTMLElement | null;
      const focusedInput = keyboardTarget?.closest('input') as HTMLInputElement | null;
      const isRangeInput = focusedInput?.type === 'range';
      const isTextInput = !!focusedInput && !['range', 'checkbox', 'radio', 'button', 'submit', 'file', 'color'].includes(focusedInput.type);
      const isTypingTarget = isTextInput || !!keyboardTarget?.closest('textarea, select, [contenteditable="true"]');
      if (e.shiftKey && (e.code === 'KeyT' || e.key.toLowerCase() === 't') && isTauri()) {
        void invoke('log_keyboard_probe', {
          target: keyboardTarget?.tagName || 'none',
          typingTarget: isTypingTarget,
          focusedId: (document.activeElement as HTMLElement | null)?.id || '',
          shortcutMatched: matchesShortcut(e, keyboardShortcuts.lyricsWindow),
          shortcutCode: keyboardShortcuts.lyricsWindow.code,
          shortcutCtrl: keyboardShortcuts.lyricsWindow.ctrl,
          shortcutAlt: keyboardShortcuts.lyricsWindow.alt,
          shortcutShift: keyboardShortcuts.lyricsWindow.shift,
          eventCtrl: e.ctrlKey,
          eventAlt: e.altKey,
        }).catch(() => {});
      }
      const repeatableCodes = new Set(['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
      if (e.repeat && !repeatableCodes.has(e.code) && (!isTypingTarget || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // 1. Universal Search Hotkey: Ctrl + F (or Cmd + F)
      // Disables native browser search dialog and activates player search bar
      if (matchesShortcut(e, keyboardShortcuts.search)) {
        e.preventDefault();
        e.stopPropagation();
        const searchInput = document.querySelector('input[data-search-input="true"]') as HTMLInputElement;
        if (searchInput) {
          searchInput.focus();
          searchInput.select();
        }
        return;
      }

      // F toggles between the standard window and the mini-player.
      if (matchesShortcut(e, keyboardShortcuts.lyricsWindow) && !isTypingTarget) {
        e.preventDefault();
        e.stopPropagation();
        void openLyricsWindow();
        return;
      }
      if (matchesShortcut(e, keyboardShortcuts.miniPlayer) && !isTypingTarget) {
        e.preventDefault();
        toggleMiniMode();
        return;
      }

      // Escape: Blur active search bar if focused
      if (e.key === 'Escape' || e.code === 'Escape') {
        const searchInput = document.querySelector('input[data-search-input="true"]') as HTMLInputElement;
        if (searchInput && document.activeElement === searchInput) {
          e.preventDefault();
          e.stopPropagation();
          searchInput.blur();
          return;
        }
        if (isMiniMode) return;
      }

      // Settings Hotkey: Ctrl + , (or Cmd + , or Cyrillic Ctrl + б)
      if (matchesShortcut(e, keyboardShortcuts.settings)) {
        e.preventDefault();
        setIsSettingsOpen(prev => !prev);
        return;
      }

      // Equalizer Hotkey: Ctrl + E (or Cmd + E or Cyrillic Ctrl + у)
      if (matchesShortcut(e, keyboardShortcuts.equalizer)) {
        e.preventDefault();
        setIsEQOpen(prev => !prev);
        return;
      }

      const target = e.target as HTMLElement;
      const isNativeRangeAdjustmentKey = ['ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp'].includes(e.key);
      if (isTypingTarget || (target.tagName === 'INPUT' && !isRangeInput)) return;
      // Keep keyboard-based range adjustment native, but allow player shortcuts
      // such as R while a volume slider still has focus after dragging it.
      if (isRangeInput && isNativeRangeAdjustmentKey) return;

      const listScrollKey = ['Home', 'End', 'PageUp', 'PageDown'].find(key => e.key === key || e.code === key);
      if (listScrollKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (isMiniMode) return;
        const hasBlockingModal = isSettingsOpen || isEQOpen || isLyricsOpen || isBatchTagEditorOpen ||
          isCreatePlaylistOpen || isCreateFolderOpen || isCreateGroupOpen || renameItemTarget ||
          renamePlaylistTarget || deleteFolderTarget || clearPlaylistTarget || deletePlaylistTarget ||
          deleteTracksTarget || deleteFromDiskTarget || trackDetailsTarget;
        if (hasBlockingModal) return;
        const selector = isQueueOpen ? '[data-home-scroll="queue"]' : '[data-home-scroll="main"]';
        const list = document.querySelector<HTMLElement>(selector);
        if (list) {
          const maxScrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
          const pageDistance = list.clientHeight;
          const targetScrollTop = listScrollKey === 'Home' ? 0
            : listScrollKey === 'End' ? maxScrollTop
              : listScrollKey === 'PageUp' ? Math.max(0, list.scrollTop - pageDistance)
                : Math.min(maxScrollTop, list.scrollTop + pageDistance);
          e.preventDefault();
          e.stopPropagation();
          list.scrollTo({ top: targetScrollTop, behavior: 'auto' });
        }
        return;
      }

      // Immediately clear button focus if any element was focused
      if (document.activeElement && document.activeElement instanceof HTMLElement && document.activeElement.tagName === 'BUTTON') {
        document.activeElement.blur();
      }

      if (e.code === 'Tab' || e.key === 'Tab') {
        // MiniPlayer uses Tab to open the library, then cycle its tabs. Never route
        // it through standard/compact player navigation while mini mode is active.
        if (isMiniMode) return;
        e.preventDefault();
        const now = performance.now();
        // Cooldown applies strictly when holding down the key (auto-repeat)
        if (e.repeat && now - lastTabSwitchTimeRef.current < 500) {
          return;
        }
        lastTabSwitchTimeRef.current = now;

        if (document.activeElement && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        const visibleModulePluginViews = modulePluginViews.filter(view => !hiddenPluginTabIds.includes(view.tabId));
        const availablePluginTabIds = new Set<string>(visibleModulePluginViews.map(view => view.tabId));
        const activeTabs = [
          ...navigationTabOrder.filter((id): id is MainViewType => isMainViewType(id) || availablePluginTabIds.has(id)),
          ...visibleModulePluginViews.map(view => view.tabId as MainViewType).filter(id => !navigationTabOrder.includes(id)),
        ];
        if (activeTabs.length > 0) {
          const currentIdx = activeTabs.indexOf(currentView);
          let nextIdx: number;
          if (e.shiftKey) {
            nextIdx = currentIdx <= 0 ? activeTabs.length - 1 : currentIdx - 1;
          } else {
            nextIdx = (currentIdx + 1) % activeTabs.length;
          }
          handleSelectView(activeTabs[nextIdx]);
        }
      } else if (matchesShortcut(e, keyboardShortcuts.playPause) || e.code === 'MediaPlayPause' || e.key === 'MediaPlayPause') {
        e.preventDefault();
        handlePlayPause();
      } else if (e.code === 'MediaStop' || e.key === 'MediaStop') {
        e.preventDefault();
        if (isPlaying) {
          setIsPlaying(false);
          audioEngine.pause();
        }
      } else if (e.code === 'MediaTrackNext' || e.key === 'MediaTrackNext') {
        e.preventDefault();
        handleNext();
      } else if (e.code === 'MediaTrackPrevious' || e.key === 'MediaTrackPrevious') {
        e.preventDefault();
        handlePrev();
      } else if (matchesShortcut(e, keyboardShortcuts.toggleQueue)) {
        e.preventDefault();
        if (isMiniMode) return;
        setIsQueueOpen(prev => !prev);
      } else if (matchesShortcut(e, keyboardShortcuts.clearQueue)) {
        e.preventDefault();
        handleClearQueue();
      } else if (matchesShortcut(e, keyboardShortcuts.toggleDiscord)) {
        e.preventDefault();
        setDiscordEnabled(prev => !prev);
      } else if (matchesShortcut(e, keyboardShortcuts.repeat)) {
        e.preventDefault();
        handleToggleRepeat();
      } else if (matchesShortcut(e, keyboardShortcuts.lyrics)) {
        e.preventDefault();
        if (isMiniMode) {
          if (miniLyricsMode === 'closed') void attachMiniLyrics();
          else void closeMiniLyrics();
        } else if (currentTrackRef.current) {
          setIsLyricsOpen(prev => !prev);
        }
      } else if (matchesShortcut(e, keyboardShortcuts.shuffle)) {
        e.preventDefault();
        setIsShuffled(prev => !prev);
      } else if (matchesShortcut(e, keyboardShortcuts.mute)) {
        e.preventDefault();
        handleToggleMute();
      // Volume Up / Down with Ctrl (Ctrl + ArrowUp / ArrowDown)
      } else if (matchesShortcut(e, keyboardShortcuts.volumeUp)) {
        e.preventDefault();
        const next = Math.min(1, Math.round((volumeRef.current + 0.05) * 100) / 100);
        handleVolumeChange(next);
      } else if (matchesShortcut(e, keyboardShortcuts.volumeDown)) {
        e.preventDefault();
        const next = Math.max(0, Math.round((volumeRef.current - 0.05) * 100) / 100);
        handleVolumeChange(next);
      // Plain Arrow Down / Up: Navigate through track list
      } else if ((e.code === 'ArrowDown' || e.key === 'ArrowDown') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (isMiniMode || isQueueOpen) return;
        if (isNativeBoundedTrackView) {
          e.preventDefault();
          const currentSelection = selectedTrackIdsRef.current;
          const selectedIds = Array.from(currentSelection);
          const selectedId = selectedIds.length > 0 ? selectedIds[selectedIds.length - 1] : currentTrackRef.current?.id;
          const cachedRowIndex = selectedId ? tracksRef.current.findIndex(track => track.id === selectedId) : -1;
          const currentIndex = lastSelectedIndexRef.current
            ?? (cachedRowIndex >= 0 ? nativeTrackIndices[cachedRowIndex] : -1);
          void selectNativeTrackAtIndex(currentIndex < 0 ? 0 : Math.min(nativeTrackTotal - 1, currentIndex + 1));
          return;
        }
        const currentList = filteredTracksRef.current;
        if (currentList.length > 0) {
          e.preventDefault();
          let currIdx = -1;
          if (lastSelectedIndexRef.current !== null && lastSelectedIndexRef.current >= 0 && lastSelectedIndexRef.current < currentList.length) {
            currIdx = lastSelectedIndexRef.current;
          } else {
            const currentSelection = selectedTrackIdsRef.current;
            if (currentSelection.size > 0) {
              const selectedId = Array.from(currentSelection)[currentSelection.size - 1];
              currIdx = currentList.findIndex(t => t.id === selectedId);
            } else if (currentTrackRef.current) {
              currIdx = currentList.findIndex(t => t.id === currentTrackRef.current?.id);
            }
          }
          const nextIdx = currIdx === -1 ? 0 : Math.min(currentList.length - 1, currIdx + 1);
          const nextTrack = currentList[nextIdx];
          if (nextTrack) {
            const newSet = new Set([nextTrack.id]);
            selectedTrackIdsRef.current = newSet;
            lastSelectedIndexRef.current = nextIdx;
            setSelectedTrackIds(newSet);
            setLastSelectedIndex(nextIdx);
            scrollKeyboardSelectedTrackIntoView(nextIdx);
          }
        }
      } else if ((e.code === 'ArrowUp' || e.key === 'ArrowUp') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (isMiniMode || isQueueOpen) return;
        if (isNativeBoundedTrackView) {
          e.preventDefault();
          const currentSelection = selectedTrackIdsRef.current;
          const selectedId = currentSelection.size > 0 ? Array.from(currentSelection)[0] : currentTrackRef.current?.id;
          const cachedRowIndex = selectedId ? tracksRef.current.findIndex(track => track.id === selectedId) : -1;
          const currentIndex = lastSelectedIndexRef.current
            ?? (cachedRowIndex >= 0 ? nativeTrackIndices[cachedRowIndex] : -1);
          void selectNativeTrackAtIndex(currentIndex < 0 ? 0 : Math.max(0, currentIndex - 1));
          return;
        }
        const currentList = filteredTracksRef.current;
        if (currentList.length > 0) {
          e.preventDefault();
          let currIdx = -1;
          if (lastSelectedIndexRef.current !== null && lastSelectedIndexRef.current >= 0 && lastSelectedIndexRef.current < currentList.length) {
            currIdx = lastSelectedIndexRef.current;
          } else {
            const currentSelection = selectedTrackIdsRef.current;
            if (currentSelection.size > 0) {
              const selectedId = Array.from(currentSelection)[0];
              currIdx = currentList.findIndex(t => t.id === selectedId);
            } else if (currentTrackRef.current) {
              currIdx = currentList.findIndex(t => t.id === currentTrackRef.current?.id);
            }
          }
          const prevIdx = currIdx === -1 ? 0 : Math.max(0, currIdx - 1);
          const prevTrack = currentList[prevIdx];
          if (prevTrack) {
            const newSet = new Set([prevTrack.id]);
            selectedTrackIdsRef.current = newSet;
            lastSelectedIndexRef.current = prevIdx;
            setSelectedTrackIds(newSet);
            setLastSelectedIndex(prevIdx);
            scrollKeyboardSelectedTrackIntoView(prevIdx);
          }
        }
      // Shift + Enter: Edit tags of selected track(s)
      } else if (matchesShortcut(e, keyboardShortcuts.editTags)) {
        if (isMiniMode) return;
        const anyModalOpen = isSettingsOpen || isEQOpen || isLyricsOpen || isQueueOpen || isBatchTagEditorOpen ||
          isCreatePlaylistOpen || isCreateFolderOpen || isCreateGroupOpen || renameItemTarget ||
          renamePlaylistTarget || deleteFolderTarget || clearPlaylistTarget || deletePlaylistTarget ||
          deleteTracksTarget || deleteFromDiskTarget || trackDetailsTarget;
        if (!anyModalOpen) {
          const currentSelection = selectedTrackIdsRef.current;
          if (currentSelection.size > 0) {
            e.preventDefault();
            setIsBatchTagEditorOpen(true);
          } else if (currentTrack) {
            e.preventDefault();
            const newSet = new Set([currentTrack.id]);
            selectedTrackIdsRef.current = newSet;
            setSelectedTrackIds(newSet);
            setIsBatchTagEditorOpen(true);
          }
        }
      // Plain Enter: Play selected track
      } else if (matchesShortcut(e, keyboardShortcuts.playSelected)) {
        if (isMiniMode) return;
        const anyModalOpen = isSettingsOpen || isEQOpen || isLyricsOpen || isQueueOpen || isBatchTagEditorOpen ||
          isCreatePlaylistOpen || isCreateFolderOpen || isCreateGroupOpen || renameItemTarget ||
          renamePlaylistTarget || deleteFolderTarget || clearPlaylistTarget || deletePlaylistTarget ||
          deleteTracksTarget || deleteFromDiskTarget || trackDetailsTarget;
        if (!anyModalOpen) {
          const currentList = filteredTracksRef.current;
          const currentSelection = selectedTrackIdsRef.current;
          if (currentSelection.size > 0) {
            e.preventDefault();
            const firstId = Array.from(currentSelection)[0];
            const trackToPlay = currentList.find(t => t.id === firstId) || tracks.find(t => t.id === firstId);
            if (trackToPlay) {
              playTrackWithContext(trackToPlay, currentList);
            }
          } else if (currentList.length > 0) {
            e.preventDefault();
            playTrackWithContext(currentList[0], currentList);
          }
        }
      // Plain Arrow Left / Right: Rewind / Fast-forward by 5 seconds (silent while holding, seeks when stopped)
      } else if (matchesShortcut(e, keyboardShortcuts.seekBackward)) {
        e.preventDefault();
        const dur = duration > 0 ? duration : audioEngine.getDuration();
        const baseTime = pendingSeekTimeRef.current !== null ? pendingSeekTimeRef.current : audioEngine.getCurrentTime();
        const nextTime = Math.max(0, Math.min(dur > 0 ? dur : Infinity, baseTime - 5));

        if (pendingSeekTimeRef.current === null && isPlaying) {
          audioEngine.scrubHold();
        }

        pendingSeekTimeRef.current = nextTime;
        setCurrentTime(nextTime);
        audioEngine.setScrubbing(true);

        if (seekDebounceTimerRef.current) {
          clearTimeout(seekDebounceTimerRef.current);
        }
        seekDebounceTimerRef.current = setTimeout(() => {
          const finalTime = pendingSeekTimeRef.current;
          pendingSeekTimeRef.current = null;
          if (finalTime !== null) {
            audioEngine.seek(finalTime);
          } else {
            audioEngine.scrubCancel();
          }
          audioEngine.setScrubbing(false);
        }, 220);
      } else if (matchesShortcut(e, keyboardShortcuts.seekForward)) {
        e.preventDefault();
        const dur = duration > 0 ? duration : audioEngine.getDuration();
        const baseTime = pendingSeekTimeRef.current !== null ? pendingSeekTimeRef.current : audioEngine.getCurrentTime();
        const nextTime = Math.max(0, Math.min(dur > 0 ? dur : Infinity, baseTime + 5));

        if (pendingSeekTimeRef.current === null && isPlaying) {
          audioEngine.scrubHold();
        }

        pendingSeekTimeRef.current = nextTime;
        setCurrentTime(nextTime);
        audioEngine.setScrubbing(true);

        if (seekDebounceTimerRef.current) {
          clearTimeout(seekDebounceTimerRef.current);
        }
        seekDebounceTimerRef.current = setTimeout(() => {
          const finalTime = pendingSeekTimeRef.current;
          pendingSeekTimeRef.current = null;
          if (finalTime !== null) {
            audioEngine.seek(finalTime);
          } else {
            audioEngine.scrubCancel();
          }
          audioEngine.setScrubbing(false);
        }, 220);
      // Ctrl + Arrow Left / Right: Previous / Next track
      } else if (matchesShortcut(e, keyboardShortcuts.nextTrack)) {
        e.preventDefault();
        handleNext();
      } else if (matchesShortcut(e, keyboardShortcuts.previousTrack)) {
        e.preventDefault();
        handlePrev();
      } else if (matchesShortcut(e, keyboardShortcuts.selectAll)) {
        e.preventDefault();
        if (isTauri()) {
          void loadFullNativePlaybackContext(filteredTracksRef.current).then(all => {
            const ids = new Set(all.map(track => track.id));
            selectedTrackIdsRef.current = ids;
            setSelectedTrackIds(ids);
          });
        } else {
          const ids = new Set(filteredTracks.map(track => track.id));
          selectedTrackIdsRef.current = ids;
          setSelectedTrackIds(ids);
        }
      } else if (matchesShortcut(e, keyboardShortcuts.deleteFromDisk) || matchesShortcut(e, keyboardShortcuts.deleteSelected)) {
        const deleteFromDisk = matchesShortcut(e, keyboardShortcuts.deleteFromDisk);
        const anyModalOpen = isSettingsOpen || isEQOpen || isLyricsOpen || isQueueOpen || isBatchTagEditorOpen ||
          isCreatePlaylistOpen || isCreateFolderOpen || isCreateGroupOpen || renameItemTarget ||
          renamePlaylistTarget || deleteFolderTarget || clearPlaylistTarget || deletePlaylistTarget ||
          deleteTracksTarget || deleteFromDiskTarget || trackDetailsTarget;
        if (!anyModalOpen) {
          if (deleteFromDisk) {
            e.preventDefault();
            const currentSelection = selectedTrackIdsRef.current;
            if (currentSelection.size > 0) {
              setDeleteFromDiskTarget(Array.from(currentSelection));
            } else if (currentTrackRef.current) {
              setDeleteFromDiskTarget([currentTrackRef.current.id]);
            }
          } else if (selectedTrackIds.size > 0) {
            e.preventDefault();
            handleRequestRemoveTracks(Array.from(selectedTrackIds));
          }
        }
      } else if (e.code === 'Escape') {
        if (deleteFromDiskTarget) {
          setDeleteFromDiskTarget(null);
          return;
        }
        if (deleteTracksTarget) {
          setDeleteTracksTarget(null);
          return;
        }
        if (trackDetailsTarget) {
          setTrackDetailsTarget(null);
          return;
        }
        if (isSettingsOpen) {
          setIsSettingsOpen(false);
          return;
        }
        if (isEQOpen) {
          setIsEQOpen(false);
          return;
        }
        if (isLyricsOpen) {
          setIsLyricsOpen(false);
          return;
        }
        if (isQueueOpen) {
          setIsQueueOpen(false);
          return;
        }
        if (isBatchTagEditorOpen) {
          setIsBatchTagEditorOpen(false);
          return;
        }
        if (isCreatePlaylistOpen || editingPlaylistTarget) {
          setIsCreatePlaylistOpen(false);
          setEditingPlaylistTarget(null);
          return;
        }
        if (isCreateFolderOpen) {
          setIsCreateFolderOpen(false);
          return;
        }
        if (isCreateGroupOpen) {
          setIsCreateGroupOpen(false);
          return;
        }
        if (renameItemTarget) {
          setRenameItemTarget(null);
          return;
        }
        if (renamePlaylistTarget) {
          setRenamePlaylistTarget(null);
          return;
        }
        if (deleteFolderTarget) {
          setDeleteFolderTarget(null);
          return;
        }
        if (clearPlaylistTarget) {
          setClearPlaylistTarget(null);
          return;
        }
        if (deletePlaylistTarget) {
          setDeletePlaylistTarget(null);
          return;
        }
        if (contextMenu || playlistContextMenu || folderContextMenu) {
          setContextMenu(null);
          setPlaylistContextMenu(null);
          setFolderContextMenu(null);
          return;
        }
        if (selectedTrackIds.size > 0) {
          setSelectedTrackIds(new Set());
          return;
        }
        if (currentDetail || selectedPlaylistId) {
          handleBackToGrid();
          return;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    isPlaying,
    currentTrack,
    queue,
    queueIndex,
    filteredTracks,
    selectedTrackIds,
    repeatMode,
    keyboardShortcuts,
    isLyricsOpen,
    trackDetailsTarget,
    isSettingsOpen,
    isEQOpen,
    isQueueOpen,
    isBatchTagEditorOpen,
    isCreatePlaylistOpen,
    isCreateFolderOpen,
    isCreateGroupOpen,
    renameItemTarget,
    renamePlaylistTarget,
    deleteFolderTarget,
    clearPlaylistTarget,
    deletePlaylistTarget,
    deleteTracksTarget,
    deleteFromDiskTarget,
    contextMenu,
    playlistContextMenu,
    folderContextMenu,
    currentDetail,
    selectedPlaylistId,
    currentView,
    visibleTabs,
    navigationTabOrder,
    hiddenPluginTabIds,
    isMiniMode,
    toggleMiniMode,
    openLyricsWindow,
    miniLyricsMode,
    attachMiniLyrics,
    closeMiniLyrics,
    isNativeBoundedTrackView,
    nativeTrackIndices,
    nativeTrackTotal,
    selectNativeTrackAtIndex,
    scrollKeyboardSelectedTrackIntoView,
  ]);

  const pendingTauriPathsRef = useRef<Set<string>>(new Set());
  const importTauriTimerRef = useRef<any>(null);

  const applyNativeTrackIdReplacements = (replacements: Array<{ importedId: string; retainedId: string }>) => {
    if (replacements.length === 0) return;
    const byImportedId = new Map(replacements.map(({ importedId, retainedId }) => [importedId, retainedId]));
    const resolveId = (id: string) => {
      let current = id;
      const visited = new Set<string>();
      while (byImportedId.has(current) && !visited.has(current)) {
        visited.add(current);
        current = byImportedId.get(current)!;
      }
      return current;
    };

    setPlaylists(previous => previous.map(playlist => {
      const trackIds = Array.from(new Set(playlist.trackIds.map(resolveId)));
      return trackIds.every((id, index) => id === playlist.trackIds[index])
        && trackIds.length === playlist.trackIds.length ? playlist : { ...playlist, trackIds };
    }));
    setQueue(previous => previous.map(track => {
      const id = resolveId(track.id);
      return id === track.id ? track : { ...track, id };
    }));
    setCurrentTrack(previous => {
      if (!previous) return previous;
      const id = resolveId(previous.id);
      return id === previous.id ? previous : { ...previous, id };
    });
    setSelectedTrackIds(previous => {
      const next = new Set(Array.from(previous, resolveId));
      return next.size === previous.size && Array.from(previous).every(id => next.has(id)) ? previous : next;
    });
  };

  // Synchronous, robust track processor and playlist assigner
  const processImportedTracks = (newTracks: Track[], knownExistingIds?: ReadonlySet<string>) => {
    if (!newTracks || newTracks.length === 0) return;

    const prevTracks = tracksRef.current;
    const existingPaths = new Set(prevTracks.map(t => normalizeTrackPath(t.path)).filter(Boolean));
    const existingKeys = new Set(prevTracks.map(t => `${t.title.trim().toLowerCase()}|||${t.artist.trim().toLowerCase()}`));

    const toAdd: Track[] = [];
    const plTargetIds: string[] = [];
    const updatedMap = new Map<string, Partial<Track>>();

    for (const nt of newTracks) {
      const pathKey = normalizeTrackPath(nt.path);
      const titleArtistKey = `${nt.title.trim().toLowerCase()}|||${nt.artist.trim().toLowerCase()}`;

      if (knownExistingIds?.has(nt.id)) {
        const existing = prevTracks.find(track => track.id === nt.id);
        updatedMap.set(nt.id, {
          ...nt,
          id: nt.id,
          isMissing: false,
          dateAdded: existing?.dateAdded ?? nt.dateAdded,
          playCount: existing?.playCount ?? nt.playCount,
          isFavorite: existing?.isFavorite ?? nt.isFavorite,
        });
        if (pathKey) existingPaths.add(pathKey);
        if (titleArtistKey !== '|||' && titleArtistKey !== 'unknown|||unknown artist') existingKeys.add(titleArtistKey);
        plTargetIds.push(nt.id);
        continue;
      }

      const isPathMatch = !!pathKey && existingPaths.has(pathKey);
      const isTitleArtistMatch = titleArtistKey !== '|||' && titleArtistKey !== 'unknown|||unknown artist' && existingKeys.has(titleArtistKey);

      if (isPathMatch) {
        const existing = prevTracks.find(t => normalizeTrackPath(t.path) === pathKey);
        if (existing) {
          plTargetIds.push(existing.id);
          updatedMap.set(existing.id, {
            ...nt,
            id: existing.id,
            isMissing: false,
            dateAdded: existing.dateAdded,
            playCount: existing.playCount,
            isFavorite: existing.isFavorite,
          });
        }
        continue;
      }

      if (isTitleArtistMatch) {
        // Relocate missing tracks if re-imported from a different folder/drive
        const missingExisting = prevTracks.find(t => t.isMissing && `${t.title.trim().toLowerCase()}|||${t.artist.trim().toLowerCase()}` === titleArtistKey);
        if (missingExisting) {
          plTargetIds.push(missingExisting.id);
          if (pathKey) existingPaths.add(pathKey);
          updatedMap.set(missingExisting.id, {
            ...nt,
            id: missingExisting.id,
            isMissing: false,
            dateAdded: missingExisting.dateAdded,
            playCount: missingExisting.playCount,
            isFavorite: missingExisting.isFavorite,
          });
          continue;
        }
      }

      if (pathKey) existingPaths.add(pathKey);
      if (titleArtistKey !== '|||' && titleArtistKey !== 'unknown|||unknown artist') existingKeys.add(titleArtistKey);
      if (currentView === 'favorites') {
        nt.isFavorite = true;
      }
      toAdd.push(nt);
      plTargetIds.push(nt.id);
    }

    if (updatedMap.size > 0) {
      if (!isTauri() || !isNativeBoundedTrackView) {
        setTracks(prev => prev.map(t => {
          const updates = updatedMap.get(t.id);
          return updates ? { ...t, ...updates } : t;
        }));
      }
      setCurrentTrack(prev => {
        if (!prev) return prev;
        const updates = updatedMap.get(prev.id);
        return updates ? { ...prev, ...updates } : prev;
      });
      setQueue(prev => prev.map(t => {
        const updates = updatedMap.get(t.id);
        return updates ? toTrackSummary({ ...t, ...updates }) : t;
      }));
    }

    if (toAdd.length > 0) {
      if (!isTauri() || !isNativeBoundedTrackView) {
        setTracks(prev => appendUniqueTracks(prev, toAdd));
      }
      setQueue(prev => [...prev, ...toAdd.map(toTrackSummary)]);
    }

    // If currently viewing a specific playlist, immediately add all tracks (new & existing) into it!
    const activePlId = selectedPlaylistIdRef.current || selectedPlaylistId;
    if (activePlId && plTargetIds.length > 0) {
      setPlaylists(prev => prev.map(p => {
        if (p.id === activePlId) {
          const set = new Set(p.trackIds);
          const tracksToAdd = plTargetIds.filter(id => !set.has(id));
          if (tracksToAdd.length === 0) return p;
          return { ...p, trackIds: [...p.trackIds, ...tracksToAdd] };
        }
        return p;
      }));
    } else if (currentView === 'favorites' && plTargetIds.length > 0) {
      setPlaylists(prev => prev.map(p => {
        if (p.id === 'pl_favorites') {
          const set = new Set(p.trackIds);
          const tracksToAdd = plTargetIds.filter(id => !set.has(id));
          if (tracksToAdd.length === 0) return p;
          return { ...p, trackIds: [...p.trackIds, ...tracksToAdd] };
        }
        return p;
      }));
    }

    if (!currentTrack || tracksRef.current.length === 0) {
      const first = toAdd[0] || newTracks[0];
      if (first) playTrackWithContext(first, newTracks);
    }

    if (isTauri() && newTracks.some(track => Boolean(track.path))) {
      void libraryWriteQueueRef.current.catch(() => {}).then(() => {
        if (startupDataLoaded) void loadNativeTracksPage(true);
      });
    }
  };

  // Import native file paths in Tauri desktop with batching & debounce
  const importTauriPaths = (paths: string[]) => {
    if (!paths || paths.length === 0) return;
    for (const p of paths) {
      if (typeof p === 'string' && p.trim().length > 0) {
        pendingTauriPathsRef.current.add(p.trim());
      }
    }

    if (importTauriTimerRef.current) {
      clearTimeout(importTauriTimerRef.current);
    }

    importTauriTimerRef.current = setTimeout(async () => {
      const batchedPaths = Array.from(pendingTauriPathsRef.current);
      pendingTauriPathsRef.current.clear();
      if (batchedPaths.length === 0) return;

      const playlistPaths = batchedPaths.filter(p => /\.(m3u8|m3u)$/i.test(p));
      const audioPaths = batchedPaths.filter(p => !/\.(m3u8|m3u)$/i.test(p));

      // 1. Process dropped M3U / M3U8 playlists
      for (const plPath of playlistPaths) {
        try {
          const res = await invoke<{ name: string; paths: string[] }>('parse_m3u8_file', { path: plPath });
          if (res && res.paths.length > 0) {
            const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: res.paths });
            applyNativeTrackIdReplacements(scanResult.replacements);
            const newPlTracks = hydrateNativeSummaryRows(await libraryRepository.byPaths(res.paths));
            refreshNativeCatalogView();
            if (newPlTracks.length > 0) {
              const newPl: Playlist = {
                id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                name: res.name || 'Imported Playlist',
                trackIds: newPlTracks.map(track => track.id),
                isSystem: false,
                order: playlists.length,
              };
              setPlaylists(prev => [...prev, newPl]);
              if (!isNativeBoundedTrackView) {
                setTracks(prev => appendUniqueTracks(prev, newPlTracks));
              }
            }
          }
        } catch (e) {
          console.warn('Failed to parse dropped playlist:', e);
        }
      }

      if (audioPaths.length === 0) return;

      try {
        const knownExistingIds = new Set(await libraryRepository.existingPathIds(audioPaths));
        const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: audioPaths });
        applyNativeTrackIdReplacements(scanResult.replacements);
        scanResult.replacements.forEach(({ retainedId }) => knownExistingIds.add(retainedId));
        const scannedRows = await libraryRepository.byPaths(audioPaths);
        if (scannedRows.length > 0) {
          processImportedTracks(hydrateNativeSummaryRows(scannedRows), knownExistingIds);
        }
        refreshNativeCatalogView();
      } catch (err) {
        console.warn('Error reading Tauri dropped files:', err);
      }
    }, 60);
  };

  // Process imported audio files from HTML5 input / drop
  const importFiles = async (files: File[]) => {
    const audioFiles = files.filter(f => 
      /\.(mp3|flac|wav|ogg|m4a|aac|opus|wma)$/i.test(f.name) || f.type.startsWith('audio/')
    );

    if (audioFiles.length === 0) return;

    if (isTauri()) {
      const nativePaths: string[] = audioFiles
        .map(f => (f as any).path)
        .filter((p): p is string => typeof p === 'string' && p.length > 0);
      if (nativePaths.length > 0) {
        await importTauriPaths(nativePaths);
        return;
      }
    }

    // Fallback in web mode: check if any image files were dropped alongside audio files
    const imageFiles = files.filter(f => 
      /\.(jpg|jpeg|png|webp)$/i.test(f.name) || f.type.startsWith('image/')
    );
    let fallbackCoverUrl: string | undefined;
    if (imageFiles.length > 0) {
      const preferred = imageFiles.find(img => 
        /^(cover|folder|front|album|soundtrack|ost)/i.test(img.name)
      ) || imageFiles[0];
      try {
        fallbackCoverUrl = URL.createObjectURL(preferred);
      } catch (_) {}
    }

    const newTracks: Track[] = [];
    for (const f of audioFiles) {
      try {
        const parsed = await parseAudioFile(f);
        if (!parsed.coverArt && fallbackCoverUrl) {
          parsed.coverArt = fallbackCoverUrl;
        }
        newTracks.push(parsed);
      } catch (err) {
        console.warn('Error reading file metadata:', err);
      }
    }

    if (newTracks.length > 0) {
      processImportedTracks(newTracks);
    }
  };

  const handleOpenFiles = async () => {
    if (isTauri()) {
      try {
        const paths = await invoke<string[]>('open_file_dialog');
        if (paths.length > 0) {
          const knownExistingIds = new Set(await libraryRepository.existingPathIds(paths));
          const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths });
          applyNativeTrackIdReplacements(scanResult.replacements);
          scanResult.replacements.forEach(({ retainedId }) => knownExistingIds.add(retainedId));
          const rows = await libraryRepository.byPaths(paths);
          processImportedTracks(hydrateNativeSummaryRows(rows), knownExistingIds);
          refreshNativeCatalogView();
        }
      } catch (err) {
        console.warn('Native open file dialog error:', err);
      }
      return; // Always return in Tauri, never fall through to browser input!
    }
    fileInputRef.current?.click();
  };

  const genres = useMemo(() => {
    const set = new Set<string>();
    tracks.forEach(t => {
      if (t.genre) set.add(t.genre);
    });
    return Array.from(set);
  }, [tracks]);

  const handleSelectTrack = (trackId: string, e: React.MouseEvent, index: number) => {
    pendingKeyboardTrackIndexRef.current = null;
    setPendingKeyboardTrackIndex(null);
    if (e.shiftKey && lastSelectedIndexRef.current !== null) {
      const start = Math.min(lastSelectedIndexRef.current, index);
      const end = Math.max(lastSelectedIndexRef.current, index);
      if (isNativeBoundedTrackView) {
        if (orderedNativeTrackIds !== null) {
          const ids = readyOrderedNativeTrackIds?.slice(start, end + 1) ?? [];
          selectedTrackIdsRef.current = new Set(ids);
          setSelectedTrackIds(new Set(ids));
          return;
        }
        void (async () => {
          const filterKind = selectedAlbum ? 'album' : selectedArtist ? 'artist' : selectedGenre ? 'genre' : undefined;
          const noAlbumLabel = language === 'ru' ? 'Без альбома' : 'No Album';
          const unknownArtistLabel = language === 'ru' ? 'Неизвестный исполнитель' : 'Unknown Artist';
          const noGenreLabel = language === 'ru' ? 'Без жанра' : 'No Genre';
          let filterValue = selectedAlbum || selectedArtist || selectedGenre || '';
          if ((filterKind === 'album' && filterValue === noAlbumLabel)
            || (filterKind === 'artist' && filterValue === unknownArtistLabel)
            || (filterKind === 'genre' && filterValue === noGenreLabel)) filterValue = '';
          const ids: string[] = [];
          for (let offset = start; offset <= end; offset += 500) {
            const page = await libraryRepository.page({
              search: searchQuery,
              sortBy: sortBy === 'custom' ? 'title' : sortBy,
              descending: sortOrder === 'desc',
              offset,
              limit: Math.min(500, end - offset + 1),
              filterKind,
              filterValue,
              favoriteOnly: currentView === 'favorites',
              excludedIds: [...isolatedTrackIds],
            });
            ids.push(...page.items.map(item => item.id));
          }
          const newSet = new Set(ids);
          selectedTrackIdsRef.current = newSet;
          setSelectedTrackIds(newSet);
        })().catch(error => console.warn('Unable to select track range from SQLite:', error));
      } else {
        const rangeIds = filteredTracks.slice(start, end + 1).map(t => t.id);
        const newSet = new Set(rangeIds);
        selectedTrackIdsRef.current = newSet;
        setSelectedTrackIds(newSet);
      }
    } else if (e.ctrlKey || e.metaKey) {
      const updated = new Set(selectedTrackIdsRef.current);
      if (updated.has(trackId)) {
        updated.delete(trackId);
      } else {
        updated.add(trackId);
      }
      selectedTrackIdsRef.current = updated;
      setSelectedTrackIds(updated);
      lastSelectedIndexRef.current = index;
      setLastSelectedIndex(index);
    } else {
      const newSet = new Set([trackId]);
      selectedTrackIdsRef.current = newSet;
      setSelectedTrackIds(newSet);
      lastSelectedIndexRef.current = index;
      setLastSelectedIndex(index);
    }
  };

  const updateTrackRelocation = (trackId: string, newPath: string, newSrc: string, metadata?: any) => {
    const resolvedCover = metadata?.cover_art && isTauri()
      ? (isCachedCoverUrl(metadata.cover_art) ? metadata.cover_art : convertFileSrc(metadata.cover_art))
      : (metadata?.coverArt || undefined);

    setTracks(prev => prev.map(t => {
      if (t.id === trackId) {
        return {
          ...t,
          path: newPath,
          src: newSrc,
          isMissing: false,
          title: metadata?.title || t.title,
          artist: metadata?.artist || t.artist,
          album: metadata?.album || t.album,
          duration: metadata?.duration_seconds || metadata?.duration || t.duration,
          coverArt: resolvedCover || t.coverArt,
        };
      }
      return t;
    }));

    if (currentTrack && currentTrack.id === trackId) {
      const updatedCurr: Track = {
        ...currentTrack,
        path: newPath,
        src: newSrc,
        isMissing: false,
        title: metadata?.title || currentTrack.title,
        artist: metadata?.artist || currentTrack.artist,
        album: metadata?.album || currentTrack.album,
        duration: metadata?.duration_seconds || metadata?.duration || currentTrack.duration,
        coverArt: resolvedCover || currentTrack.coverArt,
      };
      setCurrentTrack(updatedCurr);
      audioEngine.playTrack(newSrc, true, true, updatedCurr.duration, newPath);
      setIsPlaying(true);
    }
  };

  const handleRelocateTrack = async (track: Track) => {
    let newPath: string | null = null;
    if (isTauri()) {
      try {
        const picked = await invoke<string | null>('pick_single_audio_file');
        if (picked) {
          newPath = picked;
        }
      } catch (err) {
        console.error('Failed to pick file:', err);
      }
    } else {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'audio/*';
      input.onchange = (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (file) {
          const url = URL.createObjectURL(file);
          updateTrackRelocation(track.id, file.name, url);
        }
      };
      input.click();
      return;
    }

    if (newPath) {
      let meta: any = null;
      if (isTauri()) {
        try {
          const metaList = await invoke<any[]>('read_audio_files', { paths: [newPath] });
          if (metaList && metaList.length > 0) meta = metaList[0];
        } catch (_) {}
      }
      const newSrc = convertFileSrc(newPath);
      updateTrackRelocation(track.id, newPath, newSrc, meta);
    }
  };

  // Plays a specific track at an existing index in the queue without replacing the queue
  const playQueueIndex = async (index: number, fadeOutPrevious = true) => {
    if (index < 0 || index >= queue.length) return;
    const track = queue[index];
    if (track.isMissing) {
      handleRelocateTrack(track);
      return;
    }
    const detailedTrack = await getTrackWithDetails(track);
    setQueue(prev => prev.map((item, itemIndex) => itemIndex === index ? toTrackSummary(detailedTrack) : item));
    setQueueIndex(index);
    setCurrentTrack(detailedTrack);
    setCurrentTime(0);
    setDuration(detailedTrack.duration || 0);
    try {
      await audioEngine.playTrack(detailedTrack.src, true, true, detailedTrack.duration, detailedTrack.path, fadeOutPrevious);
      setIsPlaying(true);
    } catch (e) {
      console.warn('Queue playback start error:', e);
      if (track.path && isTauri()) {
        const exists = await invoke<boolean>('check_file_exists', { path: track.path });
        if (!exists) {
          setTracks(prev => prev.map(t => t.id === track.id ? { ...t, isMissing: true } : t));
          setCurrentTrack(prev => prev && prev.id === track.id ? { ...prev, isMissing: true } : prev);
          handleRelocateTrack(track);
        }
      }
    }
  };

  const loadFullNativePlaybackContext = async (
    fallback: Track[],
    contextPlaylistId?: string,
    collectionFilter?: { kind: LibraryCollectionKind; name: string },
  ): Promise<Track[]> => {
    if (!isTauri()) return fallback;
    try {
      await libraryWriteQueueRef.current.catch(() => {});
      const orderedPlaylist = collectionFilter
        ? undefined
        : contextPlaylistId !== undefined
          ? playlists.find(item => item.id === contextPlaylistId)
        : selectedPlaylistId
          ? playlists.find(item => item.id === selectedPlaylistId)
          : currentView === 'favorites' && sortBy === 'custom'
            ? playlists.find(item => item.id === 'pl_favorites')
            : undefined;
      let rows: TrackSummary[] = [];
      if (orderedPlaylist) {
        rows = await libraryRepository.byIds(orderedPlaylist.trackIds);
      } else {
        const miniCollectionFilterKind = collectionFilter?.kind === 'albums' ? 'album'
          : collectionFilter?.kind === 'artists' ? 'artist'
            : collectionFilter?.kind === 'genres' ? 'genre' : undefined;
        const filterKind = miniCollectionFilterKind
          || (selectedAlbum ? 'album' : selectedArtist ? 'artist' : selectedGenre ? 'genre' : undefined);
        const noAlbumLabel = language === 'ru' ? 'Без альбома' : 'No Album';
        const unknownArtistLabel = language === 'ru' ? 'Неизвестный исполнитель' : 'Unknown Artist';
        const noGenreLabel = language === 'ru' ? 'Без жанра' : 'No Genre';
        let filterValue = collectionFilter?.name ?? (selectedAlbum || selectedArtist || selectedGenre || '');
        if ((filterKind === 'album' && filterValue === noAlbumLabel)
          || (filterKind === 'artist' && filterValue === unknownArtistLabel)
          || (filterKind === 'genre' && filterValue === noGenreLabel)) filterValue = '';
        const favoriteOnly = currentView === 'favorites';
        let offset = 0;
        let total = 0;
        do {
          const page = await libraryRepository.page({
            search: collectionFilter ? undefined : searchQuery,
            sortBy: sortBy === 'custom' ? 'title' : sortBy,
            descending: sortOrder === 'desc',
            offset,
            limit: 500,
            filterKind,
            filterValue,
            favoriteOnly,
            excludedIds: collectionFilter ? [...isolatedTrackIds] : [],
          });
          rows.push(...page.items);
          total = page.total;
          offset += page.items.length;
          if (page.items.length === 0) break;
        } while (offset < total);
      }
      let complete = hydrateNativeSummaryRows(rows);
      // Include freshly imported rows that may not have reached SQLite yet. Rebuild
      // playlist results from its ID sequence so missing rows never reorder the queue.
      const byId = new Map(complete.map(item => [item.id, item]));
      for (const item of fallback) if (!byId.has(item.id)) byId.set(item.id, item);
      if (orderedPlaylist) {
        return orderedPlaylist.trackIds.map(id => byId.get(id)).filter((item): item is Track => Boolean(item));
      }
      if (isolatedTrackIds.size > 0) {
        complete = complete.filter(item => !isolatedTrackIds.has(item.id));
      }
      if (sortBy === 'custom') {
        if (sortOrder === 'desc') complete.reverse();
      } else {
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        complete.sort((a, b) => {
          const left = a[sortBy as keyof Track] ?? '';
          const right = b[sortBy as keyof Track] ?? '';
          if (typeof left === 'string' && typeof right === 'string') {
            const result = collator.compare(left, right);
            return sortOrder === 'asc' ? result : -result;
          }
          return sortOrder === 'asc' ? (left > right ? 1 : left < right ? -1 : 0) : (left < right ? 1 : left > right ? -1 : 0);
        });
      }
      return complete;
    } catch (error) {
      console.warn('Unable to load the full playback context from SQLite; using the loaded page:', error);
      return fallback;
    }
  };

  // A full view context is materialized only when playback starts; the library itself remains paged.
  const playTrackWithContext = async (
    track: Track,
    contextTracks?: Track[],
    contextIsComplete = false,
    contextPlaylistId?: string,
    collectionFilter?: { kind: LibraryCollectionKind; name: string },
  ) => {
    if (track.isMissing) {
      handleRelocateTrack(track);
      return;
    }

    const list = contextTracks && contextTracks.length > 0 ? contextTracks : [track];
    const detailedTrack = await getTrackWithDetails(track);
    const completeContext = contextIsComplete
      ? list
      : await loadFullNativePlaybackContext(list, contextPlaylistId, collectionFilter);
    const playbackList = completeContext.map(item => toTrackSummary(item.id === detailedTrack.id ? detailedTrack : item));
    setQueue(playbackList);
    const idx = playbackList.findIndex(item => item.id === detailedTrack.id);
    const targetIdx = idx !== -1 ? idx : 0;
    setQueueIndex(targetIdx);

    setCurrentTrack(detailedTrack);
    setCurrentTime(0);
    setDuration(detailedTrack.duration || 0);
    try {
      await audioEngine.playTrack(detailedTrack.src, true, true, detailedTrack.duration, detailedTrack.path);
      setIsPlaying(true);
    } catch (e) {
      console.warn('Playback start error:', e);
      if (track.path && isTauri()) {
        const exists = await invoke<boolean>('check_file_exists', { path: track.path });
        if (!exists) {
          setTracks(prev => prev.map(t => t.id === track.id ? { ...t, isMissing: true } : t));
          setCurrentTrack(prev => prev && prev.id === track.id ? { ...prev, isMissing: true } : prev);
          handleRelocateTrack(track);
        }
      }
    }
  };

  const playTrack = async (track: Track) => {
    playTrackWithContext(track, filteredTracks.length > 0 ? filteredTracks : [track]);
  };

  const handleClearQueue = () => {
    setQueue([]);
    setQueueIndex(0);
    setCurrentTrack(null);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setIsLyricsOpen(false);
    audioEngine.stop(true);
  };

  const handlePluginPlayStream = async (pluginId: string, request: PluginStreamRequest) => {
    const streamTrack: Track = {
      id: `host-plugin:${pluginId}:${request.itemId ?? request.url}`,
      title: request.title,
      artist: request.artist || pluginId,
      album: request.album || pluginId,
      duration: 0,
      src: request.url,
      coverArt: request.artwork,
      dateAdded: Date.now(),
      playCount: 0,
      isFavorite: false,
      format: 'Internet stream',
    };
    setQueue([]);
    setQueueIndex(-1);
    setCurrentTrack(streamTrack);
    setCurrentTime(0);
    setDuration(0);
    setIsLyricsOpen(false);
    setPluginPlaybackError(null);
    setIsPlaying(false);
    await audioEngine.playStream(request.url);
  };

  const isPluginStreamActive = (pluginId: string) => currentTrackRef.current?.id.startsWith(`host-plugin:${pluginId}:`) ?? false;

  const handlePluginPause = async (pluginId: string) => {
    if (isPluginStreamActive(pluginId)) await audioEngine.pause();
  };

  const handlePluginResume = async (pluginId: string) => {
    if (isPluginStreamActive(pluginId)) await audioEngine.resume();
  };

  const handlePluginStop = (pluginId: string) => {
    if (!isPluginStreamActive(pluginId)) return;
    audioEngine.stop(false);
    setCurrentTrack(null);
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
  };

  const setPluginStorageValue = useCallback(<T,>(pluginId: string, key: string, value: T) => {
    setPluginData(previous => {
      const next = { ...previous, [pluginId]: { ...(previous[pluginId] ?? {}), [key]: value } };
      pluginDataRef.current = next;
      return next;
    });
  }, []);

  const pluginModuleHostServices: PluginModuleHostServices = {
    language: language === 'ru' ? 'ru' : 'en',
    playStream: (pluginId, request) => handlePluginPlayStream(pluginId, request),
    pause: pluginId => handlePluginPause(pluginId),
    resume: pluginId => handlePluginResume(pluginId),
    stop: pluginId => handlePluginStop(pluginId),
    getStationArtwork: async streamUrl => {
      if (isTauri()) {
        try { return await invoke<string | null>('fetch_radio_station_artwork', { streamUrl }); }
        catch (error) { console.warn('Failed to load radio station artwork:', error); return null; }
      }
      return (await fetchAzuraCastNowPlaying(streamUrl))?.artworkUrl ?? null;
    },
    getStationsNowPlaying: async streamUrls => {
      if (isTauri()) {
        try { return await invoke<PluginStationNowPlaying[]>('fetch_radio_station_nowplaying_batch', { streamUrls }); }
        catch (error) { console.warn('Failed to check radio station updates:', error); return []; }
      }
      return (await fetchAzuraCastNowPlayingBatch(streamUrls)).flatMap(info => info.streamUrl ? [{
        streamUrl: info.streamUrl,
        stationShortcode: info.stationShortcode ?? '',
        songId: info.songId ?? '',
        playedAt: info.playedAt,
        artworkUrl: info.artworkUrl,
      }] : []);
    },
    getPlayback: () => externalPluginRuntime.getPlaybackSnapshot(),
    subscribePlayback: listener => externalPluginRuntime.subscribePlayback(listener),
    openTextFiles: openPluginTextFiles,
    readPluginDataFile: async (pluginId, relativePath) => {
      if (isTauri()) return invoke<string | null>('read_plugin_data_file', { pluginId, relativePath });
      return localStorage.getItem(`arachnid_plugin_data:${pluginId}:${relativePath}`);
    },
    writePluginDataFile: async (pluginId, relativePath, content) => {
      if (isTauri()) {
        await invoke('write_plugin_data_file', { pluginId, relativePath, content });
        return;
      }
      localStorage.setItem(`arachnid_plugin_data:${pluginId}:${relativePath}`, content);
    },
    getStorageValue: (pluginId, key, fallback) => {
      const value = pluginDataRef.current[pluginId]?.[key];
      return value === undefined ? fallback : value as typeof fallback;
    },
    setStorageValue: setPluginStorageValue,
  };
  externalPluginRuntime.configureHostServices(pluginModuleHostServices);

  useEffect(() => {
    const id = currentTrack?.id ?? '';
    const pluginSource = id.startsWith('host-plugin:') ? id.slice('host-plugin:'.length) : '';
    const separator = pluginSource.indexOf(':');
    externalPluginRuntime.updatePlayback({
      track: currentTrack ? {
        title: currentTrack.title || '',
        artist: currentTrack.artist || '',
        album: currentTrack.album || '',
        duration: currentTrack.duration || 0,
      } : null,
      isPlaying,
      currentTime,
      pluginId: separator >= 0 ? pluginSource.slice(0, separator) : null,
      itemId: separator >= 0 ? pluginSource.slice(separator + 1) : null,
      error: pluginPlaybackError,
    });
  }, [currentTrack?.id, currentTrack?.title, currentTrack?.artist, currentTrack?.album, currentTrack?.duration, currentTrack?.coverArt, isPlaying, currentTime, pluginPlaybackError]);

  pluginViewIdsRef.current = new Set(modulePluginViews.map(view => view.tabId));
  const pluginNavigationTabs = modulePluginViews.map(view => ({
    id: view.tabId as MainViewType,
    label: view.label,
    icon: view.icon === 'radio' ? Radio : view.icon === 'music' ? Music : ListMusic,
  }));
  const visiblePluginNavigationTabs = pluginNavigationTabs.filter(tab => !hiddenPluginTabIds.includes(tab.id));
  const activePluginView = modulePluginViews.find(view => view.tabId === currentView);

  const handlePlayPause = async () => {
    if (!currentTrack) {
      if (queue.length > 0) {
        const idx = (queueIndex >= 0 && queueIndex < queue.length) ? queueIndex : 0;
        playQueueIndex(idx);
        return;
      }
      if (filteredTracks.length > 0) {
        playTrackWithContext(filteredTracks[0], filteredTracks);
      }
      return;
    }
    if (isPlaying) {
      setIsPlaying(false);
      await audioEngine.pause();
    } else {
      setIsPlaying(true);
      await audioEngine.resume();
    }
  };

  const handleNext = (isAutomaticAdvance = false) => {
    if (queue.length === 0) return;
    const fadeOutPrevious = !isAutomaticAdvance;
    if (isShuffled) {
      const nextIdx = Math.floor(Math.random() * queue.length);
      playQueueIndex(nextIdx, fadeOutPrevious);
      return;
    }
    const nextIdx = (queueIndex + 1) % queue.length;
    playQueueIndex(nextIdx, fadeOutPrevious);
  };

  const handlePrev = (forcePrevious: boolean = false) => {
    if (queue.length === 0) return;

    const now = performance.now();
    const isDoublePress = (now - lastPrevPressRef.current) < 2500;
    lastPrevPressRef.current = now;

    // If played more than 4 seconds and this is a single press (and not explicitly forced via media button): restart from 0:00
    if (currentTime > 4 && !isDoublePress && !forcePrevious) {
      audioEngine.seek(0);
      setCurrentTime(0);
      return;
    }

    // Double press within 2.5s OR forcePrevious OR at track start (<= 4s): switch to previous track in queue
    const prevIdx = (queueIndex - 1 + queue.length) % queue.length;
    playQueueIndex(prevIdx);
  };

  const handleTrackEnded = () => {
    if (currentTrackRef.current?.id.startsWith('host-plugin:')) {
      setIsPlaying(false);
      return;
    }
    if (repeatMode === 'one') {
      const cur = currentTrackRef.current;
      if (discordEnabledRef.current && discordPluginEnabledRef.current && cur) {
        discordRpc.updatePresence({
          enabled: true,
          trackName: cur.title,
          artist: cur.artist,
          album: cur.album,
          duration: cur.duration || audioEngine.getDuration() || 0,
          currentTime: 0,
          isPlaying: true,
          coverArt: cur.coverArt,
          fallbackIcon: discordFallbackIconRef.current,
          coverHost: discordCoverHostRef.current,
          showPlayIcon: discordShowPlayIconRef.current,
          showPauseIcon: discordShowPauseIconRef.current,
          statusMode: discordStatusModeRef.current,
          customClientId: discordCustomClientIdRef.current,
        });
      }
      return;
    } else if (repeatMode === 'all') {
      handleNext(true);
    } else {
      if (queueIndex < queue.length - 1) {
        handleNext(true);
      } else {
        setIsPlaying(false);
      }
    }
  };
  handleTrackEndedRef.current = handleTrackEnded;

  const handleSeek = (time: number) => {
    if (seekDebounceTimerRef.current) {
      clearTimeout(seekDebounceTimerRef.current);
      seekDebounceTimerRef.current = null;
    }
    pendingSeekTimeRef.current = null;
    audioEngine.setScrubbing(false);
    setCurrentTime(time);
    audioEngine.seek(time);

    if (discordEnabled && discordPluginEnabled && currentTrack) {
      discordRpc.updatePresence({
        enabled: true,
        trackName: currentTrack.title,
        artist: currentTrack.artist,
        album: currentTrack.album,
        duration: currentTrack.duration || audioEngine.getDuration() || 0,
        currentTime: time,
        isPlaying: isPlaying,
        coverArt: currentTrack.coverArt,
        fallbackIcon: discordFallbackIcon,
        coverHost: discordCoverHost,
        showPlayIcon: discordShowPlayIcon,
        showPauseIcon: discordShowPauseIcon,
        statusMode: discordStatusMode,
        customClientId: discordCustomClientId,
        language: language,
      });
    }
  };
  miniLyricsSeekHandlerRef.current = handleSeek;

  const handleVolumeChange = (vol: number) => {
    volumeRef.current = vol;
    setVolume(vol);
    if (vol > 0) {
      lastNonZeroVolumeRef.current = vol;
      isMutedRef.current = false;
      setIsMuted(false);
      audioEngine.setMuted(false);
      audioEngine.setVolume(vol);
    } else {
      isMutedRef.current = true;
      setIsMuted(true);
      audioEngine.setMuted(true);
    }
  };

  const handleToggleMute = () => {
    const currentlyMuted = isMutedRef.current || volumeRef.current === 0;
    if (currentlyMuted) {
      const restore = lastNonZeroVolumeRef.current > 0.05 ? lastNonZeroVolumeRef.current : 0.85;
      isMutedRef.current = false;
      volumeRef.current = restore;
      setIsMuted(false);
      setVolume(restore);
      audioEngine.setMuted(false);
      audioEngine.setVolume(restore);
    } else {
      if (volumeRef.current > 0) {
        lastNonZeroVolumeRef.current = volumeRef.current;
      }
      isMutedRef.current = true;
      setIsMuted(true);
      audioEngine.setMuted(true);
    }
  };

  const handleToggleShuffle = () => {
    setIsShuffled(!isShuffled);
  };

  // Persistent refs for MediaSession action handlers so they never get dropped or desynchronized
  const handlePlayPauseRef = useRef(handlePlayPause);
  handlePlayPauseRef.current = handlePlayPause;

  const handleNextRef = useRef(handleNext);
  handleNextRef.current = handleNext;

  const handlePrevRef = useRef(handlePrev);
  handlePrevRef.current = handlePrev;

  const handleSeekRef = useRef(handleSeek);
  handleSeekRef.current = handleSeek;

  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  // System Media Transport Controls (SMTC) & Bluetooth Headphone Media Buttons
  // Registered ONCE on mount so Windows SMTC never loses registration during playback state changes!
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;

    try {
      navigator.mediaSession.setActionHandler('play', () => {
        handlePlayPauseRef.current();
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        handlePlayPauseRef.current();
      });
      navigator.mediaSession.setActionHandler('stop', () => {
        audioEngine.pause();
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        handleNextRef.current();
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        // Triple-click on bluetooth headphones sends previoustrack -> force switch to previous track!
        handlePrevRef.current(true);
      });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const offset = details.seekOffset || 10;
        const cur = audioEngine.getCurrentTime();
        handleSeekRef.current(Math.max(0, cur - offset));
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const offset = details.seekOffset || 10;
        const cur = audioEngine.getCurrentTime();
        handleSeekRef.current(cur + offset);
      });
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime !== undefined && !isNaN(details.seekTime)) {
          handleSeekRef.current(details.seekTime);
        }
      });
    } catch (e) {
      console.warn('MediaSession setActionHandler error:', e);
    }
  }, []);

  // Update MediaSession metadata and playbackState dynamically
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;

    if (currentTrack) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: currentTrack.title,
          artist: currentTrack.artist,
          album: currentTrack.album || '',
          artwork: currentTrack.coverArt
            ? [{ src: coverVariantUrl(currentTrack.coverArt, 256) || currentTrack.coverArt, sizes: '256x256' }]
            : [],
        });
      } catch (_) {}
    } else {
      navigator.mediaSession.metadata = null;
    }

    navigator.mediaSession.playbackState = !currentTrack ? 'none' : (isPlaying ? 'playing' : 'paused');
  }, [currentTrack, isPlaying]);

  const handleToggleRepeat = () => {
    setRepeatMode(prev => {
      const next = prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off';
      audioEngine.setRepeatMode(next);
      return next;
    });
  };

  const handleToggleFavorite = (trackId: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const knownTrack = tracksRef.current.find(track => track.id === trackId)
      || queue.find(track => track.id === trackId)
      || (currentTrack?.id === trackId ? currentTrack : undefined);
    const nextFavorite = !(knownTrack?.isFavorite ?? false);
    setTracks(prev => prev.map(track => track.id === trackId ? { ...track, isFavorite: nextFavorite } : track));
    setQueue(prev => prev.map(track => track.id === trackId ? { ...track, isFavorite: nextFavorite } : track));
    setCurrentTrack(prev => prev?.id === trackId ? { ...prev, isFavorite: nextFavorite } : prev);
    setPlaylists(prev => prev.map(playlist => {
      if (playlist.id !== 'pl_favorites') return playlist;
      const trackIds = nextFavorite
        ? [...new Set([...playlist.trackIds, trackId])]
        : playlist.trackIds.filter(id => id !== trackId);
      return { ...playlist, trackIds };
    }));
    if (isTauri()) void libraryRepository.setFavorites([trackId], nextFavorite)
      .catch(error => console.warn('Failed to update track favorite state in SQLite:', error));
  };

  const handleAddTracksToFavorites = (trackIds: string[]) => {
    if (!trackIds || trackIds.length === 0) return;
    const idSet = new Set(trackIds);
    setTracks(prev => prev.map(t => idSet.has(t.id) ? { ...t, isFavorite: true } : t));
    setQueue(prev => prev.map(t => idSet.has(t.id) ? { ...t, isFavorite: true } : t));
    if (isTauri()) void libraryRepository.setFavorites(trackIds, true)
      .catch(error => console.warn('Failed to add tracks to SQLite favorites:', error));
    // Also sync with the system favorites playlist
    setPlaylists(prev => prev.map(p => {
      if (p.id === 'pl_favorites') {
        const unique = Array.from(new Set([...p.trackIds, ...trackIds]));
        return { ...p, trackIds: unique };
      }
      return p;
    }));
  };

  const handleAddNavigationTab = (tabId: string) => {
    if (isPluginViewId(tabId)) {
      setHiddenPluginTabIds(previous => previous.filter(id => id !== tabId));
      return;
    }
    if (navigationTabOrder.includes(tabId)) return;
    setNavigationTabOrder([...navigationTabOrder, tabId]);
  };

  const handleRemoveNavigationTab = (tabId: string) => {
    if (isPluginViewId(tabId)) {
      setHiddenPluginTabIds(previous => previous.includes(tabId) ? previous : [...previous, tabId]);
      setNavigationTabOrder(previous => previous.filter(id => id !== tabId));
      if (currentView === tabId) {
        setCurrentView(navigationTabOrder.find(isMainViewType) || 'tracks');
        setSelectedPlaylistId(null);
        setSelectedAlbum(null);
        setSelectedArtist(null);
        setSelectedGenre(null);
      }
      return;
    }
    const knownVisibleTabs = navigationTabOrder.filter(isMainViewType);
    if (isMainViewType(tabId) && knownVisibleTabs.length <= 1) return;
    const nextOrder = navigationTabOrder.filter(id => id !== tabId);
    if (nextOrder.length === 0) return;
    setNavigationTabOrder(nextOrder);

    if (currentView === tabId && isMainViewType(currentView)) {
      const firstAvailable = nextOrder.find(isMainViewType) || 'tracks';
      setCurrentView(firstAvailable);
      setSelectedPlaylistId(null);
      setSelectedAlbum(null);
      setSelectedArtist(null);
      setSelectedGenre(null);
    }
  };

  const handleReorderNavigationTabs = (tabOrder: string[]) => {
    setNavigationTabOrder(normalizeNavigationTabOrder(tabOrder));
  };

  const handlePlaySelected = async () => {
    const selected = isTauri()
      ? await loadNativeTracksByIds([...selectedTrackIds])
      : tracks.filter(track => selectedTrackIds.has(track.id));
    if (selected.length > 0) await playTrackWithContext(selected[0], selected, isTauri());
  };

  const handleAddSelectedToQueue = async () => {
    const selected = isTauri()
      ? await loadNativeTracksByIds([...selectedTrackIds])
      : tracks.filter(track => selectedTrackIds.has(track.id));
    setQueue(prev => [...prev, ...selected.map(toTrackSummary)]);
    setSelectedTrackIds(new Set());
  };

  const handleDropTracksToPlaylist = (playlistId: string, trackIds: string[]) => {
    setPlaylists(prev => prev.map(p => {
      if (p.id === playlistId) {
        const unique = Array.from(new Set([...p.trackIds, ...trackIds]));
        return { ...p, trackIds: unique };
      }
      return p;
    }));
  };

  const handleCreatePlaylist = (folderId?: string | null, groupId?: string | null, initialTrackIds?: string[]) => {
    setPlaylistCreationTarget({ folderId, groupId, initialTrackIds });
    setIsCreatePlaylistOpen(true);
  };

  const handleCreatePlaylistSubmit = (
    name: string,
    description?: string,
    coverType?: FolderCoverType,
    color?: string,
    icon?: string
  ) => {
    if (editingPlaylistTarget) {
      setPlaylists(prev => prev.map(p => {
        if (p.id === editingPlaylistTarget.id) {
          return {
            ...p,
            name: name.trim(),
            description: description?.trim() || undefined,
            coverType: coverType || 'first_playlist',
            color: color || undefined,
            icon: icon || undefined,
          };
        }
        return p;
      }));
      setEditingPlaylistTarget(null);
      return;
    }

    const newPl: Playlist = {
      id: `pl_${Date.now()}`,
      name: name.trim(),
      description: description?.trim() || undefined,
      coverType: coverType || 'first_playlist',
      color: color || undefined,
      icon: icon || undefined,
      trackIds: playlistCreationTarget?.initialTrackIds ? [...playlistCreationTarget.initialTrackIds] : [],
      isSystem: false,
      folderId: playlistCreationTarget?.folderId || null,
      groupId: playlistCreationTarget?.groupId || null,
      order: playlists.length,
    };
    setPlaylists(prev => [...prev, newPl]);
    selectedPlaylistIdRef.current = newPl.id;
    setSelectedPlaylistId(newPl.id);
    setSortBy('custom');
    setSortOrder('asc');
    setPlaylistCreationTarget(null);
  };

  // Open native playlists directory in explorer
  const handleOpenPlaylistsFolder = () => {
    if (isTauri()) {
      invoke('open_app_folder', { subfolder: 'playlists' }).catch(err => {
        console.warn('Failed to open playlists folder:', err);
      });
    }
  };

  // Export a playlist to standard M3U8 file
  const handleExportPlaylistM3U8 = async (playlist: Playlist) => {
    const plTracks = isTauri()
      ? hydrateNativeSummaryRows(await libraryRepository.byIds(playlist.trackIds))
      : playlist.trackIds.map(id => tracks.find(track => track.id === id)).filter((track): track is Track => !!track);

    if (isTauri()) {
      try {
        const exportTracks = plTracks.map(t => ({
          path: t.path || null,
          artist: t.artist || 'Unknown Artist',
          title: t.title || 'Unknown Title',
          duration: t.duration || 0,
        }));
        await invoke('export_playlist_to_m3u8', {
          playlistName: playlist.name,
          tracks: exportTracks,
        });
      } catch (err) {
        console.warn('Failed to export playlist:', err);
      }
    } else {
      // Browser fallback: download blob
      let content = `#EXTM3U\n#PLAYLIST:${playlist.name}\n`;
      for (const t of plTracks) {
        content += `#EXTINF:${Math.round(t.duration || 0)},${t.artist} - ${t.title}\n`;
        content += `${t.path || t.src || t.title}\n`;
      }
      const blob = new Blob([content], { type: 'audio/x-mpegurl;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${playlist.name}.m3u8`;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  // Import a playlist from standard M3U / M3U8 file
  const handleImportM3U8 = async () => {
    if (isTauri()) {
      try {
        const res = await invoke<{ name: string; paths: string[] } | null>('import_playlist_from_m3u8');
        if (res && res.paths.length > 0) {
          const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: res.paths });
          applyNativeTrackIdReplacements(scanResult.replacements);
          const addedTracks = hydrateNativeSummaryRows(await libraryRepository.byPaths(res.paths));
          refreshNativeCatalogView();
          if (addedTracks.length > 0) {
            const newPl: Playlist = {
              id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              name: res.name || 'Imported Playlist',
              trackIds: addedTracks.map(track => track.id),
              isSystem: false,
              order: playlists.length,
            };
            setPlaylists(prev => [...prev, newPl]);
            if (!isNativeBoundedTrackView) {
              setTracks(prev => appendUniqueTracks(prev, addedTracks));
            }
          }
        }
      } catch (err) {
        console.warn('Failed to import playlist:', err);
      }
    } else {
      // Browser fallback: HTML file input
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.m3u8,.m3u';
      input.onchange = async (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        const text = await file.text();
        const lines = text.split('\n');
        let plName = file.name.replace(/\.(m3u8|m3u)$/i, '');
        const trackTitles: string[] = [];
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith('#PLAYLIST:')) {
            plName = trimmed.replace('#PLAYLIST:', '').trim();
          } else if (!trimmed.startsWith('#') && trimmed.length > 0) {
            trackTitles.push(trimmed);
          }
        }
        const matchedIds: string[] = [];
        for (const title of trackTitles) {
          const found = tracks.find(t => t.title.toLowerCase() === title.toLowerCase() || t.path?.toLowerCase().includes(title.toLowerCase()));
          if (found) matchedIds.push(found.id);
        }
        const newPl: Playlist = {
          id: `pl_${Date.now()}`,
          name: plName,
          trackIds: matchedIds,
          isSystem: false,
          order: playlists.length,
        };
        setPlaylists(prev => [...prev, newPl]);
      };
      input.click();
    }
  };

  // Library folders management
  const handleAddWatchedFolder = async (folder: string): Promise<number> => {
    if (!folder || watchedFolders.includes(folder)) return 0;
    const nextWatchedFolders = [...watchedFolders, folder];
    setWatchedFolders(nextWatchedFolders);
    if (!isTauri()) return 0;
    try {
      const result = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: [folder] });
      applyNativeTrackIdReplacements(result.replacements);
      refreshNativeCatalogView();
      await refreshLibraryFolderTrackCounts(nextWatchedFolders);
      return result.scanned;
    } catch (error) {
      console.warn('Failed to scan newly added library folder:', error);
      await refreshLibraryFolderTrackCounts(nextWatchedFolders);
      throw error;
    }
  };

  const handleRemoveWatchedFolder = async (folder: string): Promise<void> => {
    const remainingWatchedFolders = watchedFolders.filter(existing => existing !== folder);
    try {
      let trackIds: string[];
      if (isTauri()) {
        const portableMusicPath = await invoke<string>('get_portable_music_path');
        const rootsToKeep = [portableMusicPath, 'music', ...remainingWatchedFolders];
        trackIds = await libraryRepository.trackIdsUnderRootsExcluding([folder], rootsToKeep);
        if (trackIds.length > 0) await libraryRepository.delete(trackIds);
      } else {
        const rootsToKeep = ['music', ...remainingWatchedFolders];
        trackIds = tracks.filter(track => isPathWithinRoot(track.path, folder)
          && !rootsToKeep.some(root => isPathWithinRoot(track.path, root))).map(track => track.id);
        const removedIds = new Set(trackIds);
        setTracks(previous => previous.filter(track => !removedIds.has(track.id)));
      }

      const removedIds = new Set(trackIds);
      if (currentTrack && removedIds.has(currentTrack.id)) {
        audioEngine.pause();
        setIsPlaying(false);
        setCurrentTrack(null);
      }
      if (removedIds.size > 0) {
        setQueue(previous => previous.filter(track => !removedIds.has(track.id)));
        setPlaylists(previous => previous.map(playlist => ({
          ...playlist,
          trackIds: playlist.trackIds.filter(id => !removedIds.has(id)),
        })));
        setSelectedTrackIds(previous => new Set([...previous].filter(id => !removedIds.has(id))));
        if (isNativeBoundedTrackView) await loadNativeTracksPage(true);
      }
      setWatchedFolders(remainingWatchedFolders);
      await refreshLibraryFolderTrackCounts(remainingWatchedFolders);
    } catch (error) {
      console.warn('Failed to remove watched folder tracks from the library:', error);
      alert(language === 'ru'
        ? 'Не удалось удалить треки этой папки из медиатеки. Папка оставлена в списке.'
        : 'Could not remove this folder’s tracks from the library. The folder remains in the list.');
    }
  };

  const refreshLibraryFolderTrackCounts = useCallback(async (folders = watchedFolders) => {
    if (!isTauri()) return;
    const requestId = ++libraryFolderCountRequestRef.current;
    setLibraryFolderTrackCounts(null);
    try {
      const portableMusicPath = await invoke<string>('get_portable_music_path');
      const roots = [portableMusicPath, 'music', ...folders];
      const counts = await libraryRepository.countUnderRoots(roots);
      if (requestId !== libraryFolderCountRequestRef.current) return;
      const watched: Record<string, number> = {};
      folders.forEach((folder, index) => {
        watched[folder] = counts[index + 2] ?? 0;
      });
      setLibraryFolderTrackCounts({
        portable: (counts[0] ?? 0) + (counts[1] ?? 0),
        watched,
      });
    } catch (error) {
      console.warn('Unable to load library folder track counts:', error);
      if (requestId === libraryFolderCountRequestRef.current) setLibraryFolderTrackCounts(null);
    }
  }, [watchedFolders]);

  const handleToggleAutoScanOnStartup = () => {
    setAutoScanOnStartup(prev => !prev);
  };

  const handleSetCloseBehavior = (behavior: 'exit' | 'tray') => {
    setCloseBehavior(behavior);
    if (isTauri()) {
      invoke('set_close_to_tray', { enabled: behavior === 'tray' }).catch(error => {
        console.warn('Failed to update close behavior:', error);
      });
    }
  };

  const handleScanLibrary = useCallback(async (): Promise<number> => {
    if (!isTauri()) return 0;
    try {
      const portableMusicPath = await invoke<string>('get_portable_music_path');
      const foldersToScan = Array.from(new Set([portableMusicPath, ...watchedFolders]));
      const scanResult = await invoke<NativeLibraryScanResult>('scan_library_to_database', { paths: foldersToScan });
      applyNativeTrackIdReplacements(scanResult.replacements);
      refreshNativeCatalogView();
      return scanResult.scanned;
    } catch (error) {
      console.warn('Scan library error:', error);
      throw error;
    }
  }, [watchedFolders, applyNativeTrackIdReplacements, refreshNativeCatalogView]);

  const pendingTrayActionRef = useRef<'reset-theme' | 'scan-library' | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const runTrayAction = (action: 'reset-theme' | 'scan-library') => {
      if (!startupDataLoaded) {
        pendingTrayActionRef.current = action;
        return;
      }
      if (action === 'reset-theme') {
        setAppTheme('default');
        setThemeMode('dark');
        setColorSchemeMode('dynamic');
        setSeedColor(DEFAULT_SEED_COLOR);
        setSecondarySeedColor('#f72585');
        setThemePaletteColors({});
        setThemeToggles({});
        injectCustomThemeCss(null);
        logger.info('TRAY_MENU', 'Theme reset to defaults.');
        return;
      }
      void handleScanLibrary().then(scanned => {
        logger.info('TRAY_MENU', `Media library scan completed; processed ${scanned} audio tracks.`);
      }).catch(error => {
        logger.warn('TRAY_MENU', `Media library scan failed: ${String(error)}`);
      });
    };

    if (startupDataLoaded && pendingTrayActionRef.current) {
      const pendingAction = pendingTrayActionRef.current;
      pendingTrayActionRef.current = null;
      runTrayAction(pendingAction);
    }

    void listen<string>('tray-action', event => {
      if (event.payload === 'reset-theme' || event.payload === 'scan-library') {
        runTrayAction(event.payload);
      }
    }).then(unlistenHandler => {
      if (disposed) unlistenHandler();
      else unlisten = unlistenHandler;
    }).catch(error => console.error('Unable to listen for system tray actions:', error));

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [startupDataLoaded, handleScanLibrary]);

  // Missing tracks relocation and cleanup
  const handleRelocateMissingInFolder = async (): Promise<{ total: number; found: number } | null> => {
    if (!isTauri() || missingTracksForModal.length === 0) return null;
    try {
      const folder = await invoke<string | null>('pick_folder_dialog');
      if (!folder) return null;

      const missingPaths = missingTracksForModal
        .map(t => t.path)
        .filter((p): p is string => Boolean(p));

      const relocatedMap = await invoke<Record<string, string>>('find_relocated_tracks_in_folder', {
        searchDir: folder,
        missingPaths,
      });

      if (!relocatedMap) return { total: missingPaths.length, found: 0 };

      const foundCount = Object.keys(relocatedMap).length;
      if (foundCount > 0) {
        // Read updated metadata including folder cover art for the relocated files
        const metaMap: Record<string, any> = {};
        try {
          const newPaths = Object.values(relocatedMap);
          const metaList = await invoke<any[]>('read_audio_files', { paths: newPaths });
          if (metaList && Array.isArray(metaList)) {
            for (const m of metaList) {
              if (m?.path) {
                metaMap[m.path.toLowerCase()] = m;
              }
            }
          }
        } catch (e) {
          console.warn('Failed to read metadata for relocated tracks:', e);
        }

        setTracks(prev => prev.map(t => {
          if (t.path && relocatedMap[t.path]) {
            const newPath = relocatedMap[t.path];
            const meta = metaMap[newPath.toLowerCase()];
            let newCover = t.coverArt;
            if (meta?.cover_art) {
              newCover = isCachedCoverUrl(meta.cover_art) ? meta.cover_art : convertFileSrc(meta.cover_art);
            }
            return {
              ...t,
              path: newPath,
              src: convertFileSrc(newPath),
              coverArt: newCover,
              isMissing: false,
            };
          }
          return t;
        }));

        setCurrentTrack(prev => {
          if (prev && prev.path && relocatedMap[prev.path]) {
            const newPath = relocatedMap[prev.path];
            const meta = metaMap[newPath.toLowerCase()];
            let newCover = prev.coverArt;
            if (meta?.cover_art) {
              newCover = isCachedCoverUrl(meta.cover_art) ? meta.cover_art : convertFileSrc(meta.cover_art);
            }
            return {
              ...prev,
              path: newPath,
              src: convertFileSrc(newPath),
              coverArt: newCover,
              isMissing: false,
            };
          }
          return prev;
        });

        setMissingTracksForModal(prev => {
          const remaining = prev.filter(t => !t.path || !relocatedMap[t.path]);
          if (remaining.length === 0) {
            setIsMissingTracksModalOpen(false);
          }
          return remaining;
        });
      }

      return { total: missingPaths.length, found: foundCount };
    } catch (err) {
      console.warn('Error during relocated folder search:', err);
      return null;
    }
  };

  const handleClearMissingTracks = () => {
    const missingIds = new Set(missingTracksForModal.map(t => t.id));
    if (isTauri()) {
      void libraryRepository.delete([...missingIds]).then(() => loadNativeTracksPage(true))
        .catch(error => console.warn('Failed to delete missing tracks from SQLite:', error));
    }
    setTracks(prev => prev.filter(t => !missingIds.has(t.id)));
    setPlaylists(prev => prev.map(p => ({
      ...p,
      trackIds: p.trackIds.filter(id => !missingIds.has(id)),
    })));
    setIsMissingTracksModalOpen(false);
    setMissingTracksForModal([]);
  };

  const handleSelectPlaylist = (id: string) => {
    setDetailNavDirection('forward');
    selectedPlaylistIdRef.current = id;
    setSelectedPlaylistId(id);
    setSortBy('custom');
    setSortOrder('asc');
  };

  const handleReorderPlaylistTracks = (reorderedTrackIds: string[]) => {
    if (!selectedPlaylistId) return;
    const selectedPlaylist = playlists.find(playlist => playlist.id === selectedPlaylistId);
    if (!selectedPlaylist || reorderedTrackIds.length !== selectedPlaylist.trackIds.length) return;
    if (reorderedTrackIds.every((trackId, index) => trackId === selectedPlaylist.trackIds[index])) return;
    logger.info('PLAYLIST_REORDER', `playlist=${selectedPlaylistId} tracks=${reorderedTrackIds.length} native=${isTauri()}`);
    setPlaylistReorderScrollPreserveToken(token => token + 1);
    if (isTauri()) {
      preserveViewportOnNextNativeResetRef.current = true;
      if (!searchQuery.trim()) {
        optimisticReorderedPlaylistIdsRef.current = reorderedTrackIds;
        optimisticReorderedCatalogRevisionRef.current = nativeCatalogRevision;
        setFilteredOrderedTrackIds({
          source: reorderedTrackIds,
          query: '',
          sortBy: 'custom',
          descending: false,
          catalogRevision: nativeCatalogRevision,
          ids: reorderedTrackIds,
        });
      }
    }
    setPlaylists(prev => prev.map(p => {
      if (p.id === selectedPlaylistId) {
        return { ...p, trackIds: reorderedTrackIds };
      }
      return p;
    }));
    setSortBy('custom');
    setSortOrder('asc');
  };

  const handleReorderFavoriteTracks = (reorderedTrackIds: string[]) => {
    const favoritesPlaylist = playlists.find(playlist => playlist.id === 'pl_favorites');
    if (favoritesPlaylist && reorderedTrackIds.length !== favoritesPlaylist.trackIds.length) return;
    setPlaylists(prev => prev.map(p => {
      if (p.id === 'pl_favorites') {
        return { ...p, trackIds: reorderedTrackIds };
      }
      return p;
    }));
    setSortBy('custom');
    setSortOrder('asc');
  };

  const handleOpenCreateFolder = (parentId?: string | null, groupId?: string | null) => {
    setFolderCreationTarget({ parentId, groupId });
    setIsCreateFolderOpen(true);
  };

  const handleCreateFolderSubmit = (name: string, color?: string, icon?: string, coverType?: FolderCoverType) => {
    const newFolder: PlaylistFolder = {
      id: `fld_${Date.now()}`,
      name: name.trim(),
      parentId: folderCreationTarget?.parentId || null,
      groupId: folderCreationTarget?.groupId || null,
      color: color || undefined,
      icon: icon || undefined,
      coverType: coverType || 'icon',
      createdAt: Date.now(),
      order: playlistFolders.length,
    };
    setPlaylistFolders(prev => [...prev, newFolder]);
    setFolderCreationTarget(null);
  };

  const handleSaveEditFolder = (name: string, color?: string, icon?: string, coverType?: FolderCoverType) => {
    if (!editingFolderTarget) return;
    setPlaylistFolders(prev => prev.map(f => {
      if (f.id === editingFolderTarget.id) {
        return {
          ...f,
          name: name.trim(),
          color: color || undefined,
          icon: icon || undefined,
          coverType: coverType || 'icon',
        };
      }
      return f;
    }));
    setEditingFolderTarget(null);
  };

  const activePlaylistCover = useMemo(() => {
    const pl = editingPlaylistTarget;
    const trackMap = new Map(tracks.map(t => [t.id, t]));
    if (pl) {
      const nativeFirstCover = nativePlaylistCovers[pl.id]?.[0];
      if (nativeFirstCover) return nativeFirstCover;
      for (const tid of pl.trackIds) {
        const t = trackMap.get(tid);
        if (t?.coverArt) return t.coverArt;
      }
      return pl.coverArt || null;
    }
    if (playlistCreationTarget?.initialTrackIds) {
      for (const tid of playlistCreationTarget.initialTrackIds) {
        const t = trackMap.get(tid);
        if (t?.coverArt) return t.coverArt;
      }
    }
    return null;
  }, [editingPlaylistTarget, playlistCreationTarget, tracks, nativePlaylistCovers]);

  const activeFolderCover = useMemo(() => {
    if (!editingFolderTarget) return null;
    const folderPlaylists = playlists.filter(p => p.folderId === editingFolderTarget.id);
    const trackMap = new Map(tracks.map(t => [t.id, t]));
    for (const pl of folderPlaylists) {
      const nativeFirstCover = nativePlaylistCovers[pl.id]?.[0];
      if (nativeFirstCover) return nativeFirstCover;
      for (const tid of pl.trackIds) {
        const t = trackMap.get(tid);
        if (t?.coverArt) return t.coverArt;
      }
      if (pl.coverArt) return pl.coverArt;
    }
    return null;
  }, [editingFolderTarget, playlists, tracks, nativePlaylistCovers]);

  const handleCreateGroupSubmit = (name: string, color?: string, isIsolated?: boolean, icon?: string) => {
    const newGroup: PlaylistGroup = {
      id: `grp_${Date.now()}`,
      name: name.trim(),
      order: playlistGroups.length,
      isCollapsed: false,
      color: color || undefined,
      icon: icon || undefined,
      isIsolated: !!isIsolated,
    };
    setPlaylistGroups(prev => [...prev, newGroup]);
    setIsCreateGroupOpen(false);
  };

  const handleSaveEditGroup = (name: string, color?: string, isIsolated?: boolean, icon?: string) => {
    if (!editingGroupTarget) return;
    setPlaylistGroups(prev => prev.map(g => {
      if (g.id === editingGroupTarget.id) {
        return {
          ...g,
          name: name.trim(),
          color: color || undefined,
          icon: icon || undefined,
          isIsolated: !!isIsolated,
        };
      }
      return g;
    }));
    setEditingGroupTarget(null);
    setIsCreateGroupOpen(false);
  };

  const handleToggleGroupCollapse = (groupId: string) => {
    setPlaylistGroups(prev => prev.map(g => g.id === groupId ? { ...g, isCollapsed: !g.isCollapsed } : g));
  };

  const handleMoveGroup = (groupId: string, direction: 'up' | 'down') => {
    setPlaylistGroups(prev => {
      const idx = prev.findIndex(g => g.id === groupId);
      if (idx === -1) return prev;
      const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const temp = next[idx];
      next[idx] = next[targetIdx];
      next[targetIdx] = temp;
      return next.map((g, i) => ({ ...g, order: i }));
    });
  };

  const handleReorderGroups = (reorderedGroups: PlaylistGroup[]) => {
    setPlaylistGroups(reorderedGroups.map((g, i) => ({ ...g, order: i })));
  };

  const handleDeleteGroup = (groupId: string) => {
    setPlaylists(prev => prev.map(p => p.groupId === groupId ? { ...p, groupId: null } : p));
    setPlaylistFolders(prev => prev.map(f => f.groupId === groupId ? { ...f, groupId: null } : f));
    setPlaylistGroups(prev => prev.filter(g => g.id !== groupId));
  };

  const handleConfirmDeleteFolder = () => {
    if (!deleteFolderTarget) return;
    const fid = deleteFolderTarget.id;
    const parentId = deleteFolderTarget.parentId || null;
    setPlaylists(prev => prev.map(p => p.folderId === fid ? { ...p, folderId: parentId } : p));
    setPlaylistFolders(prev => prev
      .filter(f => f.id !== fid)
      .map(f => f.parentId === fid ? { ...f, parentId } : f)
    );
    setDeleteFolderTarget(null);
  };

  const handleMovePlaylistToFolder = (playlistId: string, folderId: string | null) => {
    setPlaylists(prev => prev.map(p => p.id === playlistId ? { ...p, folderId, groupId: null } : p));
  };

  const handleMovePlaylistToGroup = (playlistId: string, groupId: string | null) => {
    setPlaylists(prev => prev.map(p => p.id === playlistId ? { ...p, groupId, folderId: null } : p));
  };

  const handleMoveFolderToFolder = (folderId: string, targetParentId: string | null) => {
    const isDescendant = (parent: string, child: string): boolean => {
      if (parent === child) return true;
      const direct = playlistFolders.filter(f => f.parentId === child);
      return direct.some(d => isDescendant(parent, d.id));
    };
    if (targetParentId && isDescendant(targetParentId, folderId)) {
      return;
    }
    setPlaylistFolders(prev => prev.map(f => f.id === folderId ? { ...f, parentId: targetParentId, groupId: null } : f));
  };

  const handleMoveFolderToGroup = (folderId: string, groupId: string | null) => {
    setPlaylistFolders(prev => prev.map(f => f.id === folderId ? { ...f, groupId, parentId: null } : f));
  };

  const getFolderAllTrackIds = (folder: PlaylistFolder): string[] =>
    getFolderTrackIds(folder, playlistFolders, playlists);

  const getFolderAllTracks = (folder: PlaylistFolder): Track[] => {
    const trackMap = new Map<string, Track>(tracks.map(track => [track.id, track]));
    return getFolderAllTrackIds(folder).map(id => trackMap.get(id)).filter((track): track is Track => Boolean(track));
  };

  const getOrderedPlaylistTracks = (playlist: Playlist): Track[] => {
    const trackMap = new Map<string, Track>(tracks.map(t => [t.id, t]));
    const result: Track[] = [];
    for (const id of playlist.trackIds) {
      const t = trackMap.get(id);
      if (t) result.push(t);
    }
    return result;
  };

  const handlePlayFolder = async (folder: PlaylistFolder) => {
    const folderTracks = isTauri()
      ? await loadNativeTracksByIds(getFolderAllTrackIds(folder))
      : getFolderAllTracks(folder);
    if (folderTracks.length > 0) await playTrackWithContext(folderTracks[0], folderTracks, isTauri());
  };

  const handleAddFolderToQueue = async (folder: PlaylistFolder) => {
    const folderTracks = isTauri()
      ? await loadNativeTracksByIds(getFolderAllTrackIds(folder))
      : getFolderAllTracks(folder);
    setQueue(prev => [...prev, ...folderTracks.map(toTrackSummary)]);
  };

  const handleRenameItem = (newName: string, newDescription?: string, newCoverType?: FolderCoverType) => {
    if (!renameItemTarget) return;
    const { type, item } = renameItemTarget;
    if (type === 'playlist') {
      const descVal = newDescription !== undefined ? (newDescription.trim() || undefined) : undefined;
      setPlaylists(prev => prev.map(p => p.id === item.id ? { 
        ...p, 
        name: newName, 
        description: newDescription !== undefined ? descVal : p.description,
        coverType: newCoverType !== undefined ? newCoverType : p.coverType,
      } : p));
    } else if (type === 'folder') {
      setPlaylistFolders(prev => prev.map(f => f.id === item.id ? { 
        ...f, 
        name: newName,
        coverType: newCoverType !== undefined ? newCoverType : f.coverType,
      } : f));
    } else if (type === 'group') {
      setPlaylistGroups(prev => prev.map(g => g.id === item.id ? { ...g, name: newName } : g));
    }
    setRenameItemTarget(null);
  };

  const handlePlayPlaylist = async (playlist: Playlist) => {
    const plTracks = isTauri()
      ? await loadNativeTracksByIds(playlist.trackIds)
      : getOrderedPlaylistTracks(playlist);
    if (plTracks.length > 0) await playTrackWithContext(plTracks[0], plTracks, isTauri());
  };

  const loadNativeTracksByIds = useCallback(async (trackIds: string[]): Promise<Track[]> =>
    hydrateNativeSummaryRows(await libraryRepository.byIds(trackIds)), []);

  useEffect(() => {
    if (!isTauri() || !startupDataLoaded || currentView !== 'playlists') return;
    let active = true;
    const requestKey = nativePlaylistCoverRequestKey;
    const requests = nativePlaylistCoverRequests;
    setNativePlaylistCoverResolution({ key: requestKey, loaded: false });
    if (requests.length === 0) {
      setNativePlaylistCovers({});
      setNativePlaylistDurations(previous => arePlaylistDurationMapsEqual(previous, {}) ? previous : {});
      setNativePlaylistCoverResolution({ key: requestKey, loaded: true, error: false });
      return () => { active = false; };
    }

    void libraryRepository.playlistCovers(requests).then(results => {
      if (!active) return;
      const coversByPlaylist: Record<string, string[]> = {};
      const durationsByPlaylist: Record<string, number> = {};
      for (const result of results) {
        coversByPlaylist[result.playlistId] = result.covers.map(cover =>
          cover && !cover.startsWith('http') && !cover.startsWith('data:') && !isCachedCoverUrl(cover)
            ? convertFileSrc(cover)
            : cover,
        );
        durationsByPlaylist[result.playlistId] = result.totalDuration;
      }
      setNativePlaylistCovers(coversByPlaylist);
      setNativePlaylistDurations(previous => arePlaylistDurationMapsEqual(previous, durationsByPlaylist)
        ? previous
        : durationsByPlaylist);
      setNativePlaylistCoverResolution({ key: requestKey, loaded: true, error: false });
    }).catch(error => {
      console.warn('Unable to load native playlist cover previews:', error);
      if (active) {
        setNativePlaylistCovers({});
        setNativePlaylistCoverResolution({ key: requestKey, loaded: true, error: true });
      }
    });

    return () => { active = false; };
  }, [startupDataLoaded, currentView, nativePlaylistCoverRequestKey]);

  const loadMiniCollectionGroups = useCallback(async (kind: LibraryCollectionKind): Promise<LibraryCollectionGroup[]> => {
    const groups = await libraryRepository.collectionGroups(kind, language, undefined, [...isolatedTrackIds], false);
    return groups.map(group => ({
      ...group,
      coverArt: group.coverArt && !group.coverArt.startsWith('http') && !group.coverArt.startsWith('data:') && !isCachedCoverUrl(group.coverArt)
        ? convertFileSrc(group.coverArt)
        : group.coverArt,
    }));
  }, [language, isolatedTrackIds]);

  const loadMiniCollectionTrackPage = useCallback(async (
    kind: LibraryCollectionKind,
    name: string,
    offset: number,
    limit: number,
  ): Promise<{ items: Track[]; total: number }> => {
    const noAlbumLabel = language === 'ru' ? 'Без альбома' : 'No Album';
    const unknownArtistLabel = language === 'ru' ? 'Неизвестный исполнитель' : 'Unknown Artist';
    const noGenreLabel = language === 'ru' ? 'Без жанра' : 'No Genre';
    let filterValue = name;
    if ((kind === 'albums' && name === noAlbumLabel)
      || (kind === 'artists' && name === unknownArtistLabel)
      || (kind === 'genres' && name === noGenreLabel)) filterValue = '';
    const page = await libraryRepository.page({
      sortBy: 'title',
      descending: false,
      offset,
      limit,
      filterKind: kind === 'albums' ? 'album' : kind === 'artists' ? 'artist' : 'genre',
      filterValue,
      excludedIds: [...isolatedTrackIds],
    });
    return { items: hydrateNativeSummaryRows(page.items), total: page.total };
  }, [language, isolatedTrackIds]);

  const loadMiniLibraryTrackPage = useCallback(async (
    favoriteOnly: boolean,
    offset: number,
    limit: number,
  ): Promise<{ items: Track[]; total: number }> => {
    const page = await libraryRepository.page({
      sortBy: sortBy === 'custom' ? 'title' : sortBy,
      descending: sortBy === 'custom' ? false : sortOrder === 'desc',
      offset,
      limit,
      favoriteOnly,
      excludedIds: [...isolatedTrackIds],
    });
    return { items: hydrateNativeSummaryRows(page.items), total: page.total };
  }, [isolatedTrackIds, sortBy, sortOrder]);

  const handlePlayNativeGroupByIds = async (trackIds: string[]) => {
    if (trackIds.length === 0) return;
    try {
      const groupTracks = await loadNativeTracksByIds(trackIds);
      if (groupTracks.length > 0) await playTrackWithContext(groupTracks[0], groupTracks, true);
    } catch (error) {
      console.warn('Unable to load tracks for playback:', error);
    }
  };

  const handlePlayAlbum = (albumTracks: Track[]) => {
    if (albumTracks.length === 0) return;
    playTrackWithContext(albumTracks[0], albumTracks);
  };

  const handlePlayArtist = (artistTracks: Track[]) => {
    if (artistTracks.length === 0) return;
    playTrackWithContext(artistTracks[0], artistTracks);
  };

  const handlePlayGenre = (genreTracks: Track[]) => {
    if (genreTracks.length === 0) return;
    playTrackWithContext(genreTracks[0], genreTracks);
  };

  const handleAddPlaylistToQueue = async (playlist: Playlist) => {
    const plTracks = isTauri()
      ? await loadNativeTracksByIds(playlist.trackIds)
      : getOrderedPlaylistTracks(playlist);
    setQueue(prev => [...prev, ...plTracks.map(toTrackSummary)]);
  };

  const handleRenamePlaylist = (playlist: Playlist) => {
    setRenamePlaylistTarget(playlist);
  };

  const handleConfirmRenamePlaylist = (playlist: Playlist, newName: string) => {
    setPlaylists(prev => prev.map(p => p.id === playlist.id ? { ...p, name: newName } : p));
  };

  const handleClearPlaylist = (playlist: Playlist) => {
    setClearPlaylistTarget(playlist);
  };

  const handleConfirmClearPlaylist = () => {
    if (!clearPlaylistTarget) return;
    setPlaylists(prev => prev.map(p => p.id === clearPlaylistTarget.id ? { ...p, trackIds: [] } : p));
    setClearPlaylistTarget(null);
  };

  const handleDeletePlaylist = (playlist: Playlist) => {
    setDeletePlaylistTarget(playlist);
  };

  const handleConfirmDeletePlaylist = () => {
    if (!deletePlaylistTarget) return;
    setPlaylists(prev => prev.filter(p => p.id !== deletePlaylistTarget.id));
    if (selectedPlaylistId === deletePlaylistTarget.id) {
      setSelectedPlaylistId(null);
    }
    setDeletePlaylistTarget(null);
  };

  const handleSaveBatchTags = async (updates: {
    artist?: string;
    album?: string;
    genre?: string;
    year?: number;
    title?: string;
    trackNumber?: number;
    trackTotal?: number;
    composer?: string;
    contentGroup?: string;
    comment?: string;
    conductor?: string;
    lyricist?: string;
    coverArt?: string | null;
  }, targetTracks?: Track[]) => {
    const targetIds = new Set(
      targetTracks && targetTracks.length > 0
        ? (selectedTrackIds.size > targetTracks.length ? [...selectedTrackIds] : targetTracks.map(track => track.id))
        : Array.from(selectedTrackIds),
    );

    setTracks(prev => prev.map(t => {
      if (targetIds.has(t.id)) {
        return {
          ...t,
          title: updates.title !== undefined ? updates.title : t.title,
          artist: updates.artist !== undefined ? updates.artist : t.artist,
          album: updates.album !== undefined ? updates.album : t.album,
          genre: updates.genre !== undefined ? updates.genre : t.genre,
          year: updates.year !== undefined ? updates.year : t.year,
          trackNumber: updates.trackNumber !== undefined ? updates.trackNumber : t.trackNumber,
          trackTotal: updates.trackTotal !== undefined ? updates.trackTotal : t.trackTotal,
          coverArt: updates.coverArt !== undefined ? (updates.coverArt || undefined) : t.coverArt,
        };
      }
      return t;
    }));

    if (isTauri()) {
      const summaryPatch: Omit<Partial<TrackSummary>, 'genre' | 'coverArt'> & { genre?: string | null; coverArt?: string | null } = {};
      if (updates.title !== undefined) summaryPatch.title = updates.title;
      if (updates.artist !== undefined) summaryPatch.artist = updates.artist;
      if (updates.album !== undefined) summaryPatch.album = updates.album;
      if (updates.genre !== undefined) summaryPatch.genre = updates.genre || null;
      if (updates.year !== undefined) summaryPatch.year = updates.year;
      if (updates.trackNumber !== undefined) summaryPatch.trackNumber = updates.trackNumber;
      if (updates.trackTotal !== undefined) summaryPatch.trackTotal = updates.trackTotal;
      if (updates.coverArt !== undefined) summaryPatch.coverArt = updates.coverArt || null;
      await libraryRepository.mergeSummary([...targetIds], summaryPatch).catch(error => {
        console.warn('Failed to update track summaries in SQLite:', error);
      });
    }

    const detailsPatch: Partial<TrackDetails> = {};
    if (updates.composer !== undefined) detailsPatch.composer = updates.composer;
    if (updates.contentGroup !== undefined) detailsPatch.contentGroup = updates.contentGroup;
    if (updates.comment !== undefined) detailsPatch.comment = updates.comment;
    if (updates.conductor !== undefined) detailsPatch.conductor = updates.conductor;
    if (updates.lyricist !== undefined) detailsPatch.lyricist = updates.lyricist;
    if (isTauri() && Object.keys(detailsPatch).length > 0) {
      await libraryRepository.mergeDetails(Array.from(targetIds), detailsPatch).catch(error => {
        console.warn('Failed to save track details to SQLite:', error);
      });
    } else if (!isTauri() && Object.keys(detailsPatch).length > 0) {
      setTracks(prev => prev.map(track => targetIds.has(track.id) ? { ...track, ...detailsPatch } : track));
    }

    if (currentTrack && targetIds.has(currentTrack.id)) {
      setCurrentTrack(prev => prev ? {
        ...prev,
        title: updates.title !== undefined ? updates.title : prev.title,
        artist: updates.artist !== undefined ? updates.artist : prev.artist,
        album: updates.album !== undefined ? updates.album : prev.album,
        genre: updates.genre !== undefined ? updates.genre : prev.genre,
        year: updates.year !== undefined ? updates.year : prev.year,
        trackNumber: updates.trackNumber !== undefined ? updates.trackNumber : prev.trackNumber,
        trackTotal: updates.trackTotal !== undefined ? updates.trackTotal : prev.trackTotal,
        composer: updates.composer !== undefined ? updates.composer : prev.composer,
        contentGroup: updates.contentGroup !== undefined ? updates.contentGroup : prev.contentGroup,
        comment: updates.comment !== undefined ? updates.comment : prev.comment,
        conductor: updates.conductor !== undefined ? updates.conductor : prev.conductor,
        lyricist: updates.lyricist !== undefined ? updates.lyricist : prev.lyricist,
        coverArt: updates.coverArt !== undefined ? (updates.coverArt || undefined) : prev.coverArt,
      } : null);
    }

    // Persist tags and cover art to audio files on disk if running in Tauri
    if (isTauri()) {
      const ids = [...targetIds];
      try {
        for (let start = 0; start < ids.length; start += 128) {
          const idBatch = ids.slice(start, start + 128);
          const sourceTracks = targetTracks && targetIds.size <= targetTracks.length
            ? targetTracks.filter(track => idBatch.includes(track.id))
            : hydrateNativeSummaryRows(await libraryRepository.byIds(idBatch));
          const paths = sourceTracks.filter(track => !track.isMissing)
            .map(track => track.path).filter((path): path is string => Boolean(path));
          if (paths.length === 0) continue;
          await invoke('batch_save_track_file_tags', {
            paths,
            updates: {
              title: updates.title,
              artist: updates.artist,
              album: updates.album,
              genre: updates.genre,
              year: updates.year,
              track_number: updates.trackNumber,
              track_total: updates.trackTotal,
              composer: updates.composer,
              content_group: updates.contentGroup,
              comment: updates.comment,
              conductor: updates.conductor,
              lyricist: updates.lyricist,
              cover_art: updates.coverArt !== undefined ? (updates.coverArt || '') : undefined,
            },
          });
        }
      } catch (error) {
        console.error('Failed to save tags to files:', error);
        const errorText = String(error);
        if (!errorText.includes('File not found')) {
          alert(language === 'ru' ? `Ошибка сохранения тегов в файл: ${error}` : `Failed to save tags to file: ${error}`);
        }
      }
      await loadNativeTracksPage(true);
    }
  };

  const handleSaveLyrics = async (trackId: string, lyrics: string, isInstrumental: boolean, lyricist?: string) => {
    const detailsPatch: Partial<TrackDetails> = {
      lyrics: isInstrumental ? '' : lyrics,
      isInstrumental,
    };
    if (lyricist !== undefined) detailsPatch.lyricist = lyricist;
    if (isTauri()) {
      await libraryRepository.mergeDetails([trackId], detailsPatch).catch(error => {
        console.warn('Failed to save lyrics to SQLite:', error);
      });
    } else {
      setTracks(prev => prev.map(track => track.id === trackId ? { ...track, ...detailsPatch } : track));
    }
    if (currentTrack?.id === trackId) {
      setCurrentTrack(prev => prev ? { 
        ...prev, 
        lyrics, 
        isInstrumental,
        lyricist: lyricist !== undefined ? lyricist : prev.lyricist
      } : null);
    }

    // Embed lyrics and lyricist directly into the audio file tags on disk!
    let targetTrack = tracksRef.current.find(t => t.id === trackId)
      || queue.find(track => track.id === trackId)
      || (currentTrack?.id === trackId ? currentTrack : undefined);
    if (isTauri() && !targetTrack?.path) {
      try {
        targetTrack = hydrateNativeSummaryRows(await libraryRepository.byIds([trackId]))[0];
      } catch (error) {
        console.warn('Unable to load track path for embedding lyrics:', error);
      }
    }
    if (isTauri() && targetTrack?.path) {
      try {
        await invoke('save_track_lyrics', {
          path: targetTrack.path,
          lyrics: isInstrumental ? '' : lyrics,
          lyricist: lyricist !== undefined ? lyricist : undefined
        });
      } catch (err) {
        console.warn('Failed to embed lyrics into audio file on disk:', err);
      }
    }
  };

  const handleReloadTracks = async (trackIds: string[]) => {
    if (!isTauri() || trackIds.length === 0) return;

    try {
      const batchSize = 128;
      for (let start = 0; start < trackIds.length; start += batchSize) {
        const summaries = await libraryRepository.byIds(trackIds.slice(start, start + batchSize));
        const paths = summaries.map(track => track.path).filter((path): path is string => Boolean(path));
        if (paths.length === 0) continue;

        const reloaded = await invoke<any[]>('read_audio_files', { paths });
        if (!reloaded || reloaded.length === 0) continue;
        await libraryRepository.upsertBatch(reloaded as Track[]);
        const reloadedMap = new Map<string, any>(reloaded.map(track => [normalizeTrackPath(track.path), track]));

        const applyNativeMetadata = <T extends Track>(track: T): T => {
          if (!track.path) return track;
          const row = reloadedMap.get(normalizeTrackPath(track.path));
          if (!row) return track;
          let coverArt = row.cover_art;
          if (coverArt && !coverArt.startsWith('http') && !coverArt.startsWith('data:') && !isCachedCoverUrl(coverArt)) {
            coverArt = convertFileSrc(coverArt);
          }
          return {
            ...track,
            title: row.title,
            artist: row.artist,
            album: row.album,
            duration: row.duration_seconds || track.duration,
            coverArt: coverArt !== undefined ? coverArt : track.coverArt,
            genre: row.genre || undefined,
            year: row.year || undefined,
            trackNumber: row.track_number || undefined,
            trackTotal: row.track_total || undefined,
            lyrics: row.lyrics || undefined,
            composer: row.composer || undefined,
            contentGroup: row.content_group || undefined,
            comment: row.comment || undefined,
            conductor: row.conductor || undefined,
            lyricist: row.lyricist || undefined,
            format: row.format || track.format || getAudioFormatFromPath(track.path),
            fileSize: row.file_size || track.fileSize,
          };
        };

        nativeTrackRangeCacheRef.current.updateItems(applyNativeMetadata);
        setTracks(previous => previous.map(applyNativeMetadata));
        setCurrentTrack(previous => previous ? applyNativeMetadata(previous) : previous);
        setQueue(previous => previous.map(applyNativeMetadata));
      }
      if (isNativeBoundedTrackView) await loadNativeTracksPage(true);
    } catch (error) {
      console.warn('Failed to reload track metadata from disk:', error);
    }
  };
  miniLyricsSaveHandlerRef.current = handleSaveLyrics;
  miniLyricsReloadHandlerRef.current = trackId => { void handleReloadTracks([trackId]); };

  const handleSortChange = (col: string) => {
    if (sortBy === col) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(col);
      setSortOrder('asc');
    }
  };

  const handleRemoveTracks = (trackIds: string[]) => {
    const idSet = new Set(trackIds);
    let refreshNativeWindow: (() => Promise<void>) | null = null;

    if (isNativeBoundedTrackView) {
      const container = document.querySelector('[data-track-table-scroll]') as HTMLDivElement | null;
      const scrollTop = container?.scrollTop ?? 0;
      const rowHeight = isCompact ? 60 : 54;
      const viewportHeight = container?.clientHeight ?? 600;
      const deletedIndices: number[] = [];
      const knownOrderedIds = readyOrderedNativeTrackIds;

      if (knownOrderedIds) {
        knownOrderedIds.forEach((id, index) => {
          if (idSet.has(id)) deletedIndices.push(index);
        });
      } else {
        tracks.forEach((track, index) => {
          if (idSet.has(track.id)) deletedIndices.push(nativeTrackIndices[index] ?? index);
        });
      }

      const nextScrollTop = preserveTrackTableScrollAfterDelete(scrollTop, rowHeight, deletedIndices);
      const range = getTrackTableRangeForViewport(nextScrollTop, viewportHeight, rowHeight);
      skipNextNativePageResetRef.current = true;
      refreshNativeWindow = async () => {
        await waitForAnimationFrames(1);
        const reloadRange = loadNativeTracksRangeRef.current;
        if (reloadRange) {
          await reloadRange(range.start, range.end, true, true);
        } else {
          await loadNativeTracksPageRef.current?.(true);
        }
        await waitForAnimationFrames(1);
        const currentContainer = document.querySelector('[data-track-table-scroll]') as HTMLDivElement | null;
        if (currentContainer) {
          const maxScrollTop = Math.max(0, currentContainer.scrollHeight - currentContainer.clientHeight);
          currentContainer.scrollTop = Math.min(nextScrollTop, maxScrollTop);
        }
      };
    }

    if (selectedPlaylistId) {
      setPlaylists(prev => prev.map(playlist => {
        if (playlist.id === selectedPlaylistId) {
          return { ...playlist, trackIds: playlist.trackIds.filter(id => !idSet.has(id)) };
        }
        return playlist;
      }));
      if (refreshNativeWindow) void refreshNativeWindow();
    } else {
      if (isTauri()) {
        void (async () => {
          try {
            await libraryRepository.delete(trackIds);
          } catch (error) {
            console.warn('Failed to delete tracks from SQLite:', error);
          }
          if (refreshNativeWindow) await refreshNativeWindow();
        })();
      } else {
        setTracks(prev => prev.filter(track => !idSet.has(track.id)));
      }
      setQueue(prev => prev.filter(track => !idSet.has(track.id)));
      setPlaylists(prev => prev.map(playlist => ({
        ...playlist,
        trackIds: playlist.trackIds.filter(id => !idSet.has(id)),
      })));
    }

    if (currentTrack && idSet.has(currentTrack.id)) {
      audioEngine.pause();
      setIsPlaying(false);
      setCurrentTrack(null);
    }
    setSelectedTrackIds(new Set());
  };

  const handleRequestRemoveTracks = (trackIds: string[]) => {
    if (trackIds.length === 0) return;
    setDeleteTracksTarget(trackIds);
  };

  const handleConfirmRemoveTracks = () => {
    if (!deleteTracksTarget || deleteTracksTarget.length === 0) return;
    handleRemoveTracks(deleteTracksTarget);
    setDeleteTracksTarget(null);
  };

  const handleRequestDeleteFromDisk = (trackIds: string[]) => {
    if (trackIds.length === 0) return;
    setDeleteFromDiskTarget(trackIds);
  };

  const handleConfirmDeleteFromDisk = async () => {
    if (!deleteFromDiskTarget || deleteFromDiskTarget.length === 0) return;
    const targetIds = [...new Set(deleteFromDiskTarget)];
    setDeleteFromDiskTarget(null);

    if (!isTauri()) {
      alert(language === 'ru'
        ? 'Удаление файлов доступно только в установленном приложении.'
        : 'File deletion is only available in the installed app.');
      return;
    }

    // If currently playing track is being deleted, stop playback immediately to free file locks.
    if (currentTrack && targetIds.includes(currentTrack.id)) {
      audioEngine.stop();
      setCurrentTrack(null);
      setIsPlaying(false);
    }

    const deletion = await libraryRepository.deleteFilesFromDisk(targetIds);
    const completedIds = [...deletion.deletedTrackIds, ...deletion.alreadyMissingTrackIds];
    const completedIdSet = new Set(completedIds);
    let databaseCleanupFailed = false;

    if (completedIds.length > 0) {
      try {
        await libraryRepository.delete(completedIds);
      } catch (error) {
        databaseCleanupFailed = true;
        console.warn('Audio files were deleted, but library cleanup failed:', error);
      }

      setTracks(prev => prev.filter(track => !completedIdSet.has(track.id)));
      setQueue(prev => prev.filter(track => !completedIdSet.has(track.id)));
      setPlaylists(prev => prev.map(playlist => ({
        ...playlist,
        trackIds: playlist.trackIds.filter(id => !completedIdSet.has(id)),
      })));
      setSelectedTrackIds(prev => new Set([...prev].filter(id => !completedIdSet.has(id))));

      if (!databaseCleanupFailed) {
        await loadNativeTracksPage(true);
      }
    }

    if (deletion.failures.length > 0 || databaseCleanupFailed) {
      const messages: string[] = [];
      if (deletion.failures.length > 0) {
        const failureCount = deletion.failures.length;
        messages.push(language === 'ru'
          ? `Не удалось удалить файлы для ${failureCount} треков. Эти треки оставлены в медиатеке. Проверьте доступ к файлам и попробуйте снова.`
          : `Could not delete ${failureCount} ${failureCount === 1 ? 'file' : 'files'}. Those tracks remain in the library. Check file access and try again.`);
      }
      if (databaseCleanupFailed) {
        messages.push(language === 'ru'
          ? 'Файлы удалены, но обновить медиатеку не удалось; перезапустите сканирование библиотеки.'
          : 'Files were deleted, but the library could not be updated; rescan the library.');
      }
      alert(messages.join('\n\n'));
    }
  };

  useEffect(() => {
    if (isTauri()) return;
    setSelectedTracksList(tracks.filter(track => selectedTrackIds.has(track.id)));
  }, [tracks, selectedTrackIds]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const ids = [...selectedTrackIds];
    if (ids.length === 0) {
      setSelectedTracksList([]);
      return () => { active = false; };
    }
    void libraryRepository.byIds(ids).then(rows => {
      if (active) setSelectedTracksList(hydrateNativeSummaryRows(rows));
    }).catch(error => {
      console.warn('Unable to load selected tracks from SQLite:', error);
      if (active) setSelectedTracksList([]);
    });
    return () => { active = false; };
  }, [selectedTrackIds]);

  const favoriteReorderTrackIds = currentView !== 'favorites'
    ? undefined
    : isTauri()
      ? sortBy === 'custom' ? readyOrderedNativeTrackIds ?? undefined : nativeFavoriteOrderIds ?? undefined
      : filteredTracks.map(track => track.id);

  return (
    <div className="relative flex flex-col h-screen w-screen overflow-hidden bg-md3-background text-md3-on-background select-none font-sans">
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-[100] bg-md3-background transition-opacity duration-150 ease-in-out ${isWindowModeTransitioning ? 'opacity-100' : 'opacity-0'}`}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="audio/*,.mp3,.flac,.wav,.ogg,.m4a,.aac,.opus,.wma"
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            importFiles(Array.from(e.target.files));
            e.target.value = '';
          }
        }}
      />
      <div className={isMiniMode && miniLyricsMode === 'attached' ? 'w-[320px] shrink-0' : 'w-full'}>
        <TitleBar miniMode={isMiniMode} onRestoreFromMini={exitMiniMode} />
      </div>
      {isMiniMode ? (
        <>
        <MiniPlayer
          currentTrack={currentTrack}
          isPlaying={isPlaying}
          currentTime={currentTime}
          duration={duration}
          volume={volume}
          isMuted={isMuted}
          repeatMode={repeatMode}
          isShuffled={isShuffled}
          queue={queue}
          queueIndex={queueIndex}
          tracks={tracks}
          visibleTracks={nonIsolatedTracks}
          playlists={playlists}
          playlistFolders={playlistFolders}
          playlistGroups={playlistGroups}
          language={language}
          navigationTabOrder={navigationTabOrder}
          isDarkTheme={themeMode !== 'light'}
          isLibraryDataLoading={!startupDataLoaded || (isTauri() && nativePageLoading)}
          lyricsMode={miniLyricsMode}
          discordEnabled={discordEnabled}
          showDiscordButton={showDiscordButton && discordPluginEnabled}
          onPlayPause={handlePlayPause}
          onPrev={handlePrev}
          onNext={handleNext}
          onSeek={handleSeek}
          onVolumeChange={handleVolumeChange}
          onToggleMute={handleToggleMute}
          onToggleShuffle={handleToggleShuffle}
          onToggleRepeat={handleToggleRepeat}
          onPlayQueueTrack={index => { void playQueueIndex(index); }}
          onPlayTrack={(track, context, playlistId) => playTrackWithContext(track, context, false, playlistId)}
          onPlayPlaylist={handlePlayPlaylist}
          onPlayFolder={handlePlayFolder}
          onResolveTracksByIds={loadNativeTracksByIds}
          onLoadMiniCollectionGroups={isTauri() ? loadMiniCollectionGroups : undefined}
          onLoadMiniCollectionTrackPage={isTauri() ? loadMiniCollectionTrackPage : undefined}
          onLoadMiniLibraryTrackPage={isTauri() ? loadMiniLibraryTrackPage : undefined}
          onPlayMiniCollectionTrack={isTauri() ? (track, kind, name) => {
            void playTrackWithContext(track, [track], false, undefined, { kind, name });
          } : undefined}
          onClearQueue={handleClearQueue}
          onToggleLyrics={() => {
            if (miniLyricsMode === 'closed') void attachMiniLyrics();
            else void closeMiniLyrics();
          }}
          onToggleDiscord={() => setDiscordEnabled(prev => !prev)}
          onOpenEQ={() => { void openMiniEqualizer(); }}
          onToggleFavorite={handleToggleFavorite}
          onOpenTrackDetails={track => { void openMiniTrackDetails(track); }}
          onDetachLyrics={openLyricsWindow}
          onAttachLyrics={attachMiniLyrics}
          onCloseLyrics={closeMiniLyrics}
          onSaveLyrics={handleSaveLyrics}
          onReloadLyrics={id => handleReloadTracks([id])}
        />
        <EqualizerModal
          isOpen={isEQOpen}
          language={language}
          onClose={() => setIsEQOpen(false)}
        />
        </>
      ) : (
      <>
      {/* Drag & Drop Visual Overlay */}
      <DragDropOverlay isDragging={isDraggingFile} language={language} />

      {/* Top Header Bar with App Logo, Navigation Pills, Search & Quick Actions */}
      <TopBar
        currentView={currentView}
        onSelectView={handleSelectView}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        totalTracksCount={isTauri() ? nativeTrackTotal : nonIsolatedTracks.length}
        searchPlaceholder={searchPlaceholder}
        onOpenFiles={handleOpenFiles}
        themeMode={themeMode}
        onToggleTheme={() => {
          if (themeMode === 'dark') setThemeMode('amoled');
          else if (themeMode === 'amoled') setThemeMode('light');
          else setThemeMode('dark');
        }}
        onOpenEQ={() => setIsEQOpen(true)}
        onOpenSettings={() => setIsSettingsOpen(true)}
        discordEnabled={discordEnabled}
        onToggleDiscord={() => setDiscordEnabled(prev => !prev)}
        showDiscordButton={showDiscordButton && discordPluginEnabled}
        navigationTabOrder={navigationTabOrder}
        language={language}
        hasUpdate={hasUpdate}
        pluginTabs={visiblePluginNavigationTabs}
      />

      {/* Main Content Area (Full width, No sidebar) */}
      <main className="flex-1 flex flex-col min-w-0 min-h-0 bg-md3-surface overflow-hidden">
        {/* If a sub-view is active (Album, Artist, Genre, or Playlist) */}
        {currentDetail ? (
          <div key={`detail-${currentDetail.title}`} className={`flex-1 flex flex-col min-h-0 overflow-hidden ${detailNavDirection === 'forward' ? 'anim-view-slide-right' : ''}`}>
            {/* Header Banner */}
            <div className="px-4 sm:px-6 py-4 sm:py-5 bg-md3-surface-container-low border-b border-md3-outline-variant/15 flex items-center justify-between shrink-0 gap-3 select-none">
              <div className="flex items-center gap-3 sm:gap-4 min-w-0 flex-1">
                {/* Dedicated Round Back Button */}
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleBackToGrid}
                  className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-md3-surface hover:bg-md3-surface-container-high text-md3-primary border border-md3-outline-variant/20 flex items-center justify-center transition-all cursor-pointer outline-none focus:outline-none shrink-0 shadow-xs hover:scale-105 active:scale-95 group/back"
                  title={language === 'ru' ? 'Назад (нажмите для возврата) [Esc]' : 'Back (click to return) [Esc]'}
                >
                  <ArrowLeft className="w-5 h-5 text-md3-primary group-hover/back:-translate-x-0.5 transition-transform" />
                </button>

                {/* Cover art (clean presentation without back overlay) */}
                <PlaylistDetailCover
                  className="w-20 h-20 sm:w-24 sm:h-24 rounded-2xl shadow-md shrink-0 border border-md3-outline-variant/20 select-none bg-md3-surface-container-high"
                  coverArt={currentDetail.coverArt}
                  isResolutionPending={Boolean(currentDetail.coverArtPending)}
                  title={currentDetail.title}
                  icon={currentDetail.icon}
                />

                <div className="min-w-0 flex-1">
                  <h2 className="text-lg sm:text-xl md:text-2xl font-extrabold text-md3-on-surface truncate leading-tight">
                    {currentDetail.title}
                  </h2>
                  <p className="text-xs sm:text-sm text-md3-on-surface-variant font-medium mt-1 truncate">
                    {currentDetail.subtitle}
                  </p>
                </div>
              </div>

              {/* Action Buttons: Only Play All */}
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => {
                    if (filteredTracks.length > 0) {
                      playTrackWithContext(filteredTracks[0], filteredTracks);
                    }
                  }}
                  title={language === 'ru' ? 'Воспроизвести всё' : 'Play All'}
                  className={`flex items-center justify-center gap-1.5 ${
                    isCompact ? 'w-10 h-10 p-0 rounded-full' : 'px-4 py-2.5 rounded-full'
                  } bg-md3-primary text-md3-on-primary text-xs font-bold shadow-md hover:scale-105 active:scale-95 transition-all cursor-pointer shrink-0`}
                >
                  <Play className="w-4.5 h-4.5 fill-current ml-0.5" />
                  {!isCompact && <span>{language === 'ru' ? 'Воспроизвести всё' : 'Play All'}</span>}
                </button>
              </div>
            </div>

            {/* Track Table */}
            <TrackTable
              tracks={filteredTracks}
              trackIndices={isNativeBoundedTrackView ? nativeTrackIndices : undefined}
              totalTrackCount={isNativeBoundedTrackView ? nativeTrackTotal : filteredTracks.length}
              onLoadRange={isNativeBoundedTrackView ? loadNativeTracksRange : undefined}
              currentTrack={currentTrack}
              isPlaying={isPlaying}
              selectedTrackIds={selectedTrackIds}
              pendingSelectionIndex={pendingKeyboardTrackIndex}
              onSelectTrack={handleSelectTrack}
              onPlayTrack={(t) => playTrackWithContext(t, filteredTracks)}
              onTogglePlayPause={handlePlayPause}
              onToggleFavorite={handleToggleFavorite}
              onOpenContextMenu={(e, track) => {
                e.preventDefault();
                setContextMenu({ x: e.clientX, y: e.clientY, track });
              }}
              onOpenBatchTagEditor={() => setIsBatchTagEditorOpen(true)}
              onAddSelectedToQueue={handleAddSelectedToQueue}
              onPlaySelected={handlePlaySelected}
              onClearSelection={() => setSelectedTrackIds(new Set())}
              sortBy={sortBy}
              sortOrder={sortOrder}
              onSortChange={handleSortChange}
              onDropFiles={importFiles}
              onDropInternalTracks={selectedPlaylistId ? (tIds) => handleDropTracksToPlaylist(selectedPlaylistId, tIds) : undefined}
              onAddTracksToFavorites={handleAddTracksToFavorites}
              currentView={currentView}
              isReorderable={Boolean(selectedPlaylistId) && !searchQuery.trim() && Boolean(readyOrderedNativeTrackIds)}
              reorderableTrackIds={selectedPlaylistId ? readyOrderedNativeTrackIds ?? undefined : undefined}
              onReorderTracks={selectedPlaylistId ? handleReorderPlaylistTracks : undefined}
              onRelocateTrack={handleRelocateTrack}
              language={language}
              onLoadMore={() => { void loadNativeTracksPage(false); }}
              hasMoreTracks={isTauri() && !isNativeBoundedTrackView && nativePageOffsetRef.current < nativeTrackTotal}
              isLoadingMoreTracks={nativePageLoading}
              isLoading={!startupDataLoaded || (isTauri() && nativePageLoading) || (isNativeBoundedTrackView && !nativeTrackPageLoaded)}
              resetScrollKey={`${currentView}:${selectedPlaylistId ?? ''}:${selectedAlbum ?? ''}:${selectedArtist ?? ''}:${selectedGenre ?? ''}:${searchQuery}:${sortBy}:${sortOrder}`}
              scrollPreserveToken={playlistReorderScrollPreserveToken}
            />
          </div>
        ) : activePluginView ? (
          <PluginModuleHostView key={activePluginView.tabId} view={activePluginView} />
        ) : currentView === 'playlists' ? (
          <div key="playlists-grid-view" className={`flex-1 flex flex-col min-h-0 overflow-hidden ${detailNavDirection === 'backward' ? 'anim-view-slide-left' : ''}`}>
            <PlaylistsGridView
              playlists={playlists}
              folders={playlistFolders}
              groups={playlistGroups}
              tracks={tracks}
              playlistCovers={isTauri() && nativePlaylistCoversLoaded ? nativePlaylistCovers : undefined}
              playlistCoversLoaded={!isTauri() || nativePlaylistCoversLoaded}
              playlistDurations={isTauri() ? nativePlaylistDurations : undefined}
              playlistDurationsLoaded={!isTauri() || nativePlaylistDurationsLoaded}
              searchQuery={searchQuery}
              language={language}
              onSelectPlaylist={handleSelectPlaylist}
              onCreatePlaylist={handleCreatePlaylist}
              onCreateFolder={handleOpenCreateFolder}
              onCreateGroup={() => {
                setEditingGroupTarget(null);
                setIsCreateGroupOpen(true);
              }}
              onImportM3U8={handleImportM3U8}
              onOpenPlaylistsFolder={isTauri() ? handleOpenPlaylistsFolder : undefined}
              onPlayPlaylist={handlePlayPlaylist}
              onPlayFolder={handlePlayFolder}
              onOpenPlaylistContextMenu={(e, pl) => {
                e.preventDefault();
                setPlaylistContextMenu({ x: e.clientX, y: e.clientY, playlist: pl });
              }}
              onOpenFolderContextMenu={(e, folder) => {
                e.preventDefault();
                setFolderContextMenu({ x: e.clientX, y: e.clientY, folder });
              }}
              onToggleGroupCollapse={handleToggleGroupCollapse}
              onMoveGroup={handleMoveGroup}
              onReorderGroups={handleReorderGroups}
              onRenameGroup={(grp) => {
                setEditingGroupTarget(grp);
                setIsCreateGroupOpen(true);
              }}
              onEditGroup={(grp) => {
                setEditingGroupTarget(grp);
                setIsCreateGroupOpen(true);
              }}
              onDeleteGroup={handleDeleteGroup}
              onMovePlaylistToFolder={handleMovePlaylistToFolder}
              onMovePlaylistToGroup={handleMovePlaylistToGroup}
              onMoveFolderToFolder={handleMoveFolderToFolder}
              onMoveFolderToGroup={handleMoveFolderToGroup}
              onReorderPlaylists={setPlaylists}
              onReorderFolders={setPlaylistFolders}
              onReorderItems={(newPlaylists, newFolders) => {
                setPlaylists(newPlaylists);
                setPlaylistFolders(newFolders);
              }}
              onEditFolder={(folder) => setEditingFolderTarget(folder)}
              isDarkTheme={themeMode !== 'light'}
            />
          </div>
        ) : currentView === 'albums' ? (
          <AlbumsGridView
            tracks={nonIsolatedTracks}
            searchQuery={searchQuery}
            language={language}
            onSelectAlbum={(alb) => {
              setDetailNavDirection('forward');
              setSelectedAlbum(alb);
            }}
            onPlayAlbum={handlePlayAlbum}
            databaseGroups={isTauri() && currentCollectionQueryMatches ? databaseCollectionGroups ?? undefined : undefined}
            isLoadingGroups={!startupDataLoaded || (isTauri() && !currentCollectionQueryMatches && !currentCollectionQueryFailed)}
            hasGroupLoadError={isTauri() && currentCollectionQueryFailed}
            onPlayAlbumByIds={isTauri() ? handlePlayNativeGroupByIds : undefined}
          />
        ) : currentView === 'artists' ? (
          <ArtistsGridView
            tracks={nonIsolatedTracks}
            searchQuery={searchQuery}
            language={language}
            onSelectArtist={(art) => {
              setDetailNavDirection('forward');
              setSelectedArtist(art);
            }}
            onPlayArtist={handlePlayArtist}
            databaseGroups={isTauri() && currentCollectionQueryMatches ? databaseCollectionGroups ?? undefined : undefined}
            isLoadingGroups={!startupDataLoaded || (isTauri() && !currentCollectionQueryMatches && !currentCollectionQueryFailed)}
            hasGroupLoadError={isTauri() && currentCollectionQueryFailed}
            onPlayArtistByIds={isTauri() ? handlePlayNativeGroupByIds : undefined}
          />
        ) : currentView === 'genres' ? (
          <GenresGridView
            tracks={nonIsolatedTracks}
            searchQuery={searchQuery}
            language={language}
            onSelectGenre={(gen) => {
              setDetailNavDirection('forward');
              setSelectedGenre(gen);
            }}
            onPlayGenre={handlePlayGenre}
            databaseGroups={isTauri() && currentCollectionQueryMatches ? databaseCollectionGroups ?? undefined : undefined}
            isLoadingGroups={!startupDataLoaded || (isTauri() && !currentCollectionQueryMatches && !currentCollectionQueryFailed)}
            hasGroupLoadError={isTauri() && currentCollectionQueryFailed}
            onPlayGenreByIds={isTauri() ? handlePlayNativeGroupByIds : undefined}
          />
        ) : (
          /* 'tracks' and 'favorites' */
          <TrackTable
            tracks={filteredTracks}
            trackIndices={isNativeBoundedTrackView ? nativeTrackIndices : undefined}
            totalTrackCount={isNativeBoundedTrackView ? nativeTrackTotal : filteredTracks.length}
            onLoadRange={isNativeBoundedTrackView ? loadNativeTracksRange : undefined}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            selectedTrackIds={selectedTrackIds}
            pendingSelectionIndex={pendingKeyboardTrackIndex}
            onSelectTrack={handleSelectTrack}
            onPlayTrack={(t) => playTrackWithContext(t, filteredTracks)}
            onTogglePlayPause={handlePlayPause}
            onToggleFavorite={handleToggleFavorite}
            onOpenContextMenu={(e, track) => {
              e.preventDefault();
              setContextMenu({ x: e.clientX, y: e.clientY, track });
            }}
            onOpenBatchTagEditor={() => setIsBatchTagEditorOpen(true)}
            onAddSelectedToQueue={handleAddSelectedToQueue}
            onPlaySelected={handlePlaySelected}
            onClearSelection={() => setSelectedTrackIds(new Set())}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onSortChange={handleSortChange}
            onDropFiles={importFiles}
            isReorderable={currentView === 'favorites' && !searchQuery.trim() && Boolean(favoriteReorderTrackIds)}
            reorderableTrackIds={favoriteReorderTrackIds}
            onReorderTracks={currentView === 'favorites' ? handleReorderFavoriteTracks : undefined}
            onRelocateTrack={handleRelocateTrack}
            language={language}
            onLoadMore={() => { void loadNativeTracksPage(false); }}
            hasMoreTracks={isTauri() && !isNativeBoundedTrackView && nativePageOffsetRef.current < nativeTrackTotal}
            isLoadingMoreTracks={nativePageLoading}
            isLoading={!startupDataLoaded || (isTauri() && nativePageLoading) || (isNativeBoundedTrackView && !nativeTrackPageLoaded)}
            resetScrollKey={`${currentView}:${selectedPlaylistId ?? ''}:${selectedAlbum ?? ''}:${selectedArtist ?? ''}:${selectedGenre ?? ''}:${searchQuery}:${sortBy}:${sortOrder}`}
          />
        )}
      </main>

      {/* Now Playing Bottom Bar */}
      <NowPlayingBar
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        currentTime={currentTime}
        duration={duration}
        volume={volume}
        isMuted={isMuted}
        repeatMode={repeatMode}
        isShuffled={isShuffled}
        queueCount={queue.length}
        isQueueOpen={isQueueOpen}
        language={language}
        onPlayPause={handlePlayPause}
        onPrev={handlePrev}
        onNext={handleNext}
        onSeek={handleSeek}
        onVolumeChange={handleVolumeChange}
        onToggleMute={handleToggleMute}
        onToggleShuffle={handleToggleShuffle}
        onToggleRepeat={handleToggleRepeat}
        onToggleQueue={() => setIsQueueOpen(!isQueueOpen)}
        onToggleFavorite={handleToggleFavorite}
        onOpenFiles={handleOpenFiles}
        onOpenEQ={() => setIsEQOpen(true)}
        discordEnabled={discordEnabled}
        onToggleDiscord={() => setDiscordEnabled(prev => !prev)}
        showDiscordButton={showDiscordButton && discordPluginEnabled}
        onOpenTrackDetails={openTrackDetails}
        onOpenLyrics={() => {
          if (currentTrack) setIsLyricsOpen(true);
        }}
        onEnterMiniMode={() => { void enterMiniMode(); }}
      />

      {/* Queue Drawer */}
      <QueueDrawer
        isOpen={isQueueOpen}
        onClose={() => setIsQueueOpen(false)}
        queue={queue}
        queueIndex={queueIndex}
        currentTrack={currentTrack}
        language={language}
        isCompact={windowWidth < 780}
        onPlayQueueTrack={(idx) => {
          playQueueIndex(idx);
        }}
        onRemoveFromQueue={(idx) => {
          const newQueue = queue.filter((_, i) => i !== idx);
          setQueue(newQueue);
          if (idx < queueIndex) {
            setQueueIndex(prev => Math.max(0, prev - 1));
          } else if (idx === queueIndex) {
            if (newQueue.length === 0) {
              handleClearQueue();
            } else {
              const nextIdx = Math.min(idx, newQueue.length - 1);
              playQueueIndex(nextIdx);
            }
          }
        }}
        onClearQueue={handleClearQueue}
        onShuffleQueue={() => {
          const shuffled = [...queue].sort(() => Math.random() - 0.5);
          setQueue(shuffled);
          if (currentTrack) {
            const newIdx = shuffled.findIndex(t => t.id === currentTrack.id);
            if (newIdx !== -1) setQueueIndex(newIdx);
          }
        }}
        onMoveQueueTrack={(from, to) => {
          setQueue(prev => {
            const copy = [...prev];
            const [moved] = copy.splice(from, 1);
            copy.splice(to, 0, moved);
            return copy;
          });
          if (queueIndex === from) {
            setQueueIndex(to);
          } else if (from < queueIndex && to >= queueIndex) {
            setQueueIndex(prev => prev - 1);
          } else if (from > queueIndex && to <= queueIndex) {
            setQueueIndex(prev => prev + 1);
          }
        }}
      />

      {/* Batch Tag Editor Modal */}
      <BatchTagEditorModal
        isOpen={isBatchTagEditorOpen}
        onClose={() => setIsBatchTagEditorOpen(false)}
        selectedTracks={selectedTracksList}
        selectedTrackCount={selectedTrackIds.size || selectedTracksList.length}
        language={language}
        onSaveTags={handleSaveBatchTags}
      />

      {/* 10-Band Equalizer Modal */}
      <EqualizerModal
        isOpen={isEQOpen}
        language={language}
        onClose={() => setIsEQOpen(false)}
      />

      {/* Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        themeMode={themeMode}
        onSetThemeMode={setThemeMode}
        colorSchemeMode={colorSchemeMode}
        onSetColorSchemeMode={setColorSchemeMode}
        seedColor={seedColor}
        onSetSeedColor={setSeedColor}
        appTheme={appTheme}
        onSetAppTheme={setAppTheme}
        secondarySeedColor={secondarySeedColor}
        onSetSecondarySeedColor={setSecondarySeedColor}
        language={language}
        onSetLanguage={setLanguage}
        keyboardShortcuts={keyboardShortcuts}
        onSetKeyboardShortcuts={setKeyboardShortcuts}
        discordEnabled={discordEnabled}
        onToggleDiscord={() => setDiscordEnabled(prev => !prev)}
        discordPluginEnabled={discordPluginEnabled}
        onToggleDiscordPlugin={() => setDiscordPluginEnabled(prev => !prev)}
        showDiscordButton={showDiscordButton}
        onToggleShowDiscordButton={() => setShowDiscordButton(prev => !prev)}
        discordShowPlayIcon={discordShowPlayIcon}
        onToggleDiscordPlayIcon={() => setDiscordShowPlayIcon(prev => !prev)}
        discordShowPauseIcon={discordShowPauseIcon}
        onToggleDiscordPauseIcon={() => setDiscordShowPauseIcon(prev => !prev)}
        discordFallbackIcon={discordFallbackIcon}
        onSetDiscordFallbackIcon={setDiscordFallbackIcon}
        discordStatusMode={discordStatusMode}
        onSetDiscordStatusMode={setDiscordStatusMode}
        discordCustomClientId={discordCustomClientId}
        onSetDiscordCustomClientId={setDiscordCustomClientId}
        discordCoverHost={discordCoverHost}
        onSetDiscordCoverHost={setDiscordCoverHost}
        navigationTabOrder={navigationTabOrder}
        pluginTabs={pluginNavigationTabs}
        hiddenPluginTabIds={hiddenPluginTabIds}
        onAddNavigationTab={handleAddNavigationTab}
        onRemoveNavigationTab={handleRemoveNavigationTab}
        onReorderNavigationTabs={handleReorderNavigationTabs}
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        currentTime={currentTime}
        outputDeviceId={outputDeviceId}
        onSetOutputDeviceId={setOutputDeviceId}
        fadeMode={fadeMode}
        onSetFadeMode={setFadeMode}
        fadeDuration={fadeDuration}
        onSetFadeDuration={setFadeDuration}
        hasUpdate={hasUpdate}
        cachedReleaseData={cachedReleaseData}
        onUpdateFound={() => setHasUpdate(true)}
        autoUpdateEnabled={autoUpdateEnabled}
        onSetAutoUpdateEnabled={handleSetAutoUpdateEnabled}
        autoUpdateInterval={autoUpdateInterval}
        onSetAutoUpdateInterval={handleSetAutoUpdateInterval}
        customThemesList={customThemesList}
        onRefreshCustomThemes={refreshCustomThemes}
        onDeleteCustomTheme={handleDeleteCustomTheme}
        themePaletteColors={themePaletteColors}
        onUpdateThemePaletteColor={handleUpdateThemePaletteColor}
        onResetThemePalette={handleResetThemePalette}
        themeToggles={themeToggles}
        onToggleThemeOption={handleToggleThemeOption}
        watchedFolders={watchedFolders}
        onAddWatchedFolder={handleAddWatchedFolder}
        onRemoveWatchedFolder={handleRemoveWatchedFolder}
        libraryFolderTrackCounts={libraryFolderTrackCounts}
        onRefreshLibraryFolderTrackCounts={refreshLibraryFolderTrackCounts}
        autoScanOnStartup={autoScanOnStartup}
        onToggleAutoScanOnStartup={handleToggleAutoScanOnStartup}
        closeBehavior={closeBehavior}
        onSetCloseBehavior={handleSetCloseBehavior}
        startupInterface={startupInterface}
        onSetStartupInterface={setStartupInterface}
        onScanLibrary={handleScanLibrary}
        tracks={tracks}
        missingTracksCount={missingTracksForModal.length}
        onOpenMissingTracksModal={() => setIsMissingTracksModalOpen(true)}
      />

      {/* Track Context Menu */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          track={contextMenu.track}
          selectedTrackIds={selectedTrackIds}
          playlists={playlists}
          folders={playlistFolders}
          groups={playlistGroups}
          language={language}
          onClose={() => setContextMenu(null)}
          onPlay={(t) => playTrackWithContext(t, filteredTracks)}
          onAddToQueue={(t) => setQueue(prev => [...prev, ...t.map(toTrackSummary)])}
          onPlayNext={(t) => {
            setQueue(prev => {
              const copy = [...prev];
              copy.splice(queueIndex + 1, 0, ...t);
              return copy;
            });
          }}
          onOpenTagEditor={() => {
            if (!selectedTrackIds.has(contextMenu.track.id)) {
              setSelectedTrackIds(new Set([contextMenu.track.id]));
            }
            setIsBatchTagEditorOpen(true);
          }}
          onToggleFavorite={handleToggleFavorite}
          onAddToPlaylist={handleDropTracksToPlaylist}
          onCreatePlaylistWithTracks={(trackIds) => handleCreatePlaylist(null, null, trackIds)}
          onRemoveTracks={handleRequestRemoveTracks}
          onDeleteFromDisk={handleRequestDeleteFromDisk}
          onOpenTrackDetails={openTrackDetails}
          onRelocateTrack={handleRelocateTrack}
          onReloadTracks={handleReloadTracks}
        />
      )}

      {/* Playlist Context Menu */}
      {playlistContextMenu && (
        <PlaylistContextMenu
          x={playlistContextMenu.x}
          y={playlistContextMenu.y}
          playlist={playlistContextMenu.playlist}
          tracks={tracks}
          folders={playlistFolders}
          groups={playlistGroups}
          language={language}
          onClose={() => setPlaylistContextMenu(null)}
          onPlay={handlePlayPlaylist}
          onAddToQueue={handleAddPlaylistToQueue}
          onRename={(pl) => setRenameItemTarget({ isOpen: true, type: 'playlist', item: pl })}
          onEditPlaylist={(pl) => setEditingPlaylistTarget(pl)}
          onClear={handleClearPlaylist}
          onDelete={handleDeletePlaylist}
          onExportM3U8={handleExportPlaylistM3U8}
          onMoveToFolder={handleMovePlaylistToFolder}
          onMoveToGroup={handleMovePlaylistToGroup}
        />
      )}

      {/* Folder Context Menu */}
      {folderContextMenu && (
        <FolderContextMenu
          x={folderContextMenu.x}
          y={folderContextMenu.y}
          folder={folderContextMenu.folder}
          folders={playlistFolders}
          groups={playlistGroups}
          language={language}
          onClose={() => setFolderContextMenu(null)}
          onOpen={() => {}}
          onPlayAll={handlePlayFolder}
          onAddToQueue={handleAddFolderToQueue}
          onRename={(f) => setRenameItemTarget({ isOpen: true, type: 'folder', item: f })}
          onEditFolder={(f) => setEditingFolderTarget(f)}
          onDelete={(f) => setDeleteFolderTarget(f)}
          onMoveToFolder={handleMoveFolderToFolder}
          onMoveToGroup={handleMoveFolderToGroup}
        />
      )}

      {/* Material 3 Create / Edit Playlist Modal */}
      <CreatePlaylistModal
        isOpen={isCreatePlaylistOpen || !!editingPlaylistTarget}
        onClose={() => {
          setIsCreatePlaylistOpen(false);
          setPlaylistCreationTarget(null);
          setEditingPlaylistTarget(null);
        }}
        onCreate={handleCreatePlaylistSubmit}
        playlistToEdit={editingPlaylistTarget}
        initialCoverArt={activePlaylistCover}
        folderName={playlistCreationTarget?.folderId ? playlistFolders.find(f => f.id === playlistCreationTarget.folderId)?.name : undefined}
        language={language}
      />

      {/* Material 3 Create / Edit Folder Modal */}
      <CreateFolderModal
        isOpen={isCreateFolderOpen || !!editingFolderTarget}
        language={language}
        onClose={() => {
          setIsCreateFolderOpen(false);
          setFolderCreationTarget(null);
          setEditingFolderTarget(null);
        }}
        initialCoverArt={activeFolderCover}
        onCreate={(name, color, icon, coverType) => {
          if (editingFolderTarget) {
            handleSaveEditFolder(name, color, icon, coverType);
          } else {
            handleCreateFolderSubmit(name, color, icon, coverType);
          }
        }}
        parentFolderName={folderCreationTarget?.parentId ? playlistFolders.find(f => f.id === folderCreationTarget.parentId)?.name : undefined}
        folderToEdit={editingFolderTarget}
      />

      {/* Material 3 Create / Edit Group Modal */}
      <CreateGroupModal
        isOpen={isCreateGroupOpen || !!editingGroupTarget}
        language={language}
        onClose={() => {
          setIsCreateGroupOpen(false);
          setEditingGroupTarget(null);
        }}
        onCreate={(name, color, isIsolated, icon) => {
          if (editingGroupTarget) {
            handleSaveEditGroup(name, color, isIsolated, icon);
          } else {
            handleCreateGroupSubmit(name, color, isIsolated, icon);
          }
        }}
        groupToEdit={editingGroupTarget}
      />

      {/* Universal Rename Item Modal (Playlist, Folder, Group) */}
      <RenameItemModal
        isOpen={!!renameItemTarget?.isOpen}
        type={renameItemTarget?.type || 'playlist'}
        initialName={renameItemTarget?.item?.name || ''}
        initialDescription={renameItemTarget?.type === 'playlist' ? (renameItemTarget?.item as Playlist)?.description : undefined}
        initialCoverType={renameItemTarget?.item?.coverType}
        language={language}
        onClose={() => setRenameItemTarget(null)}
        onRename={handleRenameItem}
      />

      {/* Delete Folder Confirmation Modal */}
      <ConfirmationModal
        isOpen={!!deleteFolderTarget}
        title={language === 'ru' ? "Удалить папку" : "Delete Folder"}
        message={language === 'ru'
          ? "Вы уверены, что хотите удалить выбранную папку? Все вложенные плейлисты и треки сохранятся и будут перемещены наружу."
          : "Are you sure you want to delete this folder? All playlists and tracks inside will be preserved and moved outside."
        }
        confirmLabel={language === 'ru' ? "Удалить" : "Delete"}
        cancelLabel={language === 'ru' ? "Отмена" : "Cancel"}
        isDestructive={true}
        onConfirm={handleConfirmDeleteFolder}
        onClose={() => setDeleteFolderTarget(null)}
      />

      {/* Material 3 Clear Playlist Confirmation Modal */}
      <ConfirmationModal
        isOpen={!!clearPlaylistTarget}
        title={language === 'ru' ? "Очистить плейлист" : "Clear Playlist"}
        message={language === 'ru'
          ? "Вы уверены, что хотите удалить все треки из этого плейлиста? Сами файлы останутся в вашей медиатеке."
          : "Are you sure you want to remove all tracks from this playlist? All audio files will remain in your library."
        }
        confirmLabel={language === 'ru' ? "Очистить" : "Clear"}
        cancelLabel={language === 'ru' ? "Отмена" : "Cancel"}
        isDestructive={true}
        onConfirm={handleConfirmClearPlaylist}
        onClose={() => setClearPlaylistTarget(null)}
      />

      {/* Material 3 Delete Playlist Confirmation Modal */}
      <ConfirmationModal
        isOpen={!!deletePlaylistTarget}
        title={language === 'ru' ? "Удалить плейлист" : "Delete Playlist"}
        message={language === 'ru'
          ? "Вы уверены, что хотите безвозвратно удалить этот плейлист? Сами треки останутся в вашей библиотеке."
          : "Are you sure you want to delete this playlist? The audio files will remain in your library."
        }
        confirmLabel={language === 'ru' ? "Удалить" : "Delete"}
        cancelLabel={language === 'ru' ? "Отмена" : "Cancel"}
        isDestructive={true}
        onConfirm={handleConfirmDeletePlaylist}
        onClose={() => setDeletePlaylistTarget(null)}
      />

      {/* Material 3 Delete Tracks Confirmation Modal */}
      <ConfirmationModal
        isOpen={!!deleteTracksTarget && deleteTracksTarget.length > 0}
        title={
          selectedPlaylistId
            ? (language === 'ru' ? "Удалить из плейлиста" : "Remove from Playlist")
            : (language === 'ru' ? "Удалить из медиатеки" : "Remove from Library")
        }
        message={
          selectedPlaylistId
            ? (language === 'ru'
                ? "Вы уверены, что хотите удалить выбранные композиции из этого плейлиста? Сами файлы останутся в вашей медиатеке."
                : "Are you sure you want to remove selected tracks from this playlist? The files will remain in your library."
              )
            : (language === 'ru'
                ? "Вы уверены, что хотите удалить выбранные композиции из медиатеки плеера?"
                : "Are you sure you want to remove selected tracks from the library?"
              )
        }
        confirmLabel={language === 'ru' ? "Удалить" : "Delete"}
        cancelLabel={language === 'ru' ? "Отмена" : "Cancel"}
        isDestructive={true}
        onConfirm={handleConfirmRemoveTracks}
        onClose={() => setDeleteTracksTarget(null)}
      />

      {/* Material 3 Delete Tracks From Disk Confirmation Modal (Hold To Confirm) */}
      <ConfirmationModal
        isOpen={!!deleteFromDiskTarget && deleteFromDiskTarget.length > 0}
        title={language === 'ru' ? "Удаление файлов с диска" : "Delete Files from Disk"}
        message={
          language === 'ru'
            ? "Вы уверены, что хотите безвозвратно удалить выбранные аудиофайлы с накопителя? Это действие нельзя отменить."
            : "Are you sure you want to permanently delete the selected audio files from disk? This action cannot be undone."
        }
        confirmLabel={language === 'ru' ? "Удалить с диска" : "Delete from disk"}
        cancelLabel={language === 'ru' ? "Отмена" : "Cancel"}
        isDestructive={true}
        holdToConfirm={true}
        holdDurationMs={1800}
        language={language}
        onConfirm={handleConfirmDeleteFromDisk}
        onClose={() => setDeleteFromDiskTarget(null)}
      />

      {/* Material 3 Track Details Modal */}
      <TrackDetailsModal
        isOpen={!!trackDetailsTarget}
        track={trackDetailsTarget}
        language={language}
        onClose={() => setTrackDetailsTarget(null)}
      />

      {/* Material 3 Synchronized Lyrics Modal */}
      <LyricsModal
        isOpen={isLyricsOpen}
        track={currentTrack}
        currentTime={currentTime}
        isPlaying={isPlaying}
        language={language}
        onSeek={handleSeek}
        onSaveLyrics={handleSaveLyrics}
        onReloadLyrics={(id) => handleReloadTracks([id])}
        onClose={() => setIsLyricsOpen(false)}
        onDetach={() => { void openLyricsWindow(); }}
      />

      {/* Missing Tracks Auto-Detection & Relocation Modal */}
      <MissingTracksModal
        isOpen={isMissingTracksModalOpen}
        missingTracks={missingTracksForModal}
        language={language}
        onClose={() => setIsMissingTracksModalOpen(false)}
        onRelocateInFolder={handleRelocateMissingInFolder}
        onClearMissingTracks={handleClearMissingTracks}
        onContinueAsIs={() => setIsMissingTracksModalOpen(false)}
      />
      </>
      )}
    </div>
  );
};
