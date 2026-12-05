"""Entry point for the prototype. Run from this folder: python main.py   (python main.py --params lists all parameters)"""
import dataclasses
import math
import sys
import time

from src.costmodel import InputError, Scenario, evaluate
from src.params import load_params
from src.roadnet import RoadNet
from src.routing import solve_tours, summarise
from src.scenario import ROADS_FILE, PLACES_FILE, Place, load_places, pick_stops
from src.vehicles import load_vehicles

ROAD_TYPES = ["motorway", "trunk", "primary", "secondary", "tertiary",
              "unclassified", "residential", "living_street", "service"]
ROUTING_PARAMS = (["urban_speed_factor", "max_routes", "solver_time_limit_s", "demo_hub_lat", "demo_hub_lon",
                   "demo_stop_count", "demo_radius_km"] + [f"speed_kmh_{t}" for t in ROAD_TYPES])


def print_params(params) -> None:
    print(f"{'origin':<11} {'name':<36} {'value':>12}  unit")
    for p in sorted(params.values(), key=lambda p: (p.origin, p.name)):
        print(f"{p.origin:<11} {p.name:<36} {p.value:>12g}  {p.unit}")


def print_costs(r, scenario: Scenario) -> None:
    print(f"\n== Cost per pallet (EUP), CHF excl. VAT, full cost ==")
    print(f"Road: {scenario.road_vehicle} | CST last mile: {scenario.lm_vehicle} | distribution hub: {scenario.hub_location}")
    print(f"{r.total_eup_per_day:,.0f} pallets/day, {r.stops_per_day_cst:,.0f} stops/day\n")
    print(f"{'component':<36} {'Road':>9} {'CST':>9}")
    names = list(dict.fromkeys(list(r.road_breakdown) + list(r.cst_breakdown)))
    for n in names:
        print(f"{n:<36} {r.road_breakdown.get(n, 0.0):>9.2f} {r.cst_breakdown.get(n, 0.0):>9.2f}")
    print(f"{'TOTAL CHF/pallet':<36} {r.road_cost:>9.2f} {r.cst_cost:>9.2f}")
    print(f"\nCST vs road: {r.saving:+.2f} CHF/pallet ({r.saving_pct:+.1%}) -> {r.verdict}")
    print(f"MAXIMUM main-haul cost per pallet at which CST still matches road: {r.m_max:.2f} CHF/pallet")
    print(f"Tours/day: road {r.road_tours_per_day:.0f}, last mile {r.lm_tours_per_day:.0f} "
          f"({r.lm_vehicles:.0f} vehicles); lead time/pallet: road {r.road_lead_time_h:.2f} h, CST {r.cst_lead_time_h:.2f} h")
    for k, v in r.checks.items():
        print(f"  check {k}: {v}")
    for w in r.warnings:
        print(f"  WARNING {w}")


def print_sensitivity(params, vehicles, scenario: Scenario) -> None:
    print("\n== Sensitivity: drop size (pallets per stop), CHF/pallet ==")
    print(f"{'drop':>5} {'road':>8} {'CST excl M':>11} {'M_max':>8}  verdict")
    for drop in (1, 2, 3, 5, 10):
        r = evaluate(params, vehicles, scenario, {"drop_size_eup": drop})
        print(f"{drop:>5} {r.road_cost:>8.2f} {r.cst_cost_excl_main_haul:>11.2f} {r.m_max:>8.2f}  {r.verdict}")
    print("Hub position:")
    for loc in ("Inner city", "City edge"):
        r = evaluate(params, vehicles, dataclasses.replace(scenario, hub_location=loc))
        print(f"  {loc:<10} CST excl M {r.cst_cost_excl_main_haul:>6.2f}  M_max {r.m_max:>6.2f}  {r.verdict}")


