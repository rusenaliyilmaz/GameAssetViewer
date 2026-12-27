# Local library pilot

On an Apple Silicon Mac (Mac17,6, macOS 26.5.2), indexing 100,000 generated files in place took about 77 seconds. An unchanged rescan took 3.4 seconds. The first search after opening a fresh index took about one second. The test measured the store directly, excluding Electron rendering and HTTP.

The last run used one fresh fixture folder, followed by a metadata-only scan. Over three mixed runs the initial scan took 76–77 seconds, and the unchanged scan took 3.3–3.4 seconds.

| Measured operation | Last run |
| --- | ---: |
| Initial index | 76.68 s |
| Unchanged rescan | 3.37 s |
| First search after opening | 1000 ms |
| First search after unchanged rescan | 35.5 ms |
| Warm search median / p95, connected | 48.2 / 58.0 ms |
| Warm search median / p95, disconnected | 47.9 / 55.7 ms |

The last run reported 281.7 MiB peak process RSS and 489.0 MiB catalog files including SQLite journals and previews. Source files and Electron memory are excluded. The benchmark checks catalog count, unchanged-scan hash calls and reuse of the warm search snapshot. It exercises the initial cold query separately. A warm p95 of 100 ms offline and 500 ms online, an unchanged scan of 60 seconds and a 2 GiB resident-memory budget were the review panel’s pilot targets.

## Reproduce

From a checkout with the Python API extras installed, run `python -m tools.benchmark_library --count 100000 --queries 100`. Each invocation creates an empty SQLite catalog and a new synthetic folder in temporary storage, then removes both. Allow several GB of temporary free space. Use `--count 1000 --queries 10` for a quick check.

The workload consists of 98,000 tiny OBJ triangles, 1,000 PNG images and 1,000 short WAVs. It includes real discovery, hashing, hash vectors (256 dimensions), preview generation and database writes. Each search phase runs 100 unfiltered text queries returning up to 24 assets. The second phase renames the source directory to simulate a disconnected drive. The p95 is the sample at zero-based index `floor(.95 × (n−1))` after sorting.

## Pilot boundary

These measurements apply to synthetic assets on the local filesystem and the offline hash backend. They exclude physical USB throughput, live disconnection under load, full-sized 3D scenes and textures, filtered searches, Gemma inference, Postgres and end-to-end renderer latency. The source-folder benchmark uses a fresh catalog each time without flushing the operating system’s file cache. Validate a representative drive sample and its preview coverage before indexing the full collection.
