"""Text embeddings for AssetIndexer.

Production can use ``google/embeddinggemma-2`` through SentenceTransformers
or through a local oMLX OpenAI-compatible embedding server. Both Gemma paths
use task prompts and Matryoshka truncation to the configured dimensions. The
deterministic hashed projection remains available as an explicit ``hash``
backend for lightweight tests and offline fixtures; it is not a semantic model
and must not be used as a silent production fallback.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import math
import re
import socket
import threading
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterable

DEFAULT_DIM = 256
DEFAULT_MODEL = "google/embeddinggemma-2"
DEFAULT_OMLX_MODEL = "embeddinggemma-2-mxfp8"
DEFAULT_OMLX_BASE_URL = "http://127.0.0.1:7650/v1"
DEFAULT_OMLX_TIMEOUT_SECONDS = 120.0
GEMMA_DOCUMENT_PROMPT = "title: none | text: "
GEMMA_QUERY_PROMPT = "task: search result | query: "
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


def _gemma_prompt(text: str, prompt_name: str | None) -> str:
    if prompt_name in (None, ""):
        return text
    if prompt_name == "Document":
        return GEMMA_DOCUMENT_PROMPT + text
    if prompt_name == "SearchQuery":
        return GEMMA_QUERY_PROMPT + text
    raise ValueError(f"unknown EmbeddingGemma prompt: {prompt_name!r}")


def _omlx_embeddings_url(base_url: str) -> str:
    base = (base_url or DEFAULT_OMLX_BASE_URL).strip().rstrip("/")
    parts = urllib.parse.urlsplit(base)
    if (
        parts.scheme not in {"http", "https"}
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.query
        or parts.fragment
    ):
        raise ValueError(
            "ASSETINDEXER_EMBEDDING_BASE_URL must be an http(s) URL without credentials, query, or fragment."
        )
    path = parts.path.rstrip("/")
    if path.endswith("/embeddings"):
        endpoint = base
    elif path.endswith("/v1"):
        endpoint = base + "/embeddings"
    elif not path:
        endpoint = base + "/v1/embeddings"
    else:
        endpoint = base + "/embeddings"
    return endpoint


def _redact(message: str, secret: str) -> str:
    if secret:
        message = message.replace(secret, "[redacted]")
    return message


def _omlx_error_detail(raw: bytes | str | None) -> str:
    if not raw:
        return ""
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
    try:
        payload = json.loads(text)
    except (TypeError, ValueError):
        payload = None
    if isinstance(payload, dict):
        detail = payload.get("detail")
        if detail is None and isinstance(payload.get("error"), dict):
            detail = payload["error"].get("message")
        if isinstance(detail, str):
            text = detail
    return " ".join(text.split())[:300]


def _omlx_http_error(status: int, detail: str, *, url: str, model: str, api_key: str) -> str:
    detail = _redact(detail, api_key)
    suffix = f" Detail: {detail}" if detail else ""
    lower = detail.lower()
    if status in {401, 403}:
        return (
            f"oMLX rejected the API key (HTTP {status}) at {url}. "
            "Check ASSETINDEXER_EMBEDDING_API_KEY and retry."
        )
    if status == 404 and ("model" in lower and ("not found" in lower or "not available" in lower)):
        return (
            f"oMLX model {model!r} is unavailable at {url} (HTTP {status}). "
            "Install or select that model in oMLX, or set ASSETINDEXER_EMBEDDING_MODEL." + suffix
        )
    if status == 404:
        return (
            f"oMLX embeddings endpoint was not found at {url} (HTTP 404). "
            "Check ASSETINDEXER_EMBEDDING_BASE_URL." + suffix
        )
    if status == 409 and ("failed to load" in lower or "video_processor" in lower):
        return (
            f"oMLX could not load model {model!r} at {url} (HTTP 409). "
            "Restart oMLX and load EmbeddingGemma before any VLM (oMLX 0.8.8+ removes this order requirement), then retry."
            + suffix
        )
    return f"oMLX embedding request to {url} failed with HTTP {status}.{suffix}"


def _omlx_network_error(error: BaseException, *, url: str, timeout_seconds: float, api_key: str) -> str:
    reason = getattr(error, "reason", error)
    message = _redact(str(reason), api_key)
    lower = message.lower()
    if isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in lower:
        return (
            f"oMLX embedding request timed out after {timeout_seconds:g}s at {url}. "
            "Start or restart oMLX and retry the scan."
        )
    if isinstance(reason, ConnectionRefusedError) or "refused" in lower:
        return f"oMLX embedding server is unavailable at {url}. Start oMLX and retry the scan."
    return f"Could not connect to the oMLX embedding server at {url}: {message}"


def _normalize_embedding(raw: Any, dim: int) -> list[float]:
    if not isinstance(raw, list):
        raise ValueError("oMLX returned an embedding that is not a list of numbers")
    if len(raw) != dim:
        raise ValueError(f"oMLX returned {len(raw)} dimensions; expected {dim}")
    values: list[float] = []
    for value in raw:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("oMLX returned a non-numeric embedding value")
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("oMLX returned a non-finite embedding value")
        values.append(number)
    if all(value == 0.0 for value in values):
        return [0.0] * dim
    norm = math.hypot(*values)
    if not math.isfinite(norm) or norm == 0:
        raise ValueError("oMLX returned an embedding with an invalid norm")
    return [value / norm for value in values]


def _omlx_embeddings_batch(
    prompts: list[str],
    dim: int,
    model: str,
    base_url: str,
    api_key: str,
    timeout_seconds: float,
) -> list[list[float]]:
    url = _omlx_embeddings_url(base_url)
    payload = {
        "model": model,
        "input": prompts,
        "dimensions": dim,
        "encoding_format": "float",
    }
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    if api_key:
        # Keep credentials out of redirects and never place them in a URL.
        request.add_unredirected_header("Authorization", f"Bearer {api_key}")
    try:
        with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        detail = _omlx_error_detail(exc.read())
        raise RuntimeError(
            _omlx_http_error(exc.code, detail, url=url, model=model, api_key=api_key)
        ) from exc
    except (urllib.error.URLError, TimeoutError, socket.timeout, OSError, http.client.HTTPException) as exc:
        raise RuntimeError(
            _omlx_network_error(exc, url=url, timeout_seconds=timeout_seconds, api_key=api_key)
        ) from exc
    try:
        body = json.loads(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"oMLX returned invalid JSON from {url}") from exc
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, list) or len(data) != len(prompts):
        actual = len(data) if isinstance(data, list) else 0
        raise ValueError(f"oMLX returned {actual} embeddings for {len(prompts)} inputs")
    ordered: list[list[float] | None] = [None] * len(prompts)
    for item in data:
        if not isinstance(item, dict):
            raise ValueError("oMLX returned a malformed embedding item")
        index = item.get("index")
        if isinstance(index, bool) or not isinstance(index, int) or not 0 <= index < len(prompts):
            raise ValueError(f"oMLX returned an invalid embedding index: {index!r}")
        if ordered[index] is not None:
            raise ValueError(f"oMLX returned duplicate embedding index: {index}")
        ordered[index] = _normalize_embedding(item.get("embedding"), dim)
    if any(vector is None for vector in ordered):
        raise ValueError("oMLX response is missing one or more embedding indices")
    return [vector for vector in ordered if vector is not None]


def _omlx_embed_texts(
    texts: list[str],
    dim: int,
    model: str,
    prompt_name: str | None,
    batch_size: int,
    base_url: str,
    api_key: str,
    timeout_seconds: float,
) -> list[list[float]]:
    if not texts:
        return []
    if dim not in GEMMA_DIMENSIONS:
        raise ValueError(f"embeddingGemma-2 supports dimensions {sorted(GEMMA_DIMENSIONS)}, got {dim}")
    model = model or DEFAULT_OMLX_MODEL
    prompts = [_gemma_prompt(text, prompt_name) for text in texts]
    size = max(1, int(batch_size))
    vectors: list[list[float]] = []
    for start in range(0, len(prompts), size):
        vectors.extend(
            _omlx_embeddings_batch(
                prompts[start : start + size],
                dim,
                model,
                base_url,
                api_key,
                timeout_seconds,
            )
        )
    return vectors


def embed_text(
    text: str,
    dim: int = DEFAULT_DIM,
    *,
    backend: str = "hash",
    model: str | None = None,
    prompt_name: str | None = None,
    base_url: str = DEFAULT_OMLX_BASE_URL,
    api_key: str = "",
    timeout_seconds: float = DEFAULT_OMLX_TIMEOUT_SECONDS,
) -> list[float]:
    """Embed text with an explicit backend.

    The default remains ``hash`` for backwards-compatible pure helper use.
    Application stores call :func:`embed_document` and :func:`embed_query`,
    which pass the configured production backend and Gemma task prompts.
    """
    if backend in {"hash", "hashed"}:
        return _hash_embed_text(text, dim)
    if backend in {"gemma", "sentence-transformers"}:
        return _gemma_embed_text(text, dim, model or DEFAULT_MODEL, prompt_name)
    if backend == "omlx":
        return _omlx_embed_texts(
            [text], dim, model or DEFAULT_OMLX_MODEL, prompt_name, 1,
            base_url, api_key, timeout_seconds
        )[0]
    raise ValueError(f"unknown embedding backend: {backend!r}")


def embed_document(text: str, settings: Any) -> list[float]:
    return embed_text(
        text,
        settings.embedding_dim,
        backend=settings.embedding_backend,
        model=settings.embedding_model,
        prompt_name="Document",
        base_url=getattr(settings, "embedding_base_url", DEFAULT_OMLX_BASE_URL),
        api_key=getattr(settings, "embedding_api_key", ""),
        timeout_seconds=getattr(settings, "embedding_timeout_seconds", DEFAULT_OMLX_TIMEOUT_SECONDS),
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
    if settings.embedding_backend == "omlx":
        return _omlx_embed_texts(
            items,
            settings.embedding_dim,
            settings.embedding_model,
            "Document",
            getattr(settings, "embedding_batch_size", 32),
            getattr(settings, "embedding_base_url", DEFAULT_OMLX_BASE_URL),
            getattr(settings, "embedding_api_key", ""),
            getattr(settings, "embedding_timeout_seconds", DEFAULT_OMLX_TIMEOUT_SECONDS),
        )
    raise ValueError(f"unknown embedding backend: {settings.embedding_backend!r}")


def embed_query(text: str, settings: Any) -> list[float]:
    return embed_text(
        text,
        settings.embedding_dim,
        backend=settings.embedding_backend,
        model=settings.embedding_model,
        prompt_name="SearchQuery",
        base_url=getattr(settings, "embedding_base_url", DEFAULT_OMLX_BASE_URL),
        api_key=getattr(settings, "embedding_api_key", ""),
        timeout_seconds=getattr(settings, "embedding_timeout_seconds", DEFAULT_OMLX_TIMEOUT_SECONDS),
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

