"""Unit tests for RRF fusion math and ranking helpers."""
import unittest

from app.search import SearchFilters, fts_or_tsquery, fts_rank_tokens, order_ids, rrf_fuse, vector_rank


class TestRrfFusion(unittest.TestCase):
    def test_score_formula(self):
        scores = rrf_fuse([["a", "b"], ["b", "c"]], k=60)
        self.assertAlmostEqual(scores["a"], 1 / 61)
        self.assertAlmostEqual(scores["b"], 1 / 61 + 1 / 62)
        self.assertAlmostEqual(scores["c"], 1 / 62)

    def test_appearing_in_both_branches_wins(self):
        scores = rrf_fuse([["x", "y"], ["x", "z"]], k=60)
        self.assertGreater(scores["x"], scores["y"])
        self.assertGreater(scores["x"], scores["z"])

    def test_deterministic_order_score_desc_id_asc(self):
        scores = {"b": 0.5, "a": 0.5, "c": 0.9}
        self.assertEqual(order_ids(scores), ["c", "a", "b"])

    def test_empty_rankings(self):
        self.assertEqual(rrf_fuse([], k=60), {})
        self.assertEqual(order_ids({}), [])


class TestFtsRank(unittest.TestCase):
    def test_more_matches_first_then_id_asc(self):
        texts = {
            "id2": "explosion fire burst",
            "id1": "explosion fire",
            "id3": "knight idle",
        }
        ranked = fts_rank_tokens(texts, "explosion fire burst")
        self.assertEqual(ranked, ["id2", "id1"])  # 3 matches then 2; id3 excluded

    def test_tie_break_by_id(self):
        texts = {"b": "fire", "a": "fire", "c": "fire"}
        self.assertEqual(fts_rank_tokens(texts, "fire"), ["a", "b", "c"])

    def test_case_insensitive_and_empty_query(self):
        self.assertEqual(fts_rank_tokens({"x": "EXPLOSION"}, "explosion"), ["x"])
        self.assertEqual(fts_rank_tokens({"x": "any"}, ""), [])

    def test_word_level_matching_not_substrings(self):
        # Regression (ASSE-2 round 1): substring matching let "fire" match
        # "firefly"/"infiretr". Both backends now use word-level tokens.
        self.assertEqual(fts_rank_tokens({"a": "firefly report"}, "fire"), [])
        self.assertEqual(fts_rank_tokens({"a": "the fire exits"}, "fire"), ["a"])
        self.assertEqual(fts_rank_tokens({"a": "fireflies in the garden"}, "fireflies"), ["a"])


class TestFtsOrTsquery(unittest.TestCase):
    def test_or_query_matches_sqlite_tokenizer(self):
        # Postgres branch builds its tsquery from the same tokenizer, with
        # OR semantics — no more plainto_tsquery AND divergence.
        self.assertEqual(fts_or_tsquery("fire explosion fire"), "fire | explosion")
        self.assertEqual(fts_or_tsquery("  Fire!!! "), "fire")

    def test_no_tokens_returns_none(self):
        self.assertIsNone(fts_or_tsquery(""))
        self.assertIsNone(fts_or_tsquery("!!! ??? ---"))


class TestVectorRank(unittest.TestCase):
    def test_orders_by_similarity_then_id(self):
        candidates = [
            ("id_b", [0.0, 1.0]),
            ("id_a", [0.0, 1.0]),
            ("id_c", [0.9, 0.1]),  # small positive similarity -> ranked last
        ]
        ranked = vector_rank(candidates, [0.0, 1.0])
        self.assertEqual(ranked, ["id_a", "id_b", "id_c"])

    def test_non_positive_similarity_excluded(self):
        candidates = [
            ("id_orth", [1.0, 0.0]),
            ("id_match", [0.0, 1.0]),
        ]
        ranked = vector_rank(candidates, [0.0, 1.0])
        self.assertEqual(ranked, ["id_match"])

    def test_skips_empty_vectors(self):
        ranked = vector_rank([("x", []), ("y", [1.0])], [1.0, 0.0])
        self.assertEqual(ranked, ["y"])


class TestSearchFilters(unittest.TestCase):
    def test_has_classic_filters(self):
        self.assertFalse(SearchFilters().has_classic_filters())
        self.assertTrue(SearchFilters(type="sfx").has_classic_filters())
        self.assertTrue(SearchFilters(min_size=1).has_classic_filters())
        self.assertTrue(SearchFilters(max_size=99).has_classic_filters())


if __name__ == "__main__":
    unittest.main()
