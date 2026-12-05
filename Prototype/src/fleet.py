"""Morning last-mile tours from the distribution hub with a deadline.

Two algorithms on top of one shared route evaluator:

1. `plan_routes(problem, fleet)`: best tours for a GIVEN fleet.
   Step a, `circle_routes`: the "drive in circles" heuristic (sweep). Customers
   are sorted by their angle around the hub, like the hand of a clock, and each
   vehicle takes the next slice of the circle until it is full or would miss the
   deadline. Optional ring split: customers close to the hub go to the big
   vehicles first, far ones to the small vehicles first.
   Step b, OR-Tools starts from those circle tours and improves them
   (relocate / exchange / 2-opt moves, Guided Local Search) on the real
   objective: CHF = km x CHF/km + hours x CHF/h + fixed cost per vehicle,
   with hard limits for capacity, time windows and the return time.
   The result is never worse than the circle tours, so both can be compared.

2. `best_fleet(problem, types)`: which vehicles, and how many, to buy or hire.
   Fleet size and mix: offer the solver a pool of every vehicle type (as many
   of each as could ever be useful), let it pick the cheapest mix, then try to
   remove single vehicles and keep each removal that still serves everybody
   for less money.

Time is minutes after midnight. Money is CHF. Load is EUP. Every number comes
from the arguments; this module holds no parameter values.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence

COST_SCALE = 10_000  # solver works in 1/10000 CHF (integers); keeps rounding error < 0.5 %
LOAD_SCALE = 10      # solver works in 0.1 EUP (integers)
UNSERVED_PENALTY_CHF = 1_000_000.0  # skipping a customer is far worse than any detour


class FleetInputError(ValueError):
    """An input makes the problem meaningless; the message says which one."""


@dataclass(frozen=True)
class VehicleType:
    name: str
    capacity_eup: float        # pallets per tour (floor space and payload already applied)
    chf_per_km: float
    chf_per_h: float           # incl. driver (CST rate), counted from departure to return
    fixed_chf: float = 0.0     # per vehicle used per day (0 if the hourly rate covers it)
    travel_factor: float = 1.0  # >1 = slower than the road-network time (e.g. trucks in old town)
    stop_extra_min: float = 0.0  # extra minutes per stop (e.g. truck parking)
    earliest_start_min: float = 0.0  # e.g. HGV night ban ends 05:00 = 300
    max_count: int = 50        # how many of this type are available at most
    min_paid_h: float = 0.0    # a vehicle that drives is paid at least this long (driver shift)


@dataclass(frozen=True)
class Problem:
    """Index 0 is the hub; 1..n are customers."""
    names: Sequence[str]
    lat: Sequence[float]
    lon: Sequence[float]
    pallets: Sequence[float]                 # pallets[0] must be 0
    time_min: Sequence[Sequence[float]]      # drive time from i to j, minutes
    dist_km: Sequence[Sequence[float]]       # road distance from i to j, km
    start_min: float                         # earliest departure from the hub (e.g. 05:00 = 300)
    deadline_min: float                      # last pallet unloaded by (e.g. 07:00 = 420)
    return_by_min: float                     # vehicle back at the hub by (end of shift)
    unload_fixed_min: float                  # per stop: park, paperwork, walk
    unload_min_per_pallet: float             # per pallet unloaded

    @property
    def n(self) -> int:
        return len(self.pallets)

    def unload_min(self, node: int, vt: VehicleType) -> float:
        if node == 0:
            return 0.0
        return self.unload_fixed_min + vt.stop_extra_min + self.unload_min_per_pallet * self.pallets[node]


@dataclass
class Stop:
    node: int
    arrive_min: float
    done_min: float  # unloading finished


@dataclass
class Route:
    vehicle: str
    nodes: List[int]            # customers in visiting order, hub excluded
    stops: List[Stop]
    start_min: float
    end_min: float              # back at the hub
    km: float
    drive_min: float
    unload_min: float
    pallets: float
    cost_chf: float
    late: List[int] = field(default_factory=list)  # customers finished after the deadline
    overloaded: bool = False

    @property
    def feasible(self) -> bool:
        return not self.late and not self.overloaded


@dataclass
class Plan:
    routes: List[Route]
    unserved: List[int]
    method: str

    @property
    def cost_chf(self) -> float:
        return sum(r.cost_chf for r in self.routes)

    @property
    def pallets(self) -> float:
        return sum(r.pallets for r in self.routes)

    @property
    def chf_per_pallet(self) -> float:
        return self.cost_chf / self.pallets if self.pallets else 0.0

    @property
    def min_per_pallet(self) -> float:
        """Vehicle minutes (departure to return) per pallet."""
        return sum(r.end_min - r.start_min for r in self.routes) / self.pallets if self.pallets else 0.0

    @property
    def km_per_pallet(self) -> float:
        return sum(r.km for r in self.routes) / self.pallets if self.pallets else 0.0

    @property
    def last_drop_min(self) -> float:
        return max((s.done_min for r in self.routes for s in r.stops), default=0.0)

    @property
    def feasible(self) -> bool:
        return not self.unserved and all(r.feasible for r in self.routes)

    def fleet(self) -> Dict[str, int]:
        counts: Dict[str, int] = {}
        for r in self.routes:
            counts[r.vehicle] = counts.get(r.vehicle, 0) + 1
        return counts


# ---------------------------------------------------------------- checks

def check(problem: Problem, types: Sequence[VehicleType]) -> None:
    """Raise FleetInputError listing every problem at once."""
    bad = []
    n = problem.n
    if n < 1:
        bad.append("no hub given")
    for name, seq in (("names", problem.names), ("lat", problem.lat), ("lon", problem.lon),
                      ("time_min", problem.time_min), ("dist_km", problem.dist_km)):
        if len(seq) != n:
            bad.append(f"{name} has {len(seq)} entries, expected {n}")
    if n and problem.pallets[0] != 0:
        bad.append("pallets[0] (the hub) must be 0")
    if any(p < 0 for p in problem.pallets):
        bad.append("pallets must be >= 0")
    if problem.deadline_min <= problem.start_min:
        bad.append("deadline must be after the start time")
    if problem.return_by_min < problem.deadline_min:
        bad.append("return time must not be before the deadline")
    if problem.unload_fixed_min < 0 or problem.unload_min_per_pallet < 0:
        bad.append("unloading times must be >= 0")
    for vt in types:
        if vt.capacity_eup <= 0:
            bad.append(f"{vt.name}: capacity must be > 0")
        if vt.chf_per_km < 0 or vt.chf_per_h < 0 or vt.fixed_chf < 0:
            bad.append(f"{vt.name}: costs must be >= 0")
        if vt.travel_factor <= 0:
            bad.append(f"{vt.name}: travel factor must be > 0")
        if vt.max_count < 0:
            bad.append(f"{vt.name}: max count must be >= 0")
    if bad:
        raise FleetInputError("; ".join(bad))


# ---------------------------------------------------------------- shared evaluator

def evaluate_route(problem: Problem, vt: VehicleType, nodes: Sequence[int]) -> Route:
    """Drive the stops in the given order, leaving the hub as early as allowed.
    This is the single place where time and cost of a tour are computed."""
    start = max(problem.start_min, vt.earliest_start_min)
    t, prev, km, drive, unload, load = start, 0, 0.0, 0.0, 0.0, 0.0
    stops, late = [], []
    for node in nodes:
        leg = problem.time_min[prev][node] * vt.travel_factor
        t += leg
        drive += leg
        km += problem.dist_km[prev][node]
        arrive = t
        u = problem.unload_min(node, vt)
        t += u
        unload += u
        load += problem.pallets[node]
        stops.append(Stop(node, arrive, t))
        if t > problem.deadline_min + 1e-6:
            late.append(node)
        prev = node
    if nodes:
        leg = problem.time_min[prev][0] * vt.travel_factor
        t += leg
        drive += leg
        km += problem.dist_km[prev][0]
    paid_h = max((t - start) / 60.0, vt.min_paid_h) if nodes else 0.0
    cost = km * vt.chf_per_km + paid_h * vt.chf_per_h + (vt.fixed_chf if nodes else 0.0)
    if nodes and t > problem.return_by_min + 1e-6:
        late.append(0)  # back too late counts as infeasible too
    return Route(vt.name, list(nodes), stops, start, t, km, drive, unload, load, cost,
                 late, load > vt.capacity_eup + 1e-9)


# ---------------------------------------------------------------- algorithm 1a: circles (sweep)

def _angle(problem: Problem, i: int) -> float:
    dy = problem.lat[i] - problem.lat[0]
    dx = (problem.lon[i] - problem.lon[0]) * math.cos(math.radians(problem.lat[0]))
    return math.atan2(dy, dx) % (2 * math.pi)


def _two_opt(problem: Problem, vt: VehicleType, nodes: List[int]) -> List[int]:
    """Untangle one tour: reverse sections while that makes it feasible, or cheaper and still feasible."""
    def rank(r: Route):
        return (not r.feasible, r.cost_chf)

    best = evaluate_route(problem, vt, nodes)
    improved = True
    while improved:
        improved = False
        for i in range(len(nodes) - 1):
            for j in range(i + 1, len(nodes)):
                cand = nodes[:i] + nodes[i:j + 1][::-1] + nodes[j + 1:]
                r = evaluate_route(problem, vt, cand)
                if rank(r) < (not best.feasible, best.cost_chf - 1e-9):
                    nodes, best, improved = cand, r, True
    return nodes


def _vehicles(fleet: Dict[str, int], types: Dict[str, VehicleType]) -> List[VehicleType]:
    out = []
    for name, count in fleet.items():
        if name not in types:
            raise FleetInputError(f"unknown vehicle type {name!r}")
        if count < 0:
            raise FleetInputError(f"{name}: count must be >= 0")
        out += [types[name]] * int(count)
    return out


def circle_routes(problem: Problem, types: Sequence[VehicleType], fleet: Dict[str, int],
                  ring_split_min: Optional[float] = None) -> Plan:
    """Sweep heuristic: slices of the circle around the hub, one slice per vehicle.

    ring_split_min: if given, customers within this drive time of the hub are
    offered to the biggest vehicles first, the others to the smallest first
    (the "trucks near, small vans far" idea). None = one ring, big vehicles first.
    """
    check(problem, types)
    by_name = {vt.name: vt for vt in types}
    free = _vehicles(fleet, by_name)
    customers = [i for i in range(1, problem.n) if problem.pallets[i] > 0]
    if ring_split_min is None:
        rings = [(customers, True)]
    else:
        near = [i for i in customers if problem.time_min[0][i] <= ring_split_min]
        far = [i for i in customers if problem.time_min[0][i] > ring_split_min]
        rings = [(near, True), (far, False)]

    routes: List[Route] = []
    unserved: List[int] = []
    for ring, big_first in rings:
        todo = sorted(ring, key=lambda i: _angle(problem, i))
        while todo:
            if not free:
                unserved += todo
                break
            free.sort(key=lambda v: v.capacity_eup, reverse=big_first)
            vt = free.pop(0)
            tour: List[int] = []
            rest = []
            for i in todo:  # walk round the circle, take every customer that still fits
                cand = tour + [i]
                if not evaluate_route(problem, vt, cand).feasible:
                    cand = _two_opt(problem, vt, cand)  # untangling may make it fit
                if evaluate_route(problem, vt, cand).feasible:
                    tour = cand
                else:
                    rest.append(i)
            tour = _two_opt(problem, vt, tour)
            if not tour:  # this vehicle cannot serve anybody left: try the next one
                if all(not evaluate_route(problem, v, [i]).feasible for v in free for i in todo):
                    unserved += todo
                    break
                continue
            routes.append(evaluate_route(problem, vt, tour))
            todo = rest
    return Plan(routes, sorted(unserved), "circles (sweep)")


# ---------------------------------------------------------------- algorithm 1b: optimise a given fleet

def plan_routes(problem: Problem, types: Sequence[VehicleType], fleet: Dict[str, int],
                time_limit_s: float = 5.0, ring_split_min: Optional[float] = None) -> Plan:
    """Cheapest feasible tours for exactly this fleet (not every vehicle has to drive)."""
    check(problem, types)
    start_plan = circle_routes(problem, types, fleet, ring_split_min)
    by_name = {vt.name: vt for vt in types}
    vehicles = _vehicles(fleet, by_name)
    if problem.n < 2 or not vehicles:
        return start_plan

    from ortools.constraint_solver import pywrapcp, routing_enums_pb2  # optional dependency

    n, V = problem.n, len(vehicles)
    manager = pywrapcp.RoutingIndexManager(n, V, 0)
    routing = pywrapcp.RoutingModel(manager)
    node = manager.IndexToNode

    # one set of callbacks per vehicle type
    type_list = list({vt.name: vt for vt in vehicles}.values())
    km_cb, time_cb = {}, {}
    for vt in type_list:
        km_cost = [[int(round(problem.dist_km[i][j] * vt.chf_per_km * COST_SCALE)) for j in range(n)]
                   for i in range(n)]
        # time of an arc = unloading at the node we leave + driving to the next one, in seconds
        secs = [[int(round((problem.unload_min(i, vt) + problem.time_min[i][j] * vt.travel_factor) * 60))
                 for j in range(n)] for i in range(n)]
        km_cb[vt.name] = routing.RegisterTransitCallback(lambda a, b, m=km_cost: m[node(a)][node(b)])
        time_cb[vt.name] = routing.RegisterTransitCallback(lambda a, b, m=secs: m[node(a)][node(b)])

    horizon = int(math.ceil(problem.return_by_min * 60)) + 1
    routing.AddDimensionWithVehicleTransits([time_cb[vt.name] for vt in vehicles],
                                            horizon, horizon, False, "Time")
    time_dim = routing.GetDimensionOrDie("Time")
    demand = [int(round(p * LOAD_SCALE)) for p in problem.pallets]
    load_cb = routing.RegisterUnaryTransitCallback(lambda a: demand[node(a)])
    routing.AddDimensionWithVehicleCapacity(
        load_cb, 0, [int(math.floor(vt.capacity_eup * LOAD_SCALE + 1e-9)) for vt in vehicles], True, "Load")

    for v, vt in enumerate(vehicles):
        routing.SetArcCostEvaluatorOfVehicle(km_cb[vt.name], v)
        # hourly cost on departure-to-return time (incl. any waiting), at least min_paid_h:
        # cost = rate x min_paid_h (fixed, paid once the vehicle drives) + rate x time beyond it
        per_s = int(round(vt.chf_per_h / 3600 * COST_SCALE))
        min_paid = (vt.fixed_chf + vt.chf_per_h * vt.min_paid_h) * COST_SCALE
        routing.SetFixedCostOfVehicle(int(round(min_paid)), v)
        if vt.min_paid_h > 0:
            time_dim.SetSoftSpanUpperBoundForVehicle(
                pywrapcp.BoundCost(int(round(vt.min_paid_h * 3600)), per_s), v)
        else:
            time_dim.SetSpanCostCoefficientForVehicle(per_s, v)
        earliest = int(round(max(problem.start_min, vt.earliest_start_min) * 60))
        time_dim.CumulVar(routing.Start(v)).SetRange(earliest, horizon)
        time_dim.CumulVar(routing.End(v)).SetRange(earliest, int(problem.return_by_min * 60))
        routing.AddVariableMinimizedByFinalizer(time_dim.CumulVar(routing.Start(v)))

    solver = routing.solver()
    for i in range(1, n):
        idx = manager.NodeToIndex(i)
        # every customer may be skipped, at a huge penalty (free if it ordered nothing),
        # so an impossible customer is reported as unserved instead of breaking the solve
        penalty = int(UNSERVED_PENALTY_CHF * COST_SCALE) if problem.pallets[i] > 0 else 0
        routing.AddDisjunction([idx], penalty)
        # the cumul at a stop is the arrival time; unloading must end by the deadline.
        # Unloading length differs by vehicle type, so use the shortest here and
        # tighten it per vehicle below.
        u_min = min(problem.unload_min(i, vt) for vt in type_list)
        latest = int(math.floor((problem.deadline_min - u_min) * 60))
        if latest < int(problem.start_min * 60):
            routing.solver().Add(routing.ActiveVar(idx) == 0)  # nobody can make it in time
            continue
        time_dim.CumulVar(idx).SetRange(int(problem.start_min * 60), latest)
        for v, vt in enumerate(vehicles):
            extra = problem.unload_min(i, vt) - u_min
            if extra > 0:
                # a slower-unloading vehicle must arrive earlier:
                # (vehicle at this stop != v) OR (arrival <= latest - extra)
                limit = latest - int(math.ceil(extra * 60))
                not_v = solver.IsDifferentCstVar(routing.VehicleVar(idx), v)
                early = solver.IsLessOrEqualCstVar(time_dim.CumulVar(idx), limit)
                solver.Add(not_v + early >= 1)

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.FromMilliseconds(max(200, int(time_limit_s * 1000)))
    routing.CloseModelWithParameters(params)

    # start from the circle tours, mapped onto vehicle slots of the same type
    initial = [[] for _ in range(V)]
    slots: Dict[str, List[int]] = {}
    for v, vt in enumerate(vehicles):
        slots.setdefault(vt.name, []).append(v)
    for r in start_plan.routes:
        initial[slots[r.vehicle].pop(0)] = list(r.nodes)
    first = routing.ReadAssignmentFromRoutes(initial, True)
    assignment = (routing.SolveFromAssignmentWithParameters(first, params) if first is not None
                  else routing.SolveWithParameters(params))
    if assignment is None:
        return start_plan

    routes = []
    for v, vt in enumerate(vehicles):
        idx, seq = routing.Start(v), []
        while True:
            idx = assignment.Value(routing.NextVar(idx))
            if routing.IsEnd(idx):
                break
            seq.append(node(idx))
        if seq:
            routes.append(evaluate_route(problem, vt, seq))
    served = {i for r in routes for i in r.nodes}
    unserved = [i for i in range(1, problem.n) if problem.pallets[i] > 0 and i not in served]
    plan = Plan(routes, unserved, "optimised (OR-Tools from circles)")
    # keep whichever is better: fewer unserved first, then cheaper
    if (len(plan.unserved), not plan.feasible, plan.cost_chf) <= \
            (len(start_plan.unserved), not start_plan.feasible, start_plan.cost_chf):
        return plan
    return start_plan


# ---------------------------------------------------------------- algorithm 2: best fleet

@dataclass
class FleetResult:
    fleet: Dict[str, int]
    plan: Plan
    tried: List[str]  # log of what was tested, for the pitch


def _pool(problem: Problem, types: Sequence[VehicleType]) -> Dict[str, int]:
    """How many of each type to offer the solver. Never more than: customers it can serve
    on its own in time (each used vehicle serves at least one), twice the vehicles needed
    to carry all its customers' pallets plus one, and max_count."""
    pool = {}
    for vt in types:
        can = [i for i in range(1, problem.n)
               if 0 < problem.pallets[i] <= vt.capacity_eup + 1e-9 and evaluate_route(problem, vt, [i]).feasible]
        by_load = 2 * math.ceil(sum(problem.pallets[i] for i in can) / vt.capacity_eup) + 1 if can else 0
        pool[vt.name] = min(vt.max_count, len(can), by_load)
    return pool


