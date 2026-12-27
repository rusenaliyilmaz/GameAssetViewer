"""AssetIndexer CLI: init-db, ingest, search, facets, serve.

Examples (from the repo root):
  python3 -m app.cli init-db
  python3 -m app.cli ingest ./samples --dry-run
  python3 -m app.cli ingest ./samples
  python3 -m app.cli search "explosion fire" --type sfx --limit 10
  python3 -m app.cli facets
  python3 -m app.cli serve --port 8000        (requires API extras)
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import Sequence

from .config import get_settings
from . import embeddings
from .models import ASSET_TYPES, PERSPECTIVES
from .search import SearchFilters
from .store import get_store


def _cmd_init_db(args: argparse.Namespace) -> int:
    settings = get_settings()
    store = get_store(settings)
    store.init_schema()
    print(f"schema ready (backend={settings.resolved_backend}, "
          f"sqlite_path={settings.sqlite_file() if settings.resolved_backend == 'sqlite' else settings.database_url})")
    return 0


def _cmd_ingest(args: argparse.Namespace) -> int:
    from .ingest import ingest_path

    settings = get_settings()
    store = get_store(settings)
    store.init_schema()
    report = ingest_path(store, settings, args.path, dry_run=args.dry_run)
    print(json.dumps(report, indent=2))
    return 1 if report.get("errors") else 0


def _cmd_search(args: argparse.Namespace) -> int:
    settings = get_settings()
    store = get_store(settings)
    store.init_schema()
    filters = SearchFilters(
        q=args.query,
        type=args.type,
        style=args.style,
        creator=args.creator,
        engine=args.engine,
        perspective=args.perspective,
        pack=args.pack,
        min_size=args.min_size,
        max_size=args.max_size,
        limit=args.limit,
        offset=args.offset,
    )
    items, total = store.query(filters)
    print(f"total={total} (showing {len(items)})")
    for rank, asset in enumerate(items, start=1 + args.offset):
        print(f"#{rank:>3} {asset.id[:12]}  [{asset.type}] {asset.name}")
    return 0


def _cmd_facets(args: argparse.Namespace) -> int:
    settings = get_settings()
    store = get_store(settings)
    store.init_schema()
    print(json.dumps(store.facets(), indent=2, ensure_ascii=False))
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    try:
        import uvicorn

        from .main import create_app
    except ImportError as exc:
        print(f"serve requires API extras: {exc}. Install with: pip install '.[api]'", file=sys.stderr)
        return 2
    app = create_app(settings=get_settings())
    uvicorn.run(app, host=args.host, port=args.port)
    return 0


def _cmd_reindex(args: argparse.Namespace) -> int:
    settings = get_settings()
    store = get_store(settings)
    store.init_schema()
    count = store.reindex(lambda text: embeddings.embed_document(text, settings))
    print(json.dumps({
        "reindexed": count,
        "backend": settings.embedding_backend,
        "model": settings.embedding_model,
        "dimensions": settings.embedding_dim,
    }, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="assetindexer", description="AssetIndexer backend CLI")
    subparsers = parser.add_subparsers(dest="command", required=True)

    init_db = subparsers.add_parser("init-db", help="create/upgrade the database schema")
    init_db.set_defaults(func=_cmd_init_db)

    ingest = subparsers.add_parser("ingest", help="ingest a directory or single file")
    ingest.add_argument("path", help="directory or file to ingest")
    ingest.add_argument("--dry-run", action="store_true", help="scan and report without writing")
    ingest.set_defaults(func=_cmd_ingest)

    search = subparsers.add_parser("search", help="hybrid search with classic filters")
    search.add_argument("query", nargs="?", default="", help="free-text query (empty = filters only)")
    search.add_argument("--type", choices=ASSET_TYPES)
    search.add_argument("--style")
    search.add_argument("--creator")
    search.add_argument("--engine")
    search.add_argument("--perspective", choices=PERSPECTIVES)
    search.add_argument("--pack")
    search.add_argument("--min-size", type=int)
    search.add_argument("--max-size", type=int)
    search.add_argument("--limit", type=int, default=20)
    search.add_argument("--offset", type=int, default=0)
    search.set_defaults(func=_cmd_search)

    facets = subparsers.add_parser("facets", help="print available facet values")
    facets.set_defaults(func=_cmd_facets)

    reindex = subparsers.add_parser("reindex", help="recompute all asset embeddings with the configured provider")
    reindex.set_defaults(func=_cmd_reindex)

    serve = subparsers.add_parser("serve", help="run the FastAPI server (requires API extras)")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8000)
    serve.set_defaults(func=_cmd_serve)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
