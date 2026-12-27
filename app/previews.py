"""Preview generation (stdlib only).

Matrix (contract: "real previews where possible, explicit placeholders"):
- texture/sprite/ui_sprite/image_2d:
    * PNG  -> real thumbnail (conservative stdlib decoder/encoder, <=256px);
              falls back to serving the original bytes as the preview.
    * other image types -> original bytes reused as preview (documented MVP
              limit; phase 2 adds real thumbnails via Pillow/libvips).
- sfx/audio_fx:
    * WAV -> generated waveform SVG (real, derived from samples).
    * other audio -> explicit audio placeholder SVG.
- model_3d/animation_3d/material/vfx -> explicit placeholder SVG (no renderer
  in the MVP; phase 2 adds headless renders / video snapshots).
"""
from __future__ import annotations

import mimetypes
import struct
import wave
import zlib
from pathlib import Path
from typing import Any

SVG_CONTENT_TYPE = "image/svg+xml"
_CONTENT_TYPE_OVERRIDES = {
    ".glb": "model/gltf-binary",
    ".gltf": "model/gltf+json",
    ".fbx": "application/x-fbx",
    ".obj": "text/plain",
    ".mtl": "text/plain",
    ".dds": "image/vnd-ms-dds",
    ".exr": "image/x-exr",
    ".hdr": "image/x-hdr",
    ".tga": "image/x-tga",
}
_PREVIEW_WIDTH = 480
_PREVIEW_HEIGHT = 300
_THUMB_MAX_DIM = 256

_PLACEHOLDER_ACCENTS = {
    "model_3d": "#5b8db8",
    "animation_3d": "#8d6fc0",
    "material": "#b8895b",
    "texture": "#6fae7c",
    "sprite": "#c0a75e",
    "ui_sprite": "#5eb8ae",
    "image_2d": "#7c9bd1",
    "vfx": "#d16a5e",
    "sfx": "#9a7cc0",
    "audio_fx": "#c05e86",
}


def _escape(text: str) -> str:
    return (
        str(text)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def placeholder_svg(title: str, subtitle: str = "", accent: str = "#4a5568", note: str = "") -> bytes:
    """Deterministic placeholder preview for a type without a renderer."""
    subtitle_html = f'<text x="{_PREVIEW_WIDTH / 2}" y="185" text-anchor="middle" font-size="18" fill="#cbd5e0">{_escape(subtitle)}</text>' if subtitle else ""
    note_html = f'<text x="{_PREVIEW_WIDTH / 2}" y="262" text-anchor="middle" font-size="12" fill="#718096">{_escape(note)}</text>' if note else ""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{_PREVIEW_WIDTH}" height="{_PREVIEW_HEIGHT}" viewBox="0 0 {_PREVIEW_WIDTH} {_PREVIEW_HEIGHT}">'
        f'<rect width="100%" height="100%" fill="#1a202c"/>'
        f'<rect x="16" y="16" width="{_PREVIEW_WIDTH - 32}" height="{_PREVIEW_HEIGHT - 32}" fill="none" stroke="{accent}" stroke-width="2" rx="10"/>'
        f'<circle cx="{_PREVIEW_WIDTH / 2}" cy="110" r="42" fill="none" stroke="{accent}" stroke-width="3"/>'
        f'<text x="{_PREVIEW_WIDTH / 2}" y="118" text-anchor="middle" font-size="26" fill="{accent}">&#9651;</text>'
        f'<text x="{_PREVIEW_WIDTH / 2}" y="145" text-anchor="middle" font-size="15" fill="#a0aec0">{_escape(title)}</text>'
        f'{subtitle_html}'
        f'{note_html}'
        f"</svg>"
    ).encode("utf-8")


def type_placeholder_svg(asset_type: str, name: str = "") -> bytes:
    accent = _PLACEHOLDER_ACCENTS.get(asset_type, "#4a5568")
    return placeholder_svg(
        title=f"{asset_type} preview",
        subtitle=name[:60],
        accent=accent,
        note="Placeholder — no renderer available in MVP (phase 2: headless render)",
    )


def audio_placeholder_svg(name: str = "", subtitle: str = "audio") -> bytes:
    return placeholder_svg(
        title="audio preview",
        subtitle=name[:60] or subtitle,
        accent="#9a7cc0",
        note="Placeholder — waveform unavailable (phase 2: codec-aware rendering)",
    )


# ---------------------------------------------------------------------------
# WAV waveform (real preview for .wav files)
# ---------------------------------------------------------------------------

