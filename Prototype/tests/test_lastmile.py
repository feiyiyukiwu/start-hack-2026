"""Run from Prototype/: python -m unittest discover tests (needs numpy, scipy, ortools: use ../.venv)."""
import dataclasses
import functools
import tempfile
import unittest
from unittest import mock
from pathlib import Path

from src.costmodel import InputError, Scenario, evaluate
from src.customers import (Category, Customer, build_stops, load_categories, load_customers, public_files)
from src.lastmile import (NotCached, RoutedTotals, capacity_units, plan_last_mile, schedule_shifts, simulate_tour,
                          split_stops)
from src.params import load_params
from src.routing import TimedTour, solve_vrp_tw
from src.scenario import ROADS_FILE
from src.vehicles import load_vehicles

PARAMS = {n: p.value for n, p in load_params().items()}
VEHICLES = load_vehicles()
VAN = "Delivery van 3.5 t, electric"


def cust(i, cat="restaurant"):
    return Customer(f"node/{i}", f"C{i}", cat, 47.38 + i * 1e-4, 8.52)


CATS = {"restaurant": Category("restaurant", "gastronomy", 0.5, 4, 7, "test"),
        "supermarket": Category("supermarket", "retail", 4, 5, 9, "test")}


class CustomerTest(unittest.TestCase):
    def test_categories_need_a_source(self):
        path = Path(tempfile.mkdtemp()) / "cats.csv"
        path.write_text("category,group,eup_per_day,window_start_h,window_end_h,weight_kg,chilled_share,source,note\n"
                        "bar,gastronomy,0.5,4,7,300,0.1,,\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "no source"):
            load_categories(path)

    def test_shipped_categories_load(self):
        cats = load_categories()
        self.assertIn("restaurant", cats)
        self.assertTrue(all(c.source for c in cats.values()))
        self.assertLessEqual(cats["bakery"].window_end_h, 7)  # brief: bakery before 07:00

    def test_drop_scale_keeps_volume_and_thins_stops(self):
        cs = [cust(i) for i in range(12)]
        daily = build_stops(cs, CATS, 1)
        every3 = build_stops(cs, CATS, 3)
        self.assertEqual(len(daily), 12)
        self.assertEqual(len(every3), 4)
        self.assertAlmostEqual(sum(s.eup for s in daily), sum(s.eup for s in every3))
        with self.assertRaises(ValueError):
            build_stops(cs, CATS, 0.5)


class NightAndMixTest(unittest.TestCase):
    def test_night_overlap(self):
        from src.costmodel import night_overlap_h
        self.assertAlmostEqual(night_overlap_h(4, 4), 2)  # 04:00-08:00 -> 04-06
        self.assertAlmostEqual(night_overlap_h(22, 2), 1)  # 22:00-24:00 -> 23-24
        self.assertAlmostEqual(night_overlap_h(7, 8), 0)
        self.assertAlmostEqual(night_overlap_h(5, 0), 0)

    def test_demand_mix(self):
        from src.customers import demand_mix
        cats = {"a": Category("a", "g", 1, 4, 7, "t", "", 200, 0.0), "b": Category("b", "g", 3, 4, 7, "t", "", 400, 1.0)}
        w, c = demand_mix([Customer("1", "x", "a", 47, 8), Customer("2", "y", "b", 47, 8)], cats)
        self.assertAlmostEqual(w, 350)
        self.assertAlmostEqual(c, 0.75)


class ShipperAssignmentTest(unittest.TestCase):
    def stops(self, n=300):
        return build_stops([cust(i) for i in range(n)], CATS, 1)

    def test_overlap_matches_sheet_ratio_and_keeps_volume(self):
        from src.lastmile import assign_shippers
        st = self.stops()
        for n, ovl in ((2, 0.3), (3, 0.3), (5, 0.3), (5, 0.0)):
            lists = assign_shippers(st, n, ovl)
            deliveries = sum(len(l) for l in lists)
            self.assertAlmostEqual(len(st) / deliveries, 1 - ovl * (n - 1) / n, delta=0.01)
            self.assertAlmostEqual(sum(x.eup for l in lists for x in l), sum(x.eup for x in st))

    def test_full_overlap_is_the_even_split(self):
        from src.lastmile import assign_shippers
        st = self.stops(10)
        lists = assign_shippers(st, 3, 1.0)
        self.assertTrue(all(len(l) == 10 for l in lists))
        self.assertAlmostEqual(lists[0][0].eup, st[0].eup / 3)

    def test_one_shipper_gets_everything(self):
        from src.lastmile import assign_shippers
        st = self.stops(10)
        self.assertEqual(assign_shippers(st, 1, 0.3), [st])


class CacheKeyTest(unittest.TestCase):
    def test_key_changes_with_inputs(self):
        import numpy as np
        from src.lastmile import route_key
        T = np.ones((3, 3))
        args = (T, T, [0, 1, 1], [0, 5, 5], [(0, 1440)] * 3, 4, 2, 300, 480, 30, 25, 100)
        k = route_key(*args)
        self.assertEqual(k, route_key(*args))
        self.assertNotEqual(k, route_key(*args[:5], 5, *args[6:]))  # capacity
        self.assertNotEqual(k, route_key(T * 2, *args[1:]))
        self.assertEqual(k, route_key(*args[:10], 99, 100))  # time limit irrelevant under a solution limit


class CapacityTest(unittest.TestCase):
    def test_van_capacity_is_payload_bound(self):
        # 850 kg payload / 312.5 kg per EUP = 2.72 EUP -> 5 half-pallet units (floor would allow 8)
        self.assertEqual(capacity_units(VEHICLES[VAN], 0.5, 312.5), 5)

    def test_roll_containers_can_bind(self):
        v = dataclasses.replace(VEHICLES["E-truck 7.5 t, electric"], floor_roll_containers=3)
        self.assertEqual(capacity_units(v, 0.5, 100), 3)

    def test_big_stop_is_split(self):
        stops = build_stops([cust(1, "supermarket")], CATS, 1)  # 4 EUP = 8 units
        nodes, units, n_split = split_stops(stops, 0.5, 5)
        self.assertEqual(units, [5, 3])
        self.assertEqual(n_split, 1)
        self.assertAlmostEqual(sum(n.eup for n in nodes), 4)


class TimeWindowVrpTest(unittest.TestCase):
    def grid(self, n, minutes=3.0):
        return [[0.0 if i == j else minutes for j in range(n)] for i in range(n)]

    def test_multi_stop_tours_within_capacity_and_windows(self):
        n = 7  # hub + 6 stops of 1 unit, capacity 3
        win = [(240, 1440)] + [(240, 420)] * 6
        sol = solve_vrp_tw(self.grid(n), self.grid(n, 1.0), [0] + [1] * 6, [0] + [10] * 6, win,
                           capacity=3, n_vehicles=6, depart_earliest_min=260, tour_max_min=480,
                           tour_penalty_min=30, time_limit_s=1)
        self.assertEqual(sol.unserved, [])
        self.assertEqual(len(sol.tours), 2)
        for t in sol.tours:
            self.assertEqual(len(t.stops), 3)
            self.assertLessEqual(t.units, 3)
            for node, arr in zip(t.stops, t.arrivals_min):
                self.assertGreaterEqual(arr, win[node][0] - 1e-6)
                self.assertLessEqual(arr, win[node][1] + 1e-6)

    def test_window_closed_before_departure_is_unserved(self):
        win = [(240, 1440), (240, 250), (240, 600)]
        sol = solve_vrp_tw(self.grid(3), self.grid(3), [0, 1, 1], [0, 5, 5], win, capacity=4, n_vehicles=2,
                           depart_earliest_min=300, tour_max_min=480, time_limit_s=1)
        self.assertEqual(sol.unserved, [1])

    def test_two_short_tours_share_one_vehicle(self):
        T = self.grid(3, 10.0)
        service = [0, 5, 5]
        win = [(0, 1440), (300, 420), (300, 600)]
        tours = [TimedTour([1], 1, 300, 325, [310], 20, 5, 1), TimedTour([2], 1, 300, 325, [310], 20, 5, 1)]
        shifts = schedule_shifts(tours, [15, 15], 540, T, service, win, 300)
        self.assertEqual(len(shifts), 1)
        self.assertGreaterEqual(tours[1].depart_min, tours[0].return_min + 15 - 1e-6)
        self.assertIsNotNone(simulate_tour([1], 300, T, service, win))
        self.assertIsNone(simulate_tour([1], 500, T, service, win))  # too late for the 07:00 window


def totals(**kw):
    base = dict(volume_eup=500, pallets=500, stops=800, tours=200, vehicles=80, km=1000, drive_h=30,
                service_h=140, wait_h=5, load_h=65, vehicle_h=240, driver_h=330, pre_deadline_vehicle_h=150,
                mean_lead_h=0.7, last_delivery_h=9.0, capacity_eup=2.5)
    base.update(kw)
    return RoutedTotals(**base)


class CostHookTest(unittest.TestCase):
    def test_formula_unchanged_without_routing(self):
        self.assertAlmostEqual(evaluate(PARAMS, VEHICLES).cst_cost_excl_main_haul, 47.45, delta=0.006)

    def test_routed_last_mile_is_km_plus_vehicle_plus_driver_plus_surcharges(self):
        R = totals(driver_night_h=120)
        r = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=R)
        v, g = VEHICLES[VAN], PARAMS.__getitem__
        staff = g("staff_cost_chf_h")
        base = R.km * v.variable_chf_km + R.vehicle_h * (v.fixed_chf_h - staff) + R.driver_h * staff
        pct = g("congestion_surcharge") * g("switch_congestion")
        chil = g("switch_chilled") * g("chilled_vehicle_surcharge") * g("share_groceries_chilled") * base
        expected = (base * (1 + pct) + chil) / R.pallets
        got = sum(x for k, x in r.cst_breakdown.items() if k.startswith("Last-mile"))
        self.assertAlmostEqual(got, expected, places=6)
        # off-hours: driver night premium (ArG 25%) on driver hours 23:00-06:00 only
        self.assertAlmostEqual(r.cst_breakdown["Off-hours"],
                               g("night_premium_share") * staff * R.driver_night_h / R.pallets, places=6)
        self.assertIn("Off-hours", r.road_breakdown)
        self.assertEqual(r.lm_vehicles, 80)
        self.assertEqual(r.lastmile_mode, "routed")

    def test_offhours_switch_keeps_the_sheet_method(self):
        R = totals()
        r = evaluate(PARAMS, VEHICLES, Scenario(), {"switch_night_premium": 0}, lastmile=R)
        g = PARAMS.__getitem__
        off = g("switch_offhours") * g("offhours_surcharge_share") * VEHICLES[VAN].fixed_chf_h * R.pre_deadline_vehicle_h
        self.assertAlmostEqual(r.cst_breakdown["Off-hours"], off / R.pallets, places=6)
        night = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=R)
        self.assertGreater(r.road_breakdown["Off-hours"], night.road_breakdown["Off-hours"])
        # the road total is the same tour either way apart from the off-hours line
        self.assertAlmostEqual(r.road_cost - r.road_breakdown["Off-hours"],
                               night.road_cost - night.road_breakdown["Off-hours"], places=6)

    def test_formula_mode_has_no_separate_offhours_line(self):
        r = evaluate(PARAMS, VEHICLES)
        self.assertNotIn("Off-hours", r.road_breakdown)
        self.assertNotIn("Off-hours", r.cst_breakdown)

    def test_routed_mix_sets_weight_and_chilled_share(self):
        light = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=totals(avg_weight_kg=200, chilled_share=0.1))
        heavy = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=totals(avg_weight_kg=450, chilled_share=0.9))
        self.assertEqual(light.avg_weight_kg, 200)
        self.assertGreater(heavy.cst_breakdown["Distribution hub cooling"], light.cst_breakdown["Distribution hub cooling"])

    def test_driver_hours_are_not_double_counted(self):
        # when driver hours equal vehicle hours, cost equals the CST all-in hourly rate
        R = totals(driver_h=240)
        r = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=R)
        v = VEHICLES[VAN]
        km_time = r.cst_breakdown["Last-mile vehicle km"] + r.cst_breakdown["Last-mile vehicle time"] \
            + r.cst_breakdown["Last-mile driver"]
        self.assertAlmostEqual(km_time * R.pallets, R.km * v.variable_chf_km + R.vehicle_h * v.fixed_chf_h, places=6)

    def test_wage_factor_moves_both_chains(self):
        lo = evaluate(PARAMS, VEHICLES, Scenario(), {"wage_factor": 0.8}, lastmile=totals())
        hi = evaluate(PARAMS, VEHICLES, Scenario(), {"wage_factor": 1.2}, lastmile=totals())
        self.assertGreater(hi.road_cost, lo.road_cost)
        self.assertGreater(hi.cst_breakdown["Last-mile driver"], lo.cst_breakdown["Last-mile driver"])
        self.assertAlmostEqual(hi.cst_breakdown["Last-mile vehicle time"], lo.cst_breakdown["Last-mile vehicle time"])
        with self.assertRaises(InputError):
            evaluate(PARAMS, VEHICLES, Scenario(), {"wage_factor": 0}, lastmile=totals())

    def test_road_window_check(self):
        mix = ((7.0, 0.8), (11.0, 0.2))
        r = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=totals(window_mix=mix))
        w = r.road_windows
        self.assertGreater(w["missed"], 0)  # truck leaves 05:00 + loading + 50 km: little time before 07:00
        self.assertLessEqual(w["missed"], w["deliveries"])
        self.assertGreater(w["trucks_needed"], w["trucks_now"])
        self.assertGreater(w["cost_per_pallet"], r.road_cost)
        late = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=totals(window_mix=((23.0, 1.0),)))
        self.assertEqual(late.road_windows["missed"], 0)
        self.assertIsNone(evaluate(PARAMS, VEHICLES).road_windows)  # formula mode untouched

    def test_nothing_delivered_is_a_readable_error(self):
        with self.assertRaises(InputError):
            evaluate(PARAMS, VEHICLES, Scenario(), lastmile=totals(pallets=0))


