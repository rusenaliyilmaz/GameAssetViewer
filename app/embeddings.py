"""Text embeddings for AssetIndexer.

Production uses ``google/embeddinggemma-2`` through SentenceTransformers,
with task prompts and Matryoshka truncation to the configured dimension.
The deterministic hashed projection remains available as an explicit
``hash`` backend for lightweight tests and offline fixtures; it is not a
semantic model and must not be used as a silent production fallback.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import threading
from typing import Any, Iterable

DEFAULT_DIM = 256
DEFAULT_MODEL = "google/embeddinggemma-2"
GEMMA_DIMENSIONS = frozenset({128, 256, 512, 768})
_TOKEN_RE = re.compile(r"[a-z0-9]+")
_GEMMA_MODELS: dict[str, Any] = {}
_GEMMA_LOCK = threading.RLock()


def tokenize(text: str) -> list[str]:
    return _TOKEN_RE.findall((text or "").lower())


def _token_vector(token: str, dim: int) -> list[float]:
    """Hash a token into ``dim`` signed values in [-1, 1).

    Each 32 consecutive dimensions come from one sha256 digest, so the
    projection is deterministic and cheap (dim/32 hashes per token).
    """
    values: list[float] = []
    for chunk_start in range(0, dim, 32):
        digest = hashlib.sha256(f"{token}\x1f{chunk_start}".encode("utf-8")).digest()
        values.extend((byte - 128) / 128.0 for byte in digest)
    return values[:dim]


def _hash_embed_text(text: str, dim: int) -> list[float]:
    """Embed canonical text into an L2-normalized vector (never None).

    Empty text maps to the zero vector; callers must treat zero vectors as
    non-matching (cosine is defined as 0 for them).
    """
    vec = [0.0] * dim
    tokens = tokenize(text)
    if not tokens:
        return vec
    for token in tokens:
        token_vec = _token_vector(token, dim)
        for i, value in enumerate(token_vec):
            vec[i] += value
    norm = math.sqrt(sum(value * value for value in vec))
    if norm > 0:
        vec = [value / norm for value in vec]
    return vec


def _load_gemma(model: str) -> Any:
    with _GEMMA_LOCK:
        if model not in _GEMMA_MODELS:
            try:
                from sentence_transformers import SentenceTransformer
            except ImportError as exc:
                raise RuntimeError(
                    "embeddingGemma-2 requires SentenceTransformers. "
                    "Install the 'embeddings' extra or set ASSETINDEXER_EMBEDDING_BACKEND=hash "
                    "for explicit offline tests."
                ) from exc
            try:
                encoder = SentenceTransformer(model, local_files_only=True)
            except OSError:
                encoder = SentenceTransformer(model)
            _GEMMA_MODELS[model] = encoder
        return _GEMMA_MODELS[model]


def _gemma_embed_text(text: str, dim: int, model: str, prompt_name: str | None) -> list[float]:
    if dim not in GEMMA_DIMENSIONS:
        raise ValueError(f"embeddingGemma-2 supports dimensions {sorted(GEMMA_DIMENSIONS)}, got {dim}")
    encoder = _load_gemma(model)
    options: dict[str, Any] = {"normalize_embeddings": True, "truncate_dim": dim}
    if prompt_name:
        options["prompt_name"] = prompt_name
    with _GEMMA_LOCK:
        vector = encoder.encode(text, **options)
    return [float(value) for value in vector]


def _gemma_embed_texts(
    texts: list[str],
    dim: int,
    model: str,
    prompt_name: str | None,
    batch_size: int,
) -> list[list[float]]:
    if not texts:
        return []
    if dim not in GEMMA_DIMENSIONS:
        raise ValueError(f"embeddingGemma-2 supports dimensions {sorted(GEMMA_DIMENSIONS)}, got {dim}")
    encoder = _load_gemma(model)
    options: dict[str, Any] = {
        "normalize_embeddings": True,
        "truncate_dim": dim,
        "batch_size": max(1, int(batch_size)),
        "show_progress_bar": False,
    }
    if prompt_name:
        options["prompt_name"] = prompt_name
    with _GEMMA_LOCK:
        vectors = encoder.encode(texts, **options)
    return [[float(value) for value in vector] for vector in vectors]


def embed_text(
    text: str,
    dim: int = DEFAULT_DIM,
    *,
    backend: str = "hash",
    model: str = DEFAULT_MODEL,
    prompt_name: str | None = None,
) -> list[float]:
    """Embed text with an explicit backend.

    The default remains ``hash`` for backwards-compatible pure helper use.
    Application stores call :func:`embed_document` and :func:`embed_query`,
    which pass the configured production backend and Gemma task prompts.
    """
    if backend in {"hash", "hashed"}:
        return _hash_embed_text(text, dim)
    if backend in {"gemma", "sentence-transformers"}:
        return _gemma_embed_text(text, dim, model, prompt_name)
    raise ValueError(f"unknown embedding backend: {backend!r}")


def embed_document(text: str, settings: Any) -> list[float]:
    return embed_text(
        text,
        settings.embedding_dim,
        backend=settings.embedding_backend,
        model=settings.embedding_model,
        prompt_name="Document",
    )


def embed_documents(texts: Iterable[str], settings: Any) -> list[list[float]]:
    items = list(texts)
    if not items:
        return []
    if settings.embedding_backend in {"hash", "hashed"}:
        return [_hash_embed_text(text, settings.embedding_dim) for text in items]
    if settings.embedding_backend in {"gemma", "sentence-transformers"}:
        return _gemma_embed_texts(
            items,
            settings.embedding_dim,
            settings.embedding_model,
            "Document",
            getattr(settings, "embedding_batch_size", 32),
        )
    raise ValueError(f"unknown embedding backend: {settings.embedding_backend!r}")


def embed_query(text: str, settings: Any) -> list[float]:
    return embed_text(
        text,
        settings.embedding_dim,
        backend=settings.embedding_backend,
        model=settings.embedding_model,
        prompt_name="SearchQuery",
    )


def dot(a: Iterable[float], b: Iterable[float]) -> float:
    """Dot product. For L2-normalized vectors (all stored embeddings) this
    equals cosine similarity; used on hot scan paths to avoid norms."""
    return sum(x * y for x, y in zip(a, b))


def cosine_similarity(a: Iterable[float], b: Iterable[float]) -> float:
    va, vb = list(a), list(b)
    norm_a = math.sqrt(sum(x * x for x in va))
    norm_b = math.sqrt(sum(x * x for x in vb))
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return sum(x * y for x, y in zip(va, vb)) / (norm_a * norm_b)


def to_blob(vec: Iterable[float]) -> str:
    return json.dumps([float(x) for x in vec])


def from_blob(raw: Any) -> list[float]:
    if raw is None or raw == "":
        return []
    if isinstance(raw, (list, tuple)):
        return [float(x) for x in raw]
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    return [float(x) for x in data]

