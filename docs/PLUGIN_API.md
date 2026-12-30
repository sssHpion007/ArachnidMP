# Plugin module API v2

This document describes the **installable module plugin API**. It is separate from the older isolated Worker API v1. Plugin packages live in `plugins/<plugin-id>/`; refresh and enable them from **Settings → Plugins**. Radio is the first module package: `plugins/radio/`.

## Runtime model

A module is loaded as a bundled JavaScript ES module into the existing application WebView. It can register one or more navigation views; each view mounts into a host-created DOM container when selected and can return a cleanup callback. There is no plugin-specific WebView and no radio-specific navigation code in `App.tsx`.

Module plugins are trusted application code, not sandboxed code. They can access browser globals and the document. The permission-checked API is the supported integration contract, not a security boundary against a malicious module. The plugin manager asks users to explicitly trust a module and requires renewed trust when its manifest or entry changes.

Each module is a single bundled `.js` entry (up to 512 KiB). Static relative and package imports are not supported by the runtime loader. Authors can use a bundler to produce the one-file entry. The manifest and entry source are fingerprinted together; the host loads the exact source that was checked against the accepted fingerprint.

## Manifest

Module manifests set `runtime` to `module` and `apiVersion` to `2`. The folder name must match the safe manifest ID. The entry must be a `.js` file in that folder. Supported permissions are:

- `playback.read` — read playback state and subscribe to changes;
- `player.stream` — start a stream through the shared native player;
- `player.control` — pause, resume or stop the current plugin-owned stream;
- `files.openTextFiles` — ask the user to select text files;
- `files.pluginData` — read and write UTF-8 text files in the plugin's own data directory, using safe relative paths and a 2 MiB per-file limit. Native files live under `plugin-data/<plugin-id>/`; browser builds use namespaced local storage;
- `storage` — read and write small namespaced plugin data.

Player stop requests are scoped to the requesting plugin so one plugin cannot stop a different plugin's stream through the host API.

## Entry contract

The module entry exports `activate(api)`, which returns `{ views, onDisable?, onSettingsChanged? }`. A view has a stable `id`, a `label`, an optional icon name, and `mount(container, api)`. The host constructs a stable navigation ID `plugin:<plugin-id>/<view-id>` and removes the view when the plugin is disabled. Mount callbacks should return a cleanup function to release listeners and resources.

The API contract and runtime validation are implemented in `src/services/pluginManager.ts`. The radio example demonstrates parser, file selection, namespaced storage, player use and view lifecycle in a real package.

## Worker API v1 compatibility

Existing manifests without a `runtime` field continue to use the isolated Worker API v1. Worker plugins keep their existing `registerPlugin` hooks, settings/logging access and optional `playback.read` events. They cannot register module screens or call the module player API. See `PLUGINS.md` for both package examples and installation steps.
