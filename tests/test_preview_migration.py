import tempfile
import unittest
from pathlib import Path

from app.config import Settings
from app.ingest import ingest_path
from app.search import SearchFilters
from app.store.sqlite_store import SqliteAssetStore


class PreviewMigrationTestCase(unittest.TestCase):
    def test_reingest_refreshes_stale_preview_content_type(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            source = tmp / "texture.dds"
            source.write_bytes(b"dds fixture")
            settings = Settings(
                storage_root=tmp / "storage",
                embedding_dim=64,
                embedding_backend="hash",
            )
            store = SqliteAssetStore(settings)
            self.addCleanup(store.close)
            store.init_schema()
            ingest_path(store, settings, source)
            asset = store.query(SearchFilters(limit=1))[0][0]
            store._conn.execute(
                "UPDATE assets SET preview_content_type=? WHERE id=?",
                ("image/*", asset.id),
            )
            store._conn.commit()
            ingest_path(store, settings, source)
            updated = store.get(asset.id)
            self.assertEqual(updated.preview_content_type, "image/vnd-ms-dds")


if __name__ == "__main__":
    unittest.main()
