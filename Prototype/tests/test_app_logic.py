"""Demo app: route/price split, cache probe and a smoke test of app.py (Streamlit AppTest).

Run from Prototype/: ../.venv/bin/python -m unittest discover tests. Routed tests use the
route cache (Prototype/outputs/routes/) and are skipped when the headline routes are not
pre-computed, so they never start a long solve.
"""
import dataclasses
import tempfile
import unittest
from pathlib import Path

from main import Routed
from src.costmodel import Scenario
from src.customers import DEFAULT_DISTRICT, load_categories, load_customers, public_files
from src.demo_grid import HUB_SITES, RouteLevers, base_levers, chart_series, demo_grid
from src.lastmile import NotCached, plan_last_mile
from src.params import load_params
from src.vehicles import load_vehicles

PARAMS = {n: p.value for n, p in load_params().items()}
VEHICLES = load_vehicles()
APP = Path(__file__).resolve().parents[1] / "app.py"
HAS_CUSTOMERS = public_files(DEFAULT_DISTRICT)[0].exists()


def headline_cached(rt):
    try:
        rt.plan(cache_only=True, **base_levers(PARAMS).plan_kwargs(PARAMS, rt.scenario))
        return True
    except NotCached:
        return False


class DemoGridTest(unittest.TestCase):
    def test_normalised_merges_equivalent_levers(self):
        a = RouteLevers(shippers=1, bundling=False, mode="even").normalised()
        self.assertEqual(a, RouteLevers(shippers=1))
        self.assertEqual(RouteLevers(bundling=True, mode="even").normalised(), RouteLevers())

    def test_grid_has_no_duplicates_and_covers_the_charts(self):
        base = base_levers(PARAMS)
        grid = list(demo_grid(base))
        self.assertEqual(len(grid), len(set(grid)))
        by_n, by_drop = chart_series(base)
        self.assertTrue(set(by_n.values()) <= set(grid))
        self.assertTrue(set(by_drop.values()) <= set(grid))

    def test_hub_site_sets_coordinates_and_location(self):
        edge = [h for h in HUB_SITES if HUB_SITES[h][0] == "City edge"][0]
        kw = RouteLevers(hub=edge).plan_kwargs(PARAMS, Scenario())
        self.assertEqual(kw["hub"], (PARAMS["hub_edge_lat"], PARAMS["hub_edge_lon"]))
        self.assertEqual(kw["scenario"].hub_location, "City edge")


@unittest.skipUnless(HAS_CUSTOMERS, "no OSM customer cache")
class CacheOnlyTest(unittest.TestCase):
    def test_cache_only_never_solves(self):
        empty = Path(tempfile.mkdtemp())
        with self.assertRaises(NotCached):
            plan_last_mile(PARAMS, VEHICLES["Delivery van 3.5 t, electric"], load_customers(), load_categories(),
                           cache_dir=empty, cache_only=True)
        self.assertEqual(list(empty.iterdir()), [])


@unittest.skipUnless(HAS_CUSTOMERS, "no OSM customer cache")
class PlanPriceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rt = Routed(PARAMS, VEHICLES, Scenario(), DEFAULT_DISTRICT, PARAMS["solver_time_limit_s"])
        if not headline_cached(cls.rt):
            raise unittest.SkipTest("headline routes not pre-computed (run tools/precompute_demo.py)")

    def test_plan_plus_price_equals_run(self):
        kw = base_levers(PARAMS).plan_kwargs(PARAMS, self.rt.scenario)
        r_run, _, dist_run = self.rt.run(**kw)
        plan, ov, sc = self.rt.plan(**kw)
        r, dist = self.rt.price(plan, ov, sc)
        self.assertAlmostEqual(r.cst_cost, r_run.cst_cost, places=9)
        self.assertAlmostEqual(r.road_cost, r_run.road_cost, places=9)
        self.assertEqual(dist, dist_run)

    def test_price_levers_do_not_touch_routes(self):
        plan, ov, sc = self.rt.plan(**base_levers(PARAMS).plan_kwargs(PARAMS, self.rt.scenario))
        a, _ = self.rt.price(plan, ov, sc, main_haul_price_chf_eup=10)
        b, _ = self.rt.price(plan, ov, sc, main_haul_price_chf_eup=25)
        self.assertAlmostEqual(b.cst_cost - a.cst_cost, 15, places=9)
        self.assertAlmostEqual(a.m_max, b.m_max, places=9)  # M_max does not depend on M
        c, _ = self.rt.price(plan, ov, sc, wage_factor=1.2)
        self.assertGreater(c.cst_cost, a.cst_cost)


class AppSmokeTest(unittest.TestCase):
    """Runs app.py headless. Needs streamlit (requirements.txt)."""

    def setUp(self):
        try:
            from streamlit.testing.v1 import AppTest
        except ImportError:
            self.skipTest("streamlit not installed")
        self.at = AppTest.from_file(str(APP), default_timeout=120)

    def metric(self, label):
        return next(m.value for m in self.at.metric if m.label == label)

    def test_formula_mode_runs_and_reacts_to_m(self):
        at = self.at.run()
        if HAS_CUSTOMERS:
            at.sidebar.radio[0].set_value("formula").run()
        self.assertFalse(at.exception)
        cst = float(self.metric("CST CHF/pallet"))
        road = float(self.metric("Road CHF/pallet"))
        at.sidebar.slider[0].set_value(30.0).run()  # main haul M
        self.assertFalse(at.exception)
        self.assertAlmostEqual(float(self.metric("CST CHF/pallet")) - cst, 30.0 - PARAMS["main_haul_price_chf_eup"],
                               places=1)
        self.assertEqual(float(self.metric("Road CHF/pallet")), road)

    @unittest.skipUnless(HAS_CUSTOMERS, "no OSM customer cache")
    def test_routed_headline_matches_cli(self):
        rt = Routed(PARAMS, VEHICLES, Scenario(), DEFAULT_DISTRICT, PARAMS["solver_time_limit_s"])
        if not headline_cached(rt):
            self.skipTest("headline routes not pre-computed")
        r, _, _ = rt.run(**base_levers(PARAMS).plan_kwargs(PARAMS, rt.scenario))
        at = self.at.run()
        self.assertFalse(at.exception)
        self.assertEqual(self.metric("CST CHF/pallet"), f"{r.cst_cost:.2f}")
        self.assertEqual(self.metric("M_max CHF/pallet"), f"{r.m_max:.2f}")
        self.assertFalse(at.error)


if __name__ == "__main__":
    unittest.main()
