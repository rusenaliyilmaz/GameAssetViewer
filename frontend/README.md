# AssetIndexer frontend

Dependency-light, framework-free implementation of the frontend portion of
`../API_CONTRACT.md`. There is no build step: the app is plain
HTML/CSS/ES modules, and the tests use Node's built-in test runner only.
`npm install` is required for the Three.js 3D viewer (`three` dependency)
and for the Electron shell (`electron` / `electron-builder` dev
dependencies); without it the app still runs, but 3D previews fall back
to the error/placeholder path described below.

## Run

```sh
npm install        # three (3D viewer) + electron dev dependencies
# Serve this directory with any static server, e.g.
python3 -m http.server 5173
# then open http://localhost:5173/            (live API, same origin)
# or    http://localhost:5173/?demo=1         (offline demo catalogue)
```

Point the app at a backend on another origin with `?api=http://localhost:8000`
(the value is remembered in the URL), or set
`window.__ASSETINDEXER_API_BASE__` before `src/app.js` loads. By default the
app calls the same-origin `/api/...` endpoints. The import map in
`index.html` resolves `three` / `three/addons/` to the local
`node_modules/three` package over HTTP -- no CDN is used.

## 3D previews

`model_3d` / `animation_3d` assets whose format is detected as **GLB,
glTF, FBX or OBJ** render a real Three.js viewer in the detail dialog
(`src/viewer3d.js`, format detection in `src/model3d.js`):

- Format selection: `meta.format` → `meta.extension` → other meta
  format keys → the **original URL** extension → `preview_url`
  extension (last resort, only for 3D formats). The loader fetches the
  resolved `original_url`, not the preview URL.
- Loaders: `GLTFLoader` (GLB + glTF), `FBXLoader`, `OBJLoader`, with
  `OrbitControls`, hemisphere + key/fill directional lighting, a
  ground grid, bounding-box camera framing, and an `AnimationMixer`
  that plays animation clips when the loaded model has any.
- Exactly one interactive viewer exists at a time, only while the detail
  dialog is open. Result cards use `src/model-thumbnails.js` to render
  low-resolution (`256×160`) static thumbnails through one shared,
  sequential WebGL renderer. Generated PNG data URLs are cached by asset
  content hash, model format, and thumbnail version; concurrent requests
  for the same asset are deduplicated. Placeholders remain visible while
  rendering and when WebGL or a model cannot be loaded. Resize is handled with a
  `ResizeObserver` (window-resize fallback); closing or re-rendering
  the dialog disposes the render loop, controls, renderer
  (including `forceContextLoss`) and all geometries / materials /
  textures.
- A positively hinted rendered preview still wins: if the backend
  supplies an image/video/audio preview hint (`preview_content_type`,
  `meta.preview_kind`, or a media extension), that preview is shown
  instead of the 3D viewer. Loading and load failures show a status /
  error fallback in the viewer, and **Open original** is always
  retained in the detail actions.

The offline demo only requests model thumbnails when a model URL is
servable (`data:`, `blob:`, or HTTP(S)); otherwise it keeps the ordinary
placeholder instead of leaving a rendering status unresolved.

Limitations: external glTF resources (separate `.bin` buffers and
textures referenced relative to the model URL) only load when the
backend serves them next to the original file -- the contract's
`/api/assets/{id}/original` endpoint alone cannot supply siblings,
so such models may show the error fallback. `OBJLoader` loads
geometry only; `.mtl` materials/textures are not applied. FBX
embedded textures load, external texture paths are resolved
relative to the original URL. If `three` is not installed, the
viewer shows its error fallback instead of crashing.

## Electron

The renderer is unchanged standard web code. `electron/main.js`
starts a loopback-only static server (`electron/static-server.js`,
bound to `127.0.0.1` on port `8765` by default) and loads
`http://127.0.0.1:<port>/` -- never `file://` -- so ES modules and
the import map work the same as in a browser. No Python static
server is required. The static server is allowlist-based (app shell
plus `node_modules/three` build/addons only), rejects path
traversal, and sends a restrictive CSP / `nosniff` headers.

```sh
npm run dev        # electron .  (same as `npm start`)
ASSETINDEXER_API_URL=http://localhost:8000 npm run dev
ASSETINDEXER_DEMO=1 npm run dev      # offline demo catalogue
npm run dev -- --demo                # same, via CLI flag
npm run pack       # electron-builder --dir (unpackaged directory)
npm run dist       # electron-builder (dmg / nsis / AppImage)
```

