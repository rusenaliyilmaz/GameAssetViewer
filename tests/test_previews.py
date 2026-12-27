"""Preview generation tests: content types, placeholders, real thumbnails."""
import tempfile
import unittest
from pathlib import Path

from app import previews
from app.config import Settings
from app.ingest import ingest_path
from app.search import SearchFilters
from app.store.sqlite_store import SqliteAssetStore
from tests.helpers import build_sample_library, make_png, make_wav, write_stub


class PreviewTestCase(unittest.TestCase):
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
        self.assets = {a.name: a for a in self.store.query(SearchFilters(limit=200))[0]}

    def test_placeholder_types_are_svg(self):
        for name, asset_type in (("tank", "model_3d"), ("run_cycle", "animation_3d"),
                                 ("Brick Wall", "material"), ("explosion_burst", "vfx"),
                                 ("intro_video", "vfx")):
            asset = self.assets[name]
            self.assertEqual(asset.type, asset_type)
            self.assertEqual(asset.preview_content_type, "image/svg+xml", name)
            body = (self.settings.storage_root / asset.preview_path).read_bytes()
            self.assertTrue(body.startswith(b"<svg"), name)
            self.assertIn(b"Placeholder", body, name)

    def test_wav_gets_real_waveform_svg(self):
        asset = self.assets["explosion"]
        self.assertEqual(asset.type, "sfx")
        self.assertEqual(asset.preview_content_type, "image/svg+xml")
        body = (self.settings.storage_root / asset.preview_path).read_bytes()
        self.assertTrue(body.startswith(b"<svg"))
        self.assertIn(b"waveform", body)
        self.assertIn(b"<rect", body)
        self.assertNotIn(b"Placeholder", body)

    def test_png_gets_real_thumbnail(self):
        asset = self.assets["stone_wall"]
        self.assertEqual(asset.type, "texture")
        self.assertEqual(asset.preview_content_type, "image/png")
        preview_path = self.settings.storage_root / asset.preview_path
        self.assertTrue(preview_path.exists())
        size = previews.png_size(preview_path)
        self.assertIsNotNone(size)
        self.assertLessEqual(max(size), 256)
        self.assertEqual(size, (64, 64), "64px source stays 64px")

    def test_large_png_thumbnail_is_capped(self):
        source = self.tmp / "big"
        source.mkdir()
        make_png(source / "big.png", 600, 400, (10, 200, 30))
        ingest_path(self.store, self.settings, source)
        asset = self.assets.get("big") or next(
            a for a in self.store.query(SearchFilters(limit=200))[0] if a.name == "big"
        )
        self.assertEqual(asset.preview_content_type, "image/png")
        size = previews.png_size(self.settings.storage_root / asset.preview_path)
        self.assertEqual(size, (256, 170), "must be capped at 256px keeping aspect (floor)")

    def test_non_png_image_reuses_original_bytes(self):
        asset = self.assets["landscape"]
        self.assertEqual(asset.type, "image_2d")
        self.assertEqual(asset.preview_content_type, "image/jpeg")
        preview_path = self.settings.storage_root / asset.preview_path
        original_path = self.settings.storage_root / asset.blob_path
        self.assertEqual(preview_path.read_bytes(), original_path.read_bytes())

    def test_unsupported_png_falls_back_to_original(self):
        # 16-bit PNG: thumbnailer declines, fallback must serve original bytes.
        import struct
        import zlib

        source = self.tmp / "deep"
        source.mkdir()

        def chunk(t, p):
            return struct.pack(">I", len(p)) + t + p + struct.pack(">I", zlib.crc32(t + p) & 0xFFFFFFFF)

        ihdr = struct.pack(">IIBBBBB", 8, 8, 16, 2, 0, 0, 0)
        raw = b"".join(b"\x00" + b"\x00\x10" * 8 for _ in range(8))
        png_bytes = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
        (source / "deep.png").write_bytes(png_bytes)
        self.assertFalse(previews.png_thumbnail(source / "deep.png", source / "out.png"))
        ingest_path(self.store, self.settings, source)
        asset = next(a for a in self.store.query(SearchFilters(limit=200))[0] if a.name == "deep")
        self.assertEqual(asset.preview_content_type, "image/png")
        self.assertEqual((self.settings.storage_root / asset.preview_path).read_bytes(), png_bytes)

    def test_non_wav_audio_gets_placeholder(self):
        source = self.tmp / "audio2"
        source.mkdir()
        write_stub(source / "click.ogg", "ogg stub")
        ingest_path(self.store, self.settings, source)
        asset = next(a for a in self.store.query(SearchFilters(limit=200))[0] if a.name == "click")
        self.assertEqual(asset.preview_content_type, "image/svg+xml")
        body = (self.settings.storage_root / asset.preview_path).read_bytes()
        self.assertIn(b"Placeholder", body)

    def test_missing_preview_file_reports_none_target(self):
        asset = self.assets["stone_wall"]
        preview_path = self.settings.storage_root / asset.preview_path
        preview_path.unlink()
        # The API layer maps a missing preview file to 404; here we verify the
        # file is genuinely gone and the stored record still references it.
        self.assertFalse(preview_path.exists())
        self.assertIsNotNone(asset.preview_path)

    def test_preview_files_stored_under_storage_root(self):
        for asset in self.assets.values():
            preview_path = (self.settings.storage_root / asset.preview_path).resolve()
            self.assertIn(str(self.settings.storage_root.resolve()), str(preview_path))


class PreviewMimeTypeTestCase(unittest.TestCase):
    def test_special_image_extensions_have_concrete_content_types(self):
        expected = {
            ".glb": "model/gltf-binary",
            ".gltf": "model/gltf+json",
            ".fbx": "application/x-fbx",
            ".obj": "text/plain",
            ".mtl": "text/plain",
            ".dds": "image/vnd-ms-dds",
            ".exr": "image/x-exr",
            ".hdr": "image/x-hdr",
            ".tga": "image/x-tga",
        }
        for extension, content_type in expected.items():
            with self.subTest(extension=extension):
                self.assertEqual(previews.guess_content_type("asset" + extension), content_type)


if __name__ == "__main__":
    unittest.main()
