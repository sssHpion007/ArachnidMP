# ArachnidMP plugins

Plugins are installed as folders beside the portable executable:

```text
arachnidmp.exe
plugins/
  radio/
    manifest.json
    plugin.js
```

Copy a plugin folder into `plugins/`, then open **Settings → Plugins → Refresh**. The app validates the manifest and entry, displays the plugin in Plugin Manager, and requires an explicit trust-and-enable action. An edited manifest or entry changes the fingerprint and requires trust again. In debug builds, if no `plugins/` directory exists beside the executable, the app also checks the repository's top-level `plugins/` folder.

There are two plugin runtimes:

- **Module plugins (API v2)** run as JavaScript modules inside the existing application WebView and can contribute screens and app features through the module contract. They do not create a separate WebView. They are trusted code, not a security sandbox: a module can access the page DOM and execute in the app's JavaScript context.
- **Worker plugins (API v1)** keep the existing isolated Web Worker contract. They receive settings, can log, and can optionally receive playback metadata. They cannot add screens or control the player.

Module plugins must be fully bundled into the one `.js` entry named in the manifest. Static imports from other files and bare package imports are not supported by the runtime loader. The module source is fingerprinted and loaded from the exact source bytes that were verified. Keep plugin entries below 512 KiB.

## Module plugin API v2

A module manifest declares `"runtime": "module"` and `"apiVersion": 2`:

```json
{
  "id": "example-module",
  "name": "Example module",
  "version": "1.0.0",
  "description": "Adds an example page to ArachnidMP.",
  "apiVersion": 2,
  "runtime": "module",
  "entry": "plugin.js",
  "permissions": ["playback.read", "storage"],
  "settings": []
}
```

The directory name must exactly match `id`. IDs may contain ASCII letters, digits, `-`, and `_`. The entry must be a `.js` file directly inside the plugin directory. Supported module permissions are `playback.read`, `player.stream`, `player.control`, `files.openTextFiles`, `files.pluginData`, and `storage`. Plugin data files are scoped to `plugin-data/<plugin-id>/` and accept safe relative paths.

The entry exports `activate(api)`. It returns one or more view contributions. The host adds a navigation tab for each view and calls `mount` when the view is opened. `mount` receives a DOM element in the main application window and returns an optional cleanup function. Supported navigation icon names are `radio`, `music`, and `list`.

```js
export function activate(api) {
  return {
    views: [{
      id: 'example',
      label: api.language === 'ru' ? 'Пример' : 'Example',
      icon: 'music',
      mount(container, pluginApi) {
        const button = document.createElement('button');
        button.textContent = 'Play a stream';
        button.onclick = () => pluginApi.player.playStream({
          url: 'https://example.org/live.mp3',
          title: 'Example stream',
          itemId: 'example-stream',
        });
        container.append(button);
        return () => button.remove();
      },
    }],
  };
}
```

`api` provides the API version, plugin ID and language; player controls and playback subscriptions; a user-confirmed text-file picker (up to 50 files and 10 MiB per file); and per-plugin storage (JSON values up to 1 MB). Stream URLs and metadata are validated by the host. Calls to player, file and storage capabilities require the corresponding manifest permission. The API definition is maintained in `src/services/pluginManager.ts`.

Module code is trusted application code. The permission list controls the documented API surface; it is **not** an isolation boundary against code that directly uses browser globals. Users should only enable module plugins from sources they trust. The plugin manager warns about this before enabling a module.

## Worker plugin API v1

Worker plugin manifests may omit `runtime` (it defaults to `worker`) and must declare `"apiVersion": 1`. The Worker receives no DOM, Tauri IPC bridge, or filesystem API. It can still make network requests. The only host event currently available is playback metadata, delivered only when `playback.read` is declared. File paths and cover image data are not sent.

```json
{
  "id": "example-worker",
  "name": "Example worker",
  "version": "1.0.0",
  "description": "Logs the current track when playback changes.",
  "apiVersion": 1,
  "entry": "plugin.js",
  "permissions": ["playback.read"],
  "settings": []
}
```

The Worker entry calls `registerPlugin({ onEnable, onPlaybackChanged, onSettingsChanged, onDisable })`. Its API exposes `api.apiVersion`, `api.getSettings()`, and `api.log(...values)`. Playback events contain track metadata or `null`, `isPlaying`, and `currentTime`. Playback updates are throttled.

## Radio example

Internet radio is an installable module plugin in `plugins/radio/`, not code registered inside `App.tsx`. It imports local M3U/M3U8/PLS station lists and calls the generic `player.playStream` capability. Radio stations can be organized into station cards, nested folders and collapsible groups. On desktop, the plugin stores its tree at `plugin-data/radio/stations/tree.json` and retains imported source playlists under `plugin-data/radio/stations/imports/`; browser builds use plugin-scoped local storage. Visible station cards lazily check AzuraCast's public `/api/nowplaying/<station>` endpoint when their stream URL uses `/listen/<station>/...`, then display the station-provided current song art before playback. Desktop builds make this metadata request through the native HTTP client so WebView CORS restrictions do not hide the artwork; browser builds use the public API directly. Playback metadata also updates from ICY `StreamTitle`; no external music-catalog lookup is used. Other stations show artwork only if they expose a compatible now-playing API, and still use ICY metadata for track text. Native playback accepts direct HTTP/HTTPS audio stream URLs; HLS and remote playlist URLs are not supported.

The Discord RPC integration remains a separate existing built-in native integration; it is not an external plugin and its existing preferences and controls are unchanged.
