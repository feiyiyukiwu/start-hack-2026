"""Run from Prototype/: python -m unittest discover tests

The expected numbers are the ones shown in the team sheet "CST vs Road TCO Model"
(Dashboard and Sensitivity tabs, state of 2026-12-05). If the team changes the
sheet, update the numbers here together with the data files.
"""
import dataclasses
import unittest

from src.costmodel import InputError, Scenario, evaluate
from src.params import load_params
from src.vehicles import load_vehicles

PARAMS = {n: p.value for n, p in load_params().items()}
VEHICLES = load_vehicles()


def run(overrides=None, **scenario):
    return evaluate(PARAMS, VEHICLES, dataclasses.replace(Scenario(), **scenario), overrides)


class SheetBaseCaseTest(unittest.TestCase):
    def test_dashboard_headline(self):
        r = run()
        self.assertAlmostEqual(r.road_cost, 59.63, delta=0.006)
        self.assertAlmostEqual(r.cst_cost, 57.45, delta=0.006)
        self.assertAlmostEqual(r.m_max, 12.18, delta=0.006)
        self.assertAlmostEqual(r.saving, 2.18, delta=0.006)
        self.assertEqual(r.verdict, "CST cheaper")

    def test_dashboard_breakdown(self):
        r = run()
        self.assertAlmostEqual(r.road_breakdown["Road transport (truck tour)"], 51.18, delta=0.006)
        for name, expected in {"Unloading CST container": 7.67, "Distribution hub space": 1.18,
                               "Distribution hub fixed operations": 0.26, "Last-mile tour": 21.77,
                               "Charging infrastructure": 0.35}.items():
            self.assertAlmostEqual(r.cst_breakdown[name], expected, delta=0.006, msg=name)
        self.assertAlmostEqual(sum(r.cst_breakdown.values()), r.cst_cost, places=9)
        self.assertAlmostEqual(sum(r.road_breakdown.values()), r.road_cost, places=9)

    def test_dashboard_operations(self):
        r = run()
        self.assertEqual((r.road_tours_per_day, r.lm_tours_per_day, r.lm_vehicles), (143, 800, 60))
        self.assertAlmostEqual(r.road_utilisation, 0.933, places=3)
        self.assertAlmostEqual(r.road_lead_time_h, 2.59, delta=0.006)
        self.assertAlmostEqual(r.cst_lead_time_h, 2.69, delta=0.006)
        self.assertAlmostEqual(r.road_last_drop_clock_h, 8.39, delta=0.006)
        self.assertAlmostEqual(r.cst_last_drop_clock_h, 4.62, delta=0.006)
        self.assertEqual(r.checks["road meets pre-07:00 window"], "Misses 07:00")
        self.assertEqual(r.checks["CST meets pre-07:00 window"], "OK")
        self.assertAlmostEqual(r.annual_saving, 1_136_174.25, delta=1.0)
        self.assertAlmostEqual(r.hub_staff_hours_per_day, 300.0, places=6)


class SheetSensitivityTest(unittest.TestCase):
    """(road, CST excl. main haul, M_max) from the Sensitivity tab."""

    def check(self, r, road, cst_excl, m_max):
        self.assertAlmostEqual(r.road_cost, road, delta=0.006)
        self.assertAlmostEqual(r.cst_cost_excl_main_haul, cst_excl, delta=0.006)
        self.assertAlmostEqual(r.m_max, m_max, delta=0.006)

    def test_drop_size(self):
        self.check(run({"drop_size_eup": 1}), 69.89, 62.83, 7.06)
        self.check(run({"drop_size_eup": 3}), 53.93, 47.45, 6.49)
        self.check(run({"drop_size_eup": 10}), 64.46, 47.45, 17.01)

    def test_volume_and_shippers(self):
        self.check(run({"daily_volume_per_shipper": 50}), 60.94, 49.33, 11.61)
        self.check(run({"shippers_bundled": 1}), 59.72, 52.82, 6.90)

    def test_stop_distance_override(self):
        self.check(run({"stop_distance_override_km": 4}), 72.10, 47.45, 24.65)

    def test_last_mile_vehicle(self):
        self.check(run(lm_vehicle="Truck 18 t, diesel"), 59.63, 43.68, 15.95)
        self.check(run(lm_vehicle="E-cargo bike"), 59.63, 75.58, -15.95)

    def test_hub_location(self):
        self.check(run(hub_location="City edge"), 59.63, 62.50, -2.87)

    def test_handling_and_staff(self):
        self.check(run({"handling_cost_chf_per_step": 3.25}), 55.38, 34.69, 20.69)
        self.check(run({"staff_cost_chf_h": 30}), 59.63, 47.42, 12.22)


