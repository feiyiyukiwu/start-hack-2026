"""Entry point for the prototype. Run from this folder:

    python main.py                         routed last mile (default when the OSM customer cache exists)
    python main.py --lastmile formula      the team sheet's density formula only (fast, matches the sheet)
    python main.py --params                also list every parameter with its origin (CST / ASSUMPTION)

Routed levers: --vehicle NAME, --drop-scale F, --hub LAT,LON, --district SLUG, --time-limit S, --quick
"""
import argparse
import dataclasses
import sys
import time

from src.costmodel import InputError, Scenario, evaluate
from src.customers import (DEFAULT_DISTRICT, district_area_km2, load_categories, load_customers, public_files)
from src.lastmile import plan_last_mile
from src.params import load_params
from src.vehicles import load_vehicles

LM_VEHICLES = ["Delivery van 3.5 t, electric", "E-truck 7.5 t, electric", "Truck 18 t, electric"]


def print_params(params) -> None:
    print(f"{'origin':<11} {'name':<36} {'value':>12}  unit")
    for p in sorted(params.values(), key=lambda p: (p.origin, p.name)):
        print(f"{p.origin:<11} {p.name:<36} {p.value:>12g}  {p.unit}")


def print_costs(r, scenario: Scenario) -> None:
    print(f"\n== Cost per pallet (EUP), CHF excl. VAT, full cost; last mile: {r.lastmile_mode} ==")
    print(f"Road: {scenario.road_vehicle} | CST last mile: {scenario.lm_vehicle} | distribution hub: {scenario.hub_location}")
    print(f"{r.total_eup_per_day:,.0f} pallets/day, {r.stops_per_day_cst:,.0f} stops/day\n")
    print(f"{'component':<36} {'Road':>9} {'CST':>9}")
    names = list(dict.fromkeys(list(r.road_breakdown) + list(r.cst_breakdown)))
    for n in names:
        print(f"{n:<36} {r.road_breakdown.get(n, 0.0):>9.2f} {r.cst_breakdown.get(n, 0.0):>9.2f}")
    print(f"{'TOTAL CHF/pallet':<36} {r.road_cost:>9.2f} {r.cst_cost:>9.2f}")
    print(f"\nCST vs road: {r.saving:+.2f} CHF/pallet ({r.saving_pct:+.1%}) -> {r.verdict}")
    print(f"MAXIMUM main-haul cost per pallet at which CST still matches road: M_max = {r.m_max:.2f} CHF/pallet")
    print(f"Tours/day: road {r.road_tours_per_day:.0f}, last mile {r.lm_tours_per_day:.0f} "
          f"({r.lm_vehicles:.0f} vehicles); lead time/pallet: road {r.road_lead_time_h:.2f} h, CST {r.cst_lead_time_h:.2f} h")
    print(f"\n== Emissions per pallet (EUP), kg CO2-eq, life cycle ==")
    print(f"{'component':<36} {'Road':>9} {'CST':>9}")
    for n in dict.fromkeys(list(r.road_co2_breakdown) + list(r.cst_co2_breakdown)):
        print(f"{n:<36} {r.road_co2_breakdown.get(n, 0.0):>9.3f} {r.cst_co2_breakdown.get(n, 0.0):>9.3f}")
    print(f"{'TOTAL kg CO2-eq/pallet':<36} {r.road_co2_kg:>9.3f} {r.cst_co2_kg:>9.3f}")
    print(f"CST emits {r.co2_saving_pct:.0%} less per pallet; {r.annual_co2_saving_t:,.0f} t CO2-eq saved per year "
          f"(vehicle-km/pallet: road {r.road_km_per_pallet:.2f}, last mile {r.lm_km_per_pallet:.2f})")
    print("  factors: diesel van and Zurich electricity from the CST data pack (mobitool, ewz); "
          "all other vehicles and the funicular are our assumptions (energy/km x factor + production)\n")
    for k, v in r.checks.items():
        print(f"  check {k}: {v}")
    w = r.road_windows
    if w:
        print(f"\nRoad vs customer windows (truck leaves 05:00 after the HGV night ban, first stop "
              f"{int(w['first_arrival_h']):02d}:{round(w['first_arrival_h'] % 1 * 60):02d}):")
        print(f"  {w['missed']:,.0f} of {w['deliveries']:,.0f} road deliveries/day miss their window "
              f"({w['missed'] / w['deliveries']:.0%})")
        print(f"  to meet all windows road needs {w['tours_needed']:,.0f} tours and {w['trucks_needed']:,.0f} trucks "
              f"(+{w['extra_trucks']:,.0f} vs {w['trucks_now']:,.0f})")
        print(f"  scenario 'road meets windows': {w['cost_per_pallet']:.2f} CHF/pallet "
              f"(vs {r.road_cost:.2f}); M_max would be {w['cost_per_pallet'] - r.cst_cost_excl_main_haul:.2f}")
        for end_h, stops, first in w["impossible"]:
            print(f"  impossible: {stops:,.0f} deliveries due by {end_h:05.2f} h, but the first truck arrives {first:.2f} h")
    for w in r.warnings:
        print(f"  WARNING {w}")


