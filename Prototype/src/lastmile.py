"""Routed last mile: real customers, real roads, OR-Tools tours with time windows.

Pipeline (all pure, parameter-driven; a Streamlit UI can call `plan_last_mile`
with slider values):

    customers (OSM cache) + category demand  -> stops for the day   (customers.build_stops)
    road network + hub                       -> time / km matrices  (roadnet.RoadNet)
    stops, vehicle capacity, time windows    -> tours               (routing.solve_vrp_tw)
    tours, shift length                      -> vehicles, drivers   (schedule_shifts)
    everything                               -> RoutedTotals        (fed to costmodel.evaluate)

No money here: the cost per pallet is computed in costmodel from RoutedTotals.
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import math
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Mapping, Optional, Sequence, Tuple

import numpy as np

from .costmodel import InputError, night_overlap_h
from .customers import Category, Customer, Stop, build_stops, demand_mix
from .roadnet import RoadNet, haversine_m
from .routing import TimedSolution, TimedTour, solve_vrp_tw
from ortools import __version__ as ORTOOLS_VERSION
from .scenario import ROADS_FILE
from .vehicles import E_CARGO_BIKE, Vehicle

ROUTE_CACHE_DIR = Path(__file__).resolve().parents[1] / "outputs" / "routes"  # git-ignored
CACHE_VERSION = "1"  # bump when the solver model changes, so old routes are not reused
ROAD_TYPES = ["motorway", "trunk", "primary", "secondary", "tertiary",
              "unclassified", "residential", "living_street", "service"]
ROUTED_PARAMS = (["urban_speed_factor", "max_routes", "solver_time_limit_s", "solver_tour_penalty_min",
                  "road_net_buffer_km", "hub_lat", "hub_lon", "hub_min_distance_to_customer_m",
                  "stop_service_fixed_min", "stop_service_min_per_eup", "drop_scale",
                  "capacity_rounding_step_eup", "loading_fixed_min", "loading_per_eup_min", "max_shift_h",
                  "lm_start_h", "hgv_night_ban_end_h", "offhours_deadline_h"]
                 + ["solver_solution_limit", "shippers_bundled", "lm_bundling", "demand_factor",
                    "address_overlap_share", "bundling_even_split"]
                 + [f"speed_kmh_{t}" for t in ROAD_TYPES])


@dataclass
class RoutedTotals:
    """Day totals of the routed last mile, everything the cost model needs."""
    volume_eup: float  # district demand per day (all customers)
    pallets: float  # EUP actually delivered on the routed day
    stops: int  # delivery stops served (split deliveries count once per part)
    tours: int
    vehicles: int
    km: float
    drive_h: float
    service_h: float
    wait_h: float
    load_h: float  # loading at the hub before each tour
    vehicle_h: float  # load + drive + service + wait, summed over tours
    driver_h: float  # paid shift hours: first loading to last return, per vehicle
    pre_deadline_vehicle_h: float  # vehicle hours before offhours_deadline_h (07:00)
    mean_lead_h: float  # pallet-weighted: start of loading at the hub to delivery
    last_delivery_h: float  # clock time of the last delivery
    capacity_eup: float
    avg_weight_kg: float = 0.0  # from the customer mix (customer_categories.csv)
    chilled_share: float = 0.0  # from the customer mix
    driver_night_h: float = 0.0  # paid driver hours inside the legal night (night_start_h..night_end_h)
    customer_stops: int = 0  # customer deliveries today (one per customer, all shippers together)
    window_mix: Tuple[Tuple[float, float], ...] = ()  # (window end h, share of deliveries), for the road check
    unserved_stops: int = 0
    unserved_eup: float = 0.0
    split_stops: int = 0

    @property
    def stops_per_tour(self) -> float:
        return self.stops / self.tours if self.tours else 0.0

    @property
    def pallets_per_tour(self) -> float:
        return self.pallets / self.tours if self.tours else 0.0

    @property
    def km_per_pallet(self) -> float:
        return self.km / self.pallets if self.pallets else 0.0

    @property
    def vehicle_min_per_pallet(self) -> float:
        return self.vehicle_h * 60 / self.pallets if self.pallets else 0.0


@dataclass
class RoutedPlan:
    totals: RoutedTotals
    tours: List[TimedTour]
    nodes: List[Stop]  # node i (1-based in the solver) = nodes[i - 1]
    unserved: List[Stop]
    hub_snap_m: float
    warnings: List[str] = field(default_factory=list)
    solve_s: float = 0.0  # solver time when the routes were computed (0 if never solved here)
    cached: bool = False  # routes loaded from Prototype/outputs/routes/
    stopped_by: str = ""
    solutions: int = 0
    fleets: int = 1  # separate shipper fleets (bundling off); tours shown are one shipper's


@dataclass
class Shift:
    tours: List[int]
    start_min: float  # start of the first loading
    end_min: float  # last return

    @property
    def hours(self) -> float:
        return (self.end_min - self.start_min) / 60


# ------------------------------------------------------------------ helpers

def capacity_units(v: Vehicle, step_eup: float, avg_weight_kg: float) -> int:
    """Vehicle capacity in solver units of `step_eup` (half pallet = 1 roll container).

    The tightest of floor space in EUP, floor space in roll containers and payload.
    """
    if step_eup <= 0 or avg_weight_kg <= 0:
        raise InputError("capacity_rounding_step_eup and the average pallet weight must be > 0")
    by_floor = math.floor(v.floor_eup / step_eup + 1e-9)
    by_rc = math.floor(v.floor_roll_containers + 1e-9)  # one roll container = one unit
    by_payload = math.floor(v.payload_t * 1000 / avg_weight_kg / step_eup + 1e-9)
    return max(0, min(by_floor, by_rc, by_payload))


def split_stops(stops: Sequence[Stop], step_eup: float, cap_units: int) -> Tuple[List[Stop], List[int], int]:
    """Solver nodes: a stop larger than one vehicle is split into several deliveries.

    Space is counted in whole units (a quarter pallet still takes one roll container);
    each node's `eup` stays the real amount of goods, used for cost per pallet.
    """
    nodes: List[Stop] = []
    units: List[int] = []
    n_split = 0
    for s in stops:
        u = max(1, math.ceil(s.eup / step_eup - 1e-9))
        parts = max(1, math.ceil(u / cap_units)) if cap_units > 0 else 1
        n_split += parts > 1
        for k in range(parts):
            part = min(cap_units, u - k * cap_units) if cap_units > 0 else u
            nodes.append(Stop(s.customer, s.eup * part / u, s.window_start_h, s.window_end_h))
            units.append(part)
    return nodes, units, n_split


def simulate_tour(stops: Sequence[int], depart_min: float, T, service: Sequence[float], windows) -> Optional[Tuple[List[float], float]]:
    """Arrivals (service start) and hub return for a tour leaving at depart_min, waiting
    at a stop if it is early. None if any stop would be reached after its window closes."""
    t, prev, arr = depart_min, 0, []
    for node in stops:
        t += T[prev][node]
        if t > windows[node][1] + 1e-6:
            return None
        t = max(t, windows[node][0])
        arr.append(t)
        t += service[node]
        prev = node
    return arr, t + T[prev][0]


def latest_departure(stops, lo: float, hi: float, T, service, windows) -> Optional[float]:
    """Latest departure in [lo, hi] that keeps every stop inside its window (bisection)."""
    if simulate_tour(stops, lo, T, service, windows) is None:
        return None
    for _ in range(30):
        if hi - lo < 0.05:
            break
        mid = (lo + hi) / 2
        if simulate_tour(stops, mid, T, service, windows) is None:
            hi = mid
        else:
            lo = mid
    return lo


def schedule_shifts(tours: Sequence[TimedTour], load_min: Sequence[float], max_shift_min: float,
                    T, service, windows, depart_earliest_min: float) -> List[Shift]:
    """Chain tours into vehicle shifts and re-time them (tours are updated in place).

    Each tour may leave anywhere from `depart_earliest_min` to the latest time that
    still meets all its windows. Most urgent tours first; a tour goes to the vehicle
    that frees up last while still in time, else a new vehicle takes it. A shift
    (first loading to last return) never exceeds `max_shift_min`.
    """
    info = []
    for i, t in enumerate(tours):
        latest = latest_departure(t.stops, depart_earliest_min, 24 * 60.0, T, service, windows)
        if latest is None:  # keep the solver's own timing
            latest = t.depart_min
        first = t.stops[0]
        no_wait = max(depart_earliest_min, min(latest, windows[first][0] - T[0][first]))
        info.append((latest, no_wait, i))
    shifts: List[Shift] = []
    for latest, no_wait, i in sorted(info):
        t, lm = tours[i], load_min[i]
        best, best_dep = None, None
        for s in shifts:
            dep = max(s.end_min + lm, no_wait)
            if dep > latest + 1e-6:
                continue
            sim = simulate_tour(t.stops, dep, T, service, windows)
            if sim is None or sim[1] - s.start_min > max_shift_min + 1e-6:
                continue
            if best is None or s.end_min > best.end_min:
                best, best_dep = s, dep
        dep = best_dep if best is not None else no_wait
        sim = simulate_tour(t.stops, dep, T, service, windows)
        if sim is None:  # fall back to the solver's timing
            dep, sim = t.depart_min, (t.arrivals_min, t.return_min)
            best = None
        t.depart_min, t.arrivals_min, t.return_min = dep, list(sim[0]), sim[1]
        if best is None:
            shifts.append(Shift([i], dep - lm, t.return_min))
        else:
            best.tours.append(i)
            best.end_min = t.return_min
    return shifts


def route_key(T, D, units, service, windows, cap, n_veh, depart, tour_max, penalty, limit, sol_limit) -> str:
    """Hash of every input that can change the solver's answer."""
    h = hashlib.sha256()
    h.update(f"{CACHE_VERSION}|{ORTOOLS_VERSION}|{cap}|{n_veh}|{depart:.4f}|{tour_max:.4f}|{penalty:.4f}|"
             f"{sol_limit}|{limit if sol_limit <= 0 else 'n/a'}".encode())
    for arr in (T, D):
        h.update(np.round(np.asarray(arr, dtype=float), 4).tobytes())
    h.update(json.dumps([list(units), [round(float(x), 4) for x in service],
                         [[round(float(a), 4), round(float(b), 4)] for a, b in windows]]).encode())
    return h.hexdigest()[:24]


