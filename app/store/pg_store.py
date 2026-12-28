"""Postgres + pgvector production store.

Requires ``psycopg2-binary`` and a database with the ``vector`` extension
(see migrations/001_init.sql). This module is only imported when the
resolved backend is "postgres" (app/store/__init__.py), so the core package
stays importable without psycopg2 installed.

Retrieval mirrors the SQLite fallback semantics: classic filters in SQL,
then a word-level OR-of-tokens tsvector full-text branch (``simple``
configuration, same tokenizer as the SQLite branch via
:func:`app.search.fts_or_tsquery`) and an exact-cosine vector branch
(``<=>``, sequential scan — no ANN index on this path, so results are the
guaranteed exact top-k; see the migration's phase-2 note). Both branches run
over the full filtered set with no window, fused by reciprocal rank fusion
in Python with deterministic (score DESC, asset_id ASC) ordering, so ``total``
is exact and every page is reachable.

Thread safety: like the SQLite store, one psycopg2 connection is owned under
an ``RLock`` (synchronized ownership), making the store safe for FastAPI
worker threads.
"""
from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..models import Asset
from ..search import SearchFilters, fts_or_tsquery, order_ids, rrf_fuse

try:
    import psycopg2
    import psycopg2.extras
except ImportError as exc:  # pragma: no cover - environment guard
    raise ImportError(
        "PgAssetStore requires psycopg2. Install production extras: "
        "pip install '.[api,postgres]' (or psycopg2-binary)."
    ) from exc

MIGRATION_PATH = Path(__file__).resolve().parents[2] / "migrations" / "001_init.sql"

_ROW_COLUMNS = (
    "id", "name", "type", "description", "style", "creator", "engine",
    "perspective", "size_bytes", "pack", "tags", "meta", "content_hash",
    "blob_path", "source_path", "blob_content_type", "preview_path",
    "preview_content_type", "canonical_text", "meta_fingerprint",
)

_MUTABLE_COLUMNS = (
    "name", "type", "description", "style", "creator", "engine", "perspective",
    "size_bytes", "pack", "tags", "meta", "content_hash", "blob_path",
    "source_path", "blob_content_type", "preview_path", "preview_content_type",
    "canonical_text", "embedding", "meta_fingerprint",
)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _split_statements(sql: str) -> list[str]:
    """Naive SQL statement splitter sufficient for migrations/001_init.sql
    (no semicolons inside string literals or function bodies there)."""
    statements: list[str] = []
    buffer: list[str] = []
    for line in sql.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("--"):
            continue
        buffer.append(line)
        if stripped.endswith(";"):
            statements.append("\n".join(buffer).strip())
            buffer = []
    if buffer:
        statements.append("\n".join(buffer).strip())
    return [stmt for stmt in statements if stmt.strip(" ;\n")]


