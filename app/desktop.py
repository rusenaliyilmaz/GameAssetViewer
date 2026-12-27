"""Loopback backend for the Electron library launcher."""
import socket
import sys
import threading

import uvicorn

from .config import get_settings
from .main import create_app


def main():
    settings = get_settings()
    if not settings.library_token:
        raise RuntimeError("Launch with the Electron library command.")
    application = create_app(settings=settings)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        print(f"LIBRARY_PORT={listener.getsockname()[1]}", flush=True)
        server = uvicorn.Server(uvicorn.Config(application, access_log=False))
        def watch_parent():
            sys.stdin.buffer.read()
            server.should_exit = True

        threading.Thread(target=watch_parent, daemon=True).start()
        server.run(sockets=[listener])


if __name__ == "__main__":
    main()
