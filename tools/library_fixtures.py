"""ASSE-12: deterministic tiny model, PNG and WAV fixtures (stdlib only).

Generates unique synthetic assets under ``root`` in
packs of 500, with category tokens (tree/rock/wood/...) in the filenames
and a unique comment line per model. Exclusive create only: never
overwrites, deletes, or builds lists of all files.
"""
from __future__ import annotations

import pathlib

from tests.helpers import make_png, make_wav

PACK_SIZE = 500
CATEGORIES = ("tree", "rock", "wood", "bush", "stone", "log")


def create_files(root: pathlib.Path, count: int) -> None:
    """Write ``count`` synthetic assets under ``root``."""
    root = pathlib.Path(root)
    root.mkdir(parents=True, exist_ok=False)
    for index in range(count):
        pack, slot = divmod(index, PACK_SIZE)
        category = CATEGORIES[index % len(CATEGORIES)]
        name = f"pack_{pack:03d}_{category}_{slot:03d}.obj"
        # Include 1% each of real image and audio thumbnails.
        if index % 100 == 0:
            make_png((root / name).with_suffix(".png"), 24, 24, (80, pack % 256, slot // 100))
            continue
        if index % 100 == 1:
            make_wav((root / name).with_suffix(".wav"), seconds=.025, freq=150 + index / 100)
            continue
        # Deterministic pseudo-vertices derived from the index alone; no RNG.
        verts = []
        for k in range(3):
            x = ((index * 7919 + k * 104729) % 2000) / 1000.0 - 1.0
            y = ((index * 6271 + k * 5171) % 2000) / 1000.0 - 1.0
            z = ((index * 4813 + k * 3571) % 2000) / 1000.0 - 1.0
            verts.append(f"v {x:.3f} {y:.3f} {z:.3f}")
        lines = [
            f"# fixture unique-id={index} pack={pack} slot={slot} category={category}",
            *verts,
            "f 1 2 3",
            "",
        ]
        path = root / name
        with path.open("x", encoding="utf-8") as handle:  # O_EXCL: never overwrite
            handle.write("\n".join(lines))