Configuration: `ASSETINDEXER_API_URL` (http/https only, no embedded
credentials; alias `ASSETINDEXER_API_BASE`) is passed to the renderer
as the existing `?api=` parameter, and demo mode as `?demo=1`.
`ASSETINDEXER_PORT` pins the loopback port (default: `8765`; use `0` for an
ephemeral port). The stable default origin keeps IndexedDB thumbnail caches
available across Electron restarts.
Security: `contextIsolation: true`, `nodeIntegration: false`,
`sandbox: true`, with a restricted preload only in local library mode; navigation and new windows are
restricted to the loopback origin, with http(s) external links
opened in the system browser. Packaging config lives in the
`build` field of `package.json` (`appId: com.assetindexer.app`,
`asarUnpack` for `three`); code signing / notarisation are not
configured. The Electron binary and loopback renderer startup were verified
locally. Run `npm run pack` / `dist` after installation to produce installers;
code signing and notarisation remain separate release steps.

The header **Demo data** switch (or `?demo=1`) loads a built-in catalogue
covering all ten asset types, with generated SVG image previews and WAV
audio previews, so the UI can be exercised without a backend. If the live
API is unreachable, the error panel offers a one-click switch to demo data.
Lexical matches are shown first. When a query has no lexical match, the
demo uses precomputed `google/embeddinggemma-2` vectors as a semantic
fallback (for example, `rock` includes **Cobblestone Diffuse**). Live API
mode computes query and document embeddings at runtime with the same model.

## Tests

```sh
cd frontend
npm test          # node --test tests/  (81 tests, Node only)
npm run check     # node --check on every src module, then the tests
```

Coverage: the ten-type catalogue and preview-kind rules (content type >
`meta.preview_kind` > URL extension > type default, including
`preview_content_type` / `meta.preview_content_type`), filter normalisation
and query building, URL round-tripping, facet-shape normalisation,
API-client URL/error handling with a mock `fetch`, the demo catalogue
(contract fields, perspectives, filter combinations, pagination), plus
app-level rendering tests (`tests/preview.test.js` — the exact HTML
builders `app.js` renders) and live-contract tests
(`tests/live-contract.test.js` — mock-`fetch` backend responses rendered
through the API client's URL resolution) for audio (SVG / no-hint
previews use `/original`), video, and preview fallback, and DOM tests
(`tests/selects.test.js`, with a fake select/document) proving chip
removal and clear-all reset the controls from state. 3D coverage:
`tests/model3d.test.js` (format precedence, viewer-shell HTML,
no viewer in cards, a valid OBJ fixture) and
`tests/viewer3d.test.js` (loader dispatch, framing, animation
mixer, resize and full disposal with fake Three.js objects).
Electron coverage: `tests/electron-config.test.js` and
`tests/static-server.test.js` (allowlist, traversal, headers;
the real-socket test skips if the sandbox forbids loopback
listens -- the handler is still exercised without a socket).

## What is implemented

- **Search + all classic filters** — `q`, `type`, `style`, `creator`,
  `engine`, `perspective`, `pack`, `min_size`/`max_size`, plus
  `limit`/`offset` pagination ("Load more"). Filter selects are populated
  from `GET /api/facets`; if facets fail, the contract-known type and
  perspective lists are used so search still works. Active filters show as
  removable chips; state is mirrored in the URL.
- **Result cards** — thumbnail, type badge, name, description, creator,
  pack, size and perspective, up to three tags.
- **Detail preview window** (`<dialog>`, Esc / backdrop / × to close,
  focus restored on close) — full metadata table (including sorted
  `meta` entries), tags, and an **Open original** button that uses the
  asset's `original_url` (falling back to
  `/api/assets/{id}/original`).
