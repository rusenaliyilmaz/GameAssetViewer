"""Asset ingestion: discovery, sidecar metadata, content hashing, previews.

Idempotency contract: assets are identified by their sha256 content hash.
Re-ingesting unchanged bytes is a pure skip — no blob copy, no embedding
recompute, no preview regeneration. Refinements:

- Same source path, identical bytes, changed sidecar metadata -> the row is
  updated in place (a fixed embedding provider and model produce the same
  vector for unchanged canonical text; run `reindex` after changing providers).
- Identical bytes first ingested from a *different* source path with
  different metadata -> deterministic first-write-wins skip with a
  "collision" warning (ingestion order never matters, no oscillation).

Type classification is extension-based with directory heuristics and
sidecar overrides (documented in README).

Path safety: every candidate — including symlinks — is resolved and
confinement-checked against the resolved ingest root BEFORE it is read,
hashed or copied. Outward symlinks (targets outside the root) are rejected;
discovery never descends into symlinked directories. Single-file ingestion
applies the same known-extension policy as directory discovery (unknown
extensions are errors, never silently typed).
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

from . import embeddings, previews
from .config import Settings
from .models import (
    ASSET_TYPES,
    canonical_text,
    clean_str,
    clean_tags,
    normalize_pack,
    resolve_perspective,
)

# Extension -> default asset type. Ambiguous image extensions default to
# image_2d and are refined by directory heuristics / sidecars below.
EXTENSION_MAP: dict[str, str] = {
    # 3D models
    ".glb": "model_3d", ".gltf": "model_3d", ".fbx": "model_3d", ".obj": "model_3d",
    ".blend": "model_3d", ".dae": "model_3d", ".stl": "model_3d", ".max": "model_3d",
    # animations
    ".anim": "animation_3d", ".abc": "animation_3d",
    # materials
    ".material": "material", ".sbsar": "material", ".mat": "material",
    # textures (unambiguous)
    ".tga": "texture", ".dds": "texture", ".exr": "texture", ".hdr": "texture",
    # images (ambiguous: refined by heuristics/sidecar)
    ".png": "image_2d", ".jpg": "image_2d", ".jpeg": "image_2d", ".webp": "image_2d",
    ".gif": "image_2d", ".bmp": "image_2d", ".tif": "image_2d", ".tiff": "image_2d",
    # VFX (includes video-based effects)
    ".vfx": "vfx", ".fx": "vfx", ".eff": "vfx", ".mp4": "vfx", ".webm": "vfx",
    # audio (ambiguous: sfx by default, music/ambient dirs -> audio_fx)
    ".wav": "sfx", ".ogg": "sfx", ".mp3": "sfx", ".flac": "sfx",
    ".aif": "sfx", ".aiff": "sfx",
}

class OutsideRootError(ValueError):
    """Raised when an ingest candidate resolves outside the ingest root."""


class UnsupportedExtensionError(ValueError):
    """Raised when a file's extension is not in the known asset map."""


def _resolve_inside_root(path: Path, root: Path) -> Path:
    """Resolve ``path`` (following symlinks) and guarantee it stays inside
    the resolved ``root``. Raises :class:`OutsideRootError` otherwise.

    Must run BEFORE the file is read, hashed or copied so symlinks cannot be
    used to ingest bytes from outside the ingest root.
    """
    resolved_root = Path(root).resolve()
    resolved = Path(path).resolve()
    if not resolved.is_relative_to(resolved_root):
        raise OutsideRootError(
            f"path resolves outside the ingest root: {path} -> {resolved} "
            f"(root: {resolved_root})"
        )
    return resolved


def _contained_in_root(path: Path, resolved_root: Path) -> bool:
    try:
        return Path(path).resolve().is_relative_to(resolved_root)
    except OSError:
        return False


_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
_AUDIO_EXTENSIONS = {".wav", ".ogg", ".mp3", ".flac", ".aif", ".aiff"}
_MUSIC_HINTS = ("music", "ambient", "bgm", "soundtrack", "score")
_TEXTURE_HINTS = ("texture", "textures", "tex")
_SPRITE_HINTS = ("sprite", "sprites")
_UI_HINTS = ("ui", "hud", "interface", "icons", "icon")
_SIDECAR_RESERVED_KEYS = frozenset(
    {"name", "type", "description", "style", "creator", "engine", "perspective",
     "pack", "tags", "meta"}
)


@dataclass
class IngestReport:
    scanned: int = 0
    ingested: int = 0
    updated: int = 0
    skipped: int = 0
    errors: list[dict[str, str]] = field(default_factory=list)
    warnings: list[dict[str, str]] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "scanned": self.scanned,
            "ingested": self.ingested,
            "updated": self.updated,
            "skipped": self.skipped,
            "errors": self.errors,
            "warnings": self.warnings,
        }


