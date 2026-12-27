"""Hybrid search integration tests against the SQLite fallback store.

Covers: classic filter combinations, filter-first ordering, deterministic
hybrid ranking (RRF fusion of FTS + vector branches), empty-description
fallback search, pagination and facets.
"""
import tempfile
import unittest
from pathlib import Path

from app.config import Settings
from app.ingest import ingest_path
from app.search import SearchFilters, fts_rank_tokens, order_ids, rrf_fuse, vector_rank
from app.store.sqlite_store import SqliteAssetStore
from tests.helpers import build_sample_library


class HybridSearchTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.library = build_sample_library(self.tmp / "library")
        self.settings = Settings(embedding_backend="hash", storage_root=self.tmp / "storage", embedding_dim=64)
        self.store = SqliteAssetStore(self.settings)
        self.store.init_schema()
        self.addCleanup(self.store.close)
        ingest_path(self.store, self.settings, self.library)

    # -- classic filters ---------------------------------------------------
    def test_filter_by_type(self):
        items, total = self.store.query(SearchFilters(type="sfx", limit=100))
        self.assertGreaterEqual(total, 1)
        self.assertTrue(all(asset.type == "sfx" for asset in items))

    def test_filter_by_style_creator_engine(self):
        items, total = self.store.query(SearchFilters(style="stylized", limit=100))
        self.assertEqual(total, 1)
        self.assertEqual(items[0].name, "Hero Character")
        items, total = self.store.query(SearchFilters(creator="Red Fortress", limit=100))
        self.assertEqual(total, 2)
        items, total = self.store.query(SearchFilters(engine="Unity", limit=100))
        self.assertEqual(total, 1)

    def test_filter_by_perspective(self):
        items, total = self.store.query(SearchFilters(perspective="none", limit=200))
        self.assertEqual(total, 12, "all assets in the sample library are perspective=none")
        items, total = self.store.query(SearchFilters(perspective="top_down", limit=200))
        self.assertEqual(total, 0)

    def test_filter_by_pack_name_and_id(self):
        items, total = self.store.query(SearchFilters(pack="Hero Pack", limit=100))
        self.assertEqual(total, 1)
        self.assertEqual(items[0].name, "Hero Character")
        items, total = self.store.query(SearchFilters(pack="hero-pack", limit=100))
        self.assertEqual(total, 1, "pack id must match too")
        items, total = self.store.query(SearchFilters(pack="env-pack", limit=100))
        self.assertEqual(total, 1)
        self.assertEqual(items[0].name, "Brick Wall")

    def test_filter_by_size_range(self):
        items, total = self.store.query(SearchFilters(min_size=10**9, limit=100))
        self.assertEqual(total, 0)
        items_all, total_all = self.store.query(SearchFilters(limit=200))
        self.assertEqual(total_all, 12)
        sizes = sorted(asset.size_bytes for asset in items_all)
        mid = sizes[len(sizes) // 2]
        items, total = self.store.query(SearchFilters(min_size=mid, limit=200))
        self.assertEqual(total, len(sizes) - sizes.index(mid))
        items, total = self.store.query(SearchFilters(max_size=mid, limit=200))
        self.assertEqual(total, sizes.index(mid) + 1)

    def test_combined_filters(self):
        items, total = self.store.query(
            SearchFilters(type="material", style="realistic", creator="Red Fortress",
                          pack="env-pack", limit=100)
        )
        self.assertEqual(total, 1)
        self.assertEqual(items[0].name, "Brick Wall")
        items, total = self.store.query(
            SearchFilters(type="material", style="stylized", limit=100)
        )
        self.assertEqual(total, 0, "contradictory combination must be empty")

    # -- hybrid ranking ------------------------------------------------------
    def test_hybrid_query_ranks_best_match_first(self):
        items, total = self.store.query(SearchFilters(q="explosion", limit=100))
        self.assertGreater(total, 0)
        names = [asset.name for asset in items]
        self.assertEqual(names[0], "explosion", "exact-name asset must rank first")

    def test_hybrid_ranking_is_deterministic(self):
        first = self.store.query(SearchFilters(q="explosion fire", limit=100))
        second = self.store.query(SearchFilters(q="explosion fire", limit=100))
        self.assertEqual([a.id for a in first[0]], [a.id for a in second[0]])
        self.assertEqual(first[1], second[1])

    def test_rrf_fusion_prefers_assets_in_both_branches(self):
        # Build an asset whose canonical text matches the query in both the
        # FTS branch and the vector branch; a partial-match asset trails it.
        from app.ingest import ingest_file

        source = self.tmp / "extra"
        source.mkdir()
        (source / "alpha.obj").write_text("alpha", encoding="utf-8")
        (source / "alpha.obj.meta.json").write_text(
            '{"name": "Alpha", "description": "fire explosion burst blast", "tags": ["fire"]}',
            encoding="utf-8",
        )
        (source / "beta.obj").write_text("beta", encoding="utf-8")
        (source / "beta.obj.meta.json").write_text(
            '{"name": "Beta", "description": "fire extinguisher safety", "tags": []}',
            encoding="utf-8",
        )
        ingest_file(self.store, self.settings, source / "alpha.obj", source)
        ingest_file(self.store, self.settings, source / "beta.obj", source)
        items, total = self.store.query(SearchFilters(q="fire explosion burst", limit=100))
        self.assertEqual(items[0].name, "Alpha")

    def test_tie_break_is_asset_id_asc(self):
        # Two files with different bytes but identical canonical text produce
        # identical branch scores; ordering must fall back to asset_id ASC.
        from app.ingest import ingest_file

        source = self.tmp / "ties"
        source.mkdir()
        sidecar = '{"name": "Twin", "description": "mystery box", "type": "vfx"}'
        (source / "twin_a.obj").write_text("bytes A", encoding="utf-8")
        (source / "twin_a.obj.meta.json").write_text(sidecar, encoding="utf-8")
        (source / "twin_b.obj").write_text("bytes B different", encoding="utf-8")
        (source / "twin_b.obj.meta.json").write_text(sidecar, encoding="utf-8")
        ingest_file(self.store, self.settings, source / "twin_a.obj", source)
        ingest_file(self.store, self.settings, source / "twin_b.obj", source)
        items, total = self.store.query(SearchFilters(q="mystery box", limit=100))
        twin_ids = sorted(a.id for a in items if a.name == "Twin")
        ordered = [a.id for a in items if a.name == "Twin"]
        self.assertEqual(ordered, twin_ids, "ties must be ordered by asset_id ASC")
        self.assertEqual(ordered[0], min(ordered))

    def test_empty_description_fallback_search(self):
        # Brick Wall has an empty description; it must still be findable by
        # name and type.
        items, total = self.store.query(SearchFilters(q="Brick Wall material", limit=100))
        names = [asset.name for asset in items]
        self.assertIn("Brick Wall", names)

    def test_query_without_lexical_matches_returns_exact_cosine_order(self):
        # Round-2 semantics (ASSE-2 review): the vector branch has no lexical
        # gate, so a token-less query is answered by the exact-cosine ranking
        # over the whole filtered set (most similar first), and `total` is the
        # exact number of positive-cosine candidates. The round-1 gate made
        # such queries return [].
        from app import embeddings

        query = "zzzqqqxx nonexistent"
        items, total = self.store.query(SearchFilters(q=query, limit=200))
        listing, listing_total = self.store.query(SearchFilters(limit=200))
        self.assertEqual(listing_total, 12)
        query_vector = embeddings.embed_text(query, self.settings.embedding_dim)
        expected: list[tuple[float, str]] = []
        for asset in listing:
            similarity = sum(
                a * b for a, b in zip(
                    query_vector,
                    embeddings.embed_text(asset.canonical_text, self.settings.embedding_dim),
                )
            )
            if similarity > 0:
                expected.append((similarity, asset.id))
        expected.sort(key=lambda item: (-item[0], item[1]))
        self.assertEqual([asset.id for asset in items], [asset_id for _, asset_id in expected])
        self.assertEqual(total, len(expected))
        self.assertGreater(total, 0, "exact cosine over the filtered set is never silently empty")

    def test_query_with_empty_filtered_set_returns_zero(self):
        # Classic filters that exclude everything must yield an empty result
        # for both branches, with an exact zero total.
        items, total = self.store.query(SearchFilters(q="explosion", min_size=10**12, limit=100))
        self.assertEqual(total, 0)
        self.assertEqual(items, [])

    def test_filters_apply_before_retrieval(self):
        # A type filter must exclude vector/FTS matches of other types.
        items, total = self.store.query(SearchFilters(q="explosion", type="audio_fx", limit=100))
        self.assertTrue(all(asset.type == "audio_fx" for asset in items))

    # -- pagination ----------------------------------------------------------
    def test_pagination(self):
        page1, total = self.store.query(SearchFilters(limit=5, offset=0))
        page2, total2 = self.store.query(SearchFilters(limit=5, offset=5))
        self.assertEqual(total, total2)
        self.assertEqual(len(page1), 5)
        ids1 = {a.id for a in page1}
        ids2 = {a.id for a in page2}
        self.assertFalse(ids1 & ids2, "pages must not overlap")

    def test_list_order_without_query_is_deterministic(self):
        first, _ = self.store.query(SearchFilters(limit=200))
        second, _ = self.store.query(SearchFilters(limit=200))
        self.assertEqual([a.id for a in first], [a.id for a in second])
        names = [a.name.lower() for a in first]
        self.assertEqual(names, sorted(names))

    # -- round-2 regressions: exact totals, ungated vector branch ------------
    def test_total_and_pages_not_capped_by_branch_limit(self):
        # Regression (ASSE-2 round 1): with search_branch_limit=2 and five
        # matches, total was 2 and offset=2 returned []. Both branches must
        # run over the full filtered set: exact total, every page reachable.
        settings = Settings(embedding_backend="hash", storage_root=self.tmp / "storage", embedding_dim=64,
                            search_branch_limit=2)
        store = SqliteAssetStore(settings)
        self.addCleanup(store.close)
        store.init_schema()
        ingest_path(store, settings, self.library)

        page_limit = 2
        seen: list[str] = []
        total = None
        offset = 0
        while True:
            items, current_total = store.query(
                SearchFilters(q="explosion", limit=page_limit, offset=offset)
            )
            if total is None:
                total = current_total
            else:
                self.assertEqual(current_total, total, "total must be stable across pages")
            self.assertGreater(total, page_limit,
                               "sample query must produce more matches than the branch limit")
            if not items:
                break
            seen.extend(asset.id for asset in items)
            offset += page_limit
            if offset >= total:
                break
        self.assertEqual(len(seen), total, "pages must cover the full result set")
        self.assertEqual(len(set(seen)), total, "no duplicates across pages")
        # The lexical best match still ranks first (ranking unchanged).
        first_page, _ = store.query(SearchFilters(q="explosion", limit=page_limit, offset=0))
        self.assertEqual(first_page[0].name, "explosion")

    def test_vector_branch_matches_without_lexical_overlap(self):
        # Regression (ASSE-2 round 1): the vector branch was gated by lexical
        # predicates, so it was not an independent branch. An asset whose
        # embedding aligns with the query but whose canonical text shares no
        # query token must be found by the vector branch alone.
        from app import embeddings

        query = "quantum flux"
        record = {
            "id": "vector_only_asset",
            "content_hash": "vector_only_asset",
            "name": "Vector Only",
            "type": "vfx",
            "description": "",
            "style": "",
            "creator": "",
            "engine": "",
            "perspective": "none",
            "size_bytes": 1,
            "tags": [],
            "meta": {},
            "source_path": "",
            "blob_content_type": "application/octet-stream",
            "canonical_text": "completely unrelated words here",
            "meta_fingerprint": "fp-vector-only",
            "embedding": embeddings.embed_text(query, self.settings.embedding_dim),
            "blob_path": "blobs/none/none",
        }
        self.store.upsert(record)
        items, total = self.store.query(SearchFilters(q=query, limit=100))
        ids = [asset.id for asset in items]
        self.assertIn("vector_only_asset", ids,
                      "vector branch must match on cosine alone, without shared tokens")
        self.assertEqual(ids[0], "vector_only_asset", "cosine 1.0 must rank first")
        self.assertGreaterEqual(total, 1)

    # -- facets ---------------------------------------------------------------
    def test_facets(self):
        facets = self.store.facets()
        self.assertIn("model_3d", facets["types"])
        self.assertIn("audio_fx", facets["types"])
        self.assertIn("stylized", facets["styles"])
        self.assertIn("Red Fortress", facets["creators"])
        self.assertIn("Unity", facets["engines"])
        self.assertIn("none", facets["perspectives"])
        pack_ids = {p["id"] for p in facets["packs"]}
        self.assertIn("hero-pack", pack_ids)
        self.assertIn("env-pack", pack_ids)


if __name__ == "__main__":
    unittest.main()
