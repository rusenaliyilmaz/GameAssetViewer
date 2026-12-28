"""SQLite fallback store (local development and tests).

Explicitly separated from the production path: classic filters run as SQL,
the FTS branch is a deterministic word-token match and the vector branch is
exact cosine computed in Python over the filtered candidate set (see README
"Scale limitations" — production uses Postgres/pgvector).

Thread safety: FastAPI runs sync endpoints on worker threads, so the single
SQLite connection is owned under an ``RLock`` with ``check_same_thread=False``
(synchronized ownership). Every public method serializes on that lock, which
makes the store safe for concurrent API use from any thread.
"""
from __future__ import annotations

import json
import struct

import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    import numpy as np
except ImportError:
    np = None

from .. import embeddings
from ..models import Asset
from ..search import SearchFilters, fts_rank_tokens, order_ids, rrf_fuse
from .base import AssetStore

SCHEMA = """
CREATE TABLE IF NOT EXISTS library_folders (
    id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, identity TEXT NOT NULL,
    last_scan TEXT, errors INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS library_files (
    folder_id TEXT NOT NULL, relative_path TEXT NOT NULL, asset_id TEXT NOT NULL,
    signature TEXT NOT NULL,
    PRIMARY KEY (folder_id, relative_path)
);
CREATE INDEX IF NOT EXISTS library_locations ON library_files(asset_id);
CREATE TABLE IF NOT EXISTS assets (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    type                TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    style               TEXT NOT NULL DEFAULT '',
    creator             TEXT NOT NULL DEFAULT '',
    engine              TEXT NOT NULL DEFAULT '',
    perspective         TEXT NOT NULL DEFAULT 'none',
    size_bytes          INTEGER NOT NULL DEFAULT 0,
    pack                TEXT,
    tags                TEXT NOT NULL DEFAULT '[]',
    meta                TEXT NOT NULL DEFAULT '{}',
    content_hash        TEXT NOT NULL UNIQUE,
    blob_path           TEXT NOT NULL,
    source_path         TEXT NOT NULL DEFAULT '',
    blob_content_type   TEXT NOT NULL DEFAULT 'application/octet-stream',
    preview_path        TEXT,
    preview_content_type TEXT,
    canonical_text      TEXT NOT NULL,
    embedding           TEXT NOT NULL,
    meta_fingerprint    TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS catalog_version (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL
);
INSERT OR IGNORE INTO catalog_version VALUES (1,0);
CREATE TRIGGER IF NOT EXISTS assets_inserted AFTER INSERT ON assets BEGIN
    UPDATE catalog_version SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS assets_updated AFTER UPDATE OF canonical_text,embedding,id ON assets BEGIN
    UPDATE catalog_version SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS assets_deleted AFTER DELETE ON assets BEGIN
    UPDATE catalog_version SET revision=revision+1;
END;
CREATE INDEX IF NOT EXISTS linked_assets ON assets(id) WHERE blob_path='';
CREATE INDEX IF NOT EXISTS assets_by_name ON assets(LOWER(name),id);
CREATE INDEX IF NOT EXISTS idx_assets_type ON assets (type);
CREATE INDEX IF NOT EXISTS idx_assets_style ON assets (style);
CREATE INDEX IF NOT EXISTS idx_assets_creator ON assets (creator);
CREATE INDEX IF NOT EXISTS idx_assets_engine ON assets (engine);
CREATE INDEX IF NOT EXISTS idx_assets_perspective ON assets (perspective);
CREATE INDEX IF NOT EXISTS idx_assets_size ON assets (size_bytes);
"""

_COLUMNS = (
    "id", "name", "type", "description", "style", "creator", "engine",
    "perspective", "size_bytes", "pack", "tags", "meta", "content_hash",
    "blob_path", "source_path", "blob_content_type", "preview_path", "preview_content_type",
    "canonical_text", "embedding", "meta_fingerprint", "created_at", "updated_at",
)


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def encode_vector(vector):
    # Explicit little-endian doubles preserve legacy JSON precision.
    return struct.pack(f"<{len(vector)}d", *vector)


def decode_vector(raw):
    if isinstance(raw, bytes):
        return struct.unpack(f"<{len(raw)//8}d", raw)
    return embeddings.from_blob(raw)