def print_sensitivity(params, vehicles, scenario: Scenario) -> None:
    print("\n== Sensitivity (formula): drop size (pallets per stop), CHF/pallet ==")
    print(f"{'drop':>5} {'road':>8} {'CST excl M':>11} {'M_max':>8}  verdict")
    for drop in (1, 2, 3, 5, 10):
        r = evaluate(params, vehicles, scenario, {"drop_size_eup": drop})
        print(f"{drop:>5} {r.road_cost:>8.2f} {r.cst_cost_excl_main_haul:>11.2f} {r.m_max:>8.2f}  {r.verdict}")
    print("  (CST stays flat from drop 3: the drop fills the 4-EUP van, every tour becomes hub -> 1 stop -> hub,"
          " so stop spacing no longer matters. The routed mode below does not have this artefact.)")
    print("Hub position:")
    for loc in ("Inner city", "City edge"):
        r = evaluate(params, vehicles, dataclasses.replace(scenario, hub_location=loc))
        print(f"  {loc:<10} CST excl M {r.cst_cost_excl_main_haul:>6.2f}  M_max {r.m_max:>6.2f}  {r.verdict}")


# ------------------------------------------------------------------ routed

class Routed:
    """Everything one routed run needs; `run` returns (Result, RoutedPlan, overrides) for one set of levers."""

    def __init__(self, params, vehicles, scenario, district, time_limit, base_overrides=None):
        self.params, self.vehicles, self.scenario = params, vehicles, scenario
        self.customers = load_customers(district)
        self.categories = load_categories()
        self.area = district_area_km2(district)
        self.time_limit = time_limit
        self.base = dict(base_overrides or {})  # levers from the command line, kept for every run
        self.runs = self.cached = 0

    def district_overrides(self, totals, ov):
        """Feed the district into the sheet inputs so both chains see the same volume, drops and area."""
        P = {**self.params, **ov}
        N = P["shippers_bundled"]
        ovl = 1.0 if P["bundling_even_split"] == 1 else P["address_overlap_share"]
        customer_drop = totals.volume_eup / totals.customer_stops if totals.customer_stops else P["drop_size_eup"]
        d = {"daily_volume_per_shipper": totals.volume_eup / N,
             # per-shipper drop, so that the formula's bundled CST drop equals the routed customer drop
             "drop_size_eup": customer_drop * (1 - ovl * (N - 1) / N)}
        d["address_overlap_share"] = ovl
        if self.area > 0:
            d["service_area_km2"] = self.area
        return d

    def run(self, vehicle=None, drop_scale=None, hub=None, scenario=None, sensitivity=False, **levers):
        plan, ov, sc = self.plan(vehicle, drop_scale, hub, scenario, sensitivity, **levers)
        r, dist = self.price(plan, ov, sc)
        return r, plan, dist

    def plan(self, vehicle=None, drop_scale=None, hub=None, scenario=None, sensitivity=False, cache_only=False,
             **levers):
        """Route the day (solve or read the route cache). Returns (plan, overrides, scenario) for `price`.

        cache_only=True raises lastmile.NotCached instead of solving."""
        sc = scenario or self.scenario
        if vehicle:
            sc = dataclasses.replace(sc, lm_vehicle=vehicle)
        ov = {**self.base, **levers}
        if drop_scale is not None:
            ov["drop_scale"] = drop_scale
        if hub is not None:
            ov["hub_lat"], ov["hub_lon"] = hub
        if sc.lm_vehicle not in self.vehicles:
            raise InputError(f"unknown last-mile vehicle {sc.lm_vehicle!r}; choose one of {sorted(self.vehicles)}")
        P = self.params
        limit = P["sensitivity_time_limit_s"] if sensitivity else self.time_limit
        sols = P["sensitivity_solution_limit"] if sensitivity else P["solver_solution_limit"]
        plan = plan_last_mile(P, self.vehicles[sc.lm_vehicle], self.customers, self.categories, ov,
                              limit, solution_limit=int(sols), cache_only=cache_only)
        self.runs += 1
        self.cached += plan.cached
        return plan, ov, sc

    def price(self, plan, ov, sc, **price_levers):
        """Cost per pallet for a routed plan. `price_levers` (e.g. main_haul_price_chf_eup, wage_factor,
        switch_night_premium) do not change the routes, so this is instant. Returns (Result, district overrides)."""
        ov = {**ov, **price_levers}
        dist = self.district_overrides(plan.totals, ov)
        r = evaluate(self.params, self.vehicles, sc, {**ov, **dist}, lastmile=plan.totals)
        r.warnings.extend(plan.warnings)
        return r, dist