def routing_demo(params, result) -> None:
    """Real road distances and OR-Tools tours for a small demo area (hub and customers are placeholders)."""
    p = lambda n: params[n]
    missing = [n for n in ROUTING_PARAMS if n not in params]
    if missing or not ROADS_FILE.exists() or not PLACES_FILE.exists():
        print(f"\n(routing demo skipped: missing {missing or 'OSM files in ' + str(ROADS_FILE.parent)})")
        return
    hub = Place("HUB (demo)", p("demo_hub_lat"), p("demo_hub_lon"), "hub")
    stops = pick_stops(load_places(), hub, int(p("demo_stop_count")), p("demo_radius_km"))
    if not stops:
        print("\nRouting demo: no customers found near the hub.")
        return
    locations = [hub] + stops
    step = p("capacity_rounding_step_eup")  # OR-Tools needs whole numbers: count in half pallets
    demand = int(round(p("drop_size_eup") / step))
    capacity = int(math.floor(result.lm_capacity_eup / step + 1e-9))
    service = (p("fixed_time_per_stop_min") + p("waiting_min_per_stop")
               + p("drop_size_eup") * result.avg_weight_kg / 1000 * p("unload_min_per_1000kg"))
    max_tour_min = (p("offhours_deadline_h") - p("lm_start_h")) * 60  # last mile must finish before the deadline

    t0 = time.time()
    net = RoadNet.from_osm_json(ROADS_FILE, {t: p(f"speed_kmh_{t}") for t in ROAD_TYPES}, p("urban_speed_factor"))
    time_min, dist_km, snap_m = net.matrices([(l.lat, l.lon) for l in locations])
    print(f"\n== Routing demo: {len(stops)} customers, real roads (placeholder hub and customers) ==")
    print(f"Road network: {net.n_nodes} nodes, {net.n_edges} edges ({time.time() - t0:.1f} s); "
          f"largest snap distance {max(snap_m):.0f} m")
    sol = solve_tours(time_min, dist_km, [0] + [demand] * len(stops), service, capacity,
                      max_tour_min, int(p("max_routes")), int(p("solver_time_limit_s")))
    for i, t in enumerate(sol.tours, start=1):
        print(f"  tour {i}: {len(t.stops)} stops, {t.pallets * step:g} pallets, {t.drive_min:.1f} min driving, "
              f"{t.km:.1f} km: HUB -> " + " -> ".join(locations[s].name for s in t.stops) + " -> HUB")
    if sol.unserved:
        print("NOT SERVED (capacity or tour length too small): " + ", ".join(locations[s].name for s in sol.unserved))
    s = summarise(sol)
    if s.pallets:
        pallets = s.pallets * step
        print(f"Per pallet: {s.km_per_pallet / step:.2f} km/pallet, {s.vehicle_min_per_pallet / step:.1f} vehicle-min/pallet "
              f"({pallets:g} pallets, {s.vehicles_used} tours; hub loading not included)")
    print("These routed distances are not yet fed into the cost model above, which uses the sheet's "
          "density formula for distances between stops.")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # OSM names contain umlauts
    loaded = load_params()
    if not loaded:
        print("No parameters found. Add CST values to data/cst_parameters.csv and assumptions to Prototype/data/assumptions.csv.")
        return
    n_cst = sum(1 for p in loaded.values() if p.origin == "CST")
    print(f"Parameters: {n_cst} CST, {len(loaded) - n_cst} ASSUMPTION  (python main.py --params lists them)")
    if "--params" in sys.argv:
        print_params(loaded)
    params = {n: p.value for n, p in loaded.items()}
    vehicles, scenario = load_vehicles(), Scenario()
    try:
        result = evaluate(params, vehicles, scenario)
    except InputError as e:
        print(f"\nCannot calculate: {e}")
        return
    print_costs(result, scenario)
    print_sensitivity(params, vehicles, scenario)
    routing_demo(params, result)
    print("\nAll inputs are tagged CST or ASSUMPTION in data/cst_parameters.csv and Prototype/data/assumptions.csv.")


#this ist just a git commit test

if __name__ == "__main__":
    main()
