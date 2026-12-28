"""Unit tests for embedding backends and provider configuration."""
import io
import json
import os
import unittest
import urllib.error
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app import embeddings


class _HTTPResponse:
    def __init__(self, body):
        self.body = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self):
        return self.body


def _omlx_settings(**overrides):
    values = {
        "embedding_dim": 256,
        "embedding_backend": "omlx",
        "embedding_model": "embeddinggemma-2-mxfp8",
        "embedding_batch_size": 2,
        "embedding_base_url": "http://127.0.0.1:7650/v1",
        "embedding_api_key": "test-key",
        "embedding_timeout_seconds": 12.5,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _vector(first=1.0, second=0.0):
    return [first, second] + [0.0] * 254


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

    def test_omlx_documents_use_configured_batch_auth_and_prompt(self):
        settings = _omlx_settings()
        response = _HTTPResponse({
            "data": [
                {"index": 1, "embedding": _vector(0.0, 1.0)},
                {"index": 0, "embedding": _vector(3.0, 4.0)},
            ]
        })
        with patch("app.embeddings.urllib.request.urlopen", return_value=response) as urlopen:
            vectors = embeddings.embed_documents(["oak tree", "rock model"], settings)

        request = urlopen.call_args.args[0]
        self.assertEqual(urlopen.call_args.kwargs, {"timeout": 12.5})
        self.assertEqual(request.full_url, "http://127.0.0.1:7650/v1/embeddings")
        self.assertEqual(request.unredirected_hdrs.get("Authorization"), "Bearer test-key")
        payload = json.loads(request.data)
        self.assertEqual(payload, {
            "model": "embeddinggemma-2-mxfp8",
            "input": [
                "title: none | text: oak tree",
                "title: none | text: rock model",
            ],
            "dimensions": 256,
            "encoding_format": "float",
        })
        self.assertEqual(vectors[0][:2], [0.6, 0.8])
        self.assertEqual(vectors[1][:2], [0.0, 1.0])

    def test_omlx_query_uses_search_prompt_and_splits_large_batches(self):
        settings = _omlx_settings(embedding_batch_size=2)
        first = _HTTPResponse({"data": [
            {"index": 0, "embedding": _vector()},
            {"index": 1, "embedding": _vector()},
        ]})
        second = _HTTPResponse({"data": [{"index": 0, "embedding": _vector()}]})
        with patch("app.embeddings.urllib.request.urlopen", side_effect=[first, second]) as urlopen:
            vectors = embeddings.embed_documents(["one", "two", "three"], settings)
        self.assertEqual(len(vectors), 3)
        payloads = [json.loads(call.args[0].data) for call in urlopen.call_args_list]
        self.assertEqual([len(payload["input"]) for payload in payloads], [2, 1])
        self.assertEqual(payloads[0]["input"], [
            "title: none | text: one",
            "title: none | text: two",
        ])

        query_response = _HTTPResponse({"data": [{"index": 0, "embedding": _vector()}]})
        with patch("app.embeddings.urllib.request.urlopen", return_value=query_response) as urlopen:
            embeddings.embed_query("rock", settings)
        query_payload = json.loads(urlopen.call_args.args[0].data)
        self.assertEqual(query_payload["input"], ["task: search result | query: rock"])

    def test_omlx_zero_vector_is_preserved_as_non_matching(self):
        settings = _omlx_settings()
        response = _HTTPResponse({"data": [{"index": 0, "embedding": [0.0] * 256}]})
        with patch("app.embeddings.urllib.request.urlopen", return_value=response):
            vector = embeddings.embed_document("empty", settings)
        self.assertEqual(vector, [0.0] * 256)

    def test_omlx_direct_call_uses_provider_default_model(self):
        response = _HTTPResponse({"data": [{"index": 0, "embedding": _vector()}]})
        with patch("app.embeddings.urllib.request.urlopen", return_value=response) as urlopen:
            embeddings.embed_text(
                "rock", dim=256, backend="omlx", prompt_name="Document"
            )
        payload = json.loads(urlopen.call_args.args[0].data)
        self.assertEqual(payload["model"], "embeddinggemma-2-mxfp8")

    def test_omlx_extreme_finite_vectors_are_normalized_without_underflow(self):
        settings = _omlx_settings()
        for value in (1e308, 1e-300):
            with self.subTest(value=value):
                response = _HTTPResponse({"data": [{
                    "index": 0,
                    "embedding": [value] + [0.0] * 255,
                }]})
                with patch("app.embeddings.urllib.request.urlopen", return_value=response):
                    vector = embeddings.embed_document("extreme", settings)
                self.assertEqual(vector[0], 1.0)
                self.assertTrue(all(component == 0.0 for component in vector[1:]))

    def test_omlx_rejects_malformed_batches(self):
        cases = {
            "wrong count": {"data": []},
            "bad index": {"data": [
                {"index": 2, "embedding": _vector()},
                {"index": 1, "embedding": _vector()},
            ]},
            "duplicate index": {"data": [
                {"index": 0, "embedding": _vector()},
                {"index": 0, "embedding": _vector()},
            ]},
            "wrong dimensions": {"data": [
                {"index": 0, "embedding": [1.0, 0.0]},
                {"index": 1, "embedding": _vector()},
            ]},
            "non-finite": {"data": [
                {"index": 0, "embedding": [float("nan")] + [0.0] * 255},
                {"index": 1, "embedding": _vector()},
            ]},
            "non-numeric": {"data": [
                {"index": 0, "embedding": ["1"] + [0.0] * 255},
                {"index": 1, "embedding": _vector()},
            ]},
        }
        settings = _omlx_settings()
        for name, body in cases.items():
            with self.subTest(name=name):
                with patch("app.embeddings.urllib.request.urlopen", return_value=_HTTPResponse(body)):
                    with self.assertRaises(ValueError):
                        embeddings.embed_documents(["first", "second"], settings)

        with patch("app.embeddings.urllib.request.urlopen", return_value=_HTTPResponse(b"not json")):
            with self.assertRaisesRegex(ValueError, "invalid JSON"):
                embeddings.embed_documents(["first"], settings)

    def test_omlx_errors_are_actionable_and_redact_the_api_key(self):
        settings = _omlx_settings(embedding_api_key="do-not-leak-this-key")
        auth_error = urllib.error.HTTPError(
            settings.embedding_base_url + "/embeddings",
            401,
            "Unauthorized",
            {},
            io.BytesIO(b'{"detail":"invalid key do-not-leak-this-key"}'),
        )
        with patch("app.embeddings.urllib.request.urlopen", side_effect=auth_error):
            with self.assertRaises(RuntimeError) as caught:
                embeddings.embed_query("rock", settings)
        self.assertIn("ASSETINDEXER_EMBEDDING_API_KEY", str(caught.exception))
        self.assertNotIn("do-not-leak-this-key", str(caught.exception))

        load_error = urllib.error.HTTPError(
            settings.embedding_base_url + "/embeddings",
            409,
            "Conflict",
            {},
            io.BytesIO(b'{"detail":"failed to load: video_processor"}'),
        )
        with patch("app.embeddings.urllib.request.urlopen", side_effect=load_error):
            with self.assertRaisesRegex(RuntimeError, "0\\.8\\.8") as caught:
                embeddings.embed_query("rock", settings)
        self.assertIn("embeddinggemma-2-mxfp8", str(caught.exception))

        endpoint_error = urllib.error.HTTPError(
            settings.embedding_base_url + "/embeddings",
            404,
            "Not Found",
            {},
            io.BytesIO(b'{"detail":"Not Found"}'),
        )
        with patch("app.embeddings.urllib.request.urlopen", side_effect=endpoint_error):
            with self.assertRaises(RuntimeError) as caught:
                embeddings.embed_query("rock", settings)
        self.assertIn("endpoint was not found", str(caught.exception))
        self.assertIn("ASSETINDEXER_EMBEDDING_BASE_URL", str(caught.exception))

        model_error = urllib.error.HTTPError(
            settings.embedding_base_url + "/embeddings",
            404,
            "Not Found",
            {},
            io.BytesIO(b'{"detail":"Model embeddinggemma-2-mxfp8 not found"}'),
        )
        with patch("app.embeddings.urllib.request.urlopen", side_effect=model_error):
            with self.assertRaises(RuntimeError) as caught:
                embeddings.embed_query("rock", settings)
        self.assertIn("model 'embeddinggemma-2-mxfp8' is unavailable", str(caught.exception))

        with patch(
            "app.embeddings.urllib.request.urlopen",
            side_effect=urllib.error.URLError(ConnectionRefusedError("Connection refused")),
        ):
            with self.assertRaisesRegex(RuntimeError, "Start oMLX"):
                embeddings.embed_documents(["rock"], settings)

        with patch("app.embeddings.urllib.request.urlopen", side_effect=TimeoutError("timed out")):
            with self.assertRaisesRegex(RuntimeError, "timed out after 12.5s"):
                embeddings.embed_documents(["rock"], settings)

    def test_omlx_failure_never_falls_back_to_another_backend(self):
        settings = _omlx_settings()
        with patch(
            "app.embeddings.urllib.request.urlopen",
            side_effect=urllib.error.URLError(ConnectionRefusedError("Connection refused")),
        ), patch("app.embeddings._gemma_embed_texts", side_effect=AssertionError("fallback")), patch(
            "app.embeddings._hash_embed_text", side_effect=AssertionError("fallback")
        ):
            with self.assertRaises(RuntimeError):
                embeddings.embed_documents(["rock"], settings)

    def test_omlx_url_and_dimension_validation(self):
        self.assertEqual(
            embeddings._omlx_embeddings_url("http://127.0.0.1:7650"),
            "http://127.0.0.1:7650/v1/embeddings",
        )
        self.assertEqual(
            embeddings._omlx_embeddings_url("http://127.0.0.1:7650/v1/"),
            "http://127.0.0.1:7650/v1/embeddings",
        )
        with self.assertRaises(ValueError):
            embeddings._omlx_embeddings_url("http://user:secret@127.0.0.1:7650/v1")
        with self.assertRaises(ValueError):
            embeddings.embed_text("rock", dim=64, backend="omlx")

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