def solve_note(plan) -> str:
    how = "deterministic, solution limit" if plan.stopped_by == "solution limit" else "stopped by TIME limit"
    src = "cached" if plan.cached else "solved now"
    return f"routes {src}: solve time {plan.solve_s:.1f} s, {plan.solutions} solutions ({how})"


def print_tours(plan, max_lines=6) -> None:
    t = plan.totals
    print(f"\n== Routed last mile: {t.volume_eup:g} EUP/day demand, {t.stops} stops, real Zurich roads (OR-Tools) ==")
    print(f"Tours {t.tours} | vehicles {t.vehicles} | stops/tour {t.stops_per_tour:.1f} | "
          f"pallets/tour {t.pallets_per_tour:.2f} (capacity {t.capacity_eup:g}) | "
          f"km/pallet {t.km_per_pallet:.2f} | vehicle-min/pallet {t.vehicle_min_per_pallet:.1f}")
    print(f"Day totals: {t.km:.0f} km, driving {t.drive_h:.1f} h, service {t.service_h:.1f} h, waiting {t.wait_h:.1f} h, "
          f"loading {t.load_h:.1f} h, vehicle {t.vehicle_h:.1f} h, driver (paid shifts) {t.driver_h:.1f} h")
    print(f"Delivered {t.pallets:g} EUP; last delivery {int(t.last_delivery_h):02d}:{round(t.last_delivery_h % 1 * 60):02d}; "
          f"split deliveries {t.split_stops}; unserved {t.unserved_stops} ({t.unserved_eup:g} EUP)")
    for i, tour in enumerate(sorted(plan.tours, key=lambda x: x.depart_min)[:max_lines], start=1):
        names = [plan.nodes[s - 1].customer.name for s in tour.stops]
        clock = f"{int(tour.depart_min // 60):02d}:{int(tour.depart_min % 60):02d}"
        print(f"  tour {i} {clock}: {len(names)} stops, {plan_eup(plan, tour):g} EUP, "
              f"{tour.km:.1f} km: HUB -> " + " -> ".join(names[:5]) + (" -> ..." if len(names) > 5 else "") + " -> HUB")
    if len(plan.tours) > max_lines:
        print(f"  ... {len(plan.tours) - max_lines} more tours")


def plan_eup(plan, tour) -> float:
    return sum(plan.nodes[s - 1].eup for s in tour.stops)


def print_comparison(params, vehicles, scenario, routed_result, dist) -> None:
    sheet = evaluate(params, vehicles, scenario)
    formula = evaluate(params, vehicles, scenario, dist)
    rows = [("pallets/day", "total_eup_per_day", "{:,.0f}"), ("stops/day", "stops_per_day_cst", "{:,.0f}"),
            ("last-mile tours/day", "lm_tours_per_day", "{:,.0f}"), ("last-mile vehicles", "lm_vehicles", "{:,.0f}"),
            ("km/pallet (last mile)", "lm_km_per_pallet", "{:.2f}"),
            ("vehicle-min/pallet (last mile)", "lm_vehicle_min_per_pallet", "{:.1f}"),
            ("CST lead time h", "cst_lead_time_h", "{:.2f}"),
            ("road CHF/pallet", "road_cost", "{:.2f}"), ("CST excl. M CHF/pallet", "cst_cost_excl_main_haul", "{:.2f}"),
            ("M_max CHF/pallet", "m_max", "{:.2f}")]
    lm = lambda r: sum(v for k, v in r.cst_breakdown.items() if k.startswith("Last-mile") or k == "Off-hours")
    print("\n== Formula vs routed last mile ==")
    print(f"{'':<32} {'formula, sheet':>15} {'formula, district':>18} {'routed, district':>17}")
    print(f"{'last mile CHF/pallet':<32} {lm(sheet):>15.2f} {lm(formula):>18.2f} {lm(routed_result):>17.2f}")
    for label, attr, fmt in rows:
        vals = [fmt.format(getattr(r, attr)) for r in (sheet, formula, routed_result)]
        print(f"{label:<32} {vals[0]:>15} {vals[1]:>18} {vals[2]:>17}")
    print("Why they differ: the formula spaces stops evenly (k*sqrt(area/stops)), lets every tour run 100% full and "
          "ignores delivery windows,\nso vehicles never wait and never run in parallel. Routed tours follow real streets "
          "and one-ways, must hit each customer's\nwindow (gastronomy before 07:00), and drivers are paid whole shifts "
          "(min_driver_shift_h). 'formula, district' feeds the same\nvolume, drop size and area as the routed run into "
          "the sheet's formula, so the gap is the method, not the inputs.")


