"""Local SQLite library. Originals stay on user-selected volumes."""
from __future__ import annotations

import logging
import os
import stat
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

from . import embeddings, previews

try:
    from PIL import Image
except ImportError:
    Image = None

from .ingest import (
    EXTENSION_MAP,
    OutsideRootError,
    _resolve_inside_root,
    build_record,
    sidecar_candidates,
)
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


def sidecar_signature(path: Path, root: Path) -> str:
    """Fingerprint the bytes' source used by load_sidecar, including link targets."""
    try:
        info = path.lstat()
    except OSError:
        return "missing"
    if stat.S_ISLNK(info.st_mode):
        try:
            resolved = _resolve_inside_root(path, root)
        except OutsideRootError:
            return "outside:" + signature(info)
        try:
            target = resolved.stat()
        except OSError:
            return "broken:" + signature(info)
        return "link:" + signature(info) + ":" + signature(target)
    return ("file:" if stat.S_ISREG(info.st_mode) else "other:") + signature(info)


def sidecar_stamp(path: Path, root: Path, names: set[str] | None = None) -> str:
    parts = []
    for candidate in sidecar_candidates(path):
        if names is not None and candidate.name not in names:
            continue
        fingerprint = sidecar_signature(candidate, root)
        if fingerprint != "missing":
            parts.append(f"|{candidate.name}:{fingerprint}")
    return "".join(parts)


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
            if folder["status"] == "online" and folder["errors"]:
                folder["status"] = "error"
            with self.lock:
                folder.update(self.progress.get(row["id"], {}))
            result.append(folder)
        return result

    def add(self, path, *, reconnect_id=None):
        if not path or not Path(path).is_absolute():
            raise ValueError("Choose a folder with the system picker.")
        root = Path(path).resolve(strict=True)
        storage = self.store.settings.storage_root.resolve()
        if not root.is_dir() or root == root.parent or root.is_relative_to(storage):
            raise ValueError("Choose a source folder outside catalog storage.")
        key = reconnect_id or uuid4().hex
        root_identity = identity(root)
        with self.lock, self.db:
            if reconnect_id:
                previous = self._folder(key)
                if connected(previous):
                    raise ValueError("The previous folder is online. Rescan it instead.")
                if self.progress.get(key, {}).get("status") in ("queued", "scanning"):
                    raise ValueError("Wait for the scan to finish.")
            for row in self.db.execute("SELECT * FROM library_folders WHERE id<>?", (key,)):
                existing = Path(row["path"])
                if existing.is_relative_to(root) or root.is_relative_to(existing) or row["identity"] == root_identity:
                    raise ValueError("This folder overlaps a folder already in the library.")
            if reconnect_id:
                # Explicit picker confirmation is required for a different volume.
                # Retain cached records until an entire successful scan finishes.
                self.db.execute("UPDATE library_folders SET path=?, identity=? WHERE id=?",
                                (str(root), root_identity, key))
                self.db.execute("UPDATE library_files SET signature='' WHERE folder_id=?", (key,))
            else:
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

    def _prune(self, key, *, remove=False):
        if not remove:
            self.db.execute("""
                DELETE FROM library_files WHERE folder_id=? AND relative_path IN (
                    SELECT relative_path FROM scan_pending
                )
            """, (key,))
        else:
            self.db.execute("DELETE FROM library_files WHERE folder_id=?", (key,))
        # A path may have been overwritten in an earlier committed batch.
        self.db.execute("""
            DELETE FROM assets WHERE blob_path='' AND NOT EXISTS (
                SELECT 1 FROM library_files WHERE asset_id=assets.id
            )
        """)

    def remove(self, key):
        with self.lock, self.db:
            self._folder(key)
            # A different scan can have a deduplicated record waiting in
            # its uncommitted batch. Never prune its last persisted location.
            if any(job["status"] in ("queued", "scanning") for job in self.progress.values()):
                raise ValueError("Wait for all folder scans to finish before removing a folder.")
            self._prune(key, remove=True)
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

    def _prepare(self, root, path, *, embed=True):
        record, hint, _ = build_record(self.store, self.store.settings, path, root)
        if hint == "refresh":
            return record["id"], {
                "id": record["id"],
                "_refresh_preview_type": record["_refresh_preview_type"],
            }
        existing = self.store.get(record["id"])
        if existing and (existing.blob_path or hint == "skip"):
            return record["id"], None
        record["blob_path"] = ""
        record["preview_path"], record["preview_content_type"] = cached_preview(self.store.settings, path, record)
        if embed:
            record["embedding"] = embeddings.embed_document(record["canonical_text"], self.store.settings)
        return record["id"], record

    def _flush(self, batch):
        with self.lock, self.db:
            for location, record in batch:
                if record:
                    if "_refresh_preview_type" in record:
                        self.store.update_preview_content_type(
                            record["id"], record["_refresh_preview_type"], commit=False
                        )
                    else:
                        self.store.upsert(record, commit=False)
                if location[2] is not None:
                    self.db.execute("INSERT OR REPLACE INTO library_files VALUES (?,?,?,?)", location)
                self.db.execute("DELETE FROM scan_pending WHERE relative_path=?", (location[1],))
        batch.clear()

    def scan(self, key):
        folder = self._folder(key)
        root = Path(folder["path"])
        state = {"status": "scanning", "processed": 0, "errors": 0}
        with self.lock:
            self.progress[key] = state
        try:
            if not connected(folder):
                raise FileNotFoundError(root)
            # Only the single scan worker owns this temporary set. No per-file
            # catalog writes for unchanged locations, even after a prior crash.
            with self.lock, self.db:
                self.db.execute("CREATE TEMP TABLE IF NOT EXISTS scan_pending(relative_path TEXT PRIMARY KEY)")
                self.db.execute("DELETE FROM scan_pending")
                self.db.execute("INSERT INTO scan_pending SELECT relative_path FROM library_files WHERE folder_id=?", (key,))
            self._walk(folder, root, state)
            if not connected(folder) or self.stopping.is_set():
                raise InterruptedError()
            with self.lock, self.db:
                if not state["errors"]:
                    self._prune(key)
                self.db.execute("UPDATE library_folders SET last_scan=?, errors=? WHERE id=?",
                                (_utcnow(), state["errors"], key))
            state["status"] = "error" if state["errors"] else "online"
        except Exception as exc:
            if connected(folder):
                logging.getLogger(__name__).warning("Scan stopped for %s: %s", key, exc)
            state.update(status="error", message=str(exc), errors=state["errors"] + 1)
        finally:
            with self.lock:
                if state["status"] == "online" or not connected(folder):
                    self.progress.pop(key, None)
        return state

    def _walk(self, folder, root, state):
        key = folder["id"]
        storage = self.store.settings.storage_root.resolve()
        batch = []
        embedding_batch = []
        batch_size = max(1, int(getattr(self.store.settings, "embedding_batch_size", 32)))

        def flush_embeddings():
            if not embedding_batch:
                return
            vectors = embeddings.embed_documents(
                [record["canonical_text"] for _, record in embedding_batch],
                self.store.settings,
            )
            if len(vectors) != len(embedding_batch):
                raise ValueError("embedding backend returned an unexpected batch size")
            for (location, record), vector in zip(embedding_batch, vectors):
                record["embedding"] = vector
                batch.append((location, record))
            embedding_batch.clear()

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
                    sidecar_state = sidecar_stamp(path, root, sidecars)
                    stamp = signature(info) + sidecar_state
                    with self.lock:
                        old = self.db.execute(
                            "SELECT asset_id FROM library_files WHERE folder_id=? AND relative_path=? AND signature=?",
                            (key, relative, stamp)).fetchone()
                    if old:
                        batch.append(((key, relative, None, stamp), None))
                    else:
                        asset_id, record = self._prepare(root, path, embed=False)
                        if (
                            signature(path.stat()) != signature(info)
                            or sidecar_stamp(path, root) != sidecar_state
                        ):
                            raise OSError("File or sidecar changed during indexing")
                        location = (key, relative, asset_id, stamp)
                        if record and "_refresh_preview_type" not in record:
                            embedding_batch.append((location, record))
                        else:
                            batch.append((location, record))
                    state["processed"] += 1
                except (OSError, ValueError) as error:
                    failed(error)
                if len(embedding_batch) >= batch_size:
                    flush_embeddings()
                if len(batch) >= 128:
                    self._flush(batch)
        flush_embeddings()
        self._flush(batch)
