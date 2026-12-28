"""Run from the checkout with python -m tools.benchmark_library."""
import argparse
from contextlib import nullcontext
import json
import platform
import resource
import statistics
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

from app.config import Settings
from app.library import Library
from app.search import SearchFilters
from app.store.sqlite_store import SqliteAssetStore
from .library_fixtures import CATEGORIES, create_files


def benchmark(count, queries, *, backend="hash", batch_size=32):
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp).resolve() / "models"
        create_files(folder, count)
        settings = Settings(
            storage_root=folder.parent / "storage",
            embedding_backend=backend,
            embedding_batch_size=batch_size,
        )
        results = {
            "system": platform.platform(),
            "machine": platform.machine(),
            "count": count,
            "dimensions": settings.embedding_dim,
            "embedding_backend": settings.embedding_backend,
            "batch_size": settings.embedding_batch_size,
            "queries": queries,
        }
        store = SqliteAssetStore(settings)
        store.init_schema()
        library = Library(store)
        try:
            key = library.add(folder)
            snapshot = None
            for phase in ("initial", "unchanged"):
                start = time.perf_counter()
                guard = patch("app.ingest.content_hash_of", side_effect=AssertionError("rehash"))
                with guard if phase == "unchanged" else nullcontext():
                    result = library.scan(key)
                if result["errors"] or result["processed"] != count:
                    raise RuntimeError(result)
                results[phase] = round(time.perf_counter() - start, 3)
                print(phase, results[phase], flush=True)
                start = time.perf_counter()
                store.query(SearchFilters(q="tree 001", limit=24))
                results[phase + "_search_ms"] = round((time.perf_counter() - start) * 1000, 2)
                if phase == "initial":
                    snapshot = store._snapshot
                    if snapshot is None:
                        raise RuntimeError("Install NumPy for the snapshot benchmark")
                elif store._snapshot is not snapshot:
                    raise AssertionError("Unchanged scan invalidated the catalog snapshot")
            snapshot = None
            if store.query(SearchFilters())[1] != count:
                raise AssertionError("Catalog count differs from fixture count")
            sample_page, _ = store.query(SearchFilters(limit=1))
            if len(sample_page) != 1:
                raise AssertionError("Catalog has no sample asset")
            sample_id = sample_page[0].id
            folders = library.folders()
            if len(folders) != 1 or folders[0]["status"] != "online":
                raise AssertionError("Benchmark folder should be online")
            if library.locate(sample_id) is None:
                raise AssertionError("Online sample original is unavailable")
            online_results = {}
            for mode in ("online", "offline"):
                if mode == "offline":
                    folder.rename(folder.with_name("disconnected"))
                    folders = library.folders()
                    if len(folders) != 1 or folders[0]["status"] != "offline":
                        raise AssertionError("Benchmark folder did not report offline")
                    if library.locate(sample_id) is not None:
                        raise AssertionError("Offline sample original is still available")
                times = []
                for i in range(queries):
                    term = CATEGORIES[i % len(CATEGORIES)] + " " + str(i).zfill(3)
                    start = time.perf_counter()
                    page, total = store.query(SearchFilters(q=term, limit=24))
                    if not page or not total:
                        raise AssertionError(f"Query returned no assets: {term}")
                    ranking = (tuple(asset.id for asset in page), total)
                    if mode == "online":
                        online_results[i] = ranking
                    elif ranking != online_results[i]:
                        raise AssertionError(f"Offline results changed for query: {term}")
                    times.append(round((time.perf_counter() - start) * 1000, 2))
                    if i == 0:
                        print(mode, "first_ms", times[0], flush=True)
                results[mode] = {"first_ms": times[0], "median_ms": statistics.median(times),
                                 "p95_ms": sorted(times)[int(.95 * (len(times) - 1))]}
            results["offline_verified"] = {
                "folder_status": "offline",
                "original_available": False,
                "matching_queries": queries,
            }
            reopen_query = "tree 001" if count >= 7 else "tree 000"
            expected_page, expected_total = store.query(SearchFilters(q=reopen_query, limit=24))
            if not expected_page:
                raise AssertionError("Reopen reference query returned no assets")
            expected_ids = tuple(item.id for item in expected_page)
        finally:
            library.close()
            store.close()
        del library, store

        reopened = SqliteAssetStore(settings)
        reopened.init_schema()
        try:
            start = time.perf_counter()
            page, total = reopened.query(SearchFilters(q=reopen_query, limit=24))
            if tuple(item.id for item in page) != expected_ids or total != expected_total:
                raise AssertionError("Reopened catalog search returned unexpected results")
            results["reopen_search_ms"] = round((time.perf_counter() - start) * 1000, 2)
        finally:
            reopened.close()

        results["peak_rss_native_units"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        results["catalog_bytes"] = sum(
            item.stat().st_size for item in settings.storage_root.rglob("*") if item.is_file()
        )
        print(json.dumps(results, indent=2), flush=True)
        return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int, default=100000)
    parser.add_argument("--queries", type=int, default=100)
    parser.add_argument("--backend", choices=("hash", "gemma"), default="hash")
    parser.add_argument("--batch-size", type=int, default=32)
    args = parser.parse_args()
    if args.queries < 1 or args.count < 1 or args.queries > args.count or args.batch_size < 1:
        parser.error("Use positive counts with queries <= count.")
    benchmark(args.count, args.queries, backend=args.backend, batch_size=args.batch_size)