def print_routed_sensitivity(rt: Routed, base_scale, base_hub, limit) -> None:
    P = rt.params
    limit = P["sensitivity_solution_limit"]
    print(f"\n== Sensitivity (routed, {limit:g} solutions each, deterministic): CHF/pallet ==")
    print(f"{'drop scale':>10} {'EUP/stop':>9} {'stops':>6} {'tours':>6} {'veh':>5} {'road':>8} {'CST excl M':>11} {'M_max':>8}")
    for f in (1, 2, 3, 5, 10):
        r, p, _ = rt.run(drop_scale=f, hub=base_hub, sensitivity=True)
        t = p.totals
        print(f"{f:>10g} {t.pallets / t.stops:>9.2f} {t.stops:>6} {t.tours:>6} {t.vehicles:>5} "
              f"{r.road_cost:>8.2f} {r.cst_cost_excl_main_haul:>11.2f} {r.m_max:>8.2f}")
    print("  drop scale f: every customer gets f days of demand once every f days (same volume, fewer and bigger drops)")
    print(f"{'vehicle':<32} {'tours':>6} {'veh':>5} {'stops/tour':>10} {'km/pal':>7} {'CST excl M':>11} {'M_max':>8}")
    for v in LM_VEHICLES:
        r, p, _ = rt.run(vehicle=v, drop_scale=base_scale, hub=base_hub, sensitivity=True)
        t = p.totals
        flag = f"  ({t.unserved_stops} unserved)" if t.unserved_stops else ""
        print(f"{v:<32} {t.tours:>6} {t.vehicles:>5} {t.stops_per_tour:>10.1f} {t.km_per_pallet:>7.2f} "
              f"{r.cst_cost_excl_main_haul:>11.2f} {r.m_max:>8.2f}{flag}")
    print("Hub position:")
    for label, loc, hub in (("Pfingstweidstrasse 31 (inner)", "Inner city", (P["hub_lat"], P["hub_lon"])),
                            ("Altstetten station (edge)", "City edge", (P["hub_edge_lat"], P["hub_edge_lon"]))):
        r, p, _ = rt.run(drop_scale=base_scale, hub=hub, sensitivity=True,
                         scenario=dataclasses.replace(rt.scenario, hub_location=loc))
        print(f"  {label:<30} km/pallet {p.totals.km_per_pallet:>5.2f}  CST excl M {r.cst_cost_excl_main_haul:>6.2f}  "
              f"M_max {r.m_max:>6.2f}  {r.verdict}")

    print("Hourly wage (drivers and hub staff; routes unchanged):")
    for f in (0.8, 1.0, 1.2):
        r, _, _ = rt.run(drop_scale=base_scale, hub=base_hub, sensitivity=True, wage_factor=f)
        print(f"  wage x{f:<4g} road {r.road_cost:>7.2f}  CST excl M {r.cst_cost_excl_main_haul:>7.2f}  M_max {r.m_max:>6.2f}")
    print("Daily volume (every customer's demand scaled):")
    for f in (0.5, 1.0, 1.5, 2.0):
        r, p, _ = rt.run(drop_scale=base_scale, hub=base_hub, sensitivity=True, demand_factor=f)
        t = p.totals
        print(f"  volume x{f:<4g} {t.volume_eup:>6.0f} EUP/day  tours {t.tours:>4}  veh {t.vehicles:>4}  road {r.road_cost:>7.2f}  "
              f"CST excl M {r.cst_cost_excl_main_haul:>7.2f}  M_max {r.m_max:>6.2f}"
              + (f"  ({t.unserved_stops} unserved)" if t.unserved_stops else ""))



