"""API endpoint tests (FastAPI TestClient).

Skipped automatically when fastapi/httpx are not installed — in that case
the stdlib suite (test_ingest/test_hybrid_search/test_previews/
test_original_safety) still covers the core behavior. Install with:
    pip install '.[api,dev]'
"""
import tempfile
import threading
import unittest
from pathlib import Path

try:
    import fastapi  # noqa: F401
    from fastapi.testclient import TestClient

    API_AVAILABLE = True
except ImportError:
    API_AVAILABLE = False

from app.config import Settings
from app.ingest import ingest_path
from app.main import create_app
from app.store.sqlite_store import SqliteAssetStore
from tests.helpers import build_sample_library


@unittest.skipUnless(API_AVAILABLE, "fastapi/httpx not installed (pip install '.[api,dev]')")
class ApiTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.settings = Settings(embedding_backend="hash", 
            storage_root=self.tmp / "storage",
            embedding_dim=64,
            ingest_roots=(self.tmp / "api_allowed",),
        )
        self.store = SqliteAssetStore(self.settings)
        self.store.init_schema()
        self.addCleanup(self.store.close)
        self.library = build_sample_library(self.tmp / "library")
        ingest_path(self.store, self.settings, self.library)
        self.client = TestClient(create_app(store=self.store, settings=self.settings))

    def test_health(self):
        response = self.client.get("/api/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})

    def test_facets(self):
        response = self.client.get("/api/facets")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        for key in ("types", "styles", "creators", "engines", "perspectives", "packs"):
            self.assertIn(key, body)

    def test_list_assets_contract_shape(self):
        response = self.client.get("/api/assets", params={"limit": 5})
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertIn("items", body)
        self.assertIn("total", body)
        self.assertEqual(len(body["items"]), 5)
        item = body["items"][0]
        self.assertIn("preview_url", item)
        self.assertIn("original_url", item)

    def test_filters_and_hybrid_query(self):
        response = self.client.get("/api/assets", params={"type": "sfx"})
        self.assertTrue(all(item["type"] == "sfx" for item in response.json()["items"]))
        response = self.client.get("/api/assets", params={"q": "explosion"})
        items = response.json()["items"]
        self.assertGreater(len(items), 0)
        self.assertEqual(items[0]["name"], "explosion")

    def test_invalid_type_rejected(self):
        response = self.client.get("/api/assets", params={"type": "not_a_type"})
        self.assertEqual(response.status_code, 400)

    def test_asset_detail_and_404(self):
        listing = self.client.get("/api/assets", params={"limit": 1}).json()["items"][0]
        response = self.client.get(f"/api/assets/{listing['id']}")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["id"], listing["id"])
        missing = self.client.get("/api/assets/" + "f" * 64)
        self.assertEqual(missing.status_code, 404)

    def test_preview_and_original(self):
        listing = self.client.get("/api/assets", params={"q": "stone_wall"}).json()["items"][0]
        preview = self.client.get(f"/api/assets/{listing['id']}/preview")
        self.assertEqual(preview.status_code, 200)
        self.assertEqual(preview.headers["content-type"], "image/png")
        original = self.client.get(f"/api/assets/{listing['id']}/original")
        self.assertEqual(original.status_code, 200)
        self.assertEqual(original.headers["content-type"], "image/png")
        self.assertEqual(original.content, preview.content)

    def test_preview_404_when_file_missing(self):
        listing = self.client.get("/api/assets", params={"q": "tank"}).json()["items"][0]
        asset = self.store.get(listing["id"])
        (self.settings.storage_root / asset.preview_path).unlink()
        response = self.client.get(f"/api/assets/{listing['id']}/preview")
        self.assertEqual(response.status_code, 404)

    def test_original_404_when_file_missing(self):
        listing = self.client.get("/api/assets", params={"q": "tank"}).json()["items"][0]
        asset = self.store.get(listing["id"])
        (self.settings.storage_root / asset.blob_path).unlink()
        response = self.client.get(f"/api/assets/{listing['id']}/original")
        self.assertEqual(response.status_code, 404)

    def test_ingest_endpoint_dry_run(self):
        source = self.tmp / "api_allowed" / "api_src"
        source.mkdir(parents=True)
        (source / "api_orb.obj").write_text("api orb", encoding="utf-8")
        response = self.client.post("/api/ingest", json={"path": str(source), "dry_run": True})
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["scanned"], 1)
        self.assertEqual(body["ingested"], 1)

    def test_ingest_endpoint_writes(self):
        source = self.tmp / "api_allowed" / "api_src2"
        source.mkdir(parents=True)
        (source / "api_orb.obj").write_text("api orb 2", encoding="utf-8")
        response = self.client.post("/api/ingest", json={"path": str(source)})
        self.assertEqual(response.status_code, 200)
        items, total = self.store.query(__import__("app.search", fromlist=["SearchFilters"]).SearchFilters(limit=200))
        self.assertTrue(any(a.name == "api_orb" for a in items))

    def test_concurrent_requests_from_worker_threads(self):
        # Regression (ASSE-1 round 1): the shared SQLite store was
        # thread-affine, so FastAPI worker-thread requests raised
        # sqlite3.ProgrammingError. The store now serializes connection
        # ownership; concurrent API requests from many threads must all
        # succeed with consistent results.
        errors: list[BaseException] = []
        barrier = threading.Barrier(4)

        def hit() -> None:
            barrier.wait(timeout=10)
            try:
                for _ in range(5):
                    listing = self.client.get("/api/assets", params={"q": "explosion", "limit": 3})
                    assert listing.status_code == 200, listing.text
                    assert listing.json()["total"] > 0
                    facets = self.client.get("/api/facets")
                    assert facets.status_code == 200
                    assert self.client.get("/api/health").status_code == 200
            except BaseException as exc:  # noqa: BLE001 - captured for assertion
                errors.append(exc)

        threads = [threading.Thread(target=hit) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertEqual(errors, [], f"concurrent API requests raised: {errors!r}")

    def test_ingest_endpoint_path_confinement(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "secret.obj").write_text("secret", encoding="utf-8")
        response = self.client.post("/api/ingest", json={"path": str(outside)})
        self.assertEqual(response.status_code, 403)


if __name__ == "__main__":
    unittest.main()