def wav_waveform_svg(path: Path, buckets: int = 240) -> bytes:
    """Build a waveform SVG from WAV sample peaks. Raises ValueError when
    the file is not readable PCM WAV (caller falls back to a placeholder)."""
    import math

    with wave.open(str(path), "rb") as wav_file:
        channels = wav_file.getnchannels()
        sample_rate = wav_file.getframerate()
        frames = wav_file.readframes(wav_file.getnframes())
        sample_width = wav_file.getsampwidth()
    if sample_width != 2 or frames == b"":
        raise ValueError("only 16-bit PCM WAV supported for waveforms")
    total_samples = len(frames) // 2
    if channels < 1 or total_samples == 0:
        raise ValueError("empty or malformed WAV")
    duration = total_samples / (sample_rate * channels) if sample_rate else 0.0
    samples_per_bucket = max(1, total_samples // buckets)
    peaks: list[float] = []
    offset = 0
    while offset + samples_per_bucket <= total_samples:
        peak = 0.0
        for i in range(offset, offset + samples_per_bucket, max(1, channels)):
            chunk = frames[i * 2: i * 2 + 2]
            if len(chunk) < 2:
                break
            value = struct.unpack("<h", chunk)[0] / 32768.0
            peak = max(peak, abs(value))
        peaks.append(peak)
        offset += samples_per_bucket
    if not peaks:
        raise ValueError("WAV too short for waveform")

    width, height = _PREVIEW_WIDTH, _PREVIEW_HEIGHT
    mid_y = height / 2
    usable_h = height * 0.55
    bar_w = width / len(peaks)
    bars = []
    for index, peak in enumerate(peaks):
        bar_h = max(1.0, peak * usable_h)
        x = index * bar_w
        bars.append(
            f'<rect x="{x:.2f}" y="{mid_y - bar_h:.2f}" width="{max(0.8, bar_w - 0.6):.2f}" '
            f'height="{bar_h * 2:.2f}" fill="#7ed3c1" rx="0.5"/>'
        )
    duration_text = f"{duration:.2f}s"
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">'
        f'<rect width="100%" height="100%" fill="#1a202c"/>'
        f'<line x1="0" y1="{mid_y}" x2="{width}" y2="{mid_y}" stroke="#2d3748" stroke-width="1"/>'
        f'{"".join(bars)}'
        f'<text x="10" y="20" font-size="12" fill="#a0aec0">waveform · {duration_text} · {channels}ch · {sample_rate}Hz</text>'
        f"</svg>"
    ).encode("utf-8")


def wav_audio_meta(path: Path) -> dict:
    """Derive basic audio metadata (channels, sample rate, duration)."""
    with wave.open(str(path), "rb") as wav_file:
        frames = wav_file.getnframes()
        rate = wav_file.getframerate()
        duration = frames / rate if rate else 0.0
        return {
            "format": "wav",
            "channels": wav_file.getnchannels(),
            "sample_rate": rate,
            "duration_seconds": round(duration, 3),
        }


