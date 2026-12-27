"""AssetIndexer backend package.

Core is deliberately stdlib-only so ingestion, search and the SQLite
fallback store run everywhere; the FastAPI/Postgres production path is
import-guarded (see app/main.py and app/store/pg_store.py).
"""

__version__ = "0.1.0"
