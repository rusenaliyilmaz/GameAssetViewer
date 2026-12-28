This was built entirely by AI, with little to no supervision. Use it as you desire, I release it under Creative Commons Zero.

# Game Asset Viewer

A local game-asset library with a Python backend, a web/Electron frontend,
search, metadata, previews, and optional 3D viewing.

## Core features

- **Hybrid search and filters:** combine text, semantic search, and classic
  filters for type, style, creator, engine, perspective, pack, and file size.
- **Rich asset details:** inspect metadata and tags, image and audio previews,
  and interactive 3D model details.
- **Local library workflow:** index folder-based libraries, keep an offline
  SQLite catalog, and use the web or Electron interface.

## A look inside

![AssetIndexer library overview](docs/images/library-overview.svg)

*Library overview: search, filters, metadata, and type-aware previews.*

![AssetIndexer asset details](docs/images/asset-detail.svg)

*Asset details: 3D preview, metadata, tags, and original-file actions.*

## Requirements

- Python 3.11 or newer
- Node.js 18 or newer and npm
- macOS on Apple Silicon for the packaged desktop app

## Setup

From the repository root:

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[api,dev]'
npm --prefix frontend ci
```

For semantic embeddings, install the optional embedding dependencies with
`python -m pip install -e '.[embeddings]'`. The lightweight `hash` backend
is useful for offline tests and does not download a model.

## Use

Run the backend and try the CLI:

```sh
export ASSETINDEXER_EMBEDDING_BACKEND=hash
python -m app.cli init-db
python -m app.cli ingest ./samples
python -m app.cli search "explosion fire"
python -m app.cli serve --port 8000
```

Open the offline frontend demo with:

```sh
python3 -m http.server 5174 --bind 127.0.0.1 --directory frontend
```

Then visit `http://127.0.0.1:5174/?demo=1`. To use the API instead, start the
backend and open `http://127.0.0.1:5174/?api=http://127.0.0.1:8000`.

For the Electron library app, run `npm --prefix frontend run library` after
setup. See `API_CONTRACT.md` and `frontend/README.md` for the API and desktop
details.

## Test and build

```sh
python -m unittest discover -v
npm --prefix frontend run check
```

Build the macOS arm64 desktop release (the output is written to the ignored
`frontend/release/` directory):

```sh
npm --prefix frontend run dist
```

## License and notices

The original project code, documentation, and interface mockups are released
under CC0 1.0; see `LICENSE`. Third-party dependencies and models retain their
own licenses; see `NOTICE`.