class SqliteAssetStore(AssetStore):
    def __init__(self, settings: Any) -> None:
        self.settings = settings
        db_path = Path(settings.sqlite_file())
        db_path.parent.mkdir(parents=True, exist_ok=True)
        # Synchronized ownership: one connection shared under a re-entrant
        # lock, with the thread-affinity check disabled. All access goes
        # through the lock, so worker threads (FastAPI sync endpoints,
        # ingest jobs) can use one store instance safely.
        self._lock = threading.RLock()
        self._snapshot = None
        self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")

    # -- lifecycle -----------------------------------------------------
    def init_schema(self) -> None:
        with self._lock:
            self._conn.executescript(SCHEMA)
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # -- writes ----------------------------------------------------------
    def upsert(self, record: dict, *, commit: bool = True) -> str:
        now = _utcnow()
        row = {key: record.get(key) for key in _COLUMNS}
        row["created_at"] = record.get("created_at") or now
        row["updated_at"] = now
        row["pack"] = json.dumps(record["pack"], ensure_ascii=False) if record.get("pack") else None
        row["tags"] = json.dumps(record.get("tags") or [], ensure_ascii=False)
        row["meta"] = json.dumps(record.get("meta") or {}, ensure_ascii=False)
        row["embedding"] = (
            record["embedding"] if isinstance(record.get("embedding"), str)
            else encode_vector(record.get("embedding") or [])
        )
        with self._lock:
            existing = self._conn.execute("SELECT created_at FROM assets WHERE id = ?", (record["id"],)).fetchone()
        placeholders = ", ".join("?" for _ in _COLUMNS + ("updated_at",))
        updates = ", ".join(f"{col} = excluded.{col}" for col in _COLUMNS if col not in ("id", "created_at"))
        sql = (
            f"INSERT INTO assets ({', '.join(_COLUMNS + ('updated_at',))}) VALUES ({placeholders}) "
            f"ON CONFLICT(id) DO UPDATE SET {updates}"
        )
        values = [row[col] for col in _COLUMNS] + [row["updated_at"]]
        with self._lock:
            self._conn.execute(sql, values)
            if commit:
                self._conn.commit()
        return "updated" if existing else "inserted"

    # -- reads -----------------------------------------------------------
    def get(self, asset_id: str) -> Asset | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        return Asset.from_row(row) if row else None

    def get_by_content_hash(self, content_hash: str) -> Asset | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM assets WHERE content_hash = ?", (content_hash,)).fetchone()
        return Asset.from_row(row) if row else None

    def _filter_sql(self, filters: SearchFilters) -> tuple[str, list[Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        simple = (
            ("type", filters.type),
            ("style", filters.style),
            ("creator", filters.creator),
            ("engine", filters.engine),
            ("perspective", filters.perspective),
        )
        for column, value in simple:
            if value:
                clauses.append(f"{column} = ?")
                params.append(value)
        if filters.pack:
            clauses.append("(LOWER(json_extract(pack, '$.name')) = LOWER(?) OR LOWER(json_extract(pack, '$.id')) = LOWER(?))")
            params.extend([filters.pack, filters.pack])
        if filters.min_size is not None:
            clauses.append("size_bytes >= ?")
            params.append(filters.min_size)
        if filters.max_size is not None:
            clauses.append("size_bytes <= ?")
            params.append(filters.max_size)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        return where, params

    def _rank_catalog(self, q, vector):
        """Cache one catalog snapshot, preserving exact full-set fusion and ID tie breaks."""
        with self._lock:
            version = (len(vector), self._conn.execute("SELECT revision FROM catalog_version").fetchone()[0])
            if self._snapshot is None or self._snapshot[0] != version:
                self._snapshot = None
                count = self._conn.execute("SELECT count(*) FROM assets").fetchone()[0]
                # Bound vector storage even for large or high-dimensional catalogs.
                if count * len(vector) * 8 > 512 * 1024**2:
                    return None
                matrix = np.zeros((count, len(vector)), dtype=np.float64)
                ids, texts = [], []
                for i, row in enumerate(self._conn.execute(
                    "SELECT id, canonical_text, embedding FROM assets ORDER BY id"
                )):
                    ids.append(row[0])
                    texts.append(" " + " ".join(embeddings.tokenize(row[1])) + " ")
                    values = decode_vector(row[2])
                    n = min(len(values), len(vector))
                    matrix[i, :n] = values[:n]
                self._snapshot = version, ids, texts, matrix
            _, ids, texts, matrix = self._snapshot
        # IDs start in ascending order. Stable sorting preserves ties in both branches.
        tokens = tuple(" " + word + " " for word in set(embeddings.tokenize(q)))
        counts = np.fromiter((sum(t in text for t in tokens) for text in texts), dtype=np.int32)
        dots = np.einsum("ij,j->i", matrix, np.asarray(vector, dtype=np.float64), optimize=False)
        scores = np.zeros(len(ids))
        for matches in (counts, dots):
            valid = np.flatnonzero(matches > 0)
            ranking = valid[np.argsort(-matches[valid], kind="stable")]
            scores[ranking] += 1 / (self.settings.rrf_k + np.arange(1, len(ranking) + 1))
        hits = np.flatnonzero(scores > 0)
        return [ids[i] for i in hits[np.argsort(-scores[hits], kind="stable")]]

    def query(self, filters: SearchFilters) -> tuple[list[Asset], int]:
        where, params = self._filter_sql(filters)
        with self._lock:
            if not filters.q:
                total = self._conn.execute(f"SELECT COUNT(*) FROM assets{where}", params).fetchone()[0]
                rows = self._conn.execute(
                    f"SELECT * FROM assets{where} ORDER BY LOWER(name), id LIMIT ? OFFSET ?",
                    params + [filters.limit, filters.offset],
                ).fetchall()
                return [Asset.from_row(row) for row in rows], total

        query_vector = embeddings.embed_query(filters.q, self.settings)
        ordered = self._rank_catalog(filters.q, query_vector) if np is not None and not where else None
        if ordered is None:
            with self._lock:
                canonical = {}
                vector_scores = []
                for row in self._conn.execute(
                    f"SELECT id, canonical_text, embedding FROM assets{where}", params
                ):
                    canonical[row["id"]] = row["canonical_text"]
                    values = decode_vector(row["embedding"])
                    similarity = sum(x * y for x, y in zip(values, query_vector))
                    if similarity > 0:
                        vector_scores.append((similarity, row["id"]))
            fts_ids = fts_rank_tokens(canonical, filters.q)
            vector_scores.sort(key=lambda pair: (-pair[0], pair[1]))
            vec_ids = [asset_id for _, asset_id in vector_scores]
            ordered = order_ids(rrf_fuse([fts_ids, vec_ids], self.settings.rrf_k))
        total = len(ordered)
        page_ids = ordered[filters.offset: filters.offset + filters.limit]
        assets: list[Asset] = []
        with self._lock:
            for asset_id in page_ids:
                row = self._conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
                if row:
                    assets.append(Asset.from_row(row))
        return assets, total

    def reindex(self, embed) -> int:
        with self._lock:
            rows = self._conn.execute("SELECT id, canonical_text FROM assets").fetchall()
            try:
                for row in rows:
                    vector = embed(row["canonical_text"])
                    self._conn.execute(
                        "UPDATE assets SET embedding=?, updated_at=? WHERE id=?",
                        (encode_vector(vector), _utcnow(), row["id"]),
                    )
                self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise
        return len(rows)

    def update_preview_content_type(self, asset_id: str, content_type: str, *, commit: bool = True) -> None:
        with self._lock:
            try:
                self._conn.execute(
                    "UPDATE assets SET preview_content_type=?, updated_at=? WHERE id=?",
                    (content_type, _utcnow(), asset_id),
                )
                if commit:
                    self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise

    # -- facets ------------------------------------------------------------
    def facets(self) -> dict:
        with self._lock:
            def distinct(column: str) -> list[str]:
                rows = self._conn.execute(
                    f"SELECT DISTINCT {column} AS value FROM assets WHERE {column} IS NOT NULL AND {column} != '' ORDER BY value"
                ).fetchall()
                return [row["value"] for row in rows]

            pack_rows = self._conn.execute(
                "SELECT DISTINCT pack FROM assets WHERE pack IS NOT NULL"
            ).fetchall()
            packs: dict[str, dict[str, str]] = {}
            for row in pack_rows:
                try:
                    pack = json.loads(row["pack"]) if isinstance(row["pack"], str) else row["pack"]
                except (TypeError, ValueError):
                    continue
                if isinstance(pack, dict) and pack.get("id"):
                    packs[pack["id"]] = {"id": pack["id"], "name": pack.get("name", pack["id"])}
            return {
                "types": distinct("type"),
                "styles": distinct("style"),
                "creators": distinct("creator"),
                "engines": distinct("engine"),
                "perspectives": distinct("perspective"),
                "packs": sorted(packs.values(), key=lambda p: p["name"].lower()),
            }