@unittest.skipUnless(public_files("kreis4_5")[0].exists() and ROADS_FILE.exists(), "OSM caches missing")
class RoutedIntegrationTest(unittest.TestCase):
    """A slice of the real district (60 customers) on real roads; levers must move the cost."""

    @classmethod
    def setUpClass(cls):
        cls.customers = load_customers()[:60]
        cls.cats = load_categories()

    def cost(self, vehicle=VAN, **ov):
        plan = plan_last_mile(PARAMS, VEHICLES[vehicle], self.customers, self.cats, ov, time_limit_s=10,
                              solution_limit=60, cache_dir=None)
        r = evaluate(PARAMS, VEHICLES, dataclasses.replace(Scenario(), lm_vehicle=vehicle),
                     {**ov, "daily_volume_per_shipper": plan.totals.volume_eup / PARAMS["shippers_bundled"]},
                     lastmile=plan.totals)
        return r, plan

    def test_multi_stop_tours_and_levers(self):
        base, plan = self.cost()
        self.assertEqual(plan.totals.unserved_stops, 0)
        self.assertGreater(plan.totals.stops_per_tour, 1.5)
        bigger_drops, _ = self.cost(drop_scale=3)
        truck, _ = self.cost(vehicle="E-truck 7.5 t, electric")
        edge, _ = self.cost(hub_lat=47.3915, hub_lon=8.4886)
        for other in (bigger_drops, truck, edge):
            self.assertGreater(abs(other.cst_cost_excl_main_haul - base.cst_cost_excl_main_haul), 0.1)
            self.assertNotAlmostEqual(other.m_max, base.m_max, places=1)
        self.assertGreater(edge.lm_km_per_pallet, base.lm_km_per_pallet)

    def test_same_inputs_same_routes_and_cache(self):
        tmp = Path(tempfile.mkdtemp())
        run = lambda: plan_last_mile(PARAMS, VEHICLES[VAN], self.customers, self.cats, None, time_limit_s=10,
                                     solution_limit=60, cache_dir=tmp)
        a, b = run(), run()
        self.assertFalse(a.cached)
        self.assertTrue(b.cached)
        self.assertEqual(a.stopped_by, "solution limit")
        fresh = plan_last_mile(PARAMS, VEHICLES[VAN], self.customers, self.cats, None, time_limit_s=10,
                               solution_limit=60, cache_dir=None)
        self.assertEqual([t.stops for t in a.tours], [t.stops for t in fresh.tours])  # deterministic search
        self.assertEqual([t.stops for t in a.tours], [t.stops for t in b.tours])
        self.assertEqual(len(list(tmp.glob("*.json"))), 1)

    def test_bundling_off_runs_separate_fleets(self):
        on, p_on = self.cost(shippers_bundled=3, lm_bundling=1)
        off, p_off = self.cost(shippers_bundled=3, lm_bundling=0)
        self.assertEqual(p_off.fleets, 3)
        self.assertAlmostEqual(p_off.totals.pallets, p_on.totals.pallets, places=6)  # same goods
        self.assertGreater(p_off.totals.tours, p_on.totals.tours)
        self.assertGreater(off.cst_cost_excl_main_haul, on.cst_cost_excl_main_haul)

    def test_even_split_is_upper_bound_of_overlap(self):
        ov, p_ov = self.cost(shippers_bundled=3, lm_bundling=0, bundling_even_split=0)
        ev, p_ev = self.cost(shippers_bundled=3, lm_bundling=0, bundling_even_split=1)
        self.assertEqual(p_ov.fleets, 3)
        self.assertAlmostEqual(p_ov.totals.pallets, p_ev.totals.pallets, places=6)
        self.assertLess(p_ov.totals.stops, p_ev.totals.stops)  # fewer shared addresses -> fewer deliveries
        self.assertLess(ov.cst_cost_excl_main_haul, ev.cst_cost_excl_main_haul)

    def test_demand_factor_scales_volume(self):
        _, base = self.cost()
        _, double = self.cost(demand_factor=2)
        self.assertAlmostEqual(double.totals.volume_eup, 2 * base.totals.volume_eup)
        self.assertAlmostEqual(double.totals.pallets, 2 * base.totals.pallets)


