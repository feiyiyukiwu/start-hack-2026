"""Run from Prototype/: python3 -m unittest discover tests"""
import tempfile
import unittest
from pathlib import Path

from src import params


class LoadParamsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self._orig = (params.CST_FILE, params.ASSUMPTIONS_FILE)
        params.CST_FILE = self.tmp / "cst.csv"
        params.ASSUMPTIONS_FILE = self.tmp / "own.csv"

    def tearDown(self):
        params.CST_FILE, params.ASSUMPTIONS_FILE = self._orig

    def write(self, path, rows):
        path.write_text("name,value,unit,source,note\n" + "".join(r + "\n" for r in rows))

    def test_tags_origin(self):
        self.write(params.CST_FILE, ["a,1,CHF,data pack p.1,"])
        self.write(params.ASSUMPTIONS_FILE, ["b,2,min,estimate,"])
        p = params.load_params()
        self.assertEqual(p["a"].origin, "CST")
        self.assertEqual(p["b"].origin, "ASSUMPTION")

    def test_same_name_in_both_files_fails(self):
        self.write(params.CST_FILE, ["a,1,CHF,data pack,"])
        self.write(params.ASSUMPTIONS_FILE, ["a,2,CHF,estimate,"])
        with self.assertRaises(ValueError):
            params.load_params()

    def test_missing_source_fails(self):
        self.write(params.ASSUMPTIONS_FILE, ["a,1,CHF,,"])
        with self.assertRaises(ValueError):
            params.load_params()


if __name__ == "__main__":
    unittest.main()
