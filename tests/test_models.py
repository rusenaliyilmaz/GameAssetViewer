"""Unit tests for models: enums, pack normalization, canonical text fallback."""
import unittest

from app.models import (
    ASSET_TYPES,
    PERSPECTIVES,
    Asset,
    canonical_text,
    clean_tags,
    normalize_pack,
    resolve_perspective,
    slugify,
)


class TestEnums(unittest.TestCase):
    def test_exactly_ten_asset_types(self):
        self.assertEqual(len(ASSET_TYPES), 10)
        self.assertEqual(set(ASSET_TYPES), {
            "model_3d", "animation_3d", "material", "texture", "sprite",
            "ui_sprite", "image_2d", "vfx", "sfx", "audio_fx",
        })

    def test_perspective_values(self):
        self.assertEqual(set(PERSPECTIVES), {"none", "top_down", "side", "isometric", "front"})


class TestPackNormalization(unittest.TestCase):
    def test_string_pack(self):
        self.assertEqual(normalize_pack("Hero Pack"), {"id": "hero-pack", "name": "Hero Pack"})

    def test_object_pack_keeps_id(self):
        self.assertEqual(normalize_pack({"id": "env-pack", "name": "Environment Pack"}),
                         {"id": "env-pack", "name": "Environment Pack"})

    def test_object_pack_derives_id(self):
        self.assertEqual(normalize_pack({"name": "Dungeon Tiles"}),
                         {"id": "dungeon-tiles", "name": "Dungeon Tiles"})

    def test_empty_and_invalid(self):
        self.assertIsNone(normalize_pack(None))
        self.assertIsNone(normalize_pack(""))
        self.assertIsNone(normalize_pack({"name": "  "}))
        self.assertIsNone(normalize_pack(42))

    def test_slugify(self):
        self.assertEqual(slugify("Hero Pack!!"), "hero-pack")
        self.assertEqual(slugify("///"), "pack")


class TestTags(unittest.TestCase):
    def test_list_dedupe_case_insensitive(self):
        self.assertEqual(clean_tags(["Fire", "fire", " fire "]), ["Fire"])

    def test_comma_string(self):
        self.assertEqual(clean_tags("a, b;c"), ["a", "b", "c"])

    def test_invalid(self):
        self.assertEqual(clean_tags(42), [])


class TestPerspective(unittest.TestCase):
    def test_non_2d_forced_none(self):
        self.assertEqual(resolve_perspective("isometric", "model_3d"), "none")
        self.assertEqual(resolve_perspective("top_down", "sfx"), "none")

    def test_2d_valid(self):
        self.assertEqual(resolve_perspective("top_down", "sprite"), "top_down")
        self.assertEqual(resolve_perspective("front", "image_2d"), "front")

    def test_2d_invalid_falls_back_none(self):
        self.assertEqual(resolve_perspective("diagonal", "texture"), "none")


class TestCanonicalText(unittest.TestCase):
    def test_never_null_or_empty(self):
        text = canonical_text(name="", asset_type="", description="", style="", creator="",
                              engine="", perspective="none", pack=None, tags=[], meta=None)
        self.assertTrue(text)
        self.assertIsInstance(text, str)

    def test_empty_description_falls_back_to_name_and_type(self):
        text = canonical_text(name="Knight Sprite", asset_type="sprite", description="")
        self.assertIn("Knight", text)
        self.assertIn("sprite", text.lower())
        self.assertTrue(text.strip())

    def test_description_used_when_present(self):
        text = canonical_text(name="X", asset_type="vfx", description="explosion fire burst")
        self.assertIn("explosion", text)

    def test_includes_pack_style_creator_engine_tags(self):
        text = canonical_text(
            name="A", asset_type="texture", description="d", style="stylized",
            creator="Red Fortress", engine="Unity", perspective="top_down",
            pack={"id": "p", "name": "Hero Pack"}, tags=["stone"],
            meta={"resolution": "1024x1024", "depth_bits": 16},
        )
        for token in ("stylized", "Red Fortress", "Unity", "Hero Pack", "stone",
                      "top_down", "resolution", "1024x1024", "depth bits"):
            self.assertIn(token, text, token)
        self.assertNotIn(" 16", text + " ")  # pure numeric values are excluded


class TestAssetJson(unittest.TestCase):
    def test_to_json_contract_fields_and_urls(self):
        asset = Asset(id="abc123", name="N", type="sfx", content_hash="abc123")
        data = asset.to_json()
        for key in ("id", "name", "type", "description", "style", "creator", "engine",
                    "perspective", "size_bytes", "pack", "tags", "meta", "content_hash",
                    "preview_url", "original_url"):
            self.assertIn(key, data)
        self.assertEqual(data["preview_url"], "/api/assets/abc123/preview")
        self.assertEqual(data["original_url"], "/api/assets/abc123/original")
        # internal fields never leak
        self.assertNotIn("blob_path", data)
        self.assertNotIn("canonical_text", data)

    def test_from_row_parses_json_columns(self):
        asset = Asset.from_row({
            "id": "x", "name": "N", "type": "sfx",
            "pack": '{"id": "p", "name": "P"}',
            "tags": '["a"]', "meta": '{"k": "v"}',
            "size_bytes": "12",
        })
        self.assertEqual(asset.pack, {"id": "p", "name": "P"})
        self.assertEqual(asset.tags, ["a"])
        self.assertEqual(asset.meta, {"k": "v"})
        self.assertEqual(asset.size_bytes, 12)


if __name__ == "__main__":
    unittest.main()
