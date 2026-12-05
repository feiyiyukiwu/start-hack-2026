"""Fleet sizing and morning tours from the distribution hub (src/fleet.py).

Run from Prototype/:

    python tools/fleet_demo.py                         best fleet, then circles vs optimised for it
    python tools/fleet_demo.py --stops 30              fewer stops (faster)
    python tools/fleet_demo.py --fleet "Delivery van 3.5 t, electric=8,Truck 18 t, electric=2"
                                                       only algorithm 1: best tours for this fleet
    python tools/fleet_demo.py --ring 6                circle start: customers within 6 min drive
                                                       go to the big vehicles first

Time frame: leave at fleet_start_h, every pallet unloaded by offhours_deadline_h (CST 07:00).
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.customers import DEFAULT_DISTRICT, build_stops, demand_mix, load_categories, load_customers  # noqa: E402
from src.fleet import FleetInputError, Plan, Problem, best_fleet, circle_routes, plan_routes, ring_report  # noqa: E402
from src.fleet_setup import build_problem, nearest_stops, vehicle_types  # noqa: E402
from src.lastmile import _network  # noqa: E402
from src.params import load_params  # noqa: E402
from src.scenario import ROADS_FILE  # noqa: E402
from src.vehicles import load_vehicles  # noqa: E402

CANDIDATES = ["Delivery van 3.5 t, electric", "E-truck 7.5 t, electric", "Truck 18 t, electric", "E-cargo bike"]


def clock(m: float) -> str:
    m = int(round(m))
    return f"{m // 60:02d}:{m % 60:02d}"


def show(problem: Problem, plan: Plan, title: str) -> None:
    print(f"\n== {title}: {plan.method} ==")
    print(f"{'vehicle':<30} {'stops':>5} {'EUP':>5} {'leave':>6} {'last drop':>9} {'back':>6} {'km':>6} {'CHF':>8}")
    for r in sorted(plan.routes, key=lambda r: (r.vehicle, r.start_min)):
        last = max(s.done_min for s in r.stops)
        print(f"{r.vehicle:<30} {len(r.nodes):>5} {r.pallets:>5.1f} {clock(r.start_min):>6} {clock(last):>9} "
              f"{clock(r.end_min):>6} {r.km:>6.1f} {r.cost_chf:>8.2f}{'' if r.feasible else '  LATE/OVER'}")
    print(f"fleet {plan.fleet()} | {plan.pallets:.1f} EUP | {plan.cost_chf:.2f} CHF | "
          f"{plan.chf_per_pallet:.2f} CHF/EUP | {plan.min_per_pallet:.1f} vehicle-min/EUP | "
          f"{plan.km_per_pallet:.2f} km/EUP | last drop {clock(plan.last_drop_min)}")
    if plan.unserved:
        print(f"NOT SERVED ({len(plan.unserved)}): " + ", ".join(problem.names[i] for i in plan.unserved[:10])
              + (" ..." if len(plan.unserved) > 10 else ""))
    rings = ring_report(problem, plan)
    if rings:
        print("average drive time hub -> its customers: "
              + ", ".join(f"{k} {v:.1f} min" for k, v in sorted(rings.items(), key=lambda kv: kv[1])))


def parse_fleet(text: str) -> dict:
    out = {}
    for part in text.split(","):
        name, _, count = part.rpartition("=")
        out[name.strip()] = int(count)
    return out


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("--stops", type=int, help="stops nearest the hub (default fleet_max_stops)")
    ap.add_argument("--fleet", help='given fleet, e.g. "Delivery van 3.5 t, electric=6,Truck 18 t, electric=2"')
    ap.add_argument("--ring", type=float, help="ring split in minutes (default fleet_ring_split_min, 0 = off)")
    ap.add_argument("--time-limit", type=float, default=10.0, help="solver seconds")
    ap.add_argument("--types", help="comma-separated vehicle types offered for fleet sizing")
    a = ap.parse_args()

    P = {k: p.value for k, p in load_params().items()}
    vehicles = load_vehicles()
    customers, categories = load_customers(DEFAULT_DISTRICT), load_categories()
    hub = (P["hub_lat"], P["hub_lon"])
    stops = build_stops(customers, categories, P["drop_scale"], P["demand_factor"])
    stops = nearest_stops(stops, hub, a.stops if a.stops is not None else P["fleet_max_stops"])
    avg_w, _ = demand_mix(customers, categories)
    names = [n.strip() for n in a.types.split(",")] if a.types else CANDIDATES
    types = vehicle_types(P, vehicles, [n for n in names if n in vehicles], avg_w)
    ring = a.ring if a.ring is not None else P["fleet_ring_split_min"]
    ring = ring if ring and ring > 0 else None

    net = _network(P, [hub] + [(s.customer.lat, s.customer.lon) for s in stops], ROADS_FILE)
    problem = build_problem(P, net, hub, stops)
    print(f"{len(stops)} stops, {sum(problem.pallets):.1f} EUP, leave {clock(problem.start_min)}, "
          f"all unloaded by {clock(problem.deadline_min)}; avg pallet {avg_w:.0f} kg")
    print("vehicle types: " + "; ".join(
        f"{t.name}: {t.capacity_eup:g} EUP, {t.chf_per_km:.2f} CHF/km, {t.chf_per_h:.2f} CHF/h, "
        f"leaves >= {clock(max(problem.start_min, t.earliest_start_min))}" for t in types))

    try:
        if a.fleet:
            fleet = parse_fleet(a.fleet)
        else:
            res = best_fleet(problem, types, a.time_limit, ring)
            print("\n== Algorithm 2: best fleet ==")
            for line in res.tried:
                print("  " + line)
            fleet = res.fleet
        show(problem, circle_routes(problem, types, fleet, ring), f"Algorithm 1a, fleet {fleet}")
        show(problem, plan_routes(problem, types, fleet, a.time_limit, ring), f"Algorithm 1b, fleet {fleet}")
    except FleetInputError as e:
        print(f"Input problem: {e}")


if __name__ == "__main__":
    main()