def content_hash_of(path: Path, chunk_size: int = 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def classify_type(path: Path, root: Path, sidecar_type: str | None) -> str:
    """Extension + directory heuristics + sidecar override.

    Both ``path`` and ``root`` are resolved first, so relative ingest roots
    classify from the ingest-relative directories only — never from absolute
    ancestors of the working directory (which previously leaked hints such
    as ``ui`` in a tmp path into the heuristics).
    """
    if sidecar_type and sidecar_type in ASSET_TYPES:
        return sidecar_type
    extension = path.suffix.lower()
    if extension not in EXTENSION_MAP:
        raise UnsupportedExtensionError(f"unsupported extension: {extension!r}")
    default = EXTENSION_MAP[extension]
    resolved_root = Path(root).resolve()
    try:
        relative_dirs = [part.lower() for part in Path(path).resolve().relative_to(resolved_root).parent.parts]
    except ValueError:
        relative_dirs = [part.lower() for part in Path(path).resolve().parent.parts]
    if extension in _IMAGE_EXTENSIONS:
        if any(hint in part for part in relative_dirs for hint in _UI_HINTS):
            return "ui_sprite"
        if any(hint in part for part in relative_dirs for hint in _SPRITE_HINTS):
            return "sprite"
        if any(hint in part for part in relative_dirs for hint in _TEXTURE_HINTS):
            return "texture"
        return default
    if extension in _AUDIO_EXTENSIONS:
        if any(hint in part for part in relative_dirs for hint in _MUSIC_HINTS):
            return "audio_fx"
        return "sfx"
    return default


def sidecar_candidates(path: Path) -> tuple[Path, ...]:
    """Return sidecar lookup paths in their documented precedence order."""
    return (
        path.with_name(path.name + ".meta.json"),
        path.with_name(path.name + ".json"),
        path.with_suffix(".json"),
    )


def load_sidecar(path: Path, root: Path | None = None) -> tuple[dict, str | None]:
    """Load sidecar JSON metadata next to the asset file.

    Checked in order: ``<filename>.meta.json``, ``<filename>.json`` and
    ``<stem>.json`` (e.g. ``orb.obj.meta.json``, ``orb.obj.json``,
    ``orb.json``). Returns (metadata dict, warning or None); invalid or
    missing sidecars never block ingestion.
    """
    for candidate in sidecar_candidates(path):
        if root is not None:
            try:
                candidate = _resolve_inside_root(candidate, root)
            except OutsideRootError:
                return {}, f"sidecar {candidate.name} resolves outside the ingest root"
        if candidate.exists() and candidate.is_file():
            try:
                data = json.loads(candidate.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                return {}, f"sidecar {candidate.name} unreadable: {exc}"
            if isinstance(data, dict):
                return data, None
            return {}, f"sidecar {candidate.name} is not a JSON object"
    return {}, None


def discover(root: Path) -> Iterable[Path]:
    """Yield files under ``root`` with a known extension (sidecar JSON files
    and dotfiles are never treated as assets).

    Safety: the walk never descends into symlinked directories
    (``followlinks=False``) and every candidate file is resolved and
    confinement-checked; symlinks pointing outside the root are skipped
    before anything reads their target.
    """
    resolved_root = Path(root).resolve()
    for dirpath, dirnames, filenames in os.walk(resolved_root, followlinks=False):
        dirnames.sort()
        for name in sorted(filenames):
            path = Path(dirpath) / name
            if name.startswith(".") or path.suffix.lower().endswith(".json"):
                continue
            if path.suffix.lower() not in EXTENSION_MAP:
                continue
            if not path.is_file():
                continue
            if not _contained_in_root(path, resolved_root):
                continue  # outward symlink (or other escape): never ingested
            yield path


def _derive_meta(path: Path, asset_type: str, sidecar_meta: dict) -> dict:
    meta = dict(sidecar_meta) if isinstance(sidecar_meta, dict) else {}
    extension = path.suffix.lower()
    if asset_type in {"model_3d", "animation_3d"}:
        meta.setdefault("format", extension.lstrip("."))
    if extension == ".png":
        size = previews.png_size(path)
        if size:
            meta.setdefault("width", size[0])
            meta.setdefault("height", size[1])
    if asset_type in previews.AUDIO_TYPES and extension == ".wav":
        try:
            for key, value in previews.wav_audio_meta(path).items():
                meta.setdefault(key, value)
        except (OSError, ValueError):
            pass
    elif asset_type in previews.AUDIO_TYPES:
        meta.setdefault("format", extension.lstrip("."))
    return meta


def _meta_fingerprint(fields: dict) -> str:
    payload = json.dumps(
        {
            "name": fields["name"],
            "type": fields["type"],
            "description": fields["description"],
            "style": fields["style"],
            "creator": fields["creator"],
            "engine": fields["engine"],
            "perspective": fields["perspective"],
            "pack": fields["pack"],
            "tags": fields["tags"],
            "meta": fields["meta"],
            "blob_content_type": fields["blob_content_type"],
        },
        sort_keys=True,
        ensure_ascii=False,
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def build_record(store: Any, settings: Settings, path: Path, root: Path) -> tuple[dict, str, dict[str, str]]:
    """Build an ingest record for one file.

    Returns (record, outcome_hint, warnings). ``outcome_hint`` is 'skip' when
    the existing row already matches bytes + metadata, or when identical
    content was already ingested from a different source path with different
    metadata (first-write-wins keeps ingestion order-independent).
    """
    # Confinement check FIRST: resolve (following symlinks) and verify the
    # target stays inside the resolved root before stat/read/hash/copy.
    root_resolved = Path(root).resolve()
    path = _resolve_inside_root(path, root_resolved)
    if path.suffix.lower() not in EXTENSION_MAP:
        raise UnsupportedExtensionError(
            f"unsupported extension {path.suffix.lower()!r}: {path.name} "
            "(single-file ingestion uses the same known-extension policy as discovery)"
        )
    warnings: dict[str, str] = {}
    size_bytes = path.stat().st_size
    content_hash = content_hash_of(path)
    sidecar, sidecar_warning = load_sidecar(path, root)
    if sidecar_warning:
        warnings["sidecar"] = sidecar_warning
    asset_type = classify_type(path, root, clean_str(sidecar.get("type")))
    description = clean_str(sidecar.get("description"))
    name = clean_str(sidecar.get("name")) or path.stem
    style = clean_str(sidecar.get("style"))
    creator = clean_str(sidecar.get("creator"))
    engine = clean_str(sidecar.get("engine"))
    perspective = resolve_perspective(sidecar.get("perspective"), asset_type)
    pack = normalize_pack(sidecar.get("pack"))
    tags = clean_tags(sidecar.get("tags"))

    # Unknown top-level sidecar keys fold into type-specific `meta`.
    sidecar_meta = sidecar.get("meta") if isinstance(sidecar.get("meta"), dict) else {}
    extra_meta = {key: value for key, value in sidecar.items() if key not in _SIDECAR_RESERVED_KEYS}
    merged_meta = {**extra_meta, **sidecar_meta}
    meta = _derive_meta(path, asset_type, merged_meta)

    blob_content_type = previews.guess_content_type(path.name)
    blob_rel = f"blobs/{content_hash[:2]}/{content_hash}{path.suffix.lower()}"
    try:
        source_path = str(path.relative_to(Path(root).resolve()))
    except ValueError:
        source_path = path.name
    canonical = canonical_text(
        name=name,
        asset_type=asset_type,
        description=description,
        style=style,
        creator=creator,
        engine=engine,
        perspective=perspective,
        pack=pack,
        tags=tags,
        meta=meta,
    )
    fields = {
        "name": name,
        "type": asset_type,
        "description": description,
        "style": style,
        "creator": creator,
        "engine": engine,
        "perspective": perspective,
        "pack": pack,
        "tags": tags,
        "meta": meta,
        "blob_content_type": blob_content_type,
    }
    record = {
        "id": content_hash,  # content-addressed identity (contract: idempotent by content hash)
        "content_hash": content_hash,
        "source_path": source_path,
        "size_bytes": size_bytes,
        "blob_path": blob_rel,
        "canonical_text": canonical,
        "meta_fingerprint": _meta_fingerprint(fields),
        **fields,
    }
    existing = store.get_by_content_hash(content_hash)
    if existing is not None:
        if existing.meta_fingerprint == record["meta_fingerprint"] and existing.type == asset_type:
            if existing.preview_path:
                refreshed_type = previews.guess_content_type(
                    existing.preview_path,
                    existing.preview_content_type or "application/octet-stream",
                )
                if refreshed_type != existing.preview_content_type:
                    record["_refresh_preview_type"] = refreshed_type
                    return record, "refresh", warnings
            return record, "skip", warnings
        if existing.source_path and existing.source_path != source_path:
            # Identical bytes first ingested from another path with different
            # metadata: deterministic first-write-wins (never oscillates).
            warnings["collision"] = (
                f"identical content already ingested from {existing.source_path!r}; "
                "keeping existing metadata"
            )
            return record, "skip", warnings
        # Same source path, bytes identical, metadata changed: update in
        # place; keep the existing preview unless the type changed. A fixed
        # provider/model produces an identical vector for unchanged canonical
        # text; provider changes require an explicit reindex.
        if existing.preview_path and existing.type == asset_type:
            record["_reuse_preview"] = True
            record["_existing_preview_path"] = existing.preview_path
            record["_existing_preview_type"] = existing.preview_content_type
        else:
            record["_reuse_preview"] = False
    return record, "new", warnings


def _copy_blob(storage_root: Path, source: Path, blob_rel: str, content_hash: str) -> None:
    destination = storage_root / blob_rel
    if destination.exists() and content_hash_of(destination) == content_hash:
        return  # identical blob already stored (dedupe across paths)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination)


def ingest_file(store: Any, settings: Settings, path: Path, root: Path | None = None) -> tuple[str, dict]:
    """Ingest a single file. Returns (outcome, warnings dict). Outcome is one
    of 'ingested', 'updated', 'skipped'. Raises on hard errors."""
    root = Path(root) if root is not None else Path(path).resolve().parent
    record, hint, warnings = build_record(store, settings, Path(path), root)
    if hint == "refresh" and store.get(record["id"]).blob_path:
        store.update_preview_content_type(record["id"], record["_refresh_preview_type"])
        warnings["preview_content_type"] = "refreshed stale preview content type"
        return "updated", warnings
    if hint == "skip":
        # A later copy import must also work for a previously linked asset.
        existing = store.get(record["id"])
        if existing and existing.blob_path:
            return "skipped", warnings

    storage_root = Path(settings.storage_root)
    storage_root.mkdir(parents=True, exist_ok=True)
    _copy_blob(storage_root, Path(path).resolve(), record["blob_path"], record["content_hash"])

    # Embeddings are only computed on the write path; the skip path above
    # returns before any work, satisfying "no recompute for unchanged
    # assets". A fixed provider/model stores an identical vector when canonical
    # text is unchanged; provider changes require an explicit reindex.
    record["embedding"] = embeddings.embed_document(record["canonical_text"], settings)

    if record.get("_reuse_preview") and record.get("_existing_preview_path"):
        record["preview_path"] = record["_existing_preview_path"]
        record["preview_content_type"] = previews.guess_content_type(
            record["_existing_preview_path"],
            record.get("_existing_preview_type") or "application/octet-stream",
        )
    else:
        record["preview_path"], record["preview_content_type"] = previews.generate_preview(
            storage_root, Path(path).resolve(), record["content_hash"], record["type"], record["name"]
        )
    record.pop("_reuse_preview", None)
    record.pop("_existing_preview_path", None)
    record.pop("_existing_preview_type", None)
    outcome = store.upsert(record)
    mapped = {"inserted": "ingested", "updated": "updated"}.get(outcome, outcome)
    return mapped, warnings


def ingest_path(
    store: Any,
    settings: Settings,
    path: str | Path,
    dry_run: bool = False,
    progress: Callable[[str], None] | None = None,
) -> dict:
    """Ingest a directory (or single file). Returns a report dict.

    dry_run scans and hashes but performs no writes.
    """
    target = Path(path).expanduser()
    if not target.exists():
        raise FileNotFoundError(f"path does not exist: {target}")
    report = IngestReport()
    if target.is_file():
        # Single-file ingestion: apply the known-extension policy instead of
        # defaulting unknown files to a type (previously notes.txt silently
        # became model_3d).
        if target.suffix.lower() not in EXTENSION_MAP:
            report.scanned = 1
            report.errors.append({
                "path": str(target),
                "error": (
                    f"unsupported extension {target.suffix.lower()!r}; single-file "
                    "ingestion requires a known asset extension"
                ),
            })
            return report.to_dict()
        files = [target]
        root = target.parent
    else:
        files = list(discover(target))
        root = target
    report.scanned = len(files)
    seen_hashes: set[str] = set()  # in-run dedupe for dry runs
    for file_path in files:
        try:
            if dry_run:
                record, hint, _warnings = build_record(store, settings, file_path, root)
                if hint in {"skip", "refresh"} or record["content_hash"] in seen_hashes:
                    report.skipped += 1
                else:
                    report.ingested += 1
                    seen_hashes.add(record["content_hash"])
            else:
                outcome, warnings = ingest_file(store, settings, file_path, root)
                if outcome == "ingested":
                    report.ingested += 1
                elif outcome == "updated":
                    report.updated += 1
                else:
                    report.skipped += 1
                for key, message in warnings.items():
                    report.warnings.append({"path": str(file_path), "kind": key, "message": message})
            if progress:
                progress(f"{file_path}")
        except Exception as exc:  # noqa: BLE001 - report per-file failures
            report.errors.append({"path": str(file_path), "error": str(exc)})
    return report.to_dict()