def shipper_note(P) -> str:
    n = int(P["shippers_bundled"])
    mode = "even split (upper bound)" if P["bundling_even_split"] == 1 else f"address overlap {P['address_overlap_share']:.0%}"
    cst = "bundled at the CST hub (one routing)" if P["lm_bundling"] == 1 or n == 1 else f"NOT bundled ({n} separate fleets)"
    return f"Shippers N = {n} ({mode}): road = each shipper its own trucks; CST = {cst}"


def print_bundling(rt: Routed, base_scale, base_hub, headline) -> None:
    """Bundling table in both modes; same solver settings as the headline, so its row matches exactly."""
    P = {**rt.params, **rt.base}
    hn, hmode, hbund = int(P["shippers_bundled"]), int(P["bundling_even_split"]), int(P["lm_bundling"])
    print("\n== Bundling: N shippers, CST hub bundles them (on) or each shipper runs its own fleet (off) ==")
    print("  overlap: each shipper serves its own customers; address_overlap_share of its addresses are also served"
          " by the others (sheet logic)")
    print("  even:    every shipper serves every customer (upper bound for the bundling gain)")
    print(f"{'mode':<8} {'N':>2} {'road':>8} {'CST off':>8} {'tours':>6} {'veh':>5} {'CST on':>8} {'tours':>6} {'veh':>5} "
          f"{'M_max off':>10} {'M_max on':>9}")
    for mode, name in ((0, "overlap"), (1, "even")):
        for n in (1, 2, 3, 5):
            common = dict(drop_scale=base_scale, hub=base_hub, shippers_bundled=n, bundling_even_split=mode)
            off, po, _ = rt.run(lm_bundling=0, **common)
            on, pn, _ = rt.run(lm_bundling=1, **common)
            mark = ""
            if (n, mode) == (hn, hmode):
                mark = "  <- headline " + ("(on)" if hbund == 1 or n == 1 else "(off)")
                ref = on if (hbund == 1 or n == 1) else off
                if abs(ref.cst_cost - headline.cst_cost) > 0.005 or abs(ref.road_cost - headline.road_cost) > 0.005:
                    mark += " MISMATCH"
            print(f"{name:<8} {n:>2} {on.road_cost:>8.2f} {off.cst_cost_excl_main_haul:>8.2f} {po.totals.tours:>6} "
                  f"{po.totals.vehicles:>5} {on.cst_cost_excl_main_haul:>8.2f} {pn.totals.tours:>6} {pn.totals.vehicles:>5} "
                  f"{off.m_max:>10.2f} {on.m_max:>9.2f}{mark}")
    print("  road: status quo, every shipper delivers its own share. CST columns exclude the main haul M.")


def parse_args(argv):
    ap = argparse.ArgumentParser(description="CST vs road cost per pallet (START Hack 2026 prototype)")
    ap.add_argument("--params", action="store_true", help="list every parameter with its origin")
    ap.add_argument("--lastmile", choices=["formula", "routed"], help="last-mile method (default: routed if cached)")
    ap.add_argument("--vehicle", help="last-mile vehicle name, e.g. 'E-truck 7.5 t, electric'")
    ap.add_argument("--drop-scale", type=float, help="bundle this many days of demand per stop (>= 1)")
    ap.add_argument("--hub", help="hub position LAT,LON (default: hub_lat/hub_lon in assumptions.csv)")
    ap.add_argument("--district", default=DEFAULT_DISTRICT, help="customer cache slug (default kreis4_5)")
    ap.add_argument("--time-limit", type=float, help="solver safety cap in seconds for the main routed run")
    ap.add_argument("--shippers", type=int, help="number of shippers N (default: shippers_bundled)")
    ap.add_argument("--no-bundling", action="store_true", help="each shipper routes its own tours (no CST bundling)")
    ap.add_argument("--bundling-mode", choices=["overlap", "even"],
                    help="who serves whom without bundling: overlap (default, address_overlap_share) or even split")
    ap.add_argument("--quick", action="store_true", help="skip the routed sensitivity runs")
    ap.add_argument("--offhours", choices=["night-premium", "citytrans"],
                    help="routed off-hours method (default: switch_night_premium in assumptions.csv)")
    return ap.parse_args(argv)