- **Type-appropriate previews** — `<img>` for image types, `<audio>` with a
  deterministic waveform for `sfx`/`audio_fx`, `<video>` when the backend
  serves a video preview (video content-type, `preview_content_type`,
  `meta.preview_kind: "video"`, or a `.mp4`/`.webm` URL — e.g. for
  rendered `animation_3d` previews), and explicit icon placeholders for
  3D/material/VFX. Preview kind is decided from a content-type hint
  first; an extensionless `/preview` URL alone never proves audio.
  Audio playback uses the preview URL only when hint evidence proves it
  is audio (audio/*, `meta.preview_kind: "audio"`, audio extension, or
  `data:audio/`) — otherwise it uses the original URL, because a
  backend WAV preview may be an SVG waveform that must never be sent
  to `<audio>`. A broken preview media element falls back to a
  placeholder with a notice instead of a broken-image icon.
- **States** — skeleton cards while loading, an empty state that
  distinguishes "no matches" from "empty library", and an error state
  with Retry. Stale responses are discarded via a request sequence guard.

## API integration concerns / assumptions

1. **Facets shape is under-specified.** The contract lists facet *keys*
   only. `src/facets.js` therefore accepts strings, `{value|id|name,label}`
   objects, and `{value: count}` maps. For packs it sends the human
   `name` back as the `pack` query value (falling back to `id`); if the
   backend filters packs by `id` instead, that one decision in
   `facets.js`/`assets.js` needs changing.
2. **`preview_url`/`original_url` are taken as returned.** Root-relative
   URLs are joined onto the configured API base; absolute and `data:` URLs
   pass through. The UI never assumes a backend file layout.
3. **Video previews have no demo fixture.** No real video file can be
   generated offline; the video branch is covered by app-level and
   live-contract tests and activates from a backend-supplied video
   preview (`preview_content_type: "video/*"`, `meta.preview_kind:
   "video"`, or a `.mp4`/`.webm` URL). The demo `animation_3d` asset uses
   the placeholder branch, matching the contract's "explicit placeholders
   for 3D … when no renderer is available". The backend still needs to
   supply such a hint (or a real video preview) for VFX/animation
   assets — without one they correctly stay placeholders.
4. **`preview_content_type` is not in the contract yet.** The frontend
   honours a top-level `preview_content_type` or `meta.preview_content_type`
   when present, and degrades safely without it (audio falls back to
   `/original`, other types to their type default / placeholder).
   Adding the field to Asset JSON — or returning the preview's
   `Content-Type` in a way the list response can carry — would let the
   UI show an SVG waveform preview as an image instead of only as a
   generated waveform.
5. **Filters are single-valued** (`type`, `style`, …), matching the
   contract's query parameters; multi-select would need a backend change.
6. **No auth/CORS handling** — assumed same-origin or a CORS-enabled
   backend, per the local-first MVP scope.
7. **3D external resources** — see the 3D limitations above: glTF
   `.bin`/texture siblings, OBJ `.mtl` files and relative FBX
   textures need backend serving next to the original URL.
8. **Electron packaging is configured, not yet produced** — the
   loopback static-server logic is tested, but no packaged
   binary has been built in staging (no install/network); verify
   `npm run pack` / `npm run dist` on a real install, and add
   signing/notarisation before distribution.

## Manual acceptance check

1. Open `/?demo=1`. Confirm 12 cards, one per type, all with thumbnails
   (images render, audio shows waveforms, 3D/material/VFX show
   placeholders). Cards never mount a 3D viewer.
2. Search `knight` → 2 results. Filter Type = Sprite → 2 results;
   Engine = Godot + Perspective = Side → 3 results; size 1,000,000–3,000,000
   → 3 results. Chips appear and can be removed individually.
3. Open a sprite → image preview + full metadata; open an SFX → audio
   player + waveform; open a GLB/FBX demo model → the 3D viewer
   attempts to load its `/original` URL (in demo mode there is no
   backend, so the error fallback + **Open original** are shown
   instead of a crash); with a real backend, drag to orbit and
   close the dialog to dispose the renderer.
   **Open original** opens the original URL in a new tab.
4. Open `/?demo=0` (or clear `?demo=1`) with no backend → error panel
   with Retry and "Use demo data". With a real backend, confirm facet
   selects populate and pagination ("Load more") appends results.
5. Resize to a phone width: the filter panel collapses behind the
   **Filters** button and cards stack in one column.

## Limitations

- No build tooling, image optimisation, or virtual scrolling; page size
  is fixed at 24 with "Load more".
- Preview content-type detection is hint-driven (see concern 4); the
  ideal is for the backend to return a `preview_content_type` hint or
  `meta.preview_kind` for rendered (e.g. video) previews of non-media
  types, and for audio previews to either be real audio bytes or be
  declared `image/svg+xml` so playback can use `/original`.
- 3D previews require the `three` package and a WebGL-capable
  browser/Electron; large models load only on detail open (no
  thumbnail rendering, no caching layer yet).

## Library folders

Run `npm run library` from this directory with the repository’s API environment active. See [local setup](../README.md#library-folders-on-macos). Electron opens its own authenticated Python service and exposes list, add, reconnect, rescan, remove, index-folder selection and Finder reveal through a sandboxed preload. Paths for new folders come from the native picker. The originals stay on the selected drive. **Library folders → Choose folder…** stores the chosen catalog location in Electron user data and restarts into it, so the SQLite database, cached vectors and previews can live on a different local drive. The default `catalog-gemma` catalog keeps semantic vectors locally in SQLite. Set `ASSETINDEXER_EMBEDDING_BACKEND=omlx` to use a local oMLX EmbeddingGemma 2 server with identity-specific SQLite files. Electron uses an in-memory session token and a fixed UI origin so IndexedDB thumbnails remain available after the app restarts.

The optional desktop smoke check runs with `npm run test:library` from this folder. Close any other development instance first. It isolates Electron user data and starts the real backend, then renames a temporary folder to exercise offline browsing and reconnection. The native directory picker, confirmation prompt and Finder handoff are simulated.
