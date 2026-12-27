"""Original-file streaming and path-safety tests."""
import tempfile
import unittest
from pathlib import Path

from app.config import Settings
from app.ingest import ingest_path
from app.search import SearchFilters
from app.store.base import PathEscapeError, safe_join
from app.store.sqlite_store import SqliteAssetStore
from tests.helpers import build_sample_library, make_png


class SafeJoinTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name).resolve()
        self.addCleanup(self._tmp.cleanup)
        (self.root / "blobs").mkdir()
        (self.root / "blobs" / "ok.bin").write_bytes(b"data")

    def test_normal_relative_path(self):
        self.assertEqual(safe_join(self.root, "blobs/ok.bin"), self.root / "blobs" / "ok.bin")

    def test_dotdot_traversal_rejected(self):
        with self.assertRaises(PathEscapeError):
            safe_join(self.root, "../secret.txt")

    def test_nested_dotdot_rejected(self):
        with self.assertRaises(PathEscapeError):
            safe_join(self.root, "blobs/../../etc/passwd")

    def test_absolute_path_rejected(self):
        with self.assertRaises(PathEscapeError):
            safe_join(self.root, "/etc/passwd")

    def test_empty_rejected(self):
        with self.assertRaises(PathEscapeError):
            safe_join(self.root, "")

    def test_symlink_escape_rejected(self):
        outside = Path(self._tmp.name).parent / "outside_target.bin"
        outside.write_bytes(b"secret")
        self.addCleanup(outside.unlink, missing_ok=True)
        link = self.root / "blobs" / "link.bin"
        try:
            link.symlink_to(outside)
        except OSError:
            self.skipTest("symlinks not permitted")
        with self.assertRaises(PathEscapeError):
            safe_join(self.root, "blobs/link.bin")


class OriginalStreamingTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.settings = Settings(embedding_backend="hash", storage_root=self.tmp / "storage", embedding_dim=64)
        self.store = SqliteAssetStore(self.settings)
        self.store.init_schema()
        self.addCleanup(self.store.close)
        self.library = build_sample_library(self.tmp / "library")
        ingest_path(self.store, self.settings, self.library)

    def test_original_bytes_match_source(self):
        source = self.library / "textures" / "stone_wall.png"
        items, _ = self.store.query(SearchFilters(limit=200))
        asset = next(a for a in items if a.name == "stone_wall")
        blob_path = safe_join(self.settings.storage_root, asset.blob_path)
        self.assertEqual(blob_path.read_bytes(), source.read_bytes())
        self.assertEqual(asset.blob_content_type, "image/png")

    def test_audio_content_type(self):
        items, _ = self.store.query(SearchFilters(limit=200))
        asset = next(a for a in items if a.name == "explosion")
        blob_path = safe_join(self.settings.storage_root, asset.blob_path)
        self.assertTrue(blob_path.read_bytes().startswith(b"RIFF"))
        self.assertTrue(asset.blob_content_type.startswith("audio/"))

    def test_unknown_id_returns_none(self):
        self.assertIsNone(self.store.get("deadbeef" * 8))

    def test_stored_path_escape_is_blocked_at_serve_time(self):
        # Even if a bad path somehow lands in the DB, serving must refuse it.
        with self.assertRaises(PathEscapeError):
            safe_join(self.settings.storage_root, "../../etc/passwd")
        with self.assertRaises(PathEscapeError):
            safe_join(self.settings.storage_root, "/etc/passwd")
        # Simulate a tampered row: the serve-time guard must still refuse it.
        asset = next(a for a in self.store.query(SearchFilters(limit=200))[0])
        self.store._conn.execute(
            "UPDATE assets SET blob_path = ? WHERE id = ?", ("../../etc/passwd", asset.id)
        )
        self.store._conn.commit()
        tampered = self.store.get(asset.id)
        with self.assertRaises(PathEscapeError):
            safe_join(self.settings.storage_root, tampered.blob_path)

    def test_blob_layout_is_content_addressed(self):
        items, _ = self.store.query(SearchFilters(limit=200))
        for asset in items:
            self.assertTrue(asset.blob_path.startswith("blobs/"))
            self.assertIn(asset.content_hash[:2], asset.blob_path)
            self.assertEqual(Path(asset.blob_path).name,
                             asset.content_hash + Path(asset.blob_path).suffix)

    def test_ingest_rejects_nothing_inside_but_serve_guards_outside(self):
        # Ingestion stores only relative content-addressed paths; verify no
        # absolute or traversal paths can be produced from odd filenames.
        source = self.tmp / "weird"
        source.mkdir()
        make_png(source / "x..y.png", 16, 16)  # odd filename, valid path
        report = ingest_path(self.store, self.settings, source)
        self.assertEqual(report["errors"], [])
        items, _ = self.store.query(SearchFilters(limit=200))
        asset = next(a for a in items if a.name == "x..y")
        self.assertFalse(Path(asset.blob_path).is_absolute())
        self.assertNotIn("..", Path(asset.blob_path).parts)
        # content-addressed layout means the odd name never reaches the disk
        self.assertEqual(Path(asset.blob_path).name, asset.content_hash + ".png")


if __name__ == "__main__":
    unittest.main()
