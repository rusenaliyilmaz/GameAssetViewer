"""Local SQLite library. Originals stay on user-selected volumes."""
from __future__ import annotations

import os
import stat
import threading
import logging
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

from . import embeddings, previews
try:
    from PIL import Image
except ImportError:
    Image = None

from .ingest import EXTENSION_MAP, build_record
from .store.sqlite_store import SqliteAssetStore, _utcnow


def identity(root):
    info = root.stat()
    # macOS fsid distinguishes volumes, including a replacement at the same path.
    volume = getattr(os.statvfs(root), "f_fsid", info.st_dev)
    return f"{volume}:{info.st_ino}"


def connected(folder):
    root = Path(folder["path"])
    try:
        return root.resolve(strict=True) == root and identity(root) == folder["identity"]
    except (OSError, RuntimeError):
        return False


def signature(info):
    return f"{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}"


def cached_preview(settings, path, record):
    location = settings.storage_root
    digest = record["content_hash"]
    kind = record["type"]
    if kind in previews.IMAGE_TYPES and Image is not None:
        try:
            with Image.open(path) as image:
                if image.width * image.height <= 24_000_000:
                    image.thumbnail((256, 256))
                    dest = location / "previews" / digest[:2] / (digest + ".png")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    image.convert("RGBA").save(dest)
                    return str(dest.relative_to(location)), "image/png"
        except (OSError, ValueError, Image.DecompressionBombError):
            pass
    elif path.suffix.lower() == ".wav" and record["size_bytes"] <= 8_000_000:
        return previews.generate_preview(location, path, digest, kind, record["name"])
    # One shared fallback per type, even for huge libraries of models.
    dest = location / "previews" / "library" / (kind + ".svg")
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(previews.type_placeholder_svg(kind))
    return str(dest.relative_to(location)), previews.SVG_CONTENT_TYPE


