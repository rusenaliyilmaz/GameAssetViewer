"""Cross-thread store safety tests (ASSE-1 round-1 regression).

FastAPI runs sync endpoints on worker threads while the store is created on
the main thread. SQLite connections are thread-affine by default; the store
must therefore own its connection safely (synchronized ownership) so that
concurrent API-style access from arbitrary threads works.

The FastAPI-level test in tests/test_api.py additionally exercises this
through TestClient when fastapi/httpx are installed.
"""
import tempfile
import threading
import unittest
from pathlib import Path

from app.config import Settings
from app.ingest import ingest_file, ingest_path
from app.search import SearchFilters
from app.store.sqlite_store import SqliteAssetStore
from tests.helpers import build_sample_library


class SqliteStoreThreadSafetyTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.library = build_sample_library(self.tmp / "library")
        # Store is created (and schema + library ingested) on the MAIN thread;
        # worker threads below reuse the exact same instance — the scenario
        # that raised sqlite3.ProgrammingError before the fix.
        self.settings = Settings(embedding_backend="hash", storage_root=self.tmp / "storage", embedding_dim=64)
        self.store = SqliteAssetStore(self.settings)
        self.store.init_schema()
        self.addCleanup(self.store.close)
        ingest_path(self.store, self.settings, self.library)

    def test_concurrent_reads_from_worker_threads(self):
        errors: list[BaseException] = []
        results: list[int] = []
        results_lock = threading.Lock()
        n_threads = 8
        barrier = threading.Barrier(n_threads)

        def reader() -> None:
            barrier.wait(timeout=10)
            try:
                local_total = 0
                for _ in range(10):
                    items, total = self.store.query(SearchFilters(q="explosion", limit=3))
                    assert total > 0
                    assert len(items) <= 3
                    local_total += total
                    self.store.facets()
                    listing, listing_total = self.store.query(SearchFilters(limit=5, offset=0))
                    assert listing_total >= len(listing)
                    for asset in listing:
                        assert self.store.get(asset.id) is not None
                with results_lock:
                    results.append(local_total)
            except BaseException as exc:  # noqa: BLE001 - captured for assertion
                errors.append(exc)

        threads = [threading.Thread(target=reader) for _ in range(n_threads)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertEqual(errors, [], f"cross-thread store access raised: {errors!r}")
        self.assertEqual(len(results), n_threads)
        self.assertEqual(len(set(results)), 1, "concurrent readers must see consistent totals")

    def test_concurrent_write_and_read(self):
        errors: list[BaseException] = []
        source = self.tmp / "late"
        source.mkdir()
        asset = source / "late_arrival.obj"
        asset.write_text("late arrival bytes", encoding="utf-8")
        barrier = threading.Barrier(3)

        def writer() -> None:
            barrier.wait(timeout=10)
            try:
                outcome, _warnings = ingest_file(self.store, self.settings, asset, source)
                assert outcome == "ingested"
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        def reader() -> None:
            barrier.wait(timeout=10)
            try:
                for _ in range(20):
                    self.store.query(SearchFilters(q="hero", limit=5))
                    self.store.facets()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=writer)] + [threading.Thread(target=reader) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertEqual(errors, [], f"concurrent read/write raised: {errors!r}")
        items, total = self.store.query(SearchFilters(limit=200))
        self.assertTrue(any(a.name == "late_arrival" for a in items),
                        "committed write from worker thread must be visible")


if __name__ == "__main__":
    unittest.main()
