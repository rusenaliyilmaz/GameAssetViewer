"""Test helpers: synthetic sample library covering all ten asset types.

PNGs and WAVs are generated with stdlib only (zlib/struct/wave); other asset
files are small text/binary stubs (content bytes are what matter for hashing,
previews and streaming).
"""
from __future__ import annotations

import json
import math
import struct
import wave
import zlib
from pathlib import Path


def make_png(path: Path, width: int = 64, height: int = 64, rgb: tuple[int, int, int] = (200, 80, 60)) -> Path:
    """Write a minimal valid 8-bit RGB PNG."""
    path.parent.mkdir(parents=True, exist_ok=True)

    def chunk(chunk_type: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + chunk_type
            + payload
            + struct.pack(">I", zlib.crc32(chunk_type + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = bytearray()
    for _ in range(height):
        raw.append(0)  # filter: none
        for x in range(width):
            shade = (x * 7 + _ * 13) % 256
            raw.extend((min(255, rgb[0] + shade // 4), rgb[1], min(255, rgb[2] + shade // 8)))
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
        + chunk(b"IEND", b"")
    )
    path.write_bytes(png)
    return path


def make_wav(path: Path, seconds: float = 0.4, rate: int = 8000, freq: float = 440.0, channels: int = 1) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    frames = int(seconds * rate)
    with wave.open(str(path), "wb") as wav_file:
        wav_file.setnchannels(channels)
        wav_file.setsampwidth(2)
        wav_file.setframerate(rate)
        data = bytearray()
        for i in range(frames):
            value = int(20000 * math.sin(2 * math.pi * freq * i / rate))
            for _ in range(channels):
                data.extend(struct.pack("<h", value))
        wav_file.writeframes(bytes(data))
    return path


def write_stub(path: Path, content: str = "stub") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def build_sample_library(root: Path) -> Path:
    """Create a sample library exercising all ten asset types plus packs,
    sidecars, a music/ambient dir (audio_fx), UI/sprite/texture image dirs and
    one asset with an empty description (search fallback coverage)."""
    root = Path(root)

    # model_3d
    write_stub(root / "models" / "hero_character.fbx", "FBX stub hero")
    (root / "models" / "hero_character.fbx.meta.json").write_text(json.dumps({
        "name": "Hero Character",
        "description": "Stylized human hero model with rig",
        "style": "stylized",
        "creator": "Red Fortress",
        "engine": "Unity",
        "perspective": "isometric",  # must be forced to none (non-2D)
        "pack": "Hero Pack",
        "tags": ["character", "rigged"],
        "meta": {"polycount": 12000},
    }), encoding="utf-8")
    write_stub(root / "models" / "tank.obj", "OBJ stub tank")

    # animation_3d
    write_stub(root / "animations" / "run_cycle.anim", "anim stub run")

    # material
    write_stub(root / "materials" / "brick_wall.material", "material stub brick")
    (root / "materials" / "brick_wall.material.meta.json").write_text(json.dumps({
        "name": "Brick Wall",
        "description": "",  # empty description -> canonical fallback coverage
        "style": "realistic",
        "creator": "Red Fortress",
        "pack": {"id": "env-pack", "name": "Environment Pack"},
    }), encoding="utf-8")

    # texture (image in textures/ dir)
    make_png(root / "textures" / "stone_wall.png", 64, 64, (120, 120, 125))

    # sprite (image in sprites/ dir)
    make_png(root / "sprites" / "knight_sprite.png", 48, 48, (220, 180, 40))
    # NOTE: no sidecar -> empty description fallback

    # ui_sprite (image in ui/ dir)
    make_png(root / "ui" / "icons" / "heart.png", 32, 32, (230, 60, 70))

    # image_2d (default image bucket)
    write_stub(root / "images" / "landscape.jpg", "not really jpeg bytes")

    # vfx (stub + video-based)
    write_stub(root / "vfx" / "explosion_burst.vfx", "vfx stub explosion")
    write_stub(root / "vfx" / "intro_video.mp4", "fake mp4 bytes")

    # sfx (real wav in audio/) + audio_fx (music dir)
    make_wav(root / "audio" / "explosion.wav", seconds=0.3, freq=220.0)
    make_wav(root / "music" / "battle_theme.wav", seconds=0.5, freq=330.0, channels=2)

    # duplicate-content file: identical bytes to hero_character.fbx -> must
    # dedupe to a single asset (content-hash identity).
    write_stub(root / "models_dup" / "hero_copy.fbx", "FBX stub hero")

    # ignored file: unknown extension
    write_stub(root / "notes.txt", "ignore me")

    return root