class NotCached(InputError):
    """Raised with cache_only=True when the routes for these inputs were never solved."""


def solve_cached(T, D, units, service, windows, cap, n_veh, depart, tour_max, penalty, limit, sol_limit,
                 cache_dir: Optional[Path], cache_only: bool = False):
    """solve_vrp_tw with a disk cache in Prototype/outputs/routes/<hash>.json.

    Returns (TimedSolution, solve_seconds, cached). With a solution limit the time
    limit does not enter the key: the search is deterministic.
    """
    key = route_key(T, D, units, service, windows, cap, n_veh, depart, tour_max, penalty, limit, sol_limit)
    path = cache_dir / f"{key}.json" if cache_dir else None
    if path and path.exists():
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
            tours = [TimedTour(**t) for t in d["tours"]]
            return (TimedSolution(tours, d["unserved"], d["status"], d["solutions"], d["stopped_by"]),
                    d["solve_s"], True)
        except (ValueError, KeyError, TypeError):
            pass  # unreadable cache entry: solve again and overwrite it
    if cache_only:
        raise NotCached("routes for these levers are not pre-computed (run tools/precompute_demo.py)")
    t0 = time.time()
    sol = solve_vrp_tw(T.tolist(), D.tolist(), units, service, windows, cap, n_veh, depart, tour_max, penalty,
                       limit, solution_limit=sol_limit)
    solve_s = time.time() - t0
    if path:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({
                "tours": [t.__dict__ for t in sol.tours], "unserved": sol.unserved, "status": sol.status,
                "solutions": sol.solutions, "stopped_by": sol.stopped_by, "solve_s": solve_s}), encoding="utf-8")
        except OSError:
            pass  # read-only disk: the run still works, just uncached
    return sol, solve_s, False


