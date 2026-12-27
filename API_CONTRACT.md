# AssetIndexer MVP contract

Build a useful local-first MVP for a library of 100k+ game assets. The repository starts empty. Keep the implementation dependency-light where possible, but follow this API contract so independent backend and frontend work can be integrated.

## Asset types

Use exactly these type values: `model_3d`, `animation_3d`, `material`, `texture`, `sprite`, `ui_sprite`, `image_2d`, `vfx`, `sfx`, `audio_fx`.

## Metadata

Every asset has: `id`, `name`, `type`, `description`, `style`, `creator`, `engine`, `perspective`, `size_bytes`, `pack`, `tags`, `meta`, `content_hash`, `preview_url`, and `original_url`. The API may also include `preview_content_type` and `meta.preview_kind` so clients can distinguish audio, video, image, and placeholder responses. Perspective values are `none`, `top_down`, `side`, `isometric`, and `front`; use `none` for non-2D assets. Pack may be a name or object with `id` and `name`. Store additional type-specific metadata in `meta` (for example resolution, duration, fps, channels, or loop flag).

## API

All endpoints are under `/api`.

- `GET /api/health` returns `{ "status": "ok" }`.
- `GET /api/facets` returns available `types`, `styles`, `creators`, `engines`, `perspectives`, and `packs` for filter controls.
- `GET /api/assets` accepts `q`, `type`, `style`, `creator`, `engine`, `perspective`, `pack`, `min_size`, `max_size`, `limit`, and `offset`; returns `{ "items": [Asset], "total": number }`.
- `GET /api/assets/{id}` returns one Asset or 404.
- `GET /api/assets/{id}/preview` returns a preview response with a useful content type, or a committed placeholder for types that need one. Unknown IDs and missing files return 404.
- `GET /api/assets/{id}/original` streams the original bytes with the correct content type; unknown IDs and missing files return 404.
- Model originals use explicit content types: GLB `model/gltf-binary`, glTF `model/gltf+json`, FBX `application/x-fbx`, and OBJ/MTL `text/plain`.
- Provide an ingestion path through a CLI and, if practical, an API endpoint. Ingestion must be idempotent by content hash and must not recompute embeddings for unchanged assets.

Asset JSON must include `preview_url` and `original_url` pointing to the endpoints above. The frontend must not assume a particular backend file layout.

## Search

Implement classic filters before both retrieval branches. Use one canonical-text embedding space for the MVP: `google/embeddinggemma-2` through SentenceTransformers, with `SearchQuery`/`Document` prompts and 256-dimensional Matryoshka truncation by default. The explicit `hash` backend is only for lightweight tests and offline fixtures. Visual CLIP embeddings are phase 2. Fuse full-text and exact-cosine vector results with reciprocal rank fusion and deterministic `(score DESC, asset_id ASC)` tie-breaking. Empty descriptions must fall back to name and type, never NULL. A Postgres/pgvector implementation is preferred for the production path; a local SQLite fallback is acceptable for tests if the production SQL and migration are documented. Changing embedding providers requires running `python3 -m app.cli reindex` to recompute stored vectors.

## Ingestion and previews

Discover common model, animation, material, texture, sprite, UI sprite, image, VFX, SFX, and audio files. Support sidecar JSON metadata when present and derive basic file size/hash. Generate real previews for image-based assets where possible, audio playback/waveform or a clear audio placeholder for audio, and explicit placeholders for 3D/material/VFX when no renderer is available. The original-file endpoint must be safe against path traversal and must not expose arbitrary filesystem paths.

## Frontend

Build a responsive React/Vite app (or a equally small dependency-light equivalent) with a search box, classic filters, result cards, a detail preview window, metadata display, and an Open original button. Support image, audio, video, and placeholder previews as appropriate. Use the API contract above and handle loading, empty, and error states.

## Acceptance checks

Add focused tests for all ten asset types, classic filter combinations, deterministic hybrid ranking, empty descriptions, idempotent duplicate ingestion, preview content types/placeholders, original bytes and 404 behavior, and path safety. Document setup, configuration, test commands, scale limitations, and phase-2 opportunities.