def best_fleet(problem: Problem, types: Sequence[VehicleType], time_limit_s: float = 10.0,
               ring_split_min: Optional[float] = None, max_removals: int = 20) -> FleetResult:
    """Fleet size and mix: cheapest set of vehicles that serves every customer in time."""
    check(problem, types)
    pool = _pool(problem, types)
    tried = [f"pool offered: {pool}"]
    plan = plan_routes(problem, types, pool, time_limit_s, ring_split_min)
    fleet = plan.fleet()
    tried.append(f"solver picked {fleet}: {plan.cost_chf:.2f} CHF, unserved {plan.unserved}")

    # local search on the fleet: drop one vehicle at a time while it stays feasible and gets cheaper
    for _ in range(max_removals):
        best_alt = None
        for name, count in fleet.items():
            if count == 0:
                continue
            alt_fleet = dict(fleet)
            alt_fleet[name] -= 1
            alt = plan_routes(problem, types, alt_fleet, max(1.0, time_limit_s / 4), ring_split_min)
            tried.append(f"try {alt_fleet}: {alt.cost_chf:.2f} CHF, unserved {alt.unserved}")
            if len(alt.unserved) <= len(plan.unserved) and alt.feasible >= plan.feasible \
                    and alt.cost_chf < plan.cost_chf - 1e-6:
                if best_alt is None or alt.cost_chf < best_alt[1].cost_chf:
                    best_alt = (alt_fleet, alt)
        if best_alt is None:
            break
        fleet, plan = best_alt[0], best_alt[1]
        fleet = {k: v for k, v in plan.fleet().items()}
    return FleetResult(plan.fleet(), plan, tried)


def ring_report(problem: Problem, plan: Plan) -> Dict[str, float]:
    """Average drive time from the hub of the customers each vehicle type serves.
    Tests the idea 'big vehicles near the hub, small ones far away'."""
    acc: Dict[str, List[float]] = {}
    for r in plan.routes:
        acc.setdefault(r.vehicle, []).extend(problem.time_min[0][i] for i in r.nodes)
    return {k: sum(v) / len(v) for k, v in acc.items() if v}
