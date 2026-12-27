"""FastAPI application (production API layer).

Import-guarded: the core package (stores, ingestion, search) is stdlib-only,
while this module requires the API extras (``pip install '.[api]'``).
``create_app`` wires a store + settings into the contract endpoints:

  GET  /api/health
  GET  /api/facets
  GET  /api/assets                (q + classic filters, paginated)
  GET  /api/assets/{id}
  GET  /api/assets/{id}/preview
  GET  /api/assets/{id}/original
  POST /api/ingest                (confined to ASSETINDEXER_INGEST_ROOTS)
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from .config import Settings, get_settings
from .ingest import ingest_path
from .models import ASSET_TYPES, PERSPECTIVES
from .search import SearchFilters
from .store.base import PathEscapeError, safe_join

try:
    from fastapi import FastAPI, HTTPException, Query
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import FileResponse
    from pydantic import BaseModel

    FASTAPI_AVAILABLE = True
except ImportError:  # pragma: no cover - environment guard
    FASTAPI_AVAILABLE = False
    BaseModel = object  # type: ignore[assignment]


class IngestRequest(BaseModel):
    path: str
    dry_run: bool = False


def create_app(store: Any | None = None, settings: Settings | None = None) -> Any:
    if not FASTAPI_AVAILABLE:
        raise RuntimeError(
            "FastAPI is not installed. Install API extras to run the production server: "
            "pip install '.[api]' (fastapi + uvicorn). The stdlib SQLite fallback and CLI "
            "work without it."
        )
    from .store import get_store

    cfg = settings or get_settings()
    active_store = store if store is not None else get_store(cfg)
    active_store.init_schema()
    app = FastAPI(title="AssetIndexer", version="0.1.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.cors_origins),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    def _to_filters(
        q: str = "",
        type: str | None = None,
        style: str | None = None,
        creator: str | None = None,
        engine: str | None = None,
        perspective: str | None = None,
        pack: str | None = None,
        min_size: int | None = None,
        max_size: int | None = None,
        limit: int = Query(default=cfg.page_size, ge=1, le=cfg.max_limit),
        offset: int = Query(default=0, ge=0),
    ) -> SearchFilters:
        if type is not None and type not in ASSET_TYPES:
            raise HTTPException(status_code=400, detail=f"unknown type: {type!r}")
        if perspective is not None and perspective not in PERSPECTIVES:
            raise HTTPException(status_code=400, detail=f"unknown perspective: {perspective!r}")
        if min_size is not None and max_size is not None and min_size > max_size:
            raise HTTPException(status_code=400, detail="min_size must be <= max_size")
        return SearchFilters(
            q=q or "", type=type, style=style, creator=creator, engine=engine,
            perspective=perspective, pack=pack, min_size=min_size, max_size=max_size,
            limit=limit, offset=offset,
        )

    def _asset_or_404(asset_id: str) -> Any:
        asset = active_store.get(asset_id)
        if asset is None:
            raise HTTPException(status_code=404, detail="asset not found")
        return asset

    def _serve_file(asset: Any, rel_path: str | None, content_type: str | None, not_found_detail: str) -> Any:
        if not rel_path:
            raise HTTPException(status_code=404, detail=not_found_detail)
        try:
            target = safe_join(cfg.storage_root, rel_path)
        except PathEscapeError:
            # A stored path that escapes the root is treated as missing data.
            raise HTTPException(status_code=404, detail=not_found_detail)
        if not target.is_file():
            raise HTTPException(status_code=404, detail=not_found_detail)
        return FileResponse(str(target), media_type=content_type or "application/octet-stream")

    @app.get("/api/health")
    def health() -> dict:
        return {"status": "ok"}

    @app.get("/api/facets")
    def facets() -> dict:
        return active_store.facets()

    @app.get("/api/assets")
    def list_assets(
        q: str = "",
        type: str | None = None,
        style: str | None = None,
        creator: str | None = None,
        engine: str | None = None,
        perspective: str | None = None,
        pack: str | None = None,
        min_size: int | None = None,
        max_size: int | None = None,
        limit: int = Query(default=cfg.page_size, ge=1, le=cfg.max_limit),
        offset: int = Query(default=0, ge=0),
    ) -> dict:
        filters = _to_filters(q, type, style, creator, engine, perspective, pack,
                              min_size, max_size, limit, offset)
        items, total = active_store.query(filters)
        return {"items": [asset.to_json() for asset in items], "total": total}

    @app.get("/api/assets/{asset_id}")
    def get_asset(asset_id: str) -> dict:
        return _asset_or_404(asset_id).to_json()

    @app.get("/api/assets/{asset_id}/preview")
    def get_preview(asset_id: str) -> Any:
        asset = _asset_or_404(asset_id)
        return _serve_file(asset, asset.preview_path, asset.preview_content_type,
                           "preview not available")

    @app.get("/api/assets/{asset_id}/original")
    def get_original(asset_id: str) -> Any:
        asset = _asset_or_404(asset_id)
        return _serve_file(asset, asset.blob_path, asset.blob_content_type,
                           "original file missing")

    @app.post("/api/ingest")
    def ingest(request: IngestRequest) -> dict:
        candidate = Path(request.path).expanduser()
        if not candidate.exists():
            raise HTTPException(status_code=404, detail=f"path does not exist: {request.path}")
        resolved = candidate.resolve()
        roots = [root.resolve() for root in cfg.allowed_ingest_roots()]
        if not any(resolved == root or root in resolved.parents for root in roots):
            raise HTTPException(
                status_code=403,
                detail=f"path is outside allowed ingest roots: {[str(r) for r in roots]}",
            )
        return ingest_path(active_store, cfg, resolved, dry_run=request.dry_run)

    return app
