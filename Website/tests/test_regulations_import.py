"""The regulation import: idempotent, loses nothing, keeps Kreis 1 out of the website, never touches the workbook."""
import hashlib
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import import_regulations as imp  # noqa: E402

DB = imp.DB


def digest():
    h = {}
    for p in sorted(list(DB.glob("*.json")) + list((DB / "raw").glob("*.json")) + [imp.OUT_JS]):
        h[str(p)] = hashlib.sha256(p.read_bytes()).hexdigest()
    return h


class RegulationImport(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src_hash = hashlib.sha256(imp.SRC_DEFAULT.read_bytes()).hexdigest()
        imp.main(["x"])
        cls.first = digest()
        imp.main(["x"])
        cls.second = digest()

    def test_idempotent(self):
        self.assertEqual(self.first, self.second)

    def test_workbook_not_modified(self):
        self.assertEqual(hashlib.sha256(imp.SRC_DEFAULT.read_bytes()).hexdigest(), self.src_hash)
        self.assertEqual(json.loads((DB / "meta.json").read_text())["sha256"], self.src_hash)

    def test_no_duplicates_and_nothing_dropped(self):
        rules = json.loads((DB / "rules.json").read_text())
        ids = [r["id"] for r in rules]
        self.assertEqual(len(ids), len(set(ids)))
        wb_rl = [r for r in json.loads((DB / "raw" / "Routing_Logic_Ready.json").read_text()) if r and str(r[0]).startswith("RL")]
        self.assertTrue({r[0] for r in wb_rl} <= set(ids), "a Routing_Logic_Ready rule is missing")
        for name, n in json.loads((DB / "meta.json").read_text())["counts"].items():
            self.assertGreater(n, 0, name)

    def test_source_and_status_kept(self):
        for r in json.loads((DB / "rules.json").read_text()):
            self.assertTrue(r["source_ids"] or r["source_url"], r["id"])
            self.assertIn(r["status"], {"VERIFIED", "OSM_UNVERIFIED", "CONFLICT", "UNVERIFIED"})
        self.assertTrue(any(r["legal_reference"] for r in json.loads((DB / "rules.json").read_text())))

    def test_kreis1_hidden_in_website_but_stored(self):
        web = imp.OUT_JS.read_text(encoding="utf-8")
        body = json.loads(web[web.index("window.CST_DATA.regulations = ") + len("window.CST_DATA.regulations = "):].rstrip().rstrip(";"))
        for r in body["rules"]:
            self.assertTrue(r["districts"] == "ALL" or set(r["districts"]) & {4, 5}, r["id"])
        stored = json.loads((DB / "rules.json").read_text())
        self.assertTrue(any(r["districts"] == [1] for r in stored))
        full = json.loads((DB / "engine_all_districts.json").read_text())
        self.assertTrue(any(r["districts"] == [1] for r in full["rules"]))

    def test_unmatched_rules_are_flagged_not_dropped(self):
        rules = json.loads((DB / "rules.json").read_text())
        flagged = {u["id"] for u in json.loads((DB / "unmatched.json").read_text())}
        for r in rules:
            if r["match"]["state"] in ("unmatched", "not_in_graph") or r["match"].get("partial"):
                self.assertIn(r["id"], flagged)
        self.assertIn("RL023", flagged)  # zone H1: perimeter not available

    def test_edge_matches_point_to_known_rules(self):
        em = json.loads((DB / "edge_matches.json").read_text())
        ids = {r["id"] for r in json.loads((DB / "rules.json").read_text())}
        for e, lst in em["edges"].items():
            for rid, aligned in lst:
                self.assertIn(rid, ids)
                self.assertIn(aligned, (0, 1))


if __name__ == "__main__":
    unittest.main()
