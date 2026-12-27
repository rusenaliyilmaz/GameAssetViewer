import tempfile
import unittest
from pathlib import Path

from app import embeddings
from app.config import Settings
from app.ingest import ingest_path
from app.store.sqlite_store import SqliteAssetStore
from tests.helpers import build_sample_library


class ReindexTestCase(unittest.TestCase):
    def test_reindex_recomputes_every_asset(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            settings = Settings(
                storage_root=tmp / "storage",
                embedding_dim=64,
                embedding_backend="hash",
            )
            store = SqliteAssetStore(settings)
            self.addCleanup(store.close)
            store.init_schema()
            ingest_path(store, settings, build_sample_library(tmp / "library"))
            calls = []

            def embed(text):
                calls.append(text)
                return embeddings.embed_text(text, dim=64, backend="hash")

            self.assertEqual(store.reindex(embed), 12)
            self.assertEqual(len(calls), 12)
            self.assertTrue(all(calls))


if __name__ == "__main__":
    unittest.main()