class PgAssetStore:
    def __init__(self, settings: Any) -> None:
        self.settings = settings
        if not settings.database_url:
            raise ValueError("ASSETINDEXER_DATABASE_URL is required for the postgres backend")
        # Synchronized ownership: psycopg2 connections are not thread-safe;
        # FastAPI sync endpoints run on worker threads, so all connection
        # access is serialized on this re-entrant lock.
        self._lock = threading.RLock()
        self._conn = psycopg2.connect(settings.database_url)
        self._conn.autocommit = False

    # -- lifecycle -------------------------------------------------------
    def init_schema(self) -> None:
        sql = MIGRATION_PATH.read_text(encoding="utf-8")
        with self._lock, self._conn.cursor() as cur:
            for statement in _split_statements(sql):
                cur.execute(statement)
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # -- writes ------------------------------------------------------------
    def upsert(self, record: dict) -> str:
        now = _utcnow()
        embedding = record.get("embedding")
        if not isinstance(embedding, str):
            embedding = json.dumps([float(x) for x in (embedding or [])])
        values: dict[str, Any] = {
            "id": record["id"],
            "name": record.get("name", ""),
            "type": record.get("type", ""),
            "description": record.get("description", ""),
            "style": record.get("style", ""),
            "creator": record.get("creator", ""),
            "engine": record.get("engine", ""),
            "perspective": record.get("perspective", "none"),
            "size_bytes": int(record.get("size_bytes", 0) or 0),
            "pack": psycopg2.extras.Json(record["pack"]) if record.get("pack") else None,
            "tags": psycopg2.extras.Json(record.get("tags") or []),
            "meta": psycopg2.extras.Json(record.get("meta") or {}),
            "content_hash": record.get("content_hash", record["id"]),
            "blob_path": record.get("blob_path", ""),
            "source_path": record.get("source_path", ""),
            "blob_content_type": record.get("blob_content_type", "application/octet-stream"),
            "preview_path": record.get("preview_path"),
            "preview_content_type": record.get("preview_content_type"),
            "canonical_text": record.get("canonical_text", ""),
            "embedding": embedding,  # passed as text; cast to ::vector in SQL
            "meta_fingerprint": record.get("meta_fingerprint", ""),
            "created_at": record.get("created_at") or now,
            "updated_at": now,
        }
        columns = list(_MUTABLE_COLUMNS) + ["created_at", "updated_at"]
        select_exprs = ["%s::vector" if col == "embedding" else "%s" for col in columns]
        placeholders = ", ".join(select_exprs)
        updates = ", ".join(f"{col} = EXCLUDED.{col}" for col in _MUTABLE_COLUMNS)
        sql = (
            f"INSERT INTO assets ({', '.join(columns)}) VALUES ({placeholders}) "
            f"ON CONFLICT (id) DO UPDATE SET {updates}, updated_at = EXCLUDED.updated_at"
        )
        params = [values[col] for col in columns]
        with self._lock:
            existed = self.get(record["id"]) is not None
            with self._conn.cursor() as cur:
                cur.execute(sql, params)
                self._conn.commit()
        return "updated" if existed else "inserted"

    # -- reads ---------------------------------------------------------------
    def _row_to_asset(self, row: tuple) -> Asset:
        data = dict(zip(_ROW_COLUMNS, row))
        return Asset.from_row(data)

    def get(self, asset_id: str) -> Asset | None:
        select = ", ".join(_ROW_COLUMNS)
        with self._lock, self._conn.cursor() as cur:
            cur.execute(f"SELECT {select} FROM assets WHERE id = %s", (asset_id,))
            row = cur.fetchone()
        return self._row_to_asset(row) if row else None

    def get_by_content_hash(self, content_hash: str) -> Asset | None:
        select = ", ".join(_ROW_COLUMNS)
        with self._lock, self._conn.cursor() as cur:
            cur.execute(f"SELECT {select} FROM assets WHERE content_hash = %s", (content_hash,))
            row = cur.fetchone()
        return self._row_to_asset(row) if row else None

    def _filter_clauses(self, filters: SearchFilters) -> tuple[list[str], list[Any]]:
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
                clauses.append(f"{column} = %s")
                params.append(value)
        if filters.pack:
            clauses.append("(LOWER(pack->>'name') = LOWER(%s) OR LOWER(pack->>'id') = LOWER(%s))")
            params.extend([filters.pack, filters.pack])
        if filters.min_size is not None:
            clauses.append("size_bytes >= %s")
            params.append(filters.min_size)
        if filters.max_size is not None:
            clauses.append("size_bytes <= %s")
            params.append(filters.max_size)
        return clauses, params

    @staticmethod
    def _where_of(clauses: list[str]) -> str:
        return (" WHERE " + " AND ".join(clauses)) if clauses else ""

    def _query_vector(self, query: str) -> str:
        from .. import embeddings

        return json.dumps(embeddings.embed_query(query, self.settings))

    def query(self, filters: SearchFilters) -> tuple[list[Asset], int]:
        clauses, params = self._filter_clauses(filters)
        where = self._where_of(clauses)
        select = ", ".join(_ROW_COLUMNS)
        with self._lock, self._conn.cursor() as cur:
            if not filters.q:
                cur.execute(f"SELECT COUNT(*) FROM assets{where}", params)
                total = cur.fetchone()[0]
                cur.execute(
                    f"SELECT {select} FROM assets{where} ORDER BY LOWER(name), id LIMIT %s OFFSET %s",
                    params + [filters.limit, filters.offset],
                )
                return [self._row_to_asset(row) for row in cur.fetchall()], total

            # Branch 1 (full text): word-level OR-of-tokens over the
            # classic-filtered set. `fts_or_tsquery` uses the same tokenizer
            # as the SQLite branch, and the 'simple' text-search configuration
            # avoids stemming so both backends agree on tokens; ordering is
            # ts_rank DESC, id ASC (the SQLite branch ranks by match count —
            # identical for single-token queries, see README). No window:
            # `total` must be the exact fused count.
            tsquery = fts_or_tsquery(filters.q)
            fts_ids: list[str] = []
            if tsquery is not None:
                cur.execute(
                    f"""
                    WITH filtered AS (SELECT id, canonical_text FROM assets{where}),
                         q AS (SELECT to_tsquery('simple', %s) AS query)
                    SELECT id FROM filtered, q
                    WHERE to_tsvector('simple', canonical_text) @@ q.query
                    ORDER BY ts_rank(to_tsvector('simple', canonical_text), q.query) DESC, id ASC
                    """,
                    params + [tsquery],
                )
                fts_ids = [row[0] for row in cur.fetchall()]

            # Branch 2 (vector): exact cosine over the FULL classic-filtered
            # set — no lexical gating (a genuine independent semantic branch)
            # and no result window or ANN index, so the ordering is the
            # guaranteed exact top-k (sequential scan; the phase-2 HNSW
            # optimization lives in the migration's comment). Only the
            # non-positive-cosine floor (distance < 1.0) applies, matching
            # vector_rank in the fallback.
            cur.execute(
                f"""
                SELECT id FROM (
                    SELECT id, embedding <=> %s::vector AS distance
                    FROM assets{where}
                ) ranked
                WHERE distance < 1.0
                ORDER BY distance ASC, id ASC
                """,
                [self._query_vector(filters.q)] + params,
            )
            vec_ids = [row[0] for row in cur.fetchall()]

        scores = rrf_fuse([fts_ids, vec_ids], self.settings.rrf_k)
        ordered = order_ids(scores)
        total = len(ordered)
        page_ids = ordered[filters.offset: filters.offset + filters.limit]
        if not page_ids:
            return [], total
        with self._lock, self._conn.cursor() as cur:
            cur.execute(f"SELECT {select} FROM assets WHERE id = ANY(%s)", (page_ids,))
            rows = {row[0]: self._row_to_asset(row) for row in cur.fetchall()}
        return [rows[asset_id] for asset_id in page_ids if asset_id in rows], total

    def reindex(self, embed) -> int:
        with self._lock, self._conn.cursor() as cur:
            cur.execute("SELECT id, canonical_text FROM assets")
            rows = cur.fetchall()
            try:
                for asset_id, canonical_text in rows:
                    vector = embed(canonical_text)
                    cur.execute(
                        "UPDATE assets SET embedding=%s::vector, updated_at=now() WHERE id=%s",
                        (json.dumps(vector), asset_id),
                    )
                self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise
        return len(rows)

    def update_preview_content_type(self, asset_id: str, content_type: str, *, commit: bool = True) -> None:
        with self._lock, self._conn.cursor() as cur:
            try:
                cur.execute(
                    "UPDATE assets SET preview_content_type=%s, updated_at=now() WHERE id=%s",
                    (content_type, asset_id),
                )
                if commit:
                    self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise

    # -- facets -------------------------------------------------------------
    def facets(self) -> dict:
        def distinct(column: str) -> list[str]:
            with self._lock, self._conn.cursor() as cur:
                cur.execute(
                    f"SELECT DISTINCT {column} AS value FROM assets "
                    f"WHERE {column} IS NOT NULL AND {column} <> '' ORDER BY value"
                )
                return [row[0] for row in cur.fetchall()]

        with self._lock, self._conn.cursor() as cur:
            cur.execute(
                "SELECT DISTINCT pack->>'id' AS id, pack->>'name' AS name FROM assets WHERE pack IS NOT NULL"
            )
            packs = [
                {"id": pid, "name": pname or pid}
                for pid, pname in cur.fetchall()
                if pid
            ]
        packs.sort(key=lambda p: p["name"].lower())
        return {
            "types": distinct("type"),
            "styles": distinct("style"),
            "creators": distinct("creator"),
            "engines": distinct("engine"),
            "perspectives": distinct("perspective"),
            "packs": packs,
        }