@unittest.skipUnless(public_files("kreis4_5")[0].exists() and ROADS_FILE.exists(), "OSM caches missing")
class PlanPriceSplitTest(unittest.TestCase):
    """main.Routed: plan() (routes) + price() (cost) == run(); cache_only never solves.

    Same 60-customer slice as RoutedIntegrationTest, routes cached in a temporary folder.
    """

    @classmethod
    def setUpClass(cls):
        from main import Routed  # main.py sits in Prototype/, the folder the tests run from
        cls.tmp = Path(tempfile.mkdtemp())
        params = {**PARAMS, "solver_solution_limit": 60, "solver_time_limit_s": 10}
        cls.rt = Routed(params, VEHICLES, Scenario(), "kreis4_5", 10)
        cls.rt.customers = cls.rt.customers[:60]
        cls.patch = mock.patch("main.plan_last_mile", functools.partial(plan_last_mile, cache_dir=cls.tmp))
        cls.patch.start()

    @classmethod
    def tearDownClass(cls):
        cls.patch.stop()

    def test_plan_plus_price_equals_run(self):
        r_run, _, dist_run = self.rt.run(drop_scale=1)
        plan, ov, sc = self.rt.plan(drop_scale=1)
        r, dist = self.rt.price(plan, ov, sc)
        self.assertAlmostEqual(r.cst_cost, r_run.cst_cost, places=9)
        self.assertAlmostEqual(r.road_cost, r_run.road_cost, places=9)
        self.assertAlmostEqual(r.m_max, r_run.m_max, places=9)
        self.assertEqual(dist, dist_run)

    def test_price_levers_do_not_touch_routes(self):
        plan, ov, sc = self.rt.plan(drop_scale=1)
        a, _ = self.rt.price(plan, ov, sc, main_haul_price_chf_eup=10)
        b, _ = self.rt.price(plan, ov, sc, main_haul_price_chf_eup=25)
        self.assertAlmostEqual(b.cst_cost - a.cst_cost, 15, places=9)
        self.assertAlmostEqual(a.m_max, b.m_max, places=9)  # M_max does not depend on M
        self.assertEqual(a.road_cost, b.road_cost)
        dearer, _ = self.rt.price(plan, ov, sc, wage_factor=1.2)
        self.assertGreater(dearer.cst_cost, a.cst_cost)
        self.assertEqual(plan.totals, self.rt.plan(drop_scale=1)[0].totals)  # routes unchanged

    def test_cache_only_raises_on_miss_and_reads_hits(self):
        with self.assertRaises(NotCached):
            self.rt.plan(drop_scale=2, cache_only=True)  # never solved in this temp cache
        solved, _, _ = self.rt.plan(drop_scale=2)
        cached, _, _ = self.rt.plan(drop_scale=2, cache_only=True)
        self.assertTrue(cached.cached)
        self.assertEqual([t.stops for t in cached.tours], [t.stops for t in solved.tours])

    def test_cache_only_never_solves_or_writes(self):
        empty = Path(tempfile.mkdtemp())
        with self.assertRaises(NotCached):
            plan_last_mile(PARAMS, VEHICLES[VAN], self.rt.customers, load_categories(), cache_dir=empty,
                           cache_only=True)
        self.assertEqual(list(empty.iterdir()), [])
        self.assertTrue(issubclass(NotCached, InputError))  # callers that catch InputError stay safe


if __name__ == "__main__":
    unittest.main()
