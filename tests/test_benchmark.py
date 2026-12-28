import contextlib
import io
import unittest

try:
    import numpy  # noqa: F401

    NUMPY_AVAILABLE = True
except ImportError:
    NUMPY_AVAILABLE = False

from tools.benchmark_library import benchmark


@unittest.skipUnless(NUMPY_AVAILABLE, "benchmark snapshot checks require NumPy")
class BenchmarkTests(unittest.TestCase):
    def test_benchmark_verifies_offline_results_and_reopened_search(self):
        with contextlib.redirect_stdout(io.StringIO()):
            results = benchmark(count=30, queries=4)
        self.assertEqual(results["count"], 30)
        self.assertEqual(results["embedding_backend"], "hash")
        self.assertEqual(results["batch_size"], 32)
        self.assertEqual(
            results["offline_verified"],
            {"folder_status": "offline", "original_available": False, "matching_queries": 4},
        )
        self.assertIn("reopen_search_ms", results)
        self.assertGreaterEqual(results["reopen_search_ms"], 0)
        self.assertGreater(results["online"]["p95_ms"], 0)
        self.assertGreater(results["offline"]["p95_ms"], 0)


if __name__ == "__main__":
    unittest.main()
