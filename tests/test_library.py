import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from app.config import Settings
from app.ingest import ingest_file
from app.library import Library
from app.search import SearchFilters
from app.store.sqlite_store import SqliteAssetStore, decode_vector
from tests.helpers import make_png
from tests.test_api import API_AVAILABLE


class _OMLXResponse:
    def __init__(self, body):
        self.body = json.dumps(body).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self):
        return self.body


def _omlx_urlopen(batches, dim=256):
    def open_request(request, timeout):
        payload = json.loads(request.data)
        batches.append(payload["input"])
        return _OMLXResponse({"data": [
            {"index": index, "embedding": [1.0] + [0.0] * (dim - 1)}
            for index in range(len(payload["input"]))
        ]})
    return open_request


class LibraryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.source = self.base / "Designs & Props"
        self.source.mkdir()
        self.file = self.source / "tree.obj"
        self.file.write_text("v 1 2 3")
        self.cfg = Settings(storage_root=self.base / "storage", embedding_backend="hash",
                            embedding_batch_size=2,
                            library_token="local-test",
                            cors_origins=("http://127.0.0.1:8765",))
        self.store = SqliteAssetStore(self.cfg)
        self.store.init_schema()
        self.addCleanup(self.store.close)
        self.library = Library(self.store)
        self.addCleanup(self.library.close)
        self.key = self.library.add(self.source)

    def scan(self):
        result = self.library.scan(self.key)
        self.assertEqual(result["status"], "online", result)
        return self.store.query(SearchFilters())[0]

    def test_offline_and_return(self):
        asset, = self.scan()
        self.assertFalse(asset.blob_path)
        self.assertFalse((self.cfg.storage_root / "blobs").exists())
        self.assertEqual(self.library.locate(asset.id), self.file)
        away = self.source.rename(self.base / "unmounted")
        self.assertEqual(self.library.folders()[0]["status"], "offline")
        self.assertEqual(self.library.scan(self.key)["status"], "error")
        self.assertIsNone(self.library.locate(asset.id))
        self.assertEqual(self.store.query(SearchFilters(q="tree"))[1], 1)
        self.assertTrue((self.cfg.storage_root / asset.preview_path).is_file())
        self.source.mkdir()
        (self.source / self.file.name).write_text("v 4 5 6")
        self.assertIsNone(self.library.locate(asset.id))
        self.source.rename(self.base / "other")
        away.rename(self.source)
        self.assertEqual(self.library.locate(asset.id), self.file)

    def test_unchanged_rescan_preserves_search_snapshot(self):
        self.scan()
        query = SearchFilters(q="tree")
        self.store.query(query)
        snapshot = self.store._snapshot
        with patch.object(self.store, "upsert", side_effect=AssertionError("asset update")):
            self.scan()
        self.assertEqual(self.store.query(query)[1], 1)
        self.assertIs(self.store._snapshot, snapshot)
        def count_changes(sql):
            if "INSERT OR REPLACE INTO library_files" in sql:
                changes.append(sql)
        changes = []
        self.store._conn.set_trace_callback(count_changes)
        try:
            self.scan()
        finally:
            self.store._conn.set_trace_callback(None)
        self.assertEqual(changes, [])
        self.file.unlink()
        self.scan()
        self.assertEqual(self.store.query(query)[1], 0)

    def test_explicit_reconnect_after_move(self):
        asset, = self.scan()
        with self.assertRaises(ValueError):
            self.library.add(self.source, reconnect_id=self.key)
        moved = self.source.rename(self.base / "new mount")
        self.assertEqual(self.library.add(moved, reconnect_id=self.key), self.key)
        self.assertIsNone(self.library.locate(asset.id))
        self.assertEqual(self.scan()[0].id, asset.id)
        self.assertEqual(self.library.locate(asset.id), moved / self.file.name)

    def test_incremental_and_metadata(self):
        first, = self.scan()
        with patch("app.ingest.content_hash_of", side_effect=AssertionError("unnecessary read")):
            self.assertEqual(self.scan()[0].id, first.id)
        old = self.file.stat()
        self.file.write_text("v 4 5 6")
        os.utime(self.file, ns=(old.st_atime_ns, old.st_mtime_ns))
        second, = self.scan()
        self.assertNotEqual(first.id, second.id)
        self.file.with_suffix(".json").write_text('{"name":"Oak"}')
        self.assertEqual(self.scan()[0].name, "Oak")
        self.file.unlink()
        self.assertEqual(self.scan(), [])

    def test_symlinked_sidecar_target_change_refreshes_metadata(self):
        metadata = self.source / "shared_metadata.json"
        metadata.write_text('{"name":"Before"}', encoding="utf-8")
        sidecar = self.file.with_name(self.file.name + ".json")
        try:
            sidecar.symlink_to(metadata)
        except OSError as exc:
            self.skipTest(f"symlinks not supported: {exc}")
        self.assertEqual(self.scan()[0].name, "Before")
        metadata.write_text('{"name":"After target edit"}', encoding="utf-8")
        updated, = self.scan()
        self.assertEqual(updated.name, "After target edit")

    def test_linked_scan_repairs_stale_preview_content_type(self):
        asset, = self.scan()
        self.assertEqual(asset.preview_content_type, "image/svg+xml")
        self.store.update_preview_content_type(asset.id, "application/octet-stream")
        self.file.touch()
        repaired, = self.scan()
        self.assertEqual(repaired.preview_content_type, "image/svg+xml")

    def test_new_assets_embed_in_batches_and_unchanged_rescan_reuses_vectors(self):
        for index in range(3):
            (self.source / f"extra_{index}.obj").write_text(f"v {index} 0 0", encoding="utf-8")
        from app import embeddings

        original = embeddings.embed_documents
        with patch("app.embeddings.embed_documents", wraps=original) as batch_embed:
            assets = self.scan()
        self.assertEqual([len(call.args[0]) for call in batch_embed.call_args_list], [2, 2])
        self.assertEqual(len(assets), 4)
        with self.store._lock:
            rows = self.store._conn.execute("SELECT embedding FROM assets").fetchall()
        self.assertEqual(len(rows), 4)
        self.assertTrue(all(len(decode_vector(row[0])) == self.cfg.embedding_dim for row in rows))

        asset_ids = {asset.id for asset in assets}
        with patch("app.embeddings.embed_documents", side_effect=AssertionError("cached embedding recomputed")):
            rescanned = self.scan()
        self.assertEqual({asset.id for asset in rescanned}, asset_ids)

    def test_embedding_failure_stops_the_scan_after_one_batch_attempt(self):
        for index in range(3):
            (self.source / f"extra_{index}.obj").write_text(f"v {index} 0 0", encoding="utf-8")
        with patch("app.embeddings.embed_documents", side_effect=ValueError("embedding failed")) as embed:
            result = self.library.scan(self.key)
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["errors"], 1)
        self.assertEqual(embed.call_count, 1)

    def test_omlx_catalog_reuses_vectors_after_restart_and_only_embeds_changes(self):
        source = self.base / "oMLX Source"
        source.mkdir()
        for index in range(3):
            (source / f"asset_{index}.obj").write_text(f"v {index} 0 0", encoding="utf-8")
        settings = Settings(
            storage_root=self.base / "omlx-catalog",
            embedding_backend="omlx",
            embedding_batch_size=2,
            library_token="local-test",
            cors_origins=("http://127.0.0.1:8765",),
        )
        store = SqliteAssetStore(settings)
        store.init_schema()
        library = Library(store)
        batches = []
        try:
            key = library.add(source)
            with patch(
                "app.embeddings.urllib.request.urlopen",
                side_effect=_omlx_urlopen(batches),
            ):
                result = library.scan(key)
            self.assertEqual(result["status"], "online", result)
            self.assertEqual(result["errors"], 0)
            self.assertEqual([len(batch) for batch in batches], [2, 1])
            self.assertTrue(all(
                item.startswith("title: none | text: ")
                for batch in batches
                for item in batch
            ))
        finally:
            library.close()
            store.close()

        reopened_store = SqliteAssetStore(settings)
        reopened_store.init_schema()
        reopened_library = Library(reopened_store)
        try:
            with patch(
                "app.embeddings.urllib.request.urlopen",
                side_effect=AssertionError("unchanged restart recomputed embeddings"),
            ):
                result = reopened_library.scan(key)
            self.assertEqual(result["status"], "online", result)
            self.assertEqual(result["processed"], 3)
            self.assertEqual(reopened_store.query(SearchFilters())[1], 3)

            changed_batches = []
            changed = source / "asset_1.obj"
            changed.write_text("v 9 9 9", encoding="utf-8")
            with patch(
                "app.embeddings.urllib.request.urlopen",
                side_effect=_omlx_urlopen(changed_batches),
            ):
                result = reopened_library.scan(key)
            self.assertEqual(result["status"], "online", result)
            self.assertEqual([len(batch) for batch in changed_batches], [1])
            self.assertIn("asset_1", changed_batches[0][0])
            self.assertEqual(reopened_store.query(SearchFilters())[1], 3)
        finally:
            reopened_library.close()
            reopened_store.close()

    def test_omlx_malformed_response_does_not_persist_partial_assets(self):
        settings = Settings(
            storage_root=self.base / "broken-omlx-catalog",
            embedding_backend="omlx",
            embedding_batch_size=2,
            library_token="local-test",
            cors_origins=("http://127.0.0.1:8765",),
        )
        store = SqliteAssetStore(settings)
        store.init_schema()
        library = Library(store)
        try:
            (self.source / "extra.obj").write_text("v 2 0 0", encoding="utf-8")
            key = library.add(self.source)
            response = _OMLXResponse({"data": [
                {"index": 0, "embedding": [1.0, 0.0]},
                {"index": 1, "embedding": [1.0] + [0.0] * 255},
            ]})
            with patch("app.embeddings.urllib.request.urlopen", return_value=response):
                result = library.scan(key)
            self.assertEqual(result["status"], "error")
            self.assertEqual(result["errors"], 1)
            self.assertEqual(store.query(SearchFilters())[1], 0)
        finally:
            library.close()
            store.close()

    def test_duplicate_roots_locations_and_copy_promotion(self):
        with self.assertRaises(ValueError):
            self.library.add(self.source)
        other = self.base / "second"
        other.mkdir()
        copy = other / self.file.name
        copy.write_bytes(self.file.read_bytes())
        asset, = self.scan()
        second = self.library.add(other)
        self.assertEqual(self.library.scan(second)["errors"], 0)
        self.library.remove(self.key)
        self.assertEqual(self.library.locate(asset.id), copy)
        ingest_file(self.store, self.cfg, copy, other)
        self.library.remove(second)
        self.assertEqual((self.cfg.storage_root / self.store.get(asset.id).blob_path).read_bytes(), copy.read_bytes())

    def test_removing_another_folder_while_duplicate_is_pending(self):
        asset, = self.scan()
        other = self.base / "Other"
        other.mkdir()
        copy = other / self.file.name
        copy.write_bytes(self.file.read_bytes())
        key = self.library.add(other)
        ready = threading.Event()
        resume = threading.Event()
        prepare = self.library._prepare

        def hold_record(*args, **kwargs):
            result = prepare(*args, **kwargs)
            ready.set()
            resume.wait(10)
            return result

        with patch.object(self.library, "_prepare", side_effect=hold_record):
            self.library.queue(key)
            try:
                self.assertTrue(ready.wait(5))
                with self.assertRaisesRegex(ValueError, "all folder scans"):
                    self.library.remove(self.key)
            finally:
                resume.set()
            self.library.jobs.submit(lambda: None).result(timeout=10)
        self.library.remove(self.key)
        self.assertIsNotNone(self.store.get(asset.id))
        self.assertEqual(self.library.locate(asset.id), copy)

    def test_unreadable_and_escaped_files(self):
        asset, = self.scan()
        self.file.rename(self.base / "elsewhere.obj")
        self.file.symlink_to(self.base / "elsewhere.obj")
        self.assertIsNone(self.library.locate(asset.id))
        with patch("app.library.os.walk", side_effect=OSError("drive gone")):
            self.assertEqual(self.library.scan(self.key)["status"], "error")
        self.assertIsNotNone(self.store.get(asset.id))
        self.assertEqual(self.scan(), [])

    @unittest.skipUnless(API_AVAILABLE, "requires api extras")
    def test_desktop_api(self):
        from app.main import create_app
        from fastapi.testclient import TestClient
        make_png(self.source / "icon.png")
        with TestClient(create_app(self.store, self.cfg)) as client:
            headers = {"X-Library-Token": self.cfg.library_token}
            base = "/api/library/folders"
            origin = "http://127.0.0.1:8765"
            denied = client.get(base, headers={"Origin": origin})
            self.assertEqual(denied.status_code, 403)
            self.assertEqual(denied.json(), {"detail": "Desktop access required"})
            self.assertEqual(denied.headers.get("access-control-allow-origin"), origin)
            preflight = client.options(
                base,
                headers={
                    "Origin": origin,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": "x-library-token",
                },
            )
            self.assertEqual(preflight.status_code, 200)
            self.assertEqual(preflight.headers.get("access-control-allow-origin"), origin)
            self.assertEqual(client.post(base, json={"path": "/"}).status_code, 403)
            self.assertEqual(client.get("/api/assets").status_code, 403)
            blocked_ingest = client.post(
                "/api/ingest", json={"path": "/"}, headers={**headers, "Origin": origin}
            )
            self.assertEqual(blocked_ingest.status_code, 403)
            self.assertEqual(blocked_ingest.headers.get("access-control-allow-origin"), origin)
            client.headers.update(headers)
            self.assertEqual(client.get(base).status_code, 200)
            import time
            for _ in range(150):
                if client.get(base, headers=headers).json()[0]["status"] not in ("queued", "scanning"):
                    break
                time.sleep(.02)
            items = client.get("/api/assets").json()["items"]
            self.assertEqual(len(items), 2)
            item = next(x for x in items if x["name"] == "tree")
            self.assertTrue(item["available"])
            self.assertEqual(client.get(item["original_url"], headers={"X-Library-Token": "wrong"}).status_code, 403)
            self.assertEqual(client.get(item["original_url"], headers=headers).content, self.file.read_bytes())
            self.source.rename(self.base / "ejected")
            self.assertEqual(client.get(item["original_url"], headers=headers).status_code, 404)
            self.assertFalse(client.get("/api/assets/" + item["id"]).json()["available"])
            for result in items:
                self.assertEqual(client.get(result["preview_url"]).status_code, 200)
            self.assertEqual(client.delete(base + "/" + self.key, headers=headers).status_code, 200)
