# AssetIndexer backend (MVP)

Hybrid-searchable game asset library backend implementing `API_CONTRACT.md`.
FastAPI + Postgres/pgvector is the production path; a stdlib-only SQLite
fallback store is provided for local development and tests and is explicitly
separated (see [Backends](#backends)).

## Library folders on macOS

From a source checkout with Python 3.11+ and Node installed, run these commands from the project root.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[api,embeddings]'
npm --prefix frontend ci
npm --prefix frontend run library
```

Choose **Library folders → Add folder…** once for each source. Start with a small folder on each drive. This SQLite desktop mode reads the originals in place. It stores metadata, vectors and generated previews in the Electron user data directory under `catalog-gemma`. Set `ASSETINDEXER_STORAGE_ROOT` to choose an explicit local catalog before the first launch. The existing CLI ingest command still copies originals.

* Scans run in a single background queue when folders are added and when the app opens. **Rescan** checks changes on demand. The desktop checks for drive status changes and queues a rescan on return. Changes during a connected session appear after a rescan. The signature includes inode, size, modification and change times, plus sidecar information.
* **Library folders → Choose folder…** selects where the SQLite catalog, cached vectors and previews are stored. AssetIndexer remembers the choice in `~/Library/Application Support/AssetIndexer/library-settings.json` and restarts into that folder. Existing catalog files remain in the previous folder, and source assets are left untouched. Folder changes wait for active scans. `ASSETINDEXER_STORAGE_ROOT` locks the location when you need an explicit override.
* Search, tags and stored thumbnails remain available offline. Images receive 256-pixel thumbnails when supported, small WAVs receive waveforms, and supported models reuse rendered thumbnails after caching. Other formats, oversized files and models without a cached render may show a type placeholder. Playable originals and interactive 3D previews require a connected source.
* **Show in Finder** uses a connected, matching location for that content ID. Copies on several drives share a catalog entry. Reconnect the drive at the same path or use **Reconnect…** to select a moved folder. Confirm the replacement carefully. After a successful scan the library drops references missing from the new folder. **Remove** unlinks the root and keeps its files intact.
* The desktop uses a private, short-lived loopback server and a separate SQLite catalog. Search combines word matching with local `google/embeddinggemma-2` semantic vectors. New or changed assets are embedded in batches and the vectors stay in SQLite, so unchanged rescans and later launches reuse them. The model is loaded once per process, preferring the local Hugging Face cache and downloading only when absent. Set `ASSETINDEXER_EMBEDDING_BACKEND=hash` only for an explicit lightweight fallback, which uses a separate `catalog-hash` directory. Set `ASSETINDEXER_PYTHON` to an absolute interpreter path if the app cannot find your virtual environment.
* The checkout launcher uses Python from `.venv`. Electron's ordinary demo and remote API modes still run via `npm --prefix frontend run dev`. The packaged pilot bundles its own backend runtime, and `ASSETINDEXER_PYTHON` can still override the interpreter.

### Optional oMLX embeddings on this Mac

The default provider runs `google/embeddinggemma-2` inside the AssetIndexer Python process. To use the model already served by oMLX instead, opt in before launching the desktop:

```sh
export ASSETINDEXER_EMBEDDING_BACKEND=omlx
export ASSETINDEXER_EMBEDDING_MODEL=embeddinggemma-2-mxfp8
export ASSETINDEXER_EMBEDDING_BASE_URL=http://127.0.0.1:7650/v1
export ASSETINDEXER_EMBEDDING_API_KEY="$OMLX_API_KEY"  # omit when oMLX has no auth
npm --prefix frontend run library
```

The model and base URL values shown above are the oMLX defaults, so only `ASSETINDEXER_EMBEDDING_BACKEND` is required when oMLX uses its default address and no authentication. A fresh process from oMLX 0.8.7 can serve EmbeddingGemma 2 when it loads that model before any VLM. After a VLM has loaded, 0.8.7 returns HTTP 409 and caches that failure until oMLX restarts. Restart oMLX, load EmbeddingGemma first, and retry the scan. oMLX 0.8.8 or newer removes this load-order constraint. AssetIndexer keeps the API key in the child environment and never puts it in a command line, URL, or error message.

oMLX uses its own `catalog-omlx` directory. SQLite filenames also include a hash of the backend, model, and dimension, so a custom `ASSETINDEXER_STORAGE_ROOT` or model change cannot reuse vectors from another space. The default Gemma catalog remains `catalog-gemma/assets.db`. Add folders again in the new catalog after switching. Switching back reuses the previous catalog, and source files are never moved or deleted.

If oMLX is stopped, rejects the key, lacks the configured model, times out, or returns malformed data, the scan shows the reason and saves no partial batch. AssetIndexer does not silently fall back to Gemma or hash vectors. Unchanged rescans and later launches reuse vectors that were already stored successfully.

| Error | Fix |
| --- | --- |
| `oMLX embedding server is unavailable` | Start oMLX and verify `ASSETINDEXER_EMBEDDING_BASE_URL`. |
| `oMLX rejected the API key` | Set `ASSETINDEXER_EMBEDDING_API_KEY` to the key configured in oMLX. |
| `oMLX model ... is unavailable` | Install or select `embeddinggemma-2-mxfp8`, or change `ASSETINDEXER_EMBEDDING_MODEL`. |
| `oMLX could not load model ... HTTP 409` | Restart oMLX and load EmbeddingGemma before any VLM. On 0.8.8 or newer this order constraint is fixed. |

Run the [100,000-file pilot](docs/library-pilot.md) against generated files using `python -m tools.benchmark_library`.

### Build the macOS pilot app

From the repository root with `.venv` and frontend dependencies installed, run:

```sh
npm --prefix frontend run dist
```

This produces `frontend/release/AssetIndexer-Pilot-0.1.0-arm64.dmg`. The disk image contains **AssetIndexer Pilot.app**, a self-contained arm64 Electron app with the backend Python source and relocatable CPython dependencies. Open the DMG, drag **AssetIndexer Pilot** to Applications, and launch it normally. Packaged launches open Library folders directly. The app is ad-hoc signed for local pilot use and is not Developer ID signed or notarized.

The default Gemma backend works inside the app without the checkout or oMLX. To use oMLX embeddings, launch the packaged app from a terminal with `ASSETINDEXER_EMBEDDING_BACKEND=omlx` and `ASSETINDEXER_EMBEDDING_API_KEY` set. The **Index folder** control persists its selection under `~/Library/Application Support/AssetIndexer/library-settings.json`, independent of the app product name, and restarts into the selected catalog.

## Stack decision

- **API layer:** FastAPI (production extras). Import-guarded so the core
  package stays usable without it.
- **Production store:** PostgreSQL + pgvector (`vector(256)`, tsvector GIN
  full-text index). Vector retrieval is an exact cosine scan on this path —
  the approximate HNSW index is deliberately deferred to phase 2 (see the
  migration header). Migration: `migrations/001_init.sql`.
- **Fallback store:** SQLite (`app/store/sqlite_store.py`) — same interface,
  deterministic token-match FTS branch + exact cosine computed in Python.
  Used for tests and dependency-free local runs.
- **Ingestion and the SQLite fallback are stdlib-only** when the explicit
  `hash` test backend is selected. Semantic embeddings use
  `google/embeddinggemma-2` through SentenceTransformers or oMLX (768-dimensional
  native output, truncated and L2-normalized to 256 dimensions by default).

## Layout

```
app/
  config.py        env-driven settings (ASSETINDEXER_*)
  models.py        asset enums, Asset dataclass, canonical-text builder
  embeddings.py    Gemma provider + explicit hash test backend
  search.py        filters dataclass + RRF fusion + branch ranking helpers
  ingest.py        discovery, sidecars, content hashing, idempotent upsert
  previews.py      SVG placeholders, WAV waveforms, PNG thumbnails
  main.py          FastAPI app (import-guarded)
  cli.py           init-db / ingest / search / facets / serve
  store/
    base.py        store interface + safe_join path-traversal guard
    sqlite_store.py  fallback store
    pg_store.py      production store (psycopg2)
migrations/001_init.sql   pgvector production schema
tests/                   stdlib unittest suite (API tests auto-skip w/o fastapi)
```

## Quickstart (SQLite fallback, zero dependencies)

```bash
# Explicit lightweight backend for offline CLI fixtures/tests.
export ASSETINDEXER_EMBEDDING_BACKEND=hash
python3 -m app.cli init-db
python3 -m app.cli ingest ./samples            # or --dry-run
python3 -m app.cli search "explosion fire" --type sfx
python3 -m app.cli facets
```

For semantic search, install `.[api,postgres,embeddings]`, leave
`ASSETINDEXER_EMBEDDING_BACKEND=gemma` (the default), and run
`python3 -m app.cli reindex` after ingesting or changing models.

The CLI copy importer stores originals in
`<storage_root>/blobs/<hash[:2]>/<hash><ext>` (content-addressed), previews
into `<storage_root>/previews/...`, and the SQLite database is
`<storage_root>/assets.db`.

## Frontend and local demo

The frontend lives in `frontend/`. Install its Three.js/Electron dependencies and run its checks with:

```bash
cd frontend
npm install
npm run check
```

GLB, glTF, FBX (ASCII and binary), and OBJ detail previews use Three.js.
The Electron shell is in `frontend/electron/`; run `npm run dev` for local
Electron development or `npm run pack` / `npm run dist` for packaging.

Serve it locally and open the offline catalogue:

```bash
python3 -m http.server 5174 --bind 127.0.0.1 --directory frontend
# http://127.0.0.1:5174/?demo=1
```

For live API mode, start the backend with `python3 -m app.cli serve --port 8000`, then open `http://127.0.0.1:5174/?api=http://127.0.0.1:8000`. The UI supports search, classic filters, metadata, previews, and Open original.

## Production (Postgres + pgvector)

```bash
pip install '.[api,postgres,embeddings]'  # API, Postgres, and local Gemma runtime
export ASSETINDEXER_BACKEND=postgres
export ASSETINDEXER_DATABASE_URL=postgresql://user:pass@localhost:5432/assetindexer
psql "$ASSETINDEXER_DATABASE_URL" -f migrations/001_init.sql   # or: python3 -m app.cli init-db
python3 -m app.cli reindex
python3 -m app.cli serve --port 8000
```

Requires the `vector` extension (pgvector). The MVP vector branch is an
exact cosine scan (no ANN index), so results are guaranteed exact; the
phase-2 HNSW optimization (with exact rerank) is documented in the
migration header.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `ASSETINDEXER_BACKEND` | `auto` | `auto` \| `sqlite` \| `postgres` (`auto` = postgres when `DATABASE_URL` set) |
| `ASSETINDEXER_DATABASE_URL` | — | Postgres DSN (production backend) |
| `ASSETINDEXER_STORAGE_ROOT` | `./var/storage` | blobs, previews, SQLite DB |
| `ASSETINDEXER_EMBEDDING_DIM` | `256` | must match `vector(256)` in the migration; change only before first migrate |
| `ASSETINDEXER_EMBEDDING_BACKEND` | `gemma` | `gemma` (in-process), `omlx` (local server), or `hash` for explicit fixtures |
| `ASSETINDEXER_EMBEDDING_MODEL` | per backend | `google/embeddinggemma-2` for Gemma, `embeddinggemma-2-mxfp8` for oMLX |
| `ASSETINDEXER_EMBEDDING_BATCH_SIZE` | `32` | new/changed assets embedded per model call |
| `ASSETINDEXER_EMBEDDING_BASE_URL` | `http://127.0.0.1:7650/v1` | OpenAI-compatible oMLX endpoint base |
| `ASSETINDEXER_EMBEDDING_API_KEY` | — | optional oMLX bearer key, passed only in the request header |
| `ASSETINDEXER_EMBEDDING_TIMEOUT` | `120` | oMLX request timeout in seconds |
| `ASSETINDEXER_RRF_K` | `60` | reciprocal rank fusion constant |
| `ASSETINDEXER_SEARCH_BRANCH_LIMIT` | `100` | reserved for the phase-2 ANN candidate window; does **not** cap MVP results (totals are exact) |
| `ASSETINDEXER_MAX_LIMIT` / `ASSETINDEXER_PAGE_SIZE` | `200` / `50` | API pagination bounds |
| `ASSETINDEXER_INGEST_ROOTS` | storage root | `os.pathsep`-separated; confines `POST /api/ingest` |
| `ASSETINDEXER_CORS_ORIGINS` | `*` | comma-separated |

## API

All endpoints under `/api`, per `API_CONTRACT.md`:

- `GET /api/health` → `{"status": "ok"}`
- `GET /api/facets` → distinct `types`, `styles`, `creators`, `engines`,
  `perspectives`, `packs` present in the library.
- `GET /api/assets` → `q`, `type`, `style`, `creator`, `engine`,
  `perspective`, `pack`, `min_size`, `max_size`, `limit`, `offset` →
  `{"items": [Asset], "total": number}`. Invalid enums → 400.
- `GET /api/assets/{id}` → Asset JSON (always includes `preview_url`,
  `original_url`) or 404.
- `GET /api/assets/{id}/preview` → preview bytes with content type; 404 for
  unknown IDs or missing files.
- `GET /api/assets/{id}/original` → streams original bytes (path-traversal
  safe); 404 for unknown IDs or missing files.
- `POST /api/ingest` → `{"path": "...", "dry_run": false}`; confined to
  `ASSETINDEXER_INGEST_ROOTS` (403 outside); synchronous for MVP.

## Search semantics

1. **Classic filters first** — type/style/creator/engine/perspective/pack/
   min_size/max_size are applied to *both* retrieval branches (SQL WHERE /
   candidate set).
2. **Branch 1 (full text):** word-level, OR-of-tokens on both backends with
   the same `[a-z0-9]+` tokenizer. Postgres uses
   `to_tsquery('simple', 'tok1 | tok2 | ...')` + `ts_rank` over a
   `to_tsvector('simple', ...)` GIN index (`simple` avoids stemming so both
   backends agree on tokens); the SQLite fallback ranks by token match count,
   then id (identical ordering for single-token queries; `ts_rank` weighting
   is the only intentional residual difference for multi-token queries).
3. **Branch 2 (vector):** exact cosine over the **full** classic-filtered
   set — a genuine independent semantic branch with **no lexical gating**.
   Postgres orders by `embedding <=> q` (sequential scan; ANN index deferred
   to phase 2 so results are exactly the top-k); the SQLite fallback computes
   exact dot products of L2-normalized vectors in Python. Only the
   non-positive-cosine floor applies, so a query with no lexical matches is
   still answered by similarity order instead of returning nothing.
4. **Fusion:** reciprocal rank fusion, `k=60`, deterministic
   `(score DESC, asset_id ASC)` tie-breaking.
5. `total`: exact on both paths — the filtered COUNT without `q`, and the
   exact fused candidate count with `q`. No branch window caps results and
   every page (`offset`) is reachable. `ASSETINDEXER_SEARCH_BRANCH_LIMIT` is
   reserved for the phase-2 ANN candidate window only.

## Ingestion

- **Discovery:** extension map covers models (`.glb .gltf .fbx .obj .blend
  .dae .stl .max`), animations (`.anim .abc`), materials (`.material .sbsar
  .mat`), textures (`.tga .dds .exr .hdr`), images (`.png .jpg .jpeg .webp
  .gif .bmp .tif .tiff`), VFX (`.vfx .fx .eff .mp4 .webm`), audio (`.wav
  .ogg .mp3 .flac .aif .aiff`).
- **Ambiguous types** (png/jpg → texture/sprite/ui_sprite/image_2d; audio →
  sfx/audio_fx) are resolved by directory heuristics (`ui|hud|icons` →
  ui_sprite, `sprite` → sprite, `texture` → texture, `music|ambient|bgm` →
  audio_fx) and can always be overridden by sidecars.
- **Single files:** `ingest <file>` applies the same known-extension policy
  as directory discovery — unknown extensions are reported as errors, never
  silently typed as `model_3d`.
- **Sidecars:** `<file>.meta.json`, `<file>.json` or `<stem>.json` next to
  the asset. Known keys map to contract fields; unknown top-level keys fold
  into `meta`. Invalid sidecars warn but never block ingestion.
- **Derived metadata:** PNG width/height (IHDR), WAV channels/sample rate/
  duration (stdlib `wave`).
- **Identity & idempotency:** assets are content-addressed (id = sha256 of
  file bytes). Re-ingesting unchanged bytes is a pure skip — no blob copy,
  no embedding recompute, no preview regeneration. Same path + changed
  sidecar → in-place update. Identical bytes from a *different* path with
  different metadata → deterministic first-write-wins skip with a
  `collision` warning (ingestion order never matters). Editing a file's
  content creates a new asset version (old versions remain; phase 2 adds
  lifecycle management).
- **Perspective:** non-2D types are forced to `none` per contract.

## Previews

| Types | Preview |
| --- | --- |
| texture/sprite/ui_sprite/image_2d (PNG) | real thumbnail (stdlib decoder, ≤256px, nearest neighbour); falls back to original bytes for unsupported PNG variants |
| other image types | original bytes reused (MVP limit; phase 2: Pillow/libvips thumbnails) |
| sfx/audio_fx (WAV) | generated waveform SVG from sample peaks |
| other audio | explicit audio placeholder SVG |
| model_3d/animation_3d/material/vfx | explicit placeholder SVG (no renderer in MVP) |

## Security

- Original/preview endpoints resolve stored paths through `safe_join`,
  which rejects absolute paths, `..` segments and symlink escapes out of the
  storage root (tampered DB rows included → 404).
- Stored blob/preview paths are always relative and content-addressed; odd
  source filenames never reach the disk layout.
- `POST /api/ingest` is confined to configured ingest roots, and ingestion
  itself is root-confined at the file level: every candidate (including
  symlinks) is resolved and confinement-checked **before** it is read,
  hashed or copied. Outward symlinks are rejected; discovery never descends
  into symlinked directories. Relative ingest roots are resolved before
  directory-heuristic classification, so absolute ancestors of the working
  directory can never leak type hints.

## Tests

```bash
python3 -m unittest discover -v     # stdlib suite, no dependencies
pip install '.[api,dev]' && python3 -m pytest   # additionally runs API tests
```

The suite covers: all ten asset types, sidecar/pack/perspective handling,
derived meta, content-hash dedupe, idempotent duplicate ingestion (embedding
recompute is spy-verified to be zero), filter combinations, deterministic
hybrid ranking + tie-breaks, empty-description fallback, preview content
types/placeholders/thumbnails/waveforms, original bytes, 404 behavior, and
path-traversal safety — plus round-2 regressions: exact totals and pagination
beyond any branch window, vector-only matches (no lexical gating),
cross-thread store/API access, outward-symlink rejection, relative-root
classification and the single-file known-extension policy. API endpoint
tests (`tests/test_api.py`) auto-skip when fastapi/httpx are absent.

## Scale limitations (MVP)

- **Production requirement (explicit):** the 100k+ library is served by
  Postgres/pgvector. The vector branch is an exact sequential cosine scan
  (O(N·d) per query) — correct and index-free at MVP scale; phase 2 adds an
  ANN index (HNSW) with exact rerank to cut the scan cost at 100k+ while
  preserving exact top-k semantics.
- The local SQLite desktop can cache a single exact search snapshot with NumPy.
  It holds at most 512 MiB of vector data alongside IDs and searchable text.
  Larger matrices, filtered queries and environments without NumPy take the
  streaming path. The [synthetic pilot](docs/library-pilot.md) measures the
  unfiltered hash backend. Filtered or model-backed search can take longer.
- Store connections are serialized (RLock) per store instance; a single
  process is assumed (multi-worker deployments should use one store per
  process behind Postgres).
- Ingestion is synchronous and single-process; the API ingest endpoint
  blocks the request (fine for batch loads, not for huge trees).
- Previews are generated at ingestion time; changing generation logic
  requires re-ingest or a phase-2 backfill command.

## Phase 2 opportunities

- Embedding backend, model, and dimension changes use separate SQLite catalog
  identities. Add or rescan the library in the new catalog. Run
  `python3 -m app.cli reindex` only when vectors in an existing catalog must
  be recomputed in place. Gemma uses `SearchQuery` for queries and `Document`
  for assets. The existing 256-dimensional pgvector column is preserved
  through MRL truncation. Install the embedded runtime with
  `pip install '.[embeddings]'`.
- ANN vector index (HNSW, pgvector >= 0.5.0) with exact rerank of an
  over-fetched candidate window, replacing the exact scan at 100k+ scale
  (steps documented in the migration header; recall must be measured
  against the exact baseline first).
- CLIP visual embeddings for image assets.
- Real thumbnails (Pillow/libvips), codec-aware audio previews, headless
  3D/VFX renders.
- Asset lifecycle: version trees for edited files, deletion, path-scoped
  identities, incremental re-ingest watcher.
- Background ingest jobs, streaming/async endpoints, auth, pagination
  cursors, faceted counts.

## Integration notes (frontend)

- Asset JSON is exactly the contract field set; `preview_url`/`original_url`
  are relative (`/api/assets/{id}/...`) — the frontend must not assume the
  backend file layout.
- CORS is open by default (`ASSETINDEXER_CORS_ORIGINS`) for local dev.