class Library:
    def __init__(self, store: SqliteAssetStore):
        self.store = store
        self.db = store._conn
        self.lock = store._lock
        self.jobs = ThreadPoolExecutor(max_workers=1, thread_name_prefix="library")
        self.progress = {}
        self.stopping = threading.Event()

    def close(self):
        self.stopping.set()
        self.jobs.shutdown(cancel_futures=True)

    def folders(self):
        with self.lock:
            rows = self.db.execute("""
                SELECT f.*, (SELECT count(*) FROM library_files WHERE folder_id=f.id) AS count
                FROM library_folders f ORDER BY path
            """).fetchall()
        result = []
        for row in rows:
            folder = dict(row)
            folder["name"] = Path(row["path"]).name or row["path"]
            folder["status"] = "online" if connected(row) else "offline"
            folder["processed"] = folder["count"]
            with self.lock:
                folder.update(self.progress.get(row["id"], {}))
            result.append(folder)
        return result

    def add(self, path):
        root = Path(path).resolve(strict=True)
        storage = self.store.settings.storage_root.resolve()
        if not root.is_dir() or root == root.parent or root.is_relative_to(storage):
            raise ValueError("Choose a source folder outside catalog storage.")
        key = uuid4().hex
        root_identity = identity(root)
        with self.lock, self.db:
            for row in self.db.execute("SELECT * FROM library_folders"):
                existing = Path(row["path"])
                if existing.is_relative_to(root) or root.is_relative_to(existing) or row["identity"] == root_identity:
                    raise ValueError("This folder overlaps a folder already in the library.")
            self.db.execute("INSERT INTO library_folders(id,path,identity) VALUES (?,?,?)",
                            (key, str(root), root_identity))
        return key

    def _folder(self, key):
        with self.lock:
            row = self.db.execute("SELECT * FROM library_folders WHERE id=?", (key,)).fetchone()
        if not row:
            raise KeyError(key)
        return row

    def queue(self, key):
        with self.lock:
            self._folder(key)
            if self.progress.get(key, {}).get("status") in ("queued", "scanning"):
                return
            self.progress[key] = {"status": "queued"}
            self.jobs.submit(self.scan, key)

    def _prune(self, key, generation):
        self.db.execute("DELETE FROM library_files WHERE folder_id=? AND generation<>?", (key, generation))
        # A path may have been overwritten in an earlier committed batch.
        self.db.execute("""
            DELETE FROM assets WHERE blob_path='' AND NOT EXISTS (
                SELECT 1 FROM library_files WHERE asset_id=assets.id
            )
        """)

    def remove(self, key):
        with self.lock, self.db:
            self._folder(key)
            if self.progress.get(key, {}).get("status") in ("queued", "scanning"):
                raise ValueError("Wait for the scan to finish.")
            self._prune(key, "")
            self.db.execute("DELETE FROM library_folders WHERE id=?", (key,))
            self.progress.pop(key, None)

    def locate(self, asset_id):
        with self.lock:
            rows = self.db.execute("""
                SELECT f.*, l.relative_path, l.signature FROM library_files l
                JOIN library_folders f ON l.folder_id=f.id WHERE l.asset_id=?
                ORDER BY f.path,l.relative_path
            """, (asset_id,)).fetchall()
        for row in rows:
            if not connected(row):
                continue
            root = Path(row["path"])
            path = root / row["relative_path"]
            try:
                if path.resolve(strict=True) != path or not path.is_relative_to(root) or ".." in path.parts:
                    continue
                info = path.stat()
                if stat.S_ISREG(info.st_mode) and row["signature"].split("|")[0] == signature(info):
                    return path
            except (OSError, RuntimeError):
                continue
        return None

    def _prepare(self, root, path):
        record, hint, _ = build_record(self.store, self.store.settings, path, root)
        existing = self.store.get(record["id"])
        if existing and (existing.blob_path or hint in ("skip", "refresh")):
            return record["id"], None
        record["blob_path"] = ""
        record["embedding"] = embeddings.embed_document(record["canonical_text"], self.store.settings)
        record["preview_path"], record["preview_content_type"] = cached_preview(self.store.settings, path, record)
        return record["id"], record

    def _flush(self, batch):
        with self.lock, self.db:
            for location, record in batch:
                if record:
                    self.store.upsert(record, commit=False)
                self.db.execute("INSERT OR REPLACE INTO library_files VALUES (?,?,?,?,?)", location)
        batch.clear()

    def scan(self, key):
        folder = self._folder(key)
        root = Path(folder["path"])
        generation = uuid4().hex
        state = {"status": "scanning", "processed": 0, "errors": 0}
        with self.lock:
            self.progress[key] = state
        try:
            if not connected(folder):
                raise FileNotFoundError(root)
            self._walk(folder, root, generation, state)
            if not connected(folder) or self.stopping.is_set():
                raise InterruptedError()
            with self.lock, self.db:
                if not state["errors"]:
                    self._prune(key, generation)
                self.db.execute("UPDATE library_folders SET last_scan=?, errors=? WHERE id=?",
                                (_utcnow(), state["errors"], key))
            state["status"] = "error" if state["errors"] else "online"
        except Exception as exc:
            logging.getLogger(__name__).warning("Scan stopped for %s: %s", key, exc)
            state.update(status="error", message=str(exc), errors=state["errors"] + 1)
        finally:
            with self.lock:
                if state["status"] == "online" or not connected(folder):
                    self.progress.pop(key, None)
        return state

    def _walk(self, folder, root, generation, state):
        key = folder["id"]
        storage = self.store.settings.storage_root.resolve()
        batch = []

        def failed(error):
            state["errors"] += 1
            state["message"] = str(error)

        for directory, dirs, files in os.walk(root, onerror=failed):
            parent = Path(directory)
            dirs[:] = sorted(d for d in dirs if parent / d != storage and not (parent / d).is_symlink())
            sidecars = {f for f in files if f.endswith(".json")}
            for name in sorted(files):
                if self.stopping.is_set():
                    return
                path = parent / name
                if name.startswith(".") or path.suffix.lower() not in EXTENSION_MAP:
                    continue
                if state["processed"] % 128 == 0 and not connected(folder):
                    raise InterruptedError("Folder disconnected")
                try:
                    if path.is_symlink() or path.resolve(strict=True) != path:
                        continue
                    info = path.stat()
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    relative = str(path.relative_to(root))
                    stamp = signature(info)
                    for filename in (name + ".meta.json", name + ".json", path.stem + ".json"):
                        if filename in sidecars:
                            stamp += "|" + filename + signature((parent / filename).lstat())
                    with self.lock:
                        old = self.db.execute(
                            "SELECT asset_id FROM library_files WHERE folder_id=? AND relative_path=? AND signature=?",
                            (key, relative, stamp)).fetchone()
                    if old:
                        asset_id, record = old[0], None
                    else:
                        asset_id, record = self._prepare(root, path)
                        if signature(path.stat()) != signature(info):
                            raise OSError("File changed during indexing")
                    batch.append(((key, relative, asset_id, stamp, generation), record))
                    state["processed"] += 1
                except (OSError, ValueError) as error:
                    failed(error)
                if len(batch) >= 128:
                    self._flush(batch)
        self._flush(batch)
