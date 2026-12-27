"""Private loopback operations used by Electron main."""
from hmac import compare_digest

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel


class Selection(BaseModel):
    path: str


def authorize(request: Request, token: str):
    if not token or not compare_digest(request.headers.get("x-library-token", "").encode(), token.encode()):
        raise HTTPException(403, "Desktop access required")


def register_routes(app, library):
    router = APIRouter(prefix="/api/library")

    @router.get("/folders")
    def folders():
        return library.folders()

    @router.post("/folders")
    def add(selection: Selection):
        try:
            key = library.add(selection.path)
        except (ValueError, OSError, RuntimeError) as exc:
            raise HTTPException(400, str(exc)) from exc
        library.queue(key)
        return {"id": key}

    @router.post("/folders/{key}/reconnect")
    def reconnect(key: str, selection: Selection):
        try:
            library.add(selection.path, reconnect_id=key)
            library.queue(key)
        except KeyError:
            raise HTTPException(404, "Unknown folder")
        except (OSError, ValueError, RuntimeError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"id": key}

    @router.post("/folders/{key}/rescan")
    def rescan(key: str):
        try:
            library.queue(key)
        except KeyError:
            raise HTTPException(404, "Unknown folder")
        return {"id": key}

    @router.delete("/folders/{key}")
    def remove(key: str):
        try:
            library.remove(key)
        except KeyError:
            raise HTTPException(404, "Unknown folder")
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        return {"id": key}

    @router.get("/locations/{asset_id}")
    def location(asset_id: str):
        path = library.locate(asset_id)
        if not path:
            raise HTTPException(404, "Original unavailable. Reconnect the drive or rescan the folder.")
        return {"path": str(path)}

    app.include_router(router)
