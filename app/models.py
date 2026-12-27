"""Asset model, enums and normalization helpers (stdlib only).

The contract field set is defined in API_CONTRACT.md. Internal storage
fields (blob/preview paths, canonical text, embedding fingerprint) live on
the dataclass but are never serialized by :meth:`Asset.to_json`.
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any

ASSET_TYPES: tuple[str, ...] = (
    "model_3d",
    "animation_3d",
    "material",
    "texture",
    "sprite",
    "ui_sprite",
    "image_2d",
    "vfx",
    "sfx",
    "audio_fx",
)
PERSPECTIVES: tuple[str, ...] = ("none", "top_down", "side", "isometric", "front")
TWO_D_TYPES: frozenset[str] = frozenset({"texture", "sprite", "ui_sprite", "image_2d"})

_RESERVED_SIDECAR_KEYS = frozenset(
    {"name", "type", "description", "style", "creator", "engine", "perspective", "pack", "tags", "meta"}
)


def slugify(value: str) -> str:
    value = unicodedata.normalize("NFKD", value or "").encode("ascii", "ignore").decode()
    value = re.sub(r"[^a-zA-Z0-9]+", "-", value).strip("-").lower()
    return value or "pack"


def clean_str(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return ""
    if isinstance(value, str):
        return value.strip()
    return str(value).strip()


def normalize_pack(raw: Any) -> dict[str, str] | None:
    """Normalize a pack reference: name string or ``{id, name}`` object."""
    if raw is None:
        return None
    if isinstance(raw, str):
        name = raw.strip()
        if not name:
            return None
        return {"id": slugify(name), "name": name}
    if isinstance(raw, dict):
        name = clean_str(raw.get("name"))
        if not name:
            return None
        pid = clean_str(raw.get("id")) or slugify(name)
        return {"id": pid, "name": name}
    return None


def clean_tags(value: Any) -> list[str]:
    if isinstance(value, str):
        value = re.split(r"[,;]", value)
    if not isinstance(value, (list, tuple, set)):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in value:
        tag = clean_str(item)
        if tag and tag.lower() not in seen:
            seen.add(tag.lower())
            out.append(tag)
    return out


def resolve_perspective(perspective: Any, asset_type: str) -> str:
    """Validate a perspective; non-2D asset types are always ``none``."""
    if asset_type not in TWO_D_TYPES:
        return "none"
    value = clean_str(perspective).lower()
    return value if value in PERSPECTIVES else "none"


def meta_scalars(meta: dict) -> list[str]:
    """Flatten scalar metadata values into searchable tokens (no pure numbers)."""
    out: list[str] = []

    def walk(value: Any) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                label = clean_str(key).replace("_", " ")
                if label:
                    out.append(label)
                walk(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                walk(item)
        elif isinstance(value, bool) or value is None:
            return
        else:
            text = clean_str(value)
            if text and not text.isdigit():
                out.append(text)

    walk(meta)
    return out


def canonical_text(
    name: str,
    asset_type: str,
    description: str = "",
    style: str = "",
    creator: str = "",
    engine: str = "",
    perspective: str = "none",
    pack: dict | None = None,
    tags: list[str] | tuple = (),
    meta: dict | None = None,
) -> str:
    """Build the single canonical text used for FTS and embeddings.

    Contract requirement: empty descriptions must fall back to name and
    type, and the result is never NULL/empty.
    """
    parts: list[str] = []
    desc = clean_str(description)
    type_label = clean_str(asset_type).replace("_", " ")
    if not desc:
        # Explicit fallback path: lead with name + type so the asset is
        # still meaningfully searchable without a description.
        parts.append(clean_str(name))
        parts.append(type_label)
    else:
        parts.append(desc)
    for value in (name, type_label, style, creator, engine):
        text = clean_str(value)
        if text and text not in parts:
            parts.append(text)
    pack_name = clean_str((pack or {}).get("name")) if isinstance(pack, dict) else ""
    if pack_name and pack_name not in parts:
        parts.append(pack_name)
    perspective_value = clean_str(perspective).lower()
    if perspective_value and perspective_value != "none":
        parts.append(perspective_value)
    for tag in tags or ():
        text = clean_str(tag)
        if text and text not in parts:
            parts.append(text)
    for token in meta_scalars(meta or {}):
        if token not in parts:
            parts.append(token)
    text = re.sub(r"\s+", " ", " ".join(p for p in parts if p)).strip()
    return text or clean_str(name) or clean_str(asset_type) or "asset"


@dataclass
class Asset:
    id: str
    name: str = ""
    type: str = ""
    description: str = ""
    style: str = ""
    creator: str = ""
    engine: str = ""
    perspective: str = "none"
    size_bytes: int = 0
    pack: dict | None = None
    tags: list[str] = field(default_factory=list)
    meta: dict = field(default_factory=dict)
    content_hash: str = ""
    # internal storage fields (not part of the contract JSON)
    blob_path: str = ""
    source_path: str = ""
    blob_content_type: str = "application/octet-stream"
    preview_path: str | None = None
    preview_content_type: str | None = None
    canonical_text: str = ""
    meta_fingerprint: str = ""

    def to_json(self) -> dict:
        """Contract JSON: always includes preview_url and original_url."""
        return {
            "id": self.id,
            "name": self.name,
            "type": self.type,
            "description": self.description,
            "style": self.style,
            "creator": self.creator,
            "engine": self.engine,
            "perspective": self.perspective,
            "size_bytes": self.size_bytes,
            "pack": self.pack,
            "tags": list(self.tags),
            "meta": dict(self.meta),
            "content_hash": self.content_hash,
            "preview_url": f"/api/assets/{self.id}/preview",
            "preview_content_type": self.preview_content_type,
            "original_url": f"/api/assets/{self.id}/original",
        }

    @classmethod
    def from_row(cls, row: Any) -> "Asset":
        data = dict(row) if not isinstance(row, dict) else dict(row)

        def load_json(key: str, fallback: Any) -> Any:
            raw = data.get(key)
            if raw is None or raw == "":
                return fallback
            if isinstance(raw, (dict, list)):
                return raw
            try:
                return json.loads(raw)
            except (TypeError, ValueError):
                return fallback

        return cls(
            id=str(data.get("id", "")),
            name=str(data.get("name", "")),
            type=str(data.get("type", "")),
            description=str(data.get("description", "") or ""),
            style=str(data.get("style", "") or ""),
            creator=str(data.get("creator", "") or ""),
            engine=str(data.get("engine", "") or ""),
            perspective=str(data.get("perspective", "none") or "none"),
            size_bytes=int(data.get("size_bytes", 0) or 0),
            pack=load_json("pack", None),
            tags=load_json("tags", []),
            meta=load_json("meta", {}),
            content_hash=str(data.get("content_hash", "") or ""),
            blob_path=str(data.get("blob_path", "") or ""),
            source_path=str(data.get("source_path", "") or ""),
            blob_content_type=str(data.get("blob_content_type", "") or "application/octet-stream"),
            preview_path=data.get("preview_path") or None,
            preview_content_type=data.get("preview_content_type") or None,
            canonical_text=str(data.get("canonical_text", "") or ""),
            meta_fingerprint=str(data.get("meta_fingerprint", "") or ""),
        )
