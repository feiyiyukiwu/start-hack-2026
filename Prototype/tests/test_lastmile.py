"""Run from Prototype/: python -m unittest discover tests (needs numpy, scipy, ortools: use ../.venv)."""
import dataclasses
import tempfile
import unittest
from pathlib import Path

from src.costmodel import InputError, Scenario, evaluate
from src.customers import (Category, Customer, build_stops, load_categories, load_customers, public_files)
from src.lastmile import (RoutedTotals, capacity_units, plan_last_mile, schedule_shifts, simulate_tour,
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
        path.write_text("category,group,eup_per_day,window_start_h,window_end_h,source,note\n"
                        "bar,gastronomy,0.5,4,7,,\n", encoding="utf-8")
        with self.assertRaises(ValueError):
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
        R = totals()
        r = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=R)
        v, g = VEHICLES[VAN], PARAMS.__getitem__
        staff = g("staff_cost_chf_h")
        base = R.km * v.variable_chf_km + R.vehicle_h * (v.fixed_chf_h - staff) + R.driver_h * staff
        pct = g("congestion_surcharge") * g("switch_congestion")
        off = g("switch_offhours") * g("offhours_surcharge_share") * v.fixed_chf_h * R.pre_deadline_vehicle_h
        chil = g("switch_chilled") * g("chilled_vehicle_surcharge") * g("share_groceries_chilled") * base
        expected = (base * (1 + pct) + off + chil) / R.pallets
        got = sum(x for k, x in r.cst_breakdown.items() if k.startswith("Last-mile"))
        self.assertAlmostEqual(got, expected, places=6)
        self.assertEqual(r.lm_vehicles, 80)
        self.assertEqual(r.lastmile_mode, "routed")

    def test_driver_hours_are_not_double_counted(self):
        # when driver hours equal vehicle hours, cost equals the CST all-in hourly rate
        R = totals(driver_h=240)
        r = evaluate(PARAMS, VEHICLES, Scenario(), lastmile=R)
        v = VEHICLES[VAN]
        km_time = r.cst_breakdown["Last-mile vehicle km"] + r.cst_breakdown["Last-mile vehicle time"] \
            + r.cst_breakdown["Last-mile driver"]
        self.assertAlmostEqual(km_time * R.pallets, R.km * v.variable_chf_km + R.vehicle_h * v.fixed_chf_h, places=6)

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
        plan = plan_last_mile(PARAMS, VEHICLES[vehicle], self.customers, self.cats, ov, time_limit_s=2)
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


if __name__ == "__main__":
    unittest.main()
