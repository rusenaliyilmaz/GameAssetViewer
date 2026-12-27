"""Ingestion tests against the SQLite fallback store (stdlib only).

Covers: all ten asset types, sidecar metadata, perspective enforcement,
derived meta, pack normalization, content-hash identity/dedupe, idempotent
duplicate ingestion (no embedding recompute), dry-run, invalid sidecars,
symlink confinement, relative-root classification and the single-file
known-extension policy.
"""
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from app import embeddings
from app.config import Settings
from app.ingest import OutsideRootError, ingest_file, ingest_path
from app.models import ASSET_TYPES
from app.search import SearchFilters
from app.store.sqlite_store import SqliteAssetStore
from tests.helpers import build_sample_library


class IngestTestCase(unittest.TestCase):
    def make_store(self, tmp: Path) -> SqliteAssetStore:
        storage_root = tmp / "storage"
        settings = Settings(embedding_backend="hash", storage_root=storage_root, embedding_dim=64)
        store = SqliteAssetStore(settings)
        store.init_schema()
        self.addCleanup(store.close)
        return store

    def test_all_ten_asset_types_ingested(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            store = self.make_store(tmp)
            report = ingest_path(store, Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64), library)
            self.assertEqual(report["errors"], [])
            items, total = store.query(SearchFilters(limit=200))
            self.assertEqual(total, len(items))
            types_present = {asset.type for asset in items}
            self.assertEqual(types_present, set(ASSET_TYPES), "all ten contract types must be ingestible")

    def test_sample_library_counts_and_dedupe(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, library)
            # 13 asset files; hero_copy.fbx duplicates hero bytes -> 12 assets.
            # The duplicate has different (missing) sidecar metadata, so it is
            # a deterministic first-write-wins collision skip.
            self.assertEqual(report["ingested"], 12, report)
            self.assertEqual(report["scanned"], 13)
            self.assertEqual(report["skipped"], 1)
            self.assertEqual(report["updated"], 0)
            collision_warnings = [w for w in report["warnings"] if w["kind"] == "collision"]
            self.assertEqual(len(collision_warnings), 1)

    def test_idempotent_duplicate_ingestion_no_reembed(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            first = ingest_path(store, settings, library)
            self.assertEqual(first["ingested"], 12)

            calls = []
            original = embeddings.embed_text

            def spy(text, dim=embeddings.DEFAULT_DIM):
                calls.append(text)
                return original(text, dim)

            embeddings.embed_text = spy
            try:
                second = ingest_path(store, settings, library)
            finally:
                embeddings.embed_text = original
            self.assertEqual(second["ingested"], 0)
            self.assertEqual(second["skipped"], 13, "all 13 files must skip on re-ingest")
            self.assertEqual(second["updated"], 0)
            self.assertEqual(calls, [], "unchanged assets must not recompute embeddings")
            items, total = store.query(SearchFilters(limit=200))
            self.assertEqual(total, 12)

    def test_sidecar_fields_and_perspective_enforcement(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            ingest_path(store, settings, library)
            items, _ = store.query(SearchFilters(limit=200))
            hero = next(a for a in items if a.name == "Hero Character")
            self.assertEqual(hero.type, "model_3d")
            self.assertEqual(hero.description, "Stylized human hero model with rig")
            self.assertEqual(hero.style, "stylized")
            self.assertEqual(hero.creator, "Red Fortress")
            self.assertEqual(hero.engine, "Unity")
            self.assertEqual(hero.perspective, "none", "non-2D type must force perspective=none")
            self.assertEqual(hero.pack, {"id": "hero-pack", "name": "Hero Pack"})
            self.assertIn("character", hero.tags)
            self.assertEqual(hero.meta.get("polycount"), 12000)

            brick = next(a for a in items if a.name == "Brick Wall")
            self.assertEqual(brick.pack, {"id": "env-pack", "name": "Environment Pack"})

    def test_image_dir_heuristics(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            ingest_path(store, settings, library)
            items, _ = store.query(SearchFilters(limit=200))
            by_name = {a.name: a for a in items}
            self.assertEqual(by_name["stone_wall"].type, "texture")
            self.assertEqual(by_name["knight_sprite"].type, "sprite")
            self.assertEqual(by_name["heart"].type, "ui_sprite")
            self.assertEqual(by_name["landscape"].type, "image_2d")
            self.assertEqual(by_name["explosion"].type, "sfx")
            self.assertEqual(by_name["battle_theme"].type, "audio_fx")

    def test_derived_meta_png_and_wav(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            ingest_path(store, settings, library)
            items, _ = store.query(SearchFilters(limit=200))
            by_name = {a.name: a for a in items}
            stone = by_name["stone_wall"]
            self.assertEqual(stone.meta.get("width"), 64)
            self.assertEqual(stone.meta.get("height"), 64)
            explosion = by_name["explosion"]
            self.assertEqual(explosion.meta.get("format"), "wav")
            self.assertEqual(explosion.meta.get("channels"), 1)
            self.assertEqual(explosion.meta.get("sample_rate"), 8000)
            self.assertAlmostEqual(explosion.meta.get("duration_seconds"), 0.3, places=2)
            theme = by_name["battle_theme"]
            self.assertEqual(theme.meta.get("channels"), 2)

    def test_empty_description_still_indexed(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            ingest_path(store, settings, library)
            items, _ = store.query(SearchFilters(limit=200))
            brick = next(a for a in items if a.name == "Brick Wall")
            self.assertEqual(brick.description, "")
            self.assertTrue(brick.canonical_text.strip())
            self.assertIn("Brick", brick.canonical_text)
            self.assertIn("material", brick.canonical_text.lower())

    def test_unknown_extension_ignored_and_invalid_sidecar_warns(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            source = tmp / "src"
            source.mkdir()
            (source / "good.obj").write_text("obj", encoding="utf-8")
            (source / "good.obj.json").write_text("{not json", encoding="utf-8")
            (source / "notes.txt").write_text("ignore", encoding="utf-8")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, source)
            self.assertEqual(report["scanned"], 1)  # notes.txt ignored
            self.assertEqual(report["ingested"], 1)
            self.assertEqual(len(report["warnings"]), 1)
            self.assertEqual(report["warnings"][0]["kind"], "sidecar")
            # paths are reported resolved (symlink/normalization safety)
            self.assertEqual(Path(report["warnings"][0]["path"]).resolve(),
                             (source / "good.obj").resolve())
            # asset still ingested despite the broken sidecar
            items, total = store.query(SearchFilters(limit=100))
            self.assertEqual(total, 1)
            self.assertEqual(items[0].name, "good")

    def test_dry_run_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            library = build_sample_library(tmp / "library")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, library, dry_run=True)
            self.assertEqual(report["ingested"], 12)
            self.assertEqual(report["skipped"], 1, "in-run duplicate must be counted as skip")
            items, total = store.query(SearchFilters(limit=200))
            self.assertEqual(total, 0)
            self.assertFalse((tmp / "storage" / "blobs").exists())

    def test_metadata_change_updates_without_new_asset(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            source = tmp / "src"
            source.mkdir()
            asset_file = source / "orb.obj"
            asset_file.write_text("orb v1", encoding="utf-8")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            first, _ = ingest_file(store, settings, asset_file, source)
            self.assertEqual(first, "ingested")
            asset_file.write_text("orb v2 changed", encoding="utf-8")
            second, _ = ingest_file(store, settings, asset_file, source)
            self.assertEqual(second, "ingested")  # new content hash -> new asset (versioned identity)
            # same bytes, changed sidecar -> update in place
            (source / "orb.obj.meta.json").write_text(json.dumps({"style": "neon"}), encoding="utf-8")
            third, _ = ingest_file(store, settings, asset_file, source)
            self.assertEqual(third, "updated")
            items, total = store.query(SearchFilters(limit=200))
            self.assertEqual(total, 2)  # two content versions, no duplicate for metadata change


class IngestPathSafetyTestCase(unittest.TestCase):
    """Round-2 regression tests: symlink confinement, relative roots and the
    single-file known-extension policy (ASSE-1 review findings)."""

    def make_store(self, tmp: Path) -> SqliteAssetStore:
        settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
        store = SqliteAssetStore(settings)
        store.init_schema()
        self.addCleanup(store.close)
        return store

    def test_outward_file_symlink_skipped_in_directory_ingest(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            root = tmp / "library"
            root.mkdir()
            (root / "good.obj").write_text("good asset", encoding="utf-8")
            outside = tmp / "outside"
            outside.mkdir()
            secret = outside / "secret.obj"
            secret.write_text("TOPSECRET bytes", encoding="utf-8")
            try:
                os.symlink(secret, root / "linked.obj")
            except (OSError, NotImplementedError):
                self.skipTest("symlinks not supported on this platform")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, root)
            self.assertEqual(report["ingested"], 1, report)
            self.assertEqual(report["scanned"], 1, "outward symlink must not be scanned")
            secret_hash = hashlib.sha256(b"TOPSECRET bytes").hexdigest()
            self.assertIsNone(store.get_by_content_hash(secret_hash))
            items, total = store.query(SearchFilters(limit=10))
            self.assertEqual(total, 1)
            self.assertEqual(items[0].name, "good")

    def test_inward_symlink_still_ingested(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            root = tmp / "library"
            root.mkdir()
            real = root / "real.obj"
            real.write_text("inward asset", encoding="utf-8")
            try:
                os.symlink(real, root / "alias.obj")
            except (OSError, NotImplementedError):
                self.skipTest("symlinks not supported on this platform")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, root)
            # both names ingest; identical bytes dedupe to one content asset
            self.assertEqual(report["ingested"], 1, report)
            self.assertEqual(report["scanned"], 2)

    def test_single_outward_symlink_file_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            root = tmp / "library"
            root.mkdir()
            outside = tmp / "outside"
            outside.mkdir()
            secret = outside / "secret.obj"
            secret.write_text("TOPSECRET bytes", encoding="utf-8")
            try:
                os.symlink(secret, root / "linked.obj")
            except (OSError, NotImplementedError):
                self.skipTest("symlinks not supported on this platform")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, root / "linked.obj")
            self.assertEqual(report["ingested"], 0)
            self.assertEqual(len(report["errors"]), 1)
            self.assertIn("outside the ingest root", report["errors"][0]["error"])
            items, total = store.query(SearchFilters(limit=10))
            self.assertEqual(total, 0)

    def test_direct_ingest_file_outside_root_raises(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            root = tmp / "library"
            root.mkdir()
            outside = tmp / "outside"
            outside.mkdir()
            secret = outside / "secret.obj"
            secret.write_text("TOPSECRET bytes", encoding="utf-8")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            with self.assertRaises(OutsideRootError):
                ingest_file(store, settings, secret, root)
            items, total = store.query(SearchFilters(limit=10))
            self.assertEqual(total, 0)

    def test_outward_sidecar_symlink_is_not_read(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            root = tmp / "library"
            root.mkdir()
            (root / "good.obj").write_text("good asset", encoding="utf-8")
            outside = tmp / "outside"
            outside.mkdir()
            (outside / "secret.json").write_text(json.dumps({"style": "secret"}), encoding="utf-8")
            try:
                os.symlink(outside / "secret.json", root / "good.obj.meta.json")
            except (OSError, NotImplementedError):
                self.skipTest("symlinks not supported on this platform")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, root)
            self.assertEqual(report["ingested"], 1, report)
            items, total = store.query(SearchFilters(limit=10))
            self.assertEqual(total, 1)
            self.assertEqual(items[0].style, "")
            self.assertTrue(any("outside" in warning["message"] for warning in report["warnings"]))

    def test_relative_root_classification_uses_ingest_relative_dirs(self):
        # Regression (ASSE-1 round 1): with a relative root, classification
        # used to inspect the ABSOLUTE ancestors of the cwd. An ancestor
        # directory named "ui_playground" must not leak "ui" into the
        # heuristics; only ingest-relative dirs count.
        old_cwd = os.getcwd()
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                tmp = Path(tmp_dir)
                work = tmp / "ui_playground" / "work"
                samples = work / "samples"
                samples.mkdir(parents=True)
                (samples / "heart.png").write_bytes(b"\x89PNG\r\n\x1a\nstub-not-really")
                (samples / "ui").mkdir()
                (samples / "ui" / "crosshair.png").write_bytes(b"\x89PNG\r\n\x1a\nstub-ui")
                settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
                store = self.make_store(tmp)
                os.chdir(tmp)
                report = ingest_path(store, settings, Path("ui_playground/work/samples"))
                self.assertEqual(report["errors"], [])
                items, total = store.query(SearchFilters(limit=10))
                self.assertEqual(total, 2)
                by_name = {asset.name: asset for asset in items}
                self.assertEqual(by_name["heart"].type, "image_2d",
                                 "absolute ancestor 'ui_playground' must not classify as ui_sprite")
                self.assertEqual(by_name["crosshair"].type, "ui_sprite",
                                 "ingest-relative ui/ dir must still classify as ui_sprite")
        finally:
            os.chdir(old_cwd)

    def test_single_unknown_extension_file_rejected(self):
        # Regression (ASSE-1 round 1): notes.txt used to silently ingest as
        # model_3d. Single-file ingestion must apply the known-extension
        # policy and report an error instead.
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            source = tmp / "src"
            source.mkdir()
            notes = source / "notes.txt"
            notes.write_text("ignore me", encoding="utf-8")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, notes)
            self.assertEqual(report["ingested"], 0)
            self.assertEqual(report["updated"], 0)
            self.assertEqual(len(report["errors"]), 1)
            self.assertIn("unsupported extension", report["errors"][0]["error"])
            items, total = store.query(SearchFilters(limit=10))
            self.assertEqual(total, 0)

    def test_single_known_extension_file_still_ingests(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp = Path(tmp_dir)
            source = tmp / "src"
            source.mkdir()
            asset = source / "orb.obj"
            asset.write_text("single orb", encoding="utf-8")
            settings = Settings(embedding_backend="hash", storage_root=tmp / "storage", embedding_dim=64)
            store = self.make_store(tmp)
            report = ingest_path(store, settings, asset)
            self.assertEqual(report["ingested"], 1, report)
            items, total = store.query(SearchFilters(limit=10))
            self.assertEqual(total, 1)
            self.assertEqual(items[0].name, "orb")


if __name__ == "__main__":
    unittest.main()