class _NetCache:
    """Road network and customer matrix, kept between calls (sliders, sensitivities)."""

    def __init__(self):
        self.key = None
        self.net: Optional[RoadNet] = None
        self.cust_key = None
        self.cust: Optional[Tuple[np.ndarray, np.ndarray]] = None


_CACHE = _NetCache()


def _network(P: Mapping[str, float], points: Sequence[Tuple[float, float]], roads_file: Path) -> RoadNet:
    buf = P["road_net_buffer_km"] / 111.0
    lats, lons = [p[0] for p in points], [p[1] for p in points]
    coslat = math.cos(math.radians(sum(lats) / len(lats)))
    bbox = (min(lats) - buf, max(lats) + buf, min(lons) - buf / coslat, max(lons) + buf / coslat)
    speeds = {t: P[f"speed_kmh_{t}"] for t in ROAD_TYPES}
    key = (str(roads_file), tuple(round(x, 4) for x in bbox), tuple(sorted(speeds.items())), P["urban_speed_factor"])
    if _CACHE.key != key:
        _CACHE.net = RoadNet.from_osm_json(roads_file, speeds, P["urban_speed_factor"], bbox)
        _CACHE.key, _CACHE.cust_key, _CACHE.cust = key, None, None
    return _CACHE.net


def _customer_matrix(net: RoadNet, customers: Sequence[Customer]):
    key = tuple((c.lat, c.lon) for c in customers)
    if _CACHE.cust_key != key:
        t, d, _ = net.matrices_np(list(key))
        _CACHE.cust_key, _CACHE.cust = key, (t, d)
    return _CACHE.cust


