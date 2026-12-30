import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  activate,
  createRadioStations,
  normalizeRadioFolders,
  normalizeRadioGroups,
  normalizeRadioStations,
  parseRadioPlaylist,
} from '../plugins/radio/plugin.js';

const manifest = JSON.parse(await readFile(new URL('../plugins/radio/manifest.json', import.meta.url), 'utf8'));

test('radio ships as an installable API v2 module package', () => {
  assert.equal(manifest.id, 'radio');
  assert.equal(manifest.runtime, 'module');
  assert.equal(manifest.apiVersion, 2);
  assert.equal(manifest.entry, 'plugin.js');
  assert.ok(manifest.permissions.includes('player.stream'));
});

test('preserves imported playlist files and stores the radio tree in plugin data files', async () => {
  assert.ok(manifest.permissions.includes('files.pluginData'));
  const source = await readFile(new URL('../plugins/radio/plugin.js', import.meta.url), 'utf8');
  assert.match(source, /stations\/tree\.json/);
  assert.match(source, /stations\/imports\//);
  assert.match(source, /sourcePath/);
  assert.match(source, /title:\s*station\.name\.trim\(\)/);
});

test('radio station cards preload AzuraCast artwork only when visible and ignore playback-time ticks', async () => {
  const source = await readFile(new URL('../plugins/radio/plugin.js', import.meta.url), 'utf8');
  assert.match(source, /new IntersectionObserver/);
  assert.match(source, /\{ root, rootMargin: '120px' \}/);
  assert.ok(source.indexOf("const root = makeElement('section'") < source.indexOf('new IntersectionObserver'));
  assert.match(source, /api\/nowplaying/);
  assert.match(source, /player\.getStationArtwork\(streamUrl\)/);
  assert.match(source, /typeof pluginApi\.player\.getStationArtwork/);
  assert.match(source, /requestArtworkFromApi/);
  assert.match(source, /data:image\\\//);
  assert.match(source, /artworkObserver\.observe\(card\)/);
  assert.match(source, /getStationsNowPlaying\(urls\)/);
  assert.match(source, /window\.setInterval\(\(\) => \{ void refreshVisibleStationArt\(\); \}, 15_000\)/);
  assert.match(source, /if \(artworkPollInFlight\)/);
  assert.match(source, /opacity 700ms ease/);
  assert.match(source, /if \(shouldRender\) render\(\)/);
  assert.doesNotMatch(source, /snapshot\.currentTime.*render\(\)/s);
  assert.ok(source.indexOf("cover.addEventListener('load'") < source.indexOf('cover.src = artworkSource'));
  assert.ok(source.indexOf('target.art.insertBefore(cover, target.art.firstChild)') < source.indexOf('cover.src = artworkSource'));
});

test('exports a module view through the public plugin activation contract', () => {
  const definition = activate({ language: 'ru' });
  assert.equal(definition.views.length, 1);
  assert.equal(definition.views[0].id, 'stations');
  assert.equal(definition.views[0].label({ language: 'ru' }), 'Радио');
  assert.equal(definition.views[0].label({ language: 'en' }), 'Radio');
  assert.equal(typeof definition.views[0].mount, 'function');
});

test('parses extended M3U station names and skips local or unsafe entries', () => {
  const stations = parseRadioPlaylist(
    '\uFEFF#EXTM3U\r\n#PLAYLIST:Favorites\r\n#EXTINF:-1,News & Talk\r\nhttps://radio.example/live\r\n#EXTINF:-1,Local file\r\n../music.mp3\r\njavascript:alert(1)\r\n',
    'stations.m3u',
  );
  assert.deepEqual(stations, [{ name: 'News & Talk', url: 'https://radio.example/live' }]);
});

test('parses PLS entries in numeric order and falls back to host names', () => {
  const stations = parseRadioPlaylist(
    '[playlist]\nNumberOfEntries=2\nFile2=https://two.example/stream\nTitle2=Second\nFile1=http://one.example:8000/live\nLength1=-1\nVersion=2\n',
    'stations.pls',
  );
  assert.deepEqual(stations, [
    { name: 'one.example', url: 'http://one.example:8000/live' },
    { name: 'Second', url: 'https://two.example/stream' },
  ]);
});

test('auto-detects PLS and deduplicates URLs', () => {
  const stations = parseRadioPlaylist(
    '[playlist]\nFile1=https://radio.example/live\nFile2=https://radio.example/live\n',
    'stations.txt',
  );
  assert.equal(stations.length, 1);
});

test('normalizes station locations and folder/group collections for radio organization', () => {
  const stations = normalizeRadioStations([{
    id: 'station-1',
    name: 'Station One',
    url: 'https://radio.example/live',
    folderId: 'folder-1',
    groupId: 'group-1',
  }]);
  assert.equal(stations[0].folderId, 'folder-1');
  assert.equal(stations[0].groupId, 'group-1');

  const folders = normalizeRadioFolders([{
    id: 'folder-1',
    name: 'Favorites',
    parentId: null,
    groupId: 'group-1',
  }]);
  assert.equal(folders[0].name, 'Favorites');
  assert.equal(folders[0].groupId, 'group-1');

  const groups = normalizeRadioGroups([{ id: 'group-1', name: 'News', isCollapsed: true }]);
  assert.equal(groups[0].name, 'News');
  assert.equal(groups[0].isCollapsed, true);
});

test('adds stations without duplicating already saved stream URLs', () => {
  const existing = [{ id: 'old', name: 'Existing', url: 'https://radio.example/live', sourceFile: 'old.m3u', addedAt: 1 }];
  const result = createRadioStations([
    { name: 'Duplicate', url: 'https://radio.example/live' },
    { name: 'New', url: 'https://new.example/live' },
  ], 'new.m3u', existing, 100);
  assert.equal(result.length, 2);
  assert.equal(result[1].name, 'New');
  assert.equal(result[1].sourceFile, 'new.m3u');
});
