"""Guards keeping the production migration and both stores in sync."""
import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
MIGRATION = REPO_ROOT / "migrations" / "001_init.sql"


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.sql = MIGRATION.read_text(encoding="utf-8")

    def test_creates_vector_extension(self):
        self.assertIn("CREATE EXTENSION IF NOT EXISTS vector", self.sql)

    def test_embedding_column_dimension(self):
        self.assertRegex(self.sql, r"embedding\s+vector\(256\)")

    def test_all_ten_types_in_check_constraint(self):
        for asset_type in ("model_3d", "animation_3d", "material", "texture", "sprite",
                           "ui_sprite", "image_2d", "vfx", "sfx", "audio_fx"):
            self.assertIn(f"'{asset_type}'", self.sql)

    def test_all_five_perspectives_in_check_constraint(self):
        for perspective in ("none", "top_down", "side", "isometric", "front"):
            self.assertIn(f"'{perspective}'", self.sql)

    def test_fts_gin_index_uses_simple_config(self):
        # 'simple' keeps tokenization aligned with the shared [a-z0-9]+
        # tokenizer used by the SQLite fallback (no stemming divergence).
        self.assertIn("to_tsvector('simple', canonical_text)", self.sql)
        self.assertRegex(self.sql, r"USING GIN")

    def test_no_ann_index_on_exact_path(self):
        # The MVP guarantees EXACT cosine results, so the migration must not
        # create an approximate-nearest-neighbor index (HNSW/IVFFlat) on this
        # path. Commented phase-2 documentation is allowed.
        active_sql = "\n".join(
            line for line in self.sql.splitlines() if not line.strip().startswith("--")
        )
        self.assertNotIn("hnsw", active_sql.lower())
        self.assertNotIn("ivfflat", active_sql.lower())
        self.assertIn("Phase-2", self.sql)  # optimization must stay documented

    def test_content_hash_unique(self):
        self.assertIn("content_hash", self.sql)
        self.assertRegex(self.sql, r"content_hash\s+TEXT NOT NULL UNIQUE")


class PgStoreSqlTests(unittest.TestCase):
    """Static checks on the production store SQL (psycopg2 not required)."""

    def setUp(self):
        self.source = (REPO_ROOT / "app" / "store" / "pg_store.py").read_text(encoding="utf-8")

    def test_uses_cosine_distance_operator(self):
        self.assertIn("<=>", self.source)

    def test_uses_shared_or_tsquery_helper(self):
        # FTS branch must share the SQLite tokenizer/boolean semantics via
        # fts_or_tsquery + to_tsquery('simple', ...); plainto_tsquery (AND,
        # stemming 'english' config) diverged and is not allowed back.
        self.assertIn("fts_or_tsquery", self.source)
        self.assertIn("to_tsquery('simple'", self.source)
        self.assertNotIn("plainto_tsquery", self.source)

    def test_vector_branch_has_no_lexical_gate(self):
        # The vector branch must not be gated by tsvector/FTS predicates.
        vec_section = self.source[self.source.index("Branch 2 (vector)"):]
        vec_section = vec_section[:vec_section.index("scores = rrf_fuse")]
        self.assertNotIn("tsvector", vec_section)
        self.assertNotIn("tsquery", vec_section)
        self.assertNotIn("LIMIT", vec_section)

    def test_query_path_has_no_branch_limit_window(self):
        self.assertNotIn("branch_limit", self.source)

    def test_filter_placeholders_use_psycopg_style(self):
        self.assertNotIn("json_extract", self.source)  # sqlite-only function must not leak in

    def test_statement_splitter_on_real_migration(self):
        # _split_statements is pure; test it without importing psycopg2 by
        # re-implementing the check via the module only if importable.
        try:
            from app.store.pg_store import _split_statements
        except ImportError:
            self.skipTest("psycopg2 not installed; splitter tested in production env")
        statements = _split_statements(MIGRATION.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(statements), 8)
        joined = " ".join(statements)
        self.assertIn("CREATE EXTENSION", joined)
        self.assertIn("CREATE TABLE", joined)
        self.assertNotIn("hnsw", joined.lower())  # comments are stripped by the splitter


class SqliteSchemaSyncTests(unittest.TestCase):
    def test_sqlite_store_serializes_shared_connection(self):
        # ASSE-1 round-1 regression: the shared SQLite connection must be
        # thread-affinity-safe (synchronized ownership) for FastAPI worker
        # threads, and the q-path must not window results by branch limit.
        source = (REPO_ROOT / "app" / "store" / "sqlite_store.py").read_text(encoding="utf-8")
        self.assertIn("threading.RLock", source)
        self.assertIn("check_same_thread=False", source)
        self.assertNotIn("branch_limit", source)

    def test_sqlite_and_pg_column_overlap(self):
        from app.store.sqlite_store import SCHEMA as SQLITE_SCHEMA

        migration = MIGRATION.read_text(encoding="utf-8")
        expected_columns = [
            "id", "name", "type", "description", "style", "creator", "engine",
            "perspective", "size_bytes", "pack", "tags", "meta", "content_hash",
            "blob_path", "source_path", "blob_content_type", "preview_path",
            "preview_content_type", "canonical_text", "meta_fingerprint",
            "created_at", "updated_at",
        ]
        for column in expected_columns:
            self.assertIn(column, SQLITE_SCHEMA, f"missing in sqlite schema: {column}")
            self.assertRegex(migration, rf"\b{column}\s", f"missing in migration: {column}")


if __name__ == "__main__":
    unittest.main()