# ------------------------------------------------------------------ main entry

def plan_last_mile(P: Mapping[str, float], vehicle: Vehicle, customers: Sequence[Customer],
                   categories: Mapping[str, Category], overrides: Optional[Mapping[str, float]] = None,
                   time_limit_s: Optional[float] = None, roads_file: Path = ROADS_FILE,
                   solution_limit: Optional[int] = None, cache_dir: Optional[Path] = ROUTE_CACHE_DIR,
                   cache_only: bool = False) -> RoutedPlan:
    """Plan one day of last-mile tours from the hub and return the day totals.

    `P` maps parameter names to values (see ROUTED_PARAMS and the product-mix
    parameters). `overrides` replaces single values for this run, e.g.
    {"drop_scale": 3, "hub_lat": ..., "hub_lon": ...}. Raises InputError with a
    readable message on odd inputs.
    """
    P = dict(P)
    P.update(overrides or {})
    missing = [n for n in ROUTED_PARAMS if n not in P]
    if missing:
        raise InputError(f"missing routing parameters: {missing}")
    if not customers:
        raise InputError("no customers in the district")
    if not roads_file.exists():
        raise InputError(f"road network file not found: {roads_file}")
    problems = []
    if not (P["drop_scale"] >= 1 and math.isfinite(P["drop_scale"])):
        problems.append("drop_scale must be >= 1")
    if not (45 <= P["hub_lat"] <= 48.5 and 5.5 <= P["hub_lon"] <= 11):
        problems.append("hub_lat/hub_lon must lie in Switzerland")
    if P["max_shift_h"] <= 0 or P["max_routes"] < 1 or P["capacity_rounding_step_eup"] <= 0:
        problems.append("max_shift_h, max_routes and capacity_rounding_step_eup must be > 0")
    if P["stop_service_fixed_min"] < 0 or P["stop_service_min_per_eup"] < 0 or P["urban_speed_factor"] <= 0:
        problems.append("service times must be >= 0 and urban_speed_factor > 0")
    n_ship = P["shippers_bundled"]
    if not (n_ship >= 1 and float(n_ship).is_integer()):
        problems.append("shippers_bundled must be a whole number >= 1")
    if not (0 < P["demand_factor"] <= 20 and math.isfinite(P["demand_factor"])):
        problems.append("demand_factor must be in (0, 20]")
    if problems:
        raise InputError("; ".join(problems))
    if not 0 <= P["address_overlap_share"] <= 1:
        raise InputError("address_overlap_share must be between 0 and 1")
    n_ship = int(n_ship)
    # Bundling on (default): the hub consolidates all shippers into one routing.
    # Off: every shipper delivers with its own fleet (see assign_shippers for who serves whom).
    bundled = P["lm_bundling"] == 1 or n_ship == 1
    even = P["bundling_even_split"] == 1

    warnings: List[str] = []
    step = P["capacity_rounding_step_eup"]
    avg_w, chilled = demand_mix(customers, categories)  # routed mode: weight from the real customer mix
    if avg_w <= 0:
        raise InputError("no customer has demand > 0 (check customer_categories.csv)")
    cap = capacity_units(vehicle, step, avg_w)
    if cap < 1:
        raise InputError(f"{vehicle.name} cannot carry one {step:g}-EUP unit at {avg_w:.0f} kg/EUP")
    stops = build_stops(customers, categories, P["drop_scale"], P["demand_factor"])
    volume = P["demand_factor"] * sum(categories[c.category].eup_per_day for c in customers if c.category in categories)
    if not stops:
        raise InputError("no customer has demand > 0 (check customer_categories.csv)")
    ends: Dict[float, int] = {}
    for s_ in stops:
        ends[s_.window_end_h] = ends.get(s_.window_end_h, 0) + 1
    window_mix = tuple(sorted((e, c / len(stops)) for e, c in ends.items()))
    hub = (P["hub_lat"], P["hub_lon"])
    nearest = min(haversine_m(hub[0], hub[1], c.lat, c.lon) for c in customers)
    if nearest < P["hub_min_distance_to_customer_m"]:
        warnings.append(f"hub is only {nearest:.0f} m from a customer; is this a real hub site?")

    # matrices for the whole district once (cached), hub row/column per hub position
    cidx = {c.osm_id: i for i, c in enumerate(customers)}
    try:
        net = _network(P, [hub] + [(c.lat, c.lon) for c in customers], roads_file)
        ct, cd = _customer_matrix(net, customers)
        t_out, d_out, t_back, d_back, hub_snap = net.to_and_from(hub, [(c.lat, c.lon) for c in customers])
    except ValueError as e:
        raise InputError(f"road network: {e}")
    if hub_snap > 500:
        warnings.append(f"hub is {hub_snap:.0f} m from the nearest road; check hub_lat/hub_lon")

    def route(stops: List[Stop]) -> RoutedPlan:
        """Route one fleet over `stops` from the hub."""
        nodes, units, n_split = split_stops(stops, step, cap)
        idx = np.array([cidx[s.customer.osm_id] for s in nodes])
        n = len(nodes) + 1
        T = np.zeros((n, n))
        D = np.zeros((n, n))
        T[1:, 1:] = ct[np.ix_(idx, idx)]
        D[1:, 1:] = cd[np.ix_(idx, idx)]
        T[0, 1:], D[0, 1:], T[1:, 0], D[1:, 0] = t_out[idx], d_out[idx], t_back[idx], d_back[idx]

        # time windows (minutes after midnight); HGVs > 3.5 t wait for the end of the night ban
        start_h = max(P["lm_start_h"], P["hgv_night_ban_end_h"]) if vehicle.hgv else P["lm_start_h"]
        full_load_min = P["loading_fixed_min"] + cap * step * P["loading_per_eup_min"]
        depart_earliest = start_h * 60 + full_load_min
        max_shift_min = P["max_shift_h"] * 60
        windows = [(start_h * 60, 24 * 60)] + [(s.window_start_h * 60, s.window_end_h * 60) for s in nodes]
        service = [0.0] + [P["stop_service_fixed_min"] + s.eup * P["stop_service_min_per_eup"] for s in nodes]
        late = [s for s in nodes if s.window_end_h * 60 < depart_earliest]
        if late:
            warnings.append(f"{len(late)} deliveries close before the first {vehicle.name} can leave "
                            f"({depart_earliest / 60:.2f} h): they cannot be served")

        n_veh = int(min(P["max_routes"], len(nodes)))
        limit = P["solver_time_limit_s"] if time_limit_s is None else time_limit_s
        sol_limit = int(P["solver_solution_limit"] if solution_limit is None else solution_limit)
        sol, solve_s, cached = solve_cached(T, D, [0] + units, service, windows, cap, n_veh, depart_earliest,
                                            max_shift_min - full_load_min, P["solver_tour_penalty_min"],
                                            limit, sol_limit, cache_dir, cache_only)
        if sol.stopped_by == "time limit" and sol_limit > 0:
            warnings.append(f"solver hit the {limit:g} s safety limit before {sol_limit} solutions: "
                            "result depends on machine speed (raise solver_time_limit_s)")
        if sol.unserved and len(sol.tours) >= n_veh:
            warnings.append(f"all {n_veh} tour slots used and stops left over: raise max_routes")

        # loading time per tour, then vehicles and drivers
        load_min = [P["loading_fixed_min"] + t.units * step * P["loading_per_eup_min"] for t in sol.tours]
        shifts = schedule_shifts(sol.tours, load_min, max_shift_min, T, service, windows, depart_earliest)
        min_shift = P.get("min_driver_shift_h", 0.0) * 60
        deadline = P["offhours_deadline_h"] * 60
        pre = sum(max(0.0, min(t.return_min, deadline) - (t.depart_min - lm)) for t, lm in zip(sol.tours, load_min))
        pallet_min = 0.0
        delivered = 0.0
        last = 0.0
        for t, lm in zip(sol.tours, load_min):
            for node, arr in zip(t.stops, t.arrivals_min):
                e = nodes[node - 1].eup
                pallet_min += e * (arr - (t.depart_min - lm))
                delivered += e
                last = max(last, arr)
        unserved = [nodes[i - 1] for i in sol.unserved]
        if unserved:
            warnings.append(f"{len(unserved)} deliveries ({sum(s.eup for s in unserved):g} EUP) not served: "
                            "time window, tour length or vehicle count too tight")
        totals = RoutedTotals(
            volume_eup=volume, pallets=delivered, stops=sum(len(t.stops) for t in sol.tours),
            tours=len(sol.tours), vehicles=len(shifts),
            km=sum(t.km for t in sol.tours), drive_h=sum(t.drive_min for t in sol.tours) / 60,
            service_h=sum(t.service_min for t in sol.tours) / 60, wait_h=sum(t.wait_min for t in sol.tours) / 60,
            load_h=sum(load_min) / 60,
            vehicle_h=(sum(t.duration_min for t in sol.tours) + sum(load_min)) / 60,
            driver_h=sum(max(s.end_min - s.start_min, min_shift) for s in shifts) / 60, pre_deadline_vehicle_h=pre / 60,
            mean_lead_h=pallet_min / delivered / 60 if delivered else 0.0, last_delivery_h=last / 60,
            capacity_eup=cap * step, avg_weight_kg=avg_w, chilled_share=chilled,
            driver_night_h=sum(night_overlap_h(s.start_min / 60, max(s.end_min - s.start_min, min_shift) / 60,
                                               P.get("night_start_h", 23), P.get("night_end_h", 6)) for s in shifts),
            unserved_stops=len(unserved), unserved_eup=sum(s.eup for s in unserved),
            split_stops=n_split, window_mix=window_mix, customer_stops=len(stops),
        )
        return RoutedPlan(totals, sol.tours, nodes, unserved, hub_snap, warnings, solve_s, cached, sol.stopped_by,
                          sol.solutions)

    customer_stops = len(stops)
    if bundled:
        plan = route(stops)
    elif even:  # every shipper serves every customer: identical fleets, route one and scale
        plan = route([dataclasses.replace(x, eup=x.eup / n_ship) for x in stops])
        plan = dataclasses.replace(plan, totals=scale_totals(plan.totals, n_ship), fleets=n_ship)
    else:
        plans = [route(lst) for lst in assign_shippers(stops, n_ship, P["address_overlap_share"]) if lst]
        plan = combine_plans(plans)
    plan.totals.customer_stops = customer_stops
    plan.warnings = list(dict.fromkeys(plan.warnings))  # same warning from several fleets once
    return plan


