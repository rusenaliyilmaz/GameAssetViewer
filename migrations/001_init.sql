-- AssetIndexer production schema (Postgres + pgvector).
-- Apply with:  psql "$ASSETINDEXER_DATABASE_URL" -f migrations/001_init.sql
-- or:          python -m app.cli init-db   (with ASSETINDEXER_BACKEND=postgres)
--
-- Requires the pgvector extension (CREATE EXTENSION vector).
--
-- Vector retrieval on this path is an EXACT cosine scan (app/store/pg_store.py
-- orders by ``embedding <=> q`` over the filtered set with no ANN index), so
-- results are guaranteed to be the exact top-k the contract requires. No
-- HNSW/IVFFlat index is created here on purpose: those indexes are
-- approximate nearest-neighbor structures and can silently drop true top-k
-- matches, which would violate the exact-cosine contract.
--
-- Phase-2 optimization (only after measuring recall against this exact
-- baseline at production scale):
--   CREATE INDEX assets_embedding_hnsw_idx ON assets
--       USING hnsw (embedding vector_cosine_ops);   -- needs pgvector >= 0.5.0
-- and either accept documented approximate results or over-fetch a candidate
-- window (hnsw.ef_search / IVFFlat probes) and rerank it exactly before RRF
-- fusion. See README "Scale limitations" / "Phase 2 opportunities".

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS assets (
    id                   TEXT PRIMARY KEY,          -- content hash (sha256 hex)
    name                 TEXT NOT NULL,
    type                 TEXT NOT NULL CHECK (type IN (
                             'model_3d', 'animation_3d', 'material', 'texture', 'sprite',
                             'ui_sprite', 'image_2d', 'vfx', 'sfx', 'audio_fx')),
    description          TEXT NOT NULL DEFAULT '',
    style                TEXT NOT NULL DEFAULT '',
    creator              TEXT NOT NULL DEFAULT '',
    engine               TEXT NOT NULL DEFAULT '',
    perspective          TEXT NOT NULL DEFAULT 'none' CHECK (perspective IN (
                             'none', 'top_down', 'side', 'isometric', 'front')),
    size_bytes           BIGINT NOT NULL DEFAULT 0,
    pack                 JSONB,                     -- {"id": ..., "name": ...} or NULL
    tags                 JSONB NOT NULL DEFAULT '[]'::jsonb,
    meta                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    content_hash         TEXT NOT NULL UNIQUE,
    blob_path            TEXT NOT NULL,             -- relative to storage root
    source_path          TEXT NOT NULL DEFAULT '',  -- ingest-relative source path (collision resolution)
    blob_content_type    TEXT NOT NULL DEFAULT 'application/octet-stream',
    preview_path         TEXT,                      -- relative to storage root
    preview_content_type TEXT,
    canonical_text       TEXT NOT NULL,             -- never NULL; name+type fallback for empty descriptions
    embedding            vector(256) NOT NULL,      -- L2-normalized; keep in sync with ASSETINDEXER_EMBEDDING_DIM
    meta_fingerprint     TEXT NOT NULL DEFAULT '',
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Classic filter indexes (applied before both retrieval branches).
CREATE INDEX IF NOT EXISTS assets_type_idx ON assets (type);
CREATE INDEX IF NOT EXISTS assets_style_idx ON assets (style);
CREATE INDEX IF NOT EXISTS assets_creator_idx ON assets (creator);
CREATE INDEX IF NOT EXISTS assets_engine_idx ON assets (engine);
CREATE INDEX IF NOT EXISTS assets_perspective_idx ON assets (perspective);
CREATE INDEX IF NOT EXISTS assets_size_idx ON assets (size_bytes);
CREATE INDEX IF NOT EXISTS assets_pack_name_idx ON assets ((LOWER(pack->>'name')));
CREATE INDEX IF NOT EXISTS assets_pack_id_idx ON assets ((LOWER(pack->>'id')));

-- Retrieval branch 1: full-text search over the canonical text. The
-- 'simple' configuration keeps tokenization aligned with the shared
-- [a-z0-9]+ tokenizer used by the SQLite fallback (no stemming/stopwords),
-- and pg_store queries it with an OR-of-tokens to_tsquery('simple', ...).
CREATE INDEX IF NOT EXISTS assets_fts_idx ON assets
    USING GIN (to_tsvector('simple', canonical_text));

-- Retrieval branch 2: exact cosine scan — deliberately no ANN index here
-- (see the phase-2 note in the header comment).
