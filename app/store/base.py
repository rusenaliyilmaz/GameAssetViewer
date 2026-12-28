"""Store interface and filesystem-safety helpers."""
from __future__ import annotations

import os
from abc import ABC, abstractmethod
from pathlib import Path

from ..models import Asset
from ..search import SearchFilters


class PathEscapeError(ValueError):
    """Raised when a stored path would leave the storage root."""


def safe_join(root: os.PathLike | str, rel: str) -> Path:
    """Resolve ``rel`` under ``root`` and guarantee containment.

    Guards the original/preview file endpoints against path traversal
    (``..`` segments, absolute paths, symlink escapes). Raises
    :class:`PathEscapeError` for anything outside the root.
    """
    if rel is None or rel == "":
        raise PathEscapeError("empty path")
    root_resolved = Path(root).resolve()
    candidate = Path(rel)
    if candidate.is_absolute() or (os.name == "nt" and candidate.drive):
        raise PathEscapeError(f"absolute path not allowed: {rel!r}")
    target = (root_resolved / candidate).resolve()
    if target != root_resolved and root_resolved not in target.parents:
        raise PathEscapeError(f"path escapes storage root: {rel!r}")
    return target


class AssetStore(ABC):
    """Persistence interface shared by the SQLite fallback and Postgres stores."""

    @abstractmethod
    def init_schema(self) -> None:
        """Create/upgrade tables and indexes (idempotent)."""

    @abstractmethod
    def upsert(self, record: dict) -> str:
        """Insert or update an asset record; returns 'inserted' or 'updated'."""

    @abstractmethod
    def get(self, asset_id: str) -> Asset | None:
        ...

    @abstractmethod
    def get_by_content_hash(self, content_hash: str) -> Asset | None:
        ...

    @abstractmethod
    def query(self, filters: SearchFilters) -> tuple[list[Asset], int]:
        """Filter-first hybrid query; returns (page of assets, total)."""

    @abstractmethod
    def facets(self) -> dict:
        ...

    def reindex(self, embed) -> int:
        """Recompute every stored embedding with ``embed(canonical_text)``."""
        raise NotImplementedError

    def update_preview_content_type(self, asset_id: str, content_type: str, *, commit: bool = True) -> None:
        """Backfill a preview MIME value without recomputing the asset embedding."""
        raise NotImplementedError

    def close(self) -> None:
        ...
