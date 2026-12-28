# Local library pilot

On an Apple Silicon Mac (Mac17,6, macOS 26.5.2), indexing 100,000 generated files in place took 78.5 seconds. An unchanged rescan took 3.7 seconds. The first query after initial indexing took 975 ms, and the first query after closing and reopening the catalog took 996 ms. The test measured the store directly, excluding Electron rendering and HTTP.

The latest run used one fresh fixture folder, followed by a metadata-only scan.

| Measured operation | Last run |
| --- | ---: |
| Initial index | 78.55 s |
| Unchanged rescan | 3.68 s |
| First query after initial indexing (in-process cold cache) | 975 ms |
| First query after an unchanged rescan | 35.0 ms |
| First query after closing and reopening the catalog | 996 ms |
| Warm search median / p95, connected | 48.0 / 55.5 ms |
| Warm search median / p95, disconnected | 47.4 / 55.3 ms |

The last run reported 283.4 MiB peak process RSS and 481.4 MiB catalog files after closing the catalog connections. Source files and Electron memory are excluded. The benchmark checks catalog count, unchanged-scan hash calls and reuse of the warm search snapshot. It exercises the initial cold query separately. It also verifies that renaming the source reports the folder as `offline`, makes a sample original unavailable, returns identical asset IDs and totals for all 100 online/offline queries, and reproduces the same results after reopening the catalog. A warm p95 of 100 ms offline and 500 ms online, an unchanged scan of 60 seconds and a 2 GiB resident-memory budget were the review panel’s pilot targets.

## Reproduce

From a checkout with the Python API extras installed, run `python -m tools.benchmark_library --count 100000 --queries 100`. Each invocation creates an empty SQLite catalog and a new synthetic folder in temporary storage, then removes both. Allow several GB of temporary free space. Use `--count 1000 --queries 10` for a quick check. The default benchmark uses the deterministic hash backend for a stable baseline; pass `--backend gemma --batch-size 32` to measure local semantic embeddings.

The workload consists of 98,000 tiny OBJ triangles, 1,000 PNG images and 1,000 short WAVs. It includes real discovery, hashing, hash vectors (256 dimensions), preview generation and database writes. Each search phase runs 100 unfiltered text queries returning up to 24 assets. The second phase renames the source directory and verifies that the folder is offline and cached search results are unchanged. The p95 is the sample at zero-based index `floor(.95 × (n−1))` after sorting. The reopen measurement closes both the library and SQLite store, releases the cached snapshot, reopens the catalog, and checks the first query against the pre-close result.

## Local Gemma run

The same Mac also indexed 100,000 generated assets with local `google/embeddinggemma-2` embeddings in batches of 32. The initial run took 308.0 seconds including the cached model load, and the unchanged metadata-only rescan took 3.80 seconds. The first query after reopening the store took 1,114 ms. Warm connected/offline p95 was 133.9 ms / 139.5 ms, and peak process RSS was 2,120 MiB. The catalog occupied 481.4 MiB. The reopened-store measurement kept the loaded model resident, so it excludes cold model-load time.

The initial scan stores one 256-dimensional vector per asset in SQLite. Unchanged rescans reuse those vectors without calling the embedding model. Query text is embedded locally when a search runs, which accounts for the difference between the Gemma and hash-mode warm-search timings. Reproduce with `python -m tools.benchmark_library --count 100000 --queries 100 --backend gemma --batch-size 32`.

## Pilot boundary

These measurements apply to synthetic assets on the local filesystem and the offline hash backend. They exclude physical USB throughput, live disconnection under load, full-sized 3D scenes and textures, filtered searches, Gemma inference, Postgres and end-to-end renderer latency. The desktop default is local Gemma; the figures above remain the hash-backend baseline. The source-folder benchmark uses a fresh catalog each time without flushing the operating system’s file cache. Validate a representative drive sample and its preview coverage before indexing the full collection.
