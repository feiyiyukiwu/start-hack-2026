"""Pre-solve every route-lever combination of the live demo, so the Streamlit app never waits.

Run from Prototype/ before the pitch (first run up to about an hour, then seconds):

    ../.venv/bin/python tools/precompute_demo.py            one lever at a time around the headline
    ../.venv/bin/python tools/precompute_demo.py --full     also drop scale x shippers x bundling x mode
    ../.venv/bin/python tools/precompute_demo.py --vehicle "E-truck 7.5 t, electric" --hub edge

Routes go to Prototype/outputs/routes/ (the same cache main.py and app.py read).
"""
import argparse
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from main import Routed  # noqa: E402
from src.costmodel import InputError, Scenario  # noqa: E402
from src.customers import DEFAULT_DISTRICT  # noqa: E402
from src.demo_grid import HUB_SITES, LM_VEHICLES, base_levers, demo_grid  # noqa: E402
from src.params import load_params  # noqa: E402
from src.vehicles import load_vehicles  # noqa: E402


def main(argv=None) -> None:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--full", action="store_true", help="also the drop scale x shippers cross product")
    ap.add_argument("--vehicle", action="append", help="only this vehicle (repeatable)")
    ap.add_argument("--hub", choices=["inner", "edge"], action="append", help="only this hub site (repeatable)")
    ap.add_argument("--dry-run", action="store_true", help="list the combinations, solve nothing")
    a = ap.parse_args(argv)

    params = {n: p.value for n, p in load_params().items()}
    vehicles = tuple(a.vehicle) if a.vehicle else LM_VEHICLES
    wanted = {{"inner": "Inner city", "edge": "City edge"}[x] for x in a.hub or ["inner", "edge"]}
    hubs = tuple(h for h in HUB_SITES if HUB_SITES[h][0] in wanted)
    rt = Routed(params, load_vehicles(), Scenario(), DEFAULT_DISTRICT, params["solver_time_limit_s"])
    grid = list(demo_grid(base_levers(params), a.full, vehicles, hubs))
    print(f"{len(grid)} route-lever combinations ({len(vehicles)} vehicles x {len(hubs)} hubs"
          f"{', full cross product' if a.full else ''})")
    t_all, solved, failed = time.time(), 0, 0
    for i, lv in enumerate(grid, 1):
        label = (f"{lv.vehicle[:22]:<22} {lv.hub.split(':')[0]:<10} drop {lv.drop_scale:>4g} N {lv.shippers} "
                 f"{'on ' if lv.bundling else 'off'} {lv.mode:<7} demand {lv.demand:g}")
        if a.dry_run:
            print(f"[{i:>3}/{len(grid)}] {label}")
            continue
        t0 = time.time()
        try:
            plan, _, _ = rt.plan(**lv.plan_kwargs(params, rt.scenario))
        except InputError as e:
            failed += 1
            print(f"[{i:>3}/{len(grid)}] {label}  FAILED: {e}", flush=True)
            continue
        solved += not plan.cached
        print(f"[{i:>3}/{len(grid)}] {label}  {'cached' if plan.cached else 'solved'} {time.time() - t0:5.1f} s"
              + (f"  ({plan.totals.unserved_stops} unserved)" if plan.totals.unserved_stops else ""), flush=True)
    print(f"done in {time.time() - t_all:.0f} s: {solved} solved now, {len(grid) - solved - failed} from cache, "
          f"{failed} failed")


if __name__ == "__main__":
    main()
