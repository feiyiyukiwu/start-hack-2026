"""Run from Prototype/: python -m unittest discover tests"""
import json
import tempfile
import unittest
from pathlib import Path

from src.roadnet import RoadNet, haversine_m
from src.routing import solve_tours, summarise

SPEEDS = {"residential": 30.0}


def way(osm_id, nodes, coords, **tags):
    tags.setdefault("highway", "residential")
    return {"type": "way", "id": osm_id, "nodes": nodes, "tags": tags,
            "geometry": [{"lat": a, "lon": b} for a, b in coords]}


class RoadNetTest(unittest.TestCase):
    def write(self, elements):
        path = Path(tempfile.mkdtemp()) / "roads.json"
        path.write_text(json.dumps({"elements": elements}), encoding="utf-8")
        return path

    def test_two_way_road_distance_and_time(self):
        a, b = (47.370, 8.540), (47.371, 8.540)
        net = RoadNet.from_osm_json(self.write([way(1, [1, 2], [a, b])]), SPEEDS, 1.0)
        t, d, _ = net.matrices([a, b])
        expected_m = haversine_m(*a, *b)
        self.assertAlmostEqual(d[0][1] * 1000, expected_m, places=3)
        self.assertAlmostEqual(t[0][1], expected_m / (30 / 3.6) / 60, places=4)
        self.assertEqual(t[0][1], t[1][0])

    def test_urban_factor_slows_traffic(self):
        a, b = (47.370, 8.540), (47.371, 8.540)
        path = self.write([way(1, [1, 2], [a, b])])
        fast = RoadNet.from_osm_json(path, SPEEDS, 1.0).matrices([a, b])[0][0][1]
        slow = RoadNet.from_osm_json(path, SPEEDS, 0.5).matrices([a, b])[0][0][1]
        self.assertAlmostEqual(slow, 2 * fast, places=6)

    def test_one_way_loop_and_dead_end_dropped(self):
        p = {1: (47.370, 8.540), 2: (47.371, 8.540), 3: (47.371, 8.541), 4: (47.372, 8.541)}
        els = [way(1, [1, 2], [p[1], p[2]], oneway="yes"),
               way(2, [2, 3], [p[2], p[3]], oneway="yes"),
               way(3, [3, 1], [p[3], p[1]], oneway="yes"),
               way(4, [3, 4], [p[3], p[4]], oneway="yes")]  # dead end: node 4 cannot return
        net = RoadNet.from_osm_json(self.write(els), SPEEDS, 1.0)
        self.assertEqual(net.n_nodes, 3)
        t, _, _ = net.matrices([p[1], p[2]])
        self.assertGreater(t[1][0], t[0][1])  # going back around the loop is longer

    def test_no_roads_fails(self):
        with self.assertRaises(ValueError):
            RoadNet.from_osm_json(self.write([]), SPEEDS, 1.0)


class RoutingTest(unittest.TestCase):
    def matrix(self, n, minutes=5.0):
        return [[0.0 if i == j else minutes for j in range(n)] for i in range(n)]

    def test_capacity_forces_two_tours(self):
        n = 5  # hub + 4 stops of 2 pallets, capacity 4
        sol = solve_tours(self.matrix(n), self.matrix(n, 2.0), [0, 2, 2, 2, 2],
                          service_min=1, capacity=4, max_tour_min=120, n_vehicles=3, time_limit_s=1)
        self.assertEqual(sol.unserved, [])
        self.assertEqual(len(sol.tours), 2)
        self.assertTrue(all(t.pallets <= 4 for t in sol.tours))
        s = summarise(sol)
        self.assertEqual(s.pallets, 8)
        self.assertGreater(s.km_per_pallet, 0)

    def test_stop_larger_than_vehicle_is_unserved(self):
        n = 3
        sol = solve_tours(self.matrix(n), self.matrix(n), [0, 9, 1],
                          service_min=1, capacity=4, max_tour_min=120, n_vehicles=2, time_limit_s=1)
        self.assertEqual(sol.unserved, [1])

    def test_tour_too_long_leaves_stop_unserved(self):
        n = 2
        sol = solve_tours(self.matrix(n, 100.0), self.matrix(n), [0, 1],
                          service_min=1, capacity=4, max_tour_min=60, n_vehicles=1, time_limit_s=1)
        self.assertEqual(sol.unserved, [1])

    def test_no_stops_gives_empty_summary(self):
        sol = solve_tours(self.matrix(1), self.matrix(1), [0], 1, 4, 60, 1, 1)
        s = summarise(sol)
        self.assertEqual((s.pallets, s.vehicles_used), (0, 0))


if __name__ == "__main__":
    unittest.main()