class OddInputTest(unittest.TestCase):
    def test_zero_volume_is_a_readable_error(self):
        with self.assertRaises(InputError) as cm:
            run({"daily_volume_per_shipper": 0})
        self.assertIn("daily_volume_per_shipper", str(cm.exception))

    def test_several_problems_reported_together(self):
        with self.assertRaises(InputError) as cm:
            run({"drop_size_eup": -1, "vehicle_utilisation": 5})
        self.assertIn("drop_size_eup", str(cm.exception))
        self.assertIn("vehicle_utilisation", str(cm.exception))

    def test_unknown_vehicle_and_hub(self):
        with self.assertRaises(InputError):
            run(lm_vehicle="Hovercraft")
        with self.assertRaises(InputError):
            run(hub_location="Moon")

    def test_missing_parameter(self):
        p = dict(PARAMS)
        del p["drop_size_eup"]
        with self.assertRaises(InputError):
            evaluate(p, VEHICLES)

    def test_extreme_but_valid_values_do_not_crash(self):
        for ov in ({"daily_volume_per_shipper": 1e9}, {"drop_size_eup": 1e6}, {"shippers_bundled": 500},
                   {"service_area_km2": 1e-6}, {"vehicle_utilisation": 0.01}):
            r = run(ov)
            self.assertEqual(r.road_cost, r.road_cost)  # not NaN

    def test_vehicle_files_keep_origins_apart(self):
        self.assertEqual(VEHICLES["Truck 18 t, diesel"].fixed_chf_h, 90.92)  # CST
        self.assertEqual(VEHICLES["E-cargo bike"].payload_t, 0.25)  # assumption


class EmissionsTest(unittest.TestCase):
    """kg CO2-eq per pallet; the expected values follow from the parameter files by hand."""

    def test_vehicle_factors(self):
        from src.costmodel import CO2_INPUTS, vehicle_co2_kg_km
        self.assertEqual(vehicle_co2_kg_km(PARAMS, "Delivery van 3.5 t, diesel"), 0.38)  # CST, mobitool
        self.assertAlmostEqual(vehicle_co2_kg_km(PARAMS, "Truck 18 t, diesel"), 0.25 * 3.24 + 0.12, places=9)
        self.assertAlmostEqual(vehicle_co2_kg_km(PARAMS, "Delivery van 3.5 t, electric"), 0.25 * 0.017 + 0.1, places=9)
        self.assertEqual(set(CO2_INPUTS), set(VEHICLES))  # every vehicle has emission inputs

    def test_base_case(self):
        r = run()
        self.assertAlmostEqual(sum(r.road_co2_breakdown.values()), r.road_co2_kg, places=9)
        self.assertAlmostEqual(sum(r.cst_co2_breakdown.values()), r.cst_co2_kg, places=9)
        self.assertAlmostEqual(r.road_co2_breakdown["Road truck"], r.road_km_per_pallet * (0.25 * 3.24 + 0.12), places=9)
        self.assertAlmostEqual(r.cst_co2_breakdown["Funicular main haul"], 50 * 0.03 * 0.017, places=9)
        self.assertAlmostEqual(r.road_co2_kg, 7.38, delta=0.006)
        self.assertAlmostEqual(r.cst_co2_kg, 0.116, delta=0.0006)
        self.assertGreater(r.co2_saving_pct, 0.9)

    def test_levers_move_emissions(self):
        base = run()
        self.assertGreater(run(lm_vehicle="Delivery van 3.5 t, diesel").cst_co2_kg, base.cst_co2_kg)
        self.assertGreater(run({"co2_electricity_kg_kwh": 0.4}).cst_co2_kg, base.cst_co2_kg)  # EU grid mix
        self.assertEqual(run({"main_haul_price_chf_eup": 99}).cst_co2_kg, base.cst_co2_kg)  # price is not energy

    def test_negative_factor_is_a_readable_error(self):
        with self.assertRaises(InputError) as cm:
            run({"co2_electricity_kg_kwh": -1})
        self.assertIn("co2_electricity_kg_kwh", str(cm.exception))


if __name__ == "__main__":
    unittest.main()