def assign_shippers(stops: Sequence[Stop], n: int, overlap: float) -> List[List[Stop]]:
    """Which shipper delivers what, when bundling is off (sheet's address-overlap logic).

    A share `overlap` of each shipper's addresses is also served by the other
    shippers: those shared customers get 1/N of their demand from every shipper,
    all others are served by exactly one shipper (round-robin). With s = the share
    of shared customers, s = overlap / (N (1 - overlap) + overlap), which gives
    distinct stops / shipper deliveries = 1 - overlap (N - 1) / N, as in the sheet.
    overlap = 1 is the even split (every shipper serves every customer).
    """
    if n <= 1:
        return [list(stops)]
    s = 1.0 if overlap >= 1 else overlap / (n * (1 - overlap) + overlap)
    lists: List[List[Stop]] = [[] for _ in range(n)]
    acc, rr = 0.0, 0
    for st in stops:
        before, acc = acc, acc + s
        if math.floor(acc + 1e-9) > math.floor(before + 1e-9):  # evenly spread shared customers
            for k in range(n):
                lists[k].append(dataclasses.replace(st, eup=st.eup / n))
        else:
            lists[rr % n].append(st)
            rr += 1
    return lists


def combine_plans(plans: Sequence[RoutedPlan]) -> RoutedPlan:
    """Separate fleets (one per shipper): add day totals, weight averages by pallets."""
    first = plans[0]
    tot = dataclasses.replace(first.totals, **{f: sum(getattr(p.totals, f) for p in plans) for f in ADDITIVE})
    if tot.pallets:
        tot.mean_lead_h = sum(p.totals.mean_lead_h * p.totals.pallets for p in plans) / tot.pallets
    tot.last_delivery_h = max(p.totals.last_delivery_h for p in plans)
    return RoutedPlan(tot, first.tours, first.nodes, [u for p in plans for u in p.unserved], first.hub_snap_m,
                      [w for p in plans for w in p.warnings], sum(p.solve_s for p in plans),
                      all(p.cached for p in plans),
                      "solution limit" if all(p.stopped_by == "solution limit" for p in plans) else "time limit",
                      sum(p.solutions for p in plans), len(plans))


ADDITIVE = ("pallets", "stops", "tours", "vehicles", "km", "drive_h", "service_h", "wait_h", "load_h", "vehicle_h",
            "driver_h", "pre_deadline_vehicle_h", "driver_night_h", "unserved_stops", "unserved_eup", "split_stops")


def scale_totals(t: RoutedTotals, n: int) -> RoutedTotals:
    """n identical, separate fleets: day totals times n; averages, times and volume unchanged."""
    return dataclasses.replace(t, **{f: getattr(t, f) * n for f in ADDITIVE})


def is_bike(v: Vehicle) -> bool:
    return v.name == E_CARGO_BIKE