def main(argv=None) -> None:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # OSM names contain umlauts
    args = parse_args(sys.argv[1:] if argv is None else argv)
    loaded = load_params()
    if not loaded:
        print("No parameters found. Add CST values to data/cst_parameters.csv and assumptions to Prototype/data/assumptions.csv.")
        return
    n_cst = sum(1 for p in loaded.values() if p.origin == "CST")
    print(f"Parameters: {n_cst} CST, {len(loaded) - n_cst} ASSUMPTION  (python main.py --params lists them)")
    if args.params:
        print_params(loaded)
    params = {n: p.value for n, p in loaded.items()}
    if args.offhours:
        params["switch_night_premium"] = 1.0 if args.offhours == "night-premium" else 0.0
    vehicles, scenario = load_vehicles(), Scenario()
    if args.vehicle:
        scenario = dataclasses.replace(scenario, lm_vehicle=args.vehicle)

    mode = args.lastmile or ("routed" if public_files(args.district)[0].exists() else "formula")
    if mode == "routed" and not public_files(args.district)[0].exists():
        print(f"\nNo customer cache for {args.district!r}: build it with ../.venv/bin/python tools/fetch_customers.py. "
              "Falling back to the formula.")
        mode = "formula"

    try:
        if mode == "formula":
            result = evaluate(params, vehicles, scenario)
            print_costs(result, scenario)
            print_sensitivity(params, vehicles, scenario)
        else:
            hub = (params["hub_lat"], params["hub_lon"])
            if args.hub:
                try:
                    hub = tuple(float(x) for x in args.hub.split(","))
                    assert len(hub) == 2
                except (ValueError, AssertionError):
                    raise InputError("--hub must look like 47.3893,8.5137")
            scale = args.drop_scale if args.drop_scale is not None else params["drop_scale"]
            base = {}
            if args.shippers is not None:
                base["shippers_bundled"] = args.shippers
            if args.no_bundling:
                base["lm_bundling"] = 0
            if args.bundling_mode:
                base["bundling_even_split"] = 1 if args.bundling_mode == "even" else 0
            rt = Routed(params, vehicles, scenario, args.district, args.time_limit or params["solver_time_limit_s"], base)
            t0 = time.time()
            result, plan, dist = rt.run(drop_scale=scale, hub=hub)
            print(f"\nDistrict {args.district}: {len(rt.customers)} OSM customers, {rt.area:.2f} km2, "
                  f"demand {plan.totals.volume_eup:g} EUP/day (sum of customer_categories.csv); "
                  f"hub {hub[0]:.4f},{hub[1]:.4f}; run took {time.time() - t0:.1f} s")
            print(solve_note(plan) + (f"; bundling OFF: {plan.fleets} separate shipper fleets" if plan.fleets > 1 else ""))
            print(shipper_note({**params, **base}))
            print_costs(result, scenario)
            print("Off-hours line: " + (
                f"driver night premium {params['night_premium_share']:.0%} (ArG) on driver hours "
                f"{params['night_start_h']:02.0f}:00-{params['night_end_h']:02.0f}:00 "
                f"({plan.totals.driver_night_h:.1f} h CST)" if params["switch_night_premium"] == 1 else
                f"Citytrans surcharge {params['offhours_surcharge_share']:.0%} of the full hourly rate before 07:00 (sheet method)")
                  + f" | pallet mix: {plan.totals.avg_weight_kg:.0f} kg/EUP, {plan.totals.chilled_share:.0%} chilled "
                    "(customer_categories.csv)")
            print_tours(plan)
            print_comparison(params, vehicles, scenario, result, dist)
            if not args.quick:
                t1 = time.time()
                print_routed_sensitivity(rt, scale, hub, params["sensitivity_time_limit_s"])
                print_bundling(rt, scale, hub, result)
                print(f"\nSensitivity routings: {rt.runs - 1}, of which {rt.cached - plan.cached} from cache "
                      f"(Prototype/outputs/routes/); took {time.time() - t1:.1f} s")
    except (InputError, FileNotFoundError) as e:
        print(f"\nCannot calculate: {e}")
        return
    print("\nAll inputs are tagged CST or ASSUMPTION in data/cst_parameters.csv, Prototype/data/assumptions.csv,"
          " vehicle files and Prototype/data/customer_categories.csv.")


if __name__ == "__main__":
    main()
