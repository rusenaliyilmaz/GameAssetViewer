"""Configuration and catalog-isolation tests for embedding settings."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.config import Settings, get_settings
from app.store.sqlite_store import SqliteAssetStore


class ConfigTests(unittest.TestCase):
    def test_default_settings_keep_local_gemma_backend(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "ASSETINDEXER_STORAGE_ROOT": tmp,
        }, clear=True):
            settings = get_settings()
        self.assertEqual(settings.embedding_backend, "gemma")
        self.assertEqual(settings.embedding_model, "google/embeddinggemma-2")
        self.assertEqual(settings.embedding_dim, 256)

    def test_omlx_defaults_and_explicit_environment_overrides(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "ASSETINDEXER_STORAGE_ROOT": tmp,
            "ASSETINDEXER_EMBEDDING_BACKEND": " OMLX ",
            "ASSETINDEXER_EMBEDDING_API_KEY": "top-secret-key",
        }, clear=True):
            settings = get_settings()
        self.assertEqual(settings.embedding_backend, "omlx")
        self.assertEqual(settings.embedding_model, "embeddinggemma-2-mxfp8")
        self.assertEqual(settings.embedding_base_url, "http://127.0.0.1:7650/v1")
        self.assertEqual(settings.embedding_timeout_seconds, 120.0)
        self.assertNotIn("top-secret-key", repr(settings))

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "ASSETINDEXER_STORAGE_ROOT": tmp,
            "ASSETINDEXER_EMBEDDING_BACKEND": "omlx",
            "ASSETINDEXER_EMBEDDING_MODEL": "custom-gemma",
            "ASSETINDEXER_EMBEDDING_DIM": "512",
            "ASSETINDEXER_EMBEDDING_BATCH_SIZE": "4",
            "ASSETINDEXER_EMBEDDING_BASE_URL": "http://127.0.0.1:9000/v1",
            "ASSETINDEXER_EMBEDDING_API_KEY": "top-secret-key",
            "ASSETINDEXER_EMBEDDING_TIMEOUT": "7.5",
        }, clear=True):
            settings = get_settings()
        self.assertEqual(settings.embedding_model, "custom-gemma")
        self.assertEqual(settings.embedding_dim, 512)
        self.assertEqual(settings.embedding_batch_size, 4)
        self.assertEqual(settings.embedding_base_url, "http://127.0.0.1:9000/v1")
        self.assertEqual(settings.embedding_timeout_seconds, 7.5)
        self.assertNotIn("top-secret-key", repr(settings))

    def test_direct_omlx_settings_resolve_provider_model_default(self):
        settings = Settings(embedding_backend=" OMLX ")
        self.assertEqual(settings.embedding_backend, "omlx")
        self.assertEqual(settings.embedding_model, "embeddinggemma-2-mxfp8")
        explicit = Settings(
            embedding_backend="omlx",
            embedding_model="google/embeddinggemma-2",
        )
        self.assertEqual(explicit.embedding_model, "google/embeddinggemma-2")

    def test_unknown_embedding_backend_fails_before_catalog_reuse(self):
        with self.assertRaisesRegex(ValueError, "gemma, omlx, or hash"):
            Settings(storage_root=Path("/tmp"), embedding_backend="omlx2")

    def test_omlx_and_custom_embedding_identities_use_separate_sqlite_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            gemma = Settings(storage_root=root, embedding_backend="gemma")
            hash_backend = Settings(storage_root=root, embedding_backend="hash")
            omlx_256 = Settings(storage_root=root, embedding_backend="omlx")
            omlx_512 = Settings(
                storage_root=root,
                embedding_backend="omlx",
                embedding_dim=512,
            )
            hash_64 = Settings(storage_root=root, embedding_backend="hash", embedding_dim=64)
            hash_128 = Settings(storage_root=root, embedding_backend="hash", embedding_dim=128)
            explicit_path = Settings(
                sqlite_path=root / "custom.db",
                embedding_backend="omlx",
                embedding_model="embeddinggemma-2-mxfp8",
                embedding_dim=256,
            )
            self.assertEqual(gemma.sqlite_file(), root / "assets.db")
            self.assertNotEqual(hash_backend.sqlite_file(), gemma.sqlite_file())
            self.assertIn("-hash-", hash_backend.sqlite_file().name)
            self.assertNotEqual(hash_64.sqlite_file(), hash_128.sqlite_file())
            self.assertEqual(omlx_256.sqlite_file().parent, root)
            self.assertIn("-omlx-", omlx_256.sqlite_file().name)
            self.assertNotEqual(omlx_256.sqlite_file(), omlx_512.sqlite_file())
            self.assertEqual(omlx_256.sqlite_file(), Settings(
                storage_root=root,
                embedding_backend="omlx",
                embedding_model="embeddinggemma-2-mxfp8",
                embedding_dim=256,
            ).sqlite_file())
            self.assertNotEqual(explicit_path.sqlite_file(), root / "custom.db")
            self.assertEqual(explicit_path.sqlite_file().suffix, ".db")

    def test_store_initialization_uses_distinct_files_for_vector_identities(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            settings = [
                Settings(storage_root=root, embedding_backend="gemma"),
                Settings(storage_root=root, embedding_backend="hash", embedding_dim=64),
                Settings(storage_root=root, embedding_backend="hash", embedding_dim=128),
                Settings(storage_root=root, embedding_backend="omlx"),
                Settings(storage_root=root, embedding_backend="omlx", embedding_dim=512),
            ]
            paths = set()
            for config in settings:
                store = SqliteAssetStore(config)
                store.init_schema()
                try:
                    paths.add(store._conn.execute("PRAGMA database_list").fetchone()[2])
                finally:
                    store.close()
            self.assertEqual(len(paths), len(settings))

    def test_user_chosen_index_folder_never_reuses_gemma_db_for_omlx(self):
        with tempfile.TemporaryDirectory() as tmp:
            chosen = Path(tmp) / "Chosen Index Folder"
            chosen.mkdir()
            gemma = Settings(storage_root=chosen, embedding_backend="gemma")
            omlx = Settings(storage_root=chosen, embedding_backend="omlx")
            stores = []
            try:
                for settings in (gemma, omlx):
                    store = SqliteAssetStore(settings)
                    store.init_schema()
                    stores.append(store)
                paths = [
                    store._conn.execute("PRAGMA database_list").fetchone()[2]
                    for store in stores
                ]
            finally:
                for store in stores:
                    store.close()
            self.assertEqual(len(set(paths)), 2)
            self.assertEqual(Path(paths[0]).resolve(), (chosen / "assets.db").resolve())
            self.assertIn("-omlx-", Path(paths[1]).name)
            self.assertEqual(Path(paths[1]).parent.resolve(), chosen.resolve())


if __name__ == "__main__":
    unittest.main()
