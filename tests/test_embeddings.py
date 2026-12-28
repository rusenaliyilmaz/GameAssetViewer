"""Unit tests for embedding backends and provider configuration."""
import os
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app import embeddings


class TestEmbeddings(unittest.TestCase):
    def test_deterministic_across_calls(self):
        a = embeddings.embed_text("explosion fire burst", dim=64)
        b = embeddings.embed_text("explosion fire burst", dim=64)
        self.assertEqual(a, b)

    def test_normalized_length_and_norm(self):
        vec = embeddings.embed_text("hello world", dim=256)
        self.assertEqual(len(vec), 256)
        norm = sum(x * x for x in vec) ** 0.5
        self.assertAlmostEqual(norm, 1.0, places=9)

    def test_empty_text_zero_vector(self):
        vec = embeddings.embed_text("", dim=32)
        self.assertEqual(vec, [0.0] * 32)
        self.assertEqual(embeddings.cosine_similarity(vec, embeddings.embed_text("x", 32)), 0.0)

    def test_similar_texts_rank_above_unrelated(self):
        query = embeddings.embed_text("explosion fire burst", dim=128)
        similar = embeddings.embed_text("explosion fire burst effect", dim=128)
        unrelated = embeddings.embed_text("knight sprite character idle", dim=128)
        self.assertGreater(
            embeddings.cosine_similarity(query, similar),
            embeddings.cosine_similarity(query, unrelated),
        )

    def test_dot_equals_cosine_for_normalized(self):
        a = embeddings.embed_text("stone wall texture", dim=64)
        b = embeddings.embed_text("stone texture", dim=64)
        self.assertAlmostEqual(embeddings.dot(a, b), embeddings.cosine_similarity(a, b), places=9)

    def test_blob_roundtrip(self):
        vec = embeddings.embed_text("roundtrip", dim=16)
        self.assertEqual(embeddings.from_blob(embeddings.to_blob(vec)), vec)
        self.assertEqual(embeddings.from_blob(""), [])
        self.assertEqual(embeddings.from_blob(None), [])

    def test_gemma_query_uses_search_prompt_and_truncation(self):
        settings = SimpleNamespace(
            embedding_dim=256,
            embedding_backend="gemma",
            embedding_model="google/embeddinggemma-2",
        )
        with patch("app.embeddings._gemma_embed_text", return_value=[0.0] * 256) as embed:
            embeddings.embed_query("rock", settings)
            embed.assert_called_once_with("rock", 256, "google/embeddinggemma-2", "SearchQuery")

    def test_gemma_documents_encode_as_one_configured_batch(self):
        settings = SimpleNamespace(
            embedding_dim=256,
            embedding_backend="gemma",
            embedding_model="google/embeddinggemma-2",
            embedding_batch_size=2,
        )
        encoder = Mock()
        encoder.encode.return_value = [[1.0, 0.0], [0.0, 1.0]]
        with patch("app.embeddings._load_gemma", return_value=encoder) as load:
            vectors = embeddings.embed_documents(["oak tree", "rock model"], settings)
        self.assertEqual(vectors, [[1.0, 0.0], [0.0, 1.0]])
        load.assert_called_once_with("google/embeddinggemma-2")
        encoder.encode.assert_called_once_with(
            ["oak tree", "rock model"],
            normalize_embeddings=True,
            truncate_dim=256,
            batch_size=2,
            show_progress_bar=False,
            prompt_name="Document",
        )

    def test_gemma_rejects_unsupported_dimension(self):
        with self.assertRaises(ValueError):
            embeddings.embed_text("rock", dim=64, backend="gemma")

    @unittest.skipUnless(
        os.environ.get("ASSETINDEXER_GEMMA_INTEGRATION") == "1",
        "set ASSETINDEXER_GEMMA_INTEGRATION=1 to download/run Gemma",
    )
    def test_gemma_rock_matches_cobblestone_semantically(self):
        settings = SimpleNamespace(
            embedding_dim=256,
            embedding_backend="gemma",
            embedding_model="google/embeddinggemma-2",
        )
        query = embeddings.embed_query("rock", settings)
        cobblestone = embeddings.embed_document(
            "Seamless cobblestone ground texture, tileable on all edges. stone",
            settings,
        )
        unrelated = embeddings.embed_document("Rusted knight character idle animation", settings)
        self.assertEqual(len(query), 256)
        self.assertGreater(
            embeddings.cosine_similarity(query, cobblestone),
            embeddings.cosine_similarity(query, unrelated),
        )


if __name__ == "__main__":
    unittest.main()
