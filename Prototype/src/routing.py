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
