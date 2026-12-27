"""Hybrid search orchestration: classic filters first, then retrieval.

Contract semantics:
- Classic filters (type/style/creator/engine/perspective/pack/min_size/
  max_size) are applied BEFORE both retrieval branches.
- Branch 1 (full text): ranked token match against the canonical text.
- Branch 2 (vector): exact cosine over L2-normalized embeddings.
- Fusion: reciprocal rank fusion with ``k=60`` (configurable), deterministic
  ``(score DESC, asset_id ASC)`` tie-breaking.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Sequence

from .embeddings import tokenize


@dataclass(frozen=True)
class SearchFilters:
    q: str = ""
    type: str | None = None
    style: str | None = None
    creator: str | None = None
    engine: str | None = None
    perspective: str | None = None
    pack: str | None = None
    min_size: int | None = None
    max_size: int | None = None
    limit: int = 50
    offset: int = 0

    def has_classic_filters(self) -> bool:
        return any(
            value is not None and value != ""
            for value in (self.type, self.style, self.creator, self.engine, self.perspective, self.pack,
                          self.min_size, self.max_size)
        )


def rrf_fuse(rankings: Sequence[Iterable[str]], k: int = 60) -> dict[str, float]:
    """Reciprocal rank fusion: score(id) = sum over branches of 1/(k+rank).

    Ranks are 1-based per branch. The returned mapping is what callers must
    order with :func:`order_ids` for deterministic output.
    """
    scores: dict[str, float] = {}
    for ranking in rankings:
        for rank, asset_id in enumerate(ranking, start=1):
            scores[asset_id] = scores.get(asset_id, 0.0) + 1.0 / (k + rank)
    return scores


def order_ids(scores: dict[str, float]) -> list[str]:
    """Deterministic ordering: score DESC, then asset_id ASC."""
    return sorted(scores, key=lambda asset_id: (-scores[asset_id], asset_id))


def fts_rank_tokens(canonical_texts: dict[str, str], query: str) -> list[str]:
    """Full-text-style branch: assets ranked by number of query tokens
    present in their canonical text (more matches first), ties broken by
    asset_id ASC. Zero-match assets are excluded.

    Matching is word-level (token set membership via the shared
    :func:`~app.embeddings.tokenize` tokenizer), never substring matching,
    with OR-of-tokens semantics — the same boolean semantics the Postgres
    branch builds with :func:`fts_or_tsquery` over ``to_tsquery('simple',
    ...)``. Deterministic and database-agnostic.
    """
    tokens = tokenize(query)
    if not tokens or not canonical_texts:
        return []
    unique_tokens = list(dict.fromkeys(tokens))
    scored: list[tuple[int, str]] = []
    for asset_id, text in canonical_texts.items():
        text_tokens = set(tokenize(text))
        matches = sum(1 for token in unique_tokens if token in text_tokens)
        if matches:
            scored.append((matches, asset_id))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [asset_id for _, asset_id in scored]


def fts_or_tsquery(query: str) -> str | None:
    """Build the Postgres ``tsquery`` string for the FTS branch using the
    exact same word-level tokenizer and OR-of-tokens semantics as
    :func:`fts_rank_tokens` (consume with ``to_tsquery('simple', %s)``).

    Returns ``None`` when the query has no tokens (callers must then treat
    the FTS branch as empty, matching the SQLite branch). Tokens are
    ``[a-z0-9]+`` so the result is always safe for ``to_tsquery``.
    """
    tokens = list(dict.fromkeys(tokenize(query)))
    return " | ".join(tokens) if tokens else None


def vector_rank(
    candidates: Sequence[tuple[str, Sequence[float]]],
    query_vector: Sequence[float],
    min_similarity: float = 0.0,
) -> list[str]:
    """Vector branch: exact cosine (dot product of L2-normalized vectors),
    ties broken by asset_id ASC. Candidates whose similarity does not exceed
    ``min_similarity`` (exclusive) are excluded so unmatched queries do not
    surface every asset at random noise-level similarity."""
    scored: list[tuple[float, str]] = []
    for asset_id, vector in candidates:
        if not vector:
            continue
        similarity = sum(a * b for a, b in zip(query_vector, vector))
        if similarity > min_similarity:
            scored.append((similarity, asset_id))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [asset_id for _, asset_id in scored]
