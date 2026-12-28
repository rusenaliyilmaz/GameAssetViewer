"""Environment-driven configuration (stdlib only).

All settings are read from ``ASSETINDEXER_*`` environment variables so the
same code runs locally (SQLite fallback) and in production (Postgres +
pgvector) without code changes.
"""
from __future__ import annotations

import hashlib
import math
import os
from dataclasses import dataclass, field
from pathlib import Path

from .embeddings import (
    DEFAULT_MODEL as DEFAULT_EMBEDDING_MODEL,
    DEFAULT_OMLX_BASE_URL,
    DEFAULT_OMLX_MODEL,
    DEFAULT_OMLX_TIMEOUT_SECONDS,
)

DEFAULT_EMBEDDING_DIM = 256
DEFAULT_EMBEDDING_BATCH_SIZE = 32
DEFAULT_RRF_K = 60
DEFAULT_SEARCH_BRANCH_LIMIT = 100
DEFAULT_MAX_LIMIT = 200
DEFAULT_PAGE_SIZE = 50

REPO_ROOT = Path(__file__).resolve().parents[1]


def _env_str(name: str, default: str) -> str:
    value = os.environ.get(name)
    return default if value is None or value == "" else value


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if math.isfinite(value) and value > 0 else default


def _env_paths(name: str, default: tuple[Path, ...]) -> tuple[Path, ...]:
    raw = os.environ.get(name)
    if not raw:
        return default
    return tuple(Path(part.strip()).resolve() for part in raw.split(os.pathsep) if part.strip())


@dataclass(frozen=True)
class Settings:
    backend: str = "auto"  # auto | sqlite | postgres
    database_url: str = ""
    storage_root: Path = REPO_ROOT / "var" / "storage"
    sqlite_path: Path | None = None  # defaults to storage_root / "assets.db"
    embedding_dim: int = DEFAULT_EMBEDDING_DIM
    embedding_backend: str = "gemma"
    embedding_model: str = ""
    embedding_batch_size: int = DEFAULT_EMBEDDING_BATCH_SIZE
    embedding_base_url: str = DEFAULT_OMLX_BASE_URL
    embedding_api_key: str = field(default="", repr=False)
    embedding_timeout_seconds: float = DEFAULT_OMLX_TIMEOUT_SECONDS
    rrf_k: int = DEFAULT_RRF_K
    # Reserved for the phase-2 ANN candidate window (see migration header).
    # The MVP query path no longer caps branch candidates: totals are exact
    # and all pages are reachable, so this value does not limit results.
    search_branch_limit: int = DEFAULT_SEARCH_BRANCH_LIMIT
    max_limit: int = DEFAULT_MAX_LIMIT
    page_size: int = DEFAULT_PAGE_SIZE
    ingest_roots: tuple[Path, ...] = ()  # API ingest confinement; empty = storage_root
    cors_origins: tuple[str, ...] = ("*",)
    library_token: str = field(default="", repr=False)

    def __post_init__(self) -> None:
        backend = self.embedding_backend.strip().lower()
        if backend not in {"gemma", "sentence-transformers", "omlx", "hash", "hashed"}:
            raise ValueError(
                "ASSETINDEXER_EMBEDDING_BACKEND must be gemma, omlx, or hash "
                f"(got {self.embedding_backend!r})."
            )
        object.__setattr__(self, "embedding_backend", backend)
        if not self.embedding_model:
            default_model = DEFAULT_OMLX_MODEL if backend == "omlx" else DEFAULT_EMBEDDING_MODEL
            object.__setattr__(self, "embedding_model", default_model)

    @property
    def resolved_backend(self) -> str:
        if self.backend == "postgres":
            return "postgres"
        if self.backend == "auto":
            return "postgres" if self.database_url else "sqlite"
        return "sqlite"

    def sqlite_file(self) -> Path:
        base = self.sqlite_path if self.sqlite_path is not None else self.storage_root / "assets.db"
        backend = self.embedding_backend
        if backend in {"gemma", "sentence-transformers"}:
            canonical = "gemma"
            if self.embedding_model == DEFAULT_EMBEDDING_MODEL and self.embedding_dim == DEFAULT_EMBEDDING_DIM:
                return base
        elif backend in {"hash", "hashed"}:
            canonical = "hash"
        elif backend == "omlx":
            canonical = "omlx"
        identity = f"{canonical}\x00{self.embedding_model}\x00{self.embedding_dim}".encode("utf-8")
        digest = hashlib.sha256(identity).hexdigest()[:12]
        suffix = base.suffix or ".db"
        return base.with_name(f"{base.stem}-{canonical}-{digest}{suffix}")

    def allowed_ingest_roots(self) -> tuple[Path, ...]:
        return self.ingest_roots if self.ingest_roots else (self.storage_root,)


def get_settings() -> Settings:
    storage_root = Path(_env_str("ASSETINDEXER_STORAGE_ROOT", str(REPO_ROOT / "var" / "storage"))).resolve()
    cors_raw = _env_str("ASSETINDEXER_CORS_ORIGINS", "*")
    cors = tuple(part.strip() for part in cors_raw.split(",") if part.strip()) or ("*",)
    embedding_backend = _env_str("ASSETINDEXER_EMBEDDING_BACKEND", "gemma").strip().lower()
    return Settings(
        backend=_env_str("ASSETINDEXER_BACKEND", "auto").lower(),
        database_url=_env_str("ASSETINDEXER_DATABASE_URL", ""),
        storage_root=storage_root,
        embedding_dim=_env_int("ASSETINDEXER_EMBEDDING_DIM", DEFAULT_EMBEDDING_DIM),
        embedding_backend=embedding_backend,
        embedding_model=_env_str("ASSETINDEXER_EMBEDDING_MODEL", ""),
        embedding_batch_size=max(1, _env_int("ASSETINDEXER_EMBEDDING_BATCH_SIZE", DEFAULT_EMBEDDING_BATCH_SIZE)),
        embedding_base_url=_env_str("ASSETINDEXER_EMBEDDING_BASE_URL", DEFAULT_OMLX_BASE_URL),
        embedding_api_key=_env_str("ASSETINDEXER_EMBEDDING_API_KEY", ""),
        embedding_timeout_seconds=_env_float("ASSETINDEXER_EMBEDDING_TIMEOUT", DEFAULT_OMLX_TIMEOUT_SECONDS),
        rrf_k=_env_int("ASSETINDEXER_RRF_K", DEFAULT_RRF_K),
        search_branch_limit=_env_int("ASSETINDEXER_SEARCH_BRANCH_LIMIT", DEFAULT_SEARCH_BRANCH_LIMIT),
        max_limit=_env_int("ASSETINDEXER_MAX_LIMIT", DEFAULT_MAX_LIMIT),
        page_size=_env_int("ASSETINDEXER_PAGE_SIZE", DEFAULT_PAGE_SIZE),
        ingest_roots=_env_paths("ASSETINDEXER_INGEST_ROOTS", ()),
        cors_origins=cors,
        library_token=_env_str("ASSETINDEXER_LIBRARY_TOKEN", ""),
    )