# ---------------------------------------------------------------------------
# PNG inspection + conservative thumbnailing (stdlib zlib/struct only)
# ---------------------------------------------------------------------------

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def png_size(path: Path) -> tuple[int, int] | None:
    """Read (width, height) from a PNG IHDR chunk; None when not a PNG."""
    try:
        with open(path, "rb") as handle:
            header = handle.read(24)
        if len(header) < 24 or header[:8] != _PNG_SIGNATURE or header[12:16] != b"IHDR":
            return None
        width, height = struct.unpack(">II", header[16:24])
        return (int(width), int(height)) if width > 0 and height > 0 else None
    except OSError:
        return None


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def png_thumbnail(src: Path, dst: Path, max_dim: int = _THUMB_MAX_DIM) -> bool:
    """Downscale a PNG to fit ``max_dim`` (nearest neighbour) and write it.

    Supports 8-bit non-interlaced RGB/RGBA PNGs only; returns False for
    anything else so the caller can fall back to the original bytes.
    """
    try:
        data = src.read_bytes()
        if data[:8] != _PNG_SIGNATURE:
            return False
        offset = 8
        width = height = bit_depth = color_type = interlace = 0
        idat_chunks: list[bytes] = []
        while offset + 8 <= len(data):
            length = struct.unpack(">I", data[offset: offset + 4])[0]
            chunk_type = data[offset + 4: offset + 8]
            payload = data[offset + 8: offset + 8 + length]
            if chunk_type == b"IHDR":
                width, height, bit_depth, color_type, _compression, _filter, interlace = struct.unpack(">IIBBBBB", payload)
            elif chunk_type == b"IDAT":
                idat_chunks.append(payload)
            elif chunk_type == b"IEND":
                break
            offset += 12 + length
        if not width or not height or bit_depth != 8 or interlace != 0 or color_type not in (2, 6):
            return False
        channels = 3 if color_type == 2 else 4
        raw = zlib.decompress(b"".join(idat_chunks))
        stride = width * channels
        if len(raw) < (stride + 1) * height:
            return False
        # Unfilter scanlines.
        rows: list[bytearray] = []
        previous = bytearray(stride)
        pos = 0
        for _ in range(height):
            filter_type = raw[pos]
            pos += 1
            line = bytearray(raw[pos: pos + stride])
            pos += stride
            if filter_type == 1:
                for i in range(channels, stride):
                    line[i] = (line[i] + line[i - channels]) & 0xFF
            elif filter_type == 2:
                for i in range(stride):
                    line[i] = (line[i] + previous[i]) & 0xFF
            elif filter_type == 3:
                for i in range(stride):
                    left = line[i - channels] if i >= channels else 0
                    line[i] = (line[i] + ((left + previous[i]) >> 1)) & 0xFF
            elif filter_type == 4:
                for i in range(stride):
                    left = line[i - channels] if i >= channels else 0
                    upleft = previous[i - channels] if i >= channels else 0
                    line[i] = (line[i] + _paeth(left, previous[i], upleft)) & 0xFF
            elif filter_type != 0:
                return False
            rows.append(line)
            previous = line
        # Nearest-neighbour scale.
        scale = min(1.0, max_dim / max(width, height))
        new_w = max(1, int(width * scale))
        new_h = max(1, int(height * scale))
        out = bytearray()
        for y in range(new_h):
            src_y = min(height - 1, int(y / scale))
            out.append(0)  # filter: none
            src_row = rows[src_y]
            for x in range(new_w):
                src_x = min(width - 1, int(x / scale))
                out.extend(src_row[src_x * channels: src_x * channels + channels])
        # Re-encode.
        def chunk(chunk_type: bytes, payload: bytes) -> bytes:
            return (
                struct.pack(">I", len(payload))
                + chunk_type
                + payload
                + struct.pack(">I", zlib.crc32(chunk_type + payload) & 0xFFFFFFFF)
            )

        ihdr = struct.pack(">IIBBBBB", new_w, new_h, 8, color_type, 0, 0, 0)
        png_bytes = _PNG_SIGNATURE + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(out), 6)) + chunk(b"IEND", b"")
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(png_bytes)
        return True
    except (OSError, zlib.error, struct.error, ValueError):
        return False


# ---------------------------------------------------------------------------
# High-level preview generation used by ingestion
# ---------------------------------------------------------------------------

IMAGE_TYPES = frozenset({"texture", "sprite", "ui_sprite", "image_2d"})
AUDIO_TYPES = frozenset({"sfx", "audio_fx"})


def guess_content_type(filename: str, fallback: str = "application/octet-stream") -> str:
    override = _CONTENT_TYPE_OVERRIDES.get(Path(filename).suffix.lower())
    if override:
        return override
    guessed, _ = mimetypes.guess_type(filename)
    return guessed or fallback


def generate_preview(
    storage_root: Path,
    source_path: Path,
    content_hash: str,
    asset_type: str,
    name: str = "",
) -> tuple[str, str]:
    """Generate a preview for one asset; returns (relative path, content type).

    The preview file is written under ``storage_root/previews/<hash[:2]>/``.
    """
    previews_dir = storage_root / "previews" / content_hash[:2]
    previews_dir.mkdir(parents=True, exist_ok=True)
    suffix = source_path.suffix.lower()

    if asset_type in IMAGE_TYPES:
        if suffix == ".png":
            thumb_path = previews_dir / f"{content_hash}.png"
            if png_thumbnail(source_path, thumb_path):
                return _rel(storage_root, thumb_path), "image/png"
        # Fallback (non-PNG or unsupported PNG): reuse original bytes.
        preview_path = previews_dir / f"{content_hash}{suffix or '.bin'}"
        preview_path.write_bytes(source_path.read_bytes())
        return _rel(storage_root, preview_path), guess_content_type(source_path.name, "image/*")

    if asset_type in AUDIO_TYPES:
        if suffix == ".wav":
            try:
                svg = wav_waveform_svg(source_path)
                preview_path = previews_dir / f"{content_hash}.svg"
                preview_path.write_bytes(svg)
                return _rel(storage_root, preview_path), SVG_CONTENT_TYPE
            except (ValueError, wave.Error, OSError):
                pass
        preview_path = previews_dir / f"{content_hash}-audio.svg"
        preview_path.write_bytes(audio_placeholder_svg(name))
        return _rel(storage_root, preview_path), SVG_CONTENT_TYPE

    # model_3d, animation_3d, material, vfx and anything unknown: explicit placeholder.
    preview_path = previews_dir / f"{content_hash}.svg"
    preview_path.write_bytes(type_placeholder_svg(asset_type, name))
    return _rel(storage_root, preview_path), SVG_CONTENT_TYPE


def _rel(root: Path, path: Path) -> str:
    return str(path.resolve().relative_to(root.resolve()))
