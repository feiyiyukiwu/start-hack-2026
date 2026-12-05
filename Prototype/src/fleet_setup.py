"""Build the inputs of src/fleet.py from our parameter files and the OSM customers.

Kept apart from fleet.py so the algorithms stay pure (no files, no parameters).

Parameters used (all from data/cst_parameters.csv or data/assumptions.csv):
    fleet_start_h, offhours_deadline_h (CST), max_shift_h     time frame of the morning
    stop_service_fixed_min, stop_service_min_per_eup           unloading time per stop
    fleet_hgv_travel_factor, fleet_hgv_stop_extra_min          trucks are slower in town
    hgv_night_ban_end_h (CST)                                  trucks never leave before it
    fleet_vehicle_fixed_chf_day, fleet_max_per_type            fleet sizing settings
    fleet_min_paid_h                                           minimum paid time per vehicle used
    staff_cost_chf_h (CST), ebike_own_cost_chf_h               e-cargo bike hourly cost
    capacity_rounding_step_eup                                 capacity in half pallets
"""
from __future__ import annotations

from typing import List, Mapping, Sequence

from .customers import Stop
from .fleet import Problem, VehicleType
from .lastmile import capacity_units, is_bike
from .roadnet import RoadNet, haversine_m
from .vehicles import Vehicle


def vehicle_types(P: Mapping[str, float], vehicles: Mapping[str, Vehicle], names: Sequence[str],
                  avg_weight_kg: float) -> List[VehicleType]:
    """Vehicle types for fleet sizing: CST cost rates, our capacities and town factors."""
    out = []
    step = P["capacity_rounding_step_eup"]
    for name in names:
        v = vehicles[name]
        cap = capacity_units(v, step, avg_weight_kg) * step
        if cap <= 0:
            continue  # cannot carry one unit at this pallet weight
        per_h = P["staff_cost_chf_h"] + P["ebike_own_cost_chf_h"] if is_bike(v) else v.fixed_chf_h
        out.append(VehicleType(
            name=name, capacity_eup=cap, chf_per_km=v.variable_chf_km, chf_per_h=per_h,
            fixed_chf=P["fleet_vehicle_fixed_chf_day"],
            travel_factor=P["fleet_hgv_travel_factor"] if v.hgv else 1.0,
            stop_extra_min=P["fleet_hgv_stop_extra_min"] if v.hgv else 0.0,
            earliest_start_min=P["hgv_night_ban_end_h"] * 60 if v.hgv else 0.0,
            max_count=int(P["fleet_max_per_type"]),
            min_paid_h=P["fleet_min_paid_h"],
        ))
    return out


def nearest_stops(stops: Sequence[Stop], hub: tuple, k: int) -> List[Stop]:
    """The k stops closest to the hub (straight line), for a quick demo."""
    ranked = sorted(stops, key=lambda s: haversine_m(hub[0], hub[1], s.customer.lat, s.customer.lon))
    return ranked[:max(0, int(k))]


def build_problem(P: Mapping[str, float], net: RoadNet, hub: tuple, stops: Sequence[Stop]) -> Problem:
    """Hub = node 0, one node per stop. Same deadline for everybody (offhours_deadline_h)."""
    points = [hub] + [(s.customer.lat, s.customer.lon) for s in stops]
    time_min, dist_km, _ = net.matrices(points)
    start = P["fleet_start_h"] * 60
    return Problem(
        names=["HUB"] + [s.customer.name for s in stops],
        lat=[p[0] for p in points], lon=[p[1] for p in points],
        pallets=[0.0] + [s.eup for s in stops],
        time_min=[list(map(float, r)) for r in time_min],
        dist_km=[list(map(float, r)) for r in dist_km],
        start_min=start,
        deadline_min=P["offhours_deadline_h"] * 60,
        return_by_min=start + P["max_shift_h"] * 60,
        unload_fixed_min=P["stop_service_fixed_min"],
        unload_min_per_pallet=P["stop_service_min_per_eup"],
    )
