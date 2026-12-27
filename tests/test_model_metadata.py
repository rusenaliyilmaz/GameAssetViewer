import tempfile
import unittest
from pathlib import Path

from app.config import Settings
from app.ingest import ingest_path
from app.search import SearchFilters
from app.store.sqlite_store import SqliteAssetStore


class ModelMetadataTestCase(unittest.TestCase):
    def test_model_formats_are_recorded_for_the_viewer(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            source = tmp / "models"
            source.mkdir()
            for extension in ("glb", "fbx", "obj"):
                (source / f"triangle.{extension}").write_bytes(extension.encode())
            settings = Settings(
                storage_root=tmp / "storage",
                embedding_dim=64,
                embedding_backend="hash",
            )
            store = SqliteAssetStore(settings)
            self.addCleanup(store.close)
            store.init_schema()
            ingest_path(store, settings, source)
            assets, total = store.query(SearchFilters(limit=10))
            self.assertEqual(total, 3)
            self.assertEqual({asset.meta.get("format") for asset in assets}, {"glb", "fbx", "obj"})


if __name__ == "__main__":
    unittest.main()
