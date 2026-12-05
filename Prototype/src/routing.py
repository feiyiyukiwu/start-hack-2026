"""Tour planning for the last mile with OR-Tools.

Given a hub (index 0) and customers, decide which vehicle visits which
customers in which order, respecting vehicle capacity and a maximum tour
duration. The objective is the shortest total driving time. No costs here:
the cost per pallet is computed from these results elsewhere.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Sequence

from ortools.constraint_solver import pywrapcp, routing_enums_pb2

DROP_PENALTY = 10_000_000  # makes dropping a stop far worse than any detour


@dataclass
class Tour:
    vehicle: int
    stops: List[int]  # indices into the location list, hub excluded
    pallets: int
    drive_min: float
    service_min: float
    km: float

    @property
    def total_min(self) -> float:
        return self.drive_min + self.service_min


@dataclass
class Solution:
    tours: List[Tour] = field(default_factory=list)
    unserved: List[int] = field(default_factory=list)


@dataclass
class Summary:
    pallets: int
    vehicles_used: int
    km_per_pallet: float
    vehicle_min_per_pallet: float  # driving + service minutes of all vehicles, per pallet


def solve_tours(time_min: Sequence[Sequence[float]], dist_km: Sequence[Sequence[float]],
                pallets: Sequence[int], service_min: float, capacity: int,
                max_tour_min: float, n_vehicles: int, time_limit_s: int = 5) -> Solution:
    """Plan tours from location 0 (hub). `pallets[0]` must be 0."""
    n = len(time_min)
    if n < 2:
        return Solution()
    if n_vehicles < 1 or capacity < 1:
        return Solution(unserved=list(range(1, n)))

    travel_s = [[int(round(t * 60)) for t in row] for row in time_min]
    service_s = int(round(service_min * 60))
    max_s = int(round(max_tour_min * 60))

    manager = pywrapcp.RoutingIndexManager(n, n_vehicles, 0)
    routing = pywrapcp.RoutingModel(manager)

    def travel_cb(i, j):
        return travel_s[manager.IndexToNode(i)][manager.IndexToNode(j)]

    def time_cb(i, j):
        a = manager.IndexToNode(i)
        return travel_s[a][manager.IndexToNode(j)] + (service_s if a != 0 else 0)

    def demand_cb(i):
        return int(pallets[manager.IndexToNode(i)])

    arc = routing.RegisterTransitCallback(travel_cb)
    routing.SetArcCostEvaluatorOfAllVehicles(arc)
    routing.AddDimension(routing.RegisterTransitCallback(time_cb), 0, max_s, True, "Time")
    routing.AddDimensionWithVehicleCapacity(routing.RegisterUnaryTransitCallback(demand_cb),
                                            0, [capacity] * n_vehicles, True, "Load")
    for node in range(1, n):
        routing.AddDisjunction([manager.NodeToIndex(node)], DROP_PENALTY)

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.seconds = max(1, int(time_limit_s))

    assignment = routing.SolveWithParameters(params)
    if assignment is None:
        return Solution(unserved=list(range(1, n)))

    tours: List[Tour] = []
    for v in range(n_vehicles):
        idx = routing.Start(v)
        prev, stops, drive, km = 0, [], 0.0, 0.0
        while not routing.IsEnd(idx):
            idx = assignment.Value(routing.NextVar(idx))
            node = manager.IndexToNode(idx)
            drive += time_min[prev][node]
            km += dist_km[prev][node]
            if node != 0:
                stops.append(node)
            prev = node
        if stops:
            tours.append(Tour(v, stops, sum(pallets[s] for s in stops), drive,
                              service_min * len(stops), km))
    served = {s for t in tours for s in t.stops}
    return Solution(tours, [i for i in range(1, n) if i not in served])


def summarise(solution: Solution) -> Summary:
    """Per-pallet figures of a solution. All zero when nothing was delivered."""
    pallets = sum(t.pallets for t in solution.tours)
    if pallets == 0:
        return Summary(0, 0, 0.0, 0.0)
    return Summary(
        pallets=pallets,
        vehicles_used=len(solution.tours),
        km_per_pallet=sum(t.km for t in solution.tours) / pallets,
        vehicle_min_per_pallet=sum(t.total_min for t in solution.tours) / pallets,
    )


# ---------------------------------------------------------------- time windows

@dataclass
class TimedTour:
    """One tour of the time-window solver. Times are minutes after midnight."""
    stops: List[int]  # node indices, hub (0) excluded, in visiting order
    units: int  # load in solver units (e.g. half pallets)
    depart_min: float  # leaves the hub
    return_min: float  # back at the hub
    arrivals_min: List[float]  # service start at each stop
    drive_min: float
    service_min: float
    km: float

    @property
    def duration_min(self) -> float:
        return self.return_min - self.depart_min

    @property
    def wait_min(self) -> float:
        return max(0.0, self.duration_min - self.drive_min - self.service_min)


@dataclass
class TimedSolution:
    tours: List[TimedTour] = field(default_factory=list)
    unserved: List[int] = field(default_factory=list)
    status: str = ""
    solutions: int = 0  # solutions the search went through
    stopped_by: str = ""  # "solution limit" (deterministic) or "time limit" (timing-dependent)


def solve_vrp_tw(time_min, dist_km, units: Sequence[int], service_min: Sequence[float],
                 windows_min: Sequence[Sequence[float]], capacity: int, n_vehicles: int,
                 depart_earliest_min: float, tour_max_min: float, tour_penalty_min: float = 0.0,
                 time_limit_s: float = 5.0, max_wait_min: float = 120.0,
                 solution_limit: int = 0) -> TimedSolution:
    """Capacitated VRP with time windows from hub node 0.

    Every vehicle slot is one tour; a real vehicle may drive several tours
    (see `lastmile.schedule_shifts`). `windows_min[i]` = (earliest, latest)
    service start at node i; node 0's window bounds the tour's return.
    Unreachable or oversized stops are dropped with a large penalty and
    reported as unserved instead of failing.

    Deterministic search: OR-Tools routing has no random seed; only a wall-clock
    stop makes results vary. With `solution_limit` > 0 the search stops after that
    many solutions (same inputs -> same routes); `time_limit_s` is then only a
    safety net, and `stopped_by` tells which limit ended the search.
    """
    n = len(time_min)
    if n < 2:
        return TimedSolution(status="no stops")
    if n_vehicles < 1 or capacity < 1:
        return TimedSolution(unserved=list(range(1, n)), status="no vehicles or zero capacity")

    travel_s = [[int(round(float(t) * 60)) for t in row] for row in time_min]
    serv_s = [int(round(float(s) * 60)) for s in service_min]
    horizon = int(round(max(float(w[1]) for w in windows_min) * 60)) + int(tour_max_min * 60)

    manager = pywrapcp.RoutingIndexManager(n, n_vehicles, 0)
    routing = pywrapcp.RoutingModel(manager)

    def travel_cb(i, j):
        return travel_s[manager.IndexToNode(i)][manager.IndexToNode(j)]

    def time_cb(i, j):
        a = manager.IndexToNode(i)
        return serv_s[a] + travel_s[a][manager.IndexToNode(j)]

    arc = routing.RegisterTransitCallback(travel_cb)
    routing.SetArcCostEvaluatorOfAllVehicles(arc)
    routing.SetFixedCostOfAllVehicles(int(round(tour_penalty_min * 60)))
    routing.AddDimension(routing.RegisterTransitCallback(time_cb), int(max_wait_min * 60), horizon, False, "Time")
    tdim = routing.GetDimensionOrDie("Time")
    tdim.SetSpanCostCoefficientForAllVehicles(1)  # waiting on the road costs driver time
    routing.AddDimensionWithVehicleCapacity(
        routing.RegisterUnaryTransitCallback(lambda i: int(units[manager.IndexToNode(i)])),
        0, [capacity] * n_vehicles, True, "Load")

    for node in range(1, n):
        idx = manager.NodeToIndex(node)
        a, b = windows_min[node]
        tdim.CumulVar(idx).SetRange(int(round(a * 60)), int(round(b * 60)))
        routing.AddDisjunction([idx], DROP_PENALTY)
    dep = int(round(depart_earliest_min * 60))
    end_latest = int(round(windows_min[0][1] * 60))
    for v in range(n_vehicles):
        tdim.CumulVar(routing.Start(v)).SetRange(dep, horizon)
        tdim.CumulVar(routing.End(v)).SetRange(dep, max(dep, end_latest))
        tdim.SetSpanUpperBoundForVehicle(int(tour_max_min * 60), v)
        routing.AddVariableMaximizedByFinalizer(tdim.CumulVar(routing.Start(v)))
        routing.AddVariableMinimizedByFinalizer(tdim.CumulVar(routing.End(v)))

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.FromMilliseconds(max(500, int(time_limit_s * 1000)))
    if solution_limit > 0:
        params.solution_limit = int(solution_limit)
    count = [0]
    routing.AddAtSolutionCallback(lambda: count.__setitem__(0, count[0] + 1))

    sol = routing.SolveWithParameters(params)
    if sol is None:
        return TimedSolution(unserved=list(range(1, n)), status="no solution found", solutions=count[0])
    stopped = "solution limit" if solution_limit > 0 and count[0] >= solution_limit else "time limit"

    tours: List[TimedTour] = []
    for v in range(n_vehicles):
        idx = routing.Start(v)
        depart = sol.Value(tdim.CumulVar(idx)) / 60.0
        prev, stops, arrivals, drive, km, serv = 0, [], [], 0.0, 0.0, 0.0
        while not routing.IsEnd(idx):
            idx = sol.Value(routing.NextVar(idx))
            node = manager.IndexToNode(idx)
            drive += float(time_min[prev][node])
            km += float(dist_km[prev][node])
            if node != 0:
                stops.append(node)
                arrivals.append(sol.Value(tdim.CumulVar(idx)) / 60.0)
                serv += float(service_min[node])
            prev = node
        if stops:
            ret = sol.Value(tdim.CumulVar(idx)) / 60.0
            tours.append(TimedTour(stops, sum(int(units[s]) for s in stops), depart, ret, arrivals, drive, serv, km))
    served = {s for t in tours for s in t.stops}
    return TimedSolution(tours, [i for i in range(1, n) if i not in served], "ok", count[0], stopped)
