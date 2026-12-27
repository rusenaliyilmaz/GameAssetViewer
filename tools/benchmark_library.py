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


def benchmark(count, queries):
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp).resolve() / "models"
        create_files(folder, count)
        settings = Settings(storage_root=folder.parent / "storage", embedding_backend="hash")
        store = SqliteAssetStore(settings)
        store.init_schema()
        library = Library(store)
        try:
            key = library.add(folder)
            results = {"system": platform.platform(), "machine": platform.machine(),
                       "count": count, "dimensions": settings.embedding_dim, "queries": queries}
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
            if store.query(SearchFilters())[1] != count:
                raise AssertionError("Catalog count differs from fixture count")
            for mode in ("online", "offline"):
                if mode == "offline":
                    folder.rename(folder.with_name("disconnected"))
                times = []
                for i in range(queries):
                    term = CATEGORIES[i % len(CATEGORIES)] + " " + str(i).zfill(3)
                    start = time.perf_counter()
                    page, total = store.query(SearchFilters(q=term, limit=24))
                    assert page and total
                    times.append(round((time.perf_counter() - start) * 1000, 2))
                    if i == 0:
                        print(mode, "first_ms", times[0], flush=True)
                results[mode] = {"first_ms": times[0], "median_ms": statistics.median(times),
                                 "p95_ms": sorted(times)[int(.95 * (len(times) - 1))]}
            results["peak_rss_native_units"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            results["catalog_bytes"] = sum(p.stat().st_size for p in settings.storage_root.rglob("*") if p.is_file())
            print(json.dumps(results, indent=2), flush=True)
        finally:
            library.close()
            store.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int, default=100000)
    parser.add_argument("--queries", type=int, default=100)
    args = parser.parse_args()
    if args.queries < 1 or args.count < 1:
        parser.error("Use positive counts.")
    benchmark(args.count, args.queries)
