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
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .. import embeddings
from ..models import Asset
from ..search import SearchFilters, fts_rank_tokens, order_ids, rrf_fuse, vector_rank
from .base import AssetStore

SCHEMA = """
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
    def upsert(self, record: dict) -> str:
        now = _utcnow()
        row = {key: record.get(key) for key in _COLUMNS}
        row["created_at"] = record.get("created_at") or now
        row["updated_at"] = now
        row["pack"] = json.dumps(record["pack"], ensure_ascii=False) if record.get("pack") else None
        row["tags"] = json.dumps(record.get("tags") or [], ensure_ascii=False)
        row["meta"] = json.dumps(record.get("meta") or {}, ensure_ascii=False)
        row["embedding"] = (
            record["embedding"] if isinstance(record.get("embedding"), str)
            else embeddings.to_blob(record.get("embedding") or [])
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

            candidates = self._conn.execute(
                f"SELECT id, canonical_text, embedding FROM assets{where}", params
            ).fetchall()

        canonical = {row["id"]: row["canonical_text"] for row in candidates}
        # Both branches run over the FULL classic-filtered candidate set:
        # no result window, so `total` is the exact fused count and every
        # page (any offset) is reachable.
        fts_ids = fts_rank_tokens(canonical, filters.q)
        query_vector = embeddings.embed_query(filters.q, self.settings)
        # Vector branch: exact cosine over the whole filtered set — a genuine
        # independent semantic branch with NO lexical gating. Only the
        # non-positive-cosine floor applies (see vector_rank / README).
        vec_candidates = [
            (row["id"], embeddings.from_blob(row["embedding"])) for row in candidates
        ]
        vec_ids = vector_rank(vec_candidates, query_vector)
        scores = rrf_fuse([fts_ids, vec_ids], self.settings.rrf_k)
        ordered = order_ids(scores)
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
                        (embeddings.to_blob(vector), _utcnow(), row["id"]),
                    )
                self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise
        return len(rows)

    def update_preview_content_type(self, asset_id: str, content_type: str) -> None:
        with self._lock:
            try:
                self._conn.execute(
                    "UPDATE assets SET preview_content_type=?, updated_at=? WHERE id=?",
                    (content_type, _utcnow(), asset_id),
                )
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
