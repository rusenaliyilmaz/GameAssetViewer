"""Store factory: SQLite fallback (local/tests) vs Postgres+pgvector (prod)."""
from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:  # pragma: no cover
    from ..config import Settings
    from .base import AssetStore


def get_store(settings: "Settings | None" = None) -> "AssetStore":
    from ..config import get_settings

    cfg = settings or get_settings()
    if cfg.resolved_backend == "postgres":
        from .pg_store import PgAssetStore

        return PgAssetStore(cfg)
    from .sqlite_store import SqliteAssetStore

    return SqliteAssetStore(cfg)


__all__ = ["get_store"]
