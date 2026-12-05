"""Run from Prototype/: python -m unittest discover tests"""
import importlib.util
import math
import unittest

from src.fleet import (FleetInputError, Problem, VehicleType, best_fleet, check, circle_routes,
                       evaluate_route, plan_routes, ring_report)

HAS_ORTOOLS = importlib.util.find_spec("ortools") is not None

VAN = VehicleType("van", capacity_eup=4, chf_per_km=0.5, chf_per_h=70)
PAID_VAN = VehicleType("van", capacity_eup=4, chf_per_km=0.5, chf_per_h=70, min_paid_h=2)
TRUCK = VehicleType("truck", capacity_eup=12, chf_per_km=1.2, chf_per_h=95,
                    travel_factor=1.2, stop_extra_min=5, earliest_start_min=300)


def make_problem(points, pallets, start=300, deadline=420, speed_km_per_min=0.5):
    """Hub at (0, 0); straight-line distances in km, time = distance / speed."""
    pts = [(0.0, 0.0)] + list(points)
    n = len(pts)
    dist = [[math.dist(pts[i], pts[j]) for j in range(n)] for i in range(n)]
    tmin = [[d / speed_km_per_min for d in row] for row in dist]
    return Problem(names=["HUB"] + [f"c{i}" for i in range(1, n)],
                   lat=[47.0 + y / 111 for _, y in pts], lon=[8.0 + x / 76 for x, _ in pts],
                   pallets=[0.0] + list(pallets), time_min=tmin, dist_km=dist,
                   start_min=start, deadline_min=deadline, return_by_min=start + 540,
                   unload_fixed_min=10, unload_min_per_pallet=1.5)


def ring_of(k, radius):
    return [(radius * math.cos(2 * math.pi * i / k), radius * math.sin(2 * math.pi * i / k)) for i in range(k)]


class EvaluateTest(unittest.TestCase):
    def test_one_stop_by_hand(self):
        p = make_problem([(3.0, 4.0)], [2])  # 5 km out = 10 min
        r = evaluate_route(p, VAN, [1])
        self.assertAlmostEqual(r.stops[0].arrive_min, 310)
        self.assertAlmostEqual(r.stops[0].done_min, 310 + 10 + 3)  # fixed 10 + 2 x 1.5
        self.assertAlmostEqual(r.end_min, 333)
        self.assertAlmostEqual(r.km, 10)
        self.assertAlmostEqual(r.cost_chf, 10 * 0.5 + 33 / 60 * 70)
        self.assertTrue(r.feasible)

    def test_short_trip_paid_minimum_hours(self):
        p = make_problem([(3.0, 4.0)], [2])  # 33-minute trip
        r = evaluate_route(p, PAID_VAN, [1])
        self.assertAlmostEqual(r.cost_chf, 10 * 0.5 + 2 * 70)  # paid 2 h, not 33 min
        self.assertAlmostEqual(evaluate_route(p, PAID_VAN, []).cost_chf, 0.0)  # unused vehicle is free

    def test_truck_slower_and_late(self):
        p = make_problem([(36.0, 48.0)], [2])  # 60 km = 120 min out: arrival 07:00, unloading ends late
        self.assertFalse(evaluate_route(p, TRUCK, [1]).feasible)
        self.assertFalse(evaluate_route(p, VAN, [1]).feasible)

    def test_overload_flagged(self):
        p = make_problem([(1.0, 0.0)], [5])
        self.assertTrue(evaluate_route(p, VAN, [1]).overloaded)


class CheckTest(unittest.TestCase):
    def test_bad_inputs_listed_together(self):
        p = make_problem([(1.0, 0.0)], [2], start=420, deadline=300)
        bad = VehicleType("bad", capacity_eup=0, chf_per_km=-1, chf_per_h=10)
        with self.assertRaises(FleetInputError) as e:
            check(p, [bad])
        msg = str(e.exception)
        self.assertIn("deadline", msg)
        self.assertIn("capacity", msg)
        self.assertIn("costs", msg)


class CircleTest(unittest.TestCase):
    def test_all_served_in_time_and_capacity(self):
        p = make_problem(ring_of(12, 3.0), [2] * 12)
        plan = circle_routes(p, [VAN], {"van": 10})
        self.assertEqual(plan.unserved, [])
        self.assertTrue(plan.feasible)
        self.assertAlmostEqual(plan.pallets, 24)
        self.assertTrue(all(r.pallets <= 4 for r in plan.routes))
        self.assertTrue(all(s.done_min <= 420 for r in plan.routes for s in r.stops))

    def test_too_few_vehicles_leaves_unserved(self):
        p = make_problem(ring_of(6, 3.0), [2] * 6)
        plan = circle_routes(p, [VAN], {"van": 1})
        self.assertEqual(len(plan.unserved), 4)

    def test_ring_split_gives_near_to_truck(self):
        pts = ring_of(6, 1.0) + ring_of(6, 12.0)
        p = make_problem(pts, [2] * 12)
        plan = circle_routes(p, [VAN, TRUCK], {"van": 6, "truck": 2}, ring_split_min=5)
        rings = ring_report(p, plan)
        self.assertLess(rings["truck"], rings["van"])


@unittest.skipUnless(HAS_ORTOOLS, "ortools not installed")
class OptimiseTest(unittest.TestCase):
    def test_optimised_never_worse_than_circles(self):
        p = make_problem(ring_of(10, 4.0) + ring_of(5, 1.5), [2] * 15)
        fleet = {"van": 8, "truck": 2}
        circ = circle_routes(p, [VAN, TRUCK], fleet)
        opt = plan_routes(p, [VAN, TRUCK], fleet, time_limit_s=2)
        self.assertTrue(opt.feasible)
        self.assertLessEqual(len(opt.unserved), len(circ.unserved))
        if len(opt.unserved) == len(circ.unserved):
            self.assertLessEqual(opt.cost_chf, circ.cost_chf + 1e-6)

    def test_truck_never_leaves_before_ban_end(self):
        p = make_problem(ring_of(8, 2.0), [3] * 8, start=240)  # vans may leave 04:00
        opt = plan_routes(p, [VAN, TRUCK], {"van": 2, "truck": 2}, time_limit_s=2)
        for r in opt.routes:
            if r.vehicle == "truck":
                self.assertGreaterEqual(r.start_min, 300)

    def test_minimum_pay_merges_tiny_trips(self):
        # 4 stops of 0.5 EUP close together: without minimum pay one van per stop costs about
        # the same; with 2 h minimum pay the solver must put them on one van
        p = make_problem(ring_of(4, 1.0), [0.5] * 4)
        opt = plan_routes(p, [PAID_VAN], {"van": 4}, time_limit_s=2)
        self.assertEqual(len(opt.routes), 1)
        self.assertEqual(opt.unserved, [])

    def test_best_fleet_serves_everybody(self):
        p = make_problem(ring_of(8, 2.0) + ring_of(4, 8.0), [2] * 12)
        res = best_fleet(p, [VAN, TRUCK], time_limit_s=2)
        self.assertEqual(res.plan.unserved, [])
        self.assertTrue(res.plan.feasible)
        self.assertEqual(sum(res.fleet.values()), len(res.plan.routes))


if __name__ == "__main__":
    unittest.main()
