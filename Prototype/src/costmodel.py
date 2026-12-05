"""Cost per pallet (EUP): direct road truck vs. the CST chain.

Python port of the Engine tab of the team sheet "CST vs Road TCO Model"
(base column D). The sheet is the reference: tests/test_costmodel.py checks
this code against the numbers shown in the sheet's Dashboard and Sensitivity tabs.

All figures are CHF per Euro-pallet (EUP) delivered, excl. VAT, full cost.
Both chains start at the consolidation hub. Every input comes from
data/cst_parameters.csv (CST, repo root) or Prototype/data/assumptions.csv (ASSUMPTION); nothing
is hard-coded here. Odd values raise InputError with a readable message, so a
front end can show it instead of crashing.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Mapping, Optional

from .vehicles import E_CARGO_BIKE, Vehicle


class InputError(ValueError):
    """An input is missing or makes the model meaningless (division by zero etc.)."""


@dataclass(frozen=True)
class Scenario:
    """Non-numeric choices (team decisions in the sheet's Inputs tab)."""
    road_vehicle: str = "Truck 18 t, diesel"
    lm_vehicle: str = "Delivery van 3.5 t, electric"
    hub_location: str = "Inner city"  # "Inner city" or "City edge"


REQUIRED_PARAMS = (
    "operating_days_per_year", "congestion_surcharge", "fuel_surcharge_diesel",
    "offhours_surcharge_share", "chilled_vehicle_surcharge", "unload_min_per_1000kg",
    "handling_cost_chf_per_step", "rent_consolidation_hub", "rent_dist_hub_city_edge",
    "rent_dist_hub_inner_city", "rent_cold_storage_min", "staff_cost_chf_h",
    "eup_per_container", "funicular_capacity_containers_day", "funicular_speed_kmh",
    "funicular_distance_km", "road_main_distance_km", "electricity_price_chf_kwh",
    "offhours_deadline_h", "hgv_night_ban_end_h",
    "daily_volume_per_shipper", "shippers_bundled", "address_overlap_share", "drop_size_eup",
    "service_area_km2", "route_constant_k", "stop_distance_override_km",
    "share_groceries_ambient", "share_groceries_chilled", "share_gastronomy", "share_electronics",
    "weight_kg_groceries_ambient", "weight_kg_groceries_chilled", "weight_kg_gastronomy",
    "weight_kg_electronics", "chilled_handling_surcharge", "unload_container_factor",
    "handling_steps_road", "handling_steps_cst_consolidation", "handling_steps_cst_distribution",
    "handling_min_per_step", "hub_m2_per_eup_day", "hub_min_area_m2", "hub_distance_city_edge_km",
    "hub_distance_inner_city_km", "hub_supervision_h_per_day", "hub_fixed_equipment_chf_y",
    "charging_chf_per_vehicle_y", "main_haul_price_chf_eup", "induction_min",
    "container_transfer_min", "dwell_min", "vehicle_utilisation", "fixed_time_per_stop_min",
    "waiting_min_per_stop", "loading_fixed_min", "loading_per_eup_min", "max_shift_h",
    "road_access_speed_kmh", "road_edge_to_centre_km", "road_tour_start_h", "road_bundle_shippers",
    "lm_start_h", "ebike_own_cost_chf_h", "switch_congestion", "switch_fuel", "switch_offhours",
    "switch_chilled", "service_surcharge_chf_per_shipment", "capacity_rounding_step_eup",
    "cooling_kwh_per_m2_y", "cooling_at_consolidation_hub", "cooling_at_distribution_hub",
    "co2_electricity_kg_kwh", "co2_diesel_kg_per_l", "funicular_kwh_per_eup_km",
)

# Emission inputs per vehicle: (method, energy parameter, production parameter).
# "cst" = life-cycle factor straight from the CST data pack (mobitool); otherwise
# energy per km x energy factor + vehicle production per km (our assumptions).
CO2_INPUTS = {
    "Delivery van 3.5 t, diesel": ("cst", "co2_van_diesel_kg_km", None),
    "Delivery van 3.5 t, electric": ("electric", "kwh_km_van_electric", "production_co2_kg_km_van_electric"),
    "E-truck 7.5 t, electric": ("electric", "kwh_km_etruck_7_5t", "production_co2_kg_km_etruck_7_5t"),
    "Truck 18 t, diesel": ("diesel", "diesel_l_km_truck_18t", "production_co2_kg_km_truck_18t_diesel"),
    "Truck 18 t, electric": ("electric", "kwh_km_truck_18t_electric", "production_co2_kg_km_truck_18t_electric"),
    "Semi-trailer 40 t, diesel": ("diesel", "diesel_l_km_semi_40t", "production_co2_kg_km_semi_40t_diesel"),
    "Semi-trailer 40 t, electric": ("electric", "kwh_km_semi_40t_electric", "production_co2_kg_km_semi_40t_electric"),
    E_CARGO_BIKE: ("electric", "kwh_km_ecargo_bike", "production_co2_kg_km_ecargo_bike"),
}


@dataclass
class Result:
    # headline, CHF per EUP
    road_cost: float
    cst_cost: float
    cst_cost_excl_main_haul: float
    m_max: float  # maximum main-haul price at which CST still matches road
    saving: float  # + = CST cheaper
    saving_pct: float
    verdict: str
    road_breakdown: Dict[str, float]
    cst_breakdown: Dict[str, float]
    # volumes and fleet
    total_eup_per_day: float
    stops_per_day_cst: float
    road_tours_per_day: float
    lm_tours_per_day: float
    road_vehicles: float
    lm_vehicles: float
    road_utilisation: float
    lm_utilisation: float
    # time, hours
    road_lead_time_h: float
    cst_lead_time_h: float
    road_last_drop_clock_h: float
    cst_last_drop_clock_h: float
    hub_staff_hours_per_day: float
    # money per day / year
    road_cost_per_day: float
    cst_cost_per_day: float
    annual_saving: float
    checks: Dict[str, str] = field(default_factory=dict)
    warnings: List[str] = field(default_factory=list)
    # inputs the routing step needs
    lm_capacity_eup: float = 0.0
    avg_weight_kg: float = 0.0
    # last mile per pallet, for the formula-vs-routed comparison
    lm_km_per_pallet: float = 0.0
    lm_vehicle_min_per_pallet: float = 0.0
    lastmile_mode: str = "formula"
    road_windows: Optional[dict] = None  # routed mode: road deliveries vs customer windows
    # emissions, kg CO2-eq per EUP (life cycle)
    road_co2_kg: float = 0.0
    cst_co2_kg: float = 0.0
    road_co2_breakdown: Dict[str, float] = field(default_factory=dict)
    cst_co2_breakdown: Dict[str, float] = field(default_factory=dict)
    co2_saving_pct: float = 0.0  # + = CST emits less
    annual_co2_saving_t: float = 0.0
    road_km_per_pallet: float = 0.0


def vehicle_co2_kg_km(P: Mapping[str, float], name: str) -> float:
    """Life-cycle kg CO2-eq per vehicle-km. Raises InputError for an unknown vehicle or a missing input."""
    if name not in CO2_INPUTS:
        raise InputError(f"no emission inputs for vehicle {name!r} (add it to CO2_INPUTS)")
    method, energy, production = CO2_INPUTS[name]
    for n in (energy, production):
        if n is not None and n not in P:
            raise InputError(f"missing parameter {n}")
    if method == "cst":
        return P[energy]
    per_unit = P["co2_electricity_kg_kwh"] if method == "electric" else P["co2_diesel_kg_per_l"]
    return P[energy] * per_unit + P[production]


def average_weight_kg(P: Mapping[str, float]) -> float:
    """Average weight of one EUP from the product mix (shares x weights)."""
    return sum(P[f"share_{k}"] * P[f"weight_kg_{k}"]
               for k in ("groceries_ambient", "groceries_chilled", "gastronomy", "electronics"))


def night_overlap_h(start_h: float, duration_h: float, night_start_h: float = 23.0, night_end_h: float = 6.0) -> float:
    """Hours of [start, start + duration] inside the night window (which wraps past midnight)."""
    if duration_h <= 0:
        return 0.0
    end_h = start_h + duration_h
    total = 0.0
    for day in (-24.0, 0.0, 24.0):  # night windows of the previous, same and next day
        a, b = night_start_h + day - 24.0, night_end_h + day  # e.g. 23:00 yesterday .. 06:00 today
        total += max(0.0, min(end_h, b) - max(start_h, a))
    return total


def _floor_to(x: float, step: float) -> float:
    return math.floor(x / step + 1e-9) * step


def _round_half_up(x: float) -> float:
    return math.floor(x + 0.5)


def _ceil(x: float) -> float:
    return math.ceil(x - 1e-9)


def _check_inputs(P: Mapping[str, float], vehicles: Mapping[str, Vehicle], sc: Scenario) -> List[str]:
    missing = [n for n in REQUIRED_PARAMS if n not in P]
    if missing:
        raise InputError(f"missing parameters: {missing}")
    problems = []

    def need(cond: bool, msg: str) -> None:
        if not cond:
            problems.append(msg)

    need(P["daily_volume_per_shipper"] > 0, "daily_volume_per_shipper must be > 0")
    need(P["shippers_bundled"] >= 1, "shippers_bundled must be >= 1")
    need(0 <= P["address_overlap_share"] <= 1, "address_overlap_share must be between 0 and 1")
    need(P["drop_size_eup"] > 0, "drop_size_eup must be > 0")
    need(P["service_area_km2"] > 0, "service_area_km2 must be > 0")
    need(P["route_constant_k"] >= 0, "route_constant_k must be >= 0")
    need(0 < P["vehicle_utilisation"] <= 1, "vehicle_utilisation must be in (0, 1]")
    need(P["capacity_rounding_step_eup"] > 0, "capacity_rounding_step_eup must be > 0")
    need(P["operating_days_per_year"] > 0, "operating_days_per_year must be > 0")
    need(P["eup_per_container"] > 0, "eup_per_container must be > 0")
    need(P["max_shift_h"] > 0, "max_shift_h must be > 0")
    need(P["road_access_speed_kmh"] > 0, "road_access_speed_kmh must be > 0")
    need(P["funicular_speed_kmh"] > 0, "funicular_speed_kmh must be > 0")
    need(sum(P[n] * P[w] for n, w in (("share_groceries_ambient", "weight_kg_groceries_ambient"),
                                      ("share_groceries_chilled", "weight_kg_groceries_chilled"),
                                      ("share_gastronomy", "weight_kg_gastronomy"),
                                      ("share_electronics", "weight_kg_electronics"))) > 0,
         "average weight per EUP must be > 0")
    need(0 <= P["share_groceries_chilled"] <= 1, "share_groceries_chilled must be between 0 and 1")
    co2_names = {n for spec in CO2_INPUTS.values() for n in spec[1:] if n}
    co2_names |= {"co2_electricity_kg_kwh", "co2_diesel_kg_per_l", "funicular_kwh_per_eup_km"}
    for n in sorted(co2_names):
        if n in P:
            need(P[n] >= 0 and math.isfinite(P[n]), f"{n} must be >= 0")
    need(sc.hub_location in ("Inner city", "City edge"), "hub_location must be 'Inner city' or 'City edge'")
    for label, name in (("road", sc.road_vehicle), ("last-mile", sc.lm_vehicle)):
        v = vehicles.get(name)
        need(v is not None, f"unknown {label} vehicle {name!r}")
        if v is not None:
            need(v.city_kmh > 0, f"{name}: city speed must be > 0")
    if problems:
        raise InputError("; ".join(problems))
    return []


def evaluate(params: Mapping[str, float], vehicles: Mapping[str, Vehicle],
             scenario: Scenario = Scenario(), overrides: Optional[Mapping[str, float]] = None,
             lastmile=None) -> Result:
    """Cost per EUP for the road benchmark and the CST chain.

    `params` maps parameter name to value (see REQUIRED_PARAMS). `overrides`
    replaces single values for one run, like the sheet's sensitivity columns.

    `lastmile` (a lastmile.RoutedTotals) switches the last mile from the sheet's
    density formula to routed tours: km, vehicle hours, driver hours, tours,
    vehicles and lead time then come from the routing. None = formula (sheet).
    """
    P = dict(params)
    P.update(overrides or {})
    _check_inputs(P, vehicles, scenario)
    g = P.__getitem__
    warnings: List[str] = []

    # ---- demand and density
    V, N, ovl, d = g("daily_volume_per_shipper"), g("shippers_bundled"), g("address_overlap_share"), g("drop_size_eup")
    area, k, dovr = g("service_area_km2"), g("route_constant_k"), g("stop_distance_override_km")
    days = g("operating_days_per_year")
    total_eup = V * N
    stops_cst = N * (V / d) * (1 - ovl * (N - 1) / N)
    drop_cst = total_eup / stops_cst
    bundled_road = g("road_bundle_shippers") == 1
    drop_road = drop_cst if bundled_road else d
    road_net_stops = stops_cst if bundled_road else V / d
    dstop_cst = dovr if dovr > 0 else k * math.sqrt(area / stops_cst)
    dstop_road = dovr if dovr > 0 else k * math.sqrt(area / road_net_stops)

    shares = (g("share_groceries_ambient"), g("share_groceries_chilled"), g("share_gastronomy"), g("share_electronics"))
    weights = (g("weight_kg_groceries_ambient"), g("weight_kg_groceries_chilled"),
               g("weight_kg_gastronomy"), g("weight_kg_electronics"))
    avg_weight = sum(s * w for s, w in zip(shares, weights))
    chilled = g("share_groceries_chilled")
    if lastmile is not None and lastmile.avg_weight_kg > 0:
        # routed: pallet weight and chilled share follow the district's customer mix, not the sheet's product shares
        avg_weight, chilled = lastmile.avg_weight_kg, lastmile.chilled_share
    if abs(sum(shares) - 1) > 1e-6:
        warnings.append(f"product shares sum to {sum(shares):.3f}, not 1")

    step = g("capacity_rounding_step_eup")
    u = g("vehicle_utilisation")
    handling = g("handling_cost_chf_per_step")
    staff = g("staff_cost_chf_h")
    # routed mode only: wage sensitivity scales the driver/staff share of every hourly rate
    wage_f = P.get("wage_factor", 1.0) if lastmile is not None else 1.0
    if not (wage_f > 0 and math.isfinite(wage_f)):
        raise InputError("wage_factor must be > 0")
    road_rate = vehicles[scenario.road_vehicle].fixed_chf_h + (wage_f - 1) * staff
    fixed_stop_h = (g("fixed_time_per_stop_min") + g("waiting_min_per_stop")) / 60
    unload_h_per_eup = avg_weight / 1000 * g("unload_min_per_1000kg") / 60
    load_h = lambda eup: (g("loading_fixed_min") + eup * g("loading_per_eup_min")) / 60
    chilled_handling = 1 + g("chilled_handling_surcharge") * chilled

    def capacity(v: Vehicle) -> float:
        q = min(v.floor_eup, _floor_to(v.payload_t * 1000 / avg_weight, step))
        if q <= 0:
            raise InputError(f"{v.name} cannot carry one EUP at this weight per pallet")
        return q

    def stops_per_tour(q: float, drop: float) -> float:
        return max(1.0, min(math.floor(q / drop + 1e-9), _round_half_up(q * u / drop)))

    # ---- road benchmark (system A)
    rv = vehicles[scenario.road_vehicle]
    q_road = capacity(rv)
    n_road = stops_per_tour(q_road, drop_road)
    eup_road = min(n_road * drop_road, q_road)
    tours_road = _ceil(total_eup / eup_road)
    main_km, acc_km = g("road_main_distance_km"), g("road_edge_to_centre_km")
    km_road = 2 * main_km + 2 * acc_km + (n_road - 1) * dstop_road
    in_area_h = (n_road - 1) * dstop_road / rv.city_kmh + n_road * fixed_stop_h + eup_road * unload_h_per_eup
    h_road = 2 * main_km / g("road_access_speed_kmh") + 2 * acc_km / rv.city_kmh + in_area_h + load_h(eup_road)
    base_road = km_road * rv.variable_chf_km + h_road * road_rate
    pct_road = (g("congestion_surcharge") * g("switch_congestion") * rv.congestion
                + g("fuel_surcharge_diesel") * g("switch_fuel") * rv.diesel)
    deadline = g("offhours_deadline_h")
    pre7_road = max(0.0, min(h_road, deadline - g("road_tour_start_h")))
    veh_road = _ceil(tours_road * h_road / g("max_shift_h"))
    off_road = (g("switch_offhours") * g("offhours_surcharge_share") * road_rate * pre7_road
                * min(1.0, veh_road / tours_road))
    chilled_road = g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * base_road
    tour_cost_road = base_road * (1 + pct_road) + off_road + chilled_road
    transport_road = tour_cost_road / eup_road
    service_road = g("service_surcharge_chf_per_shipment") / drop_road
    handling_road = g("handling_steps_road") * handling * chilled_handling

    rent_cons, cold = g("rent_consolidation_hub"), g("rent_cold_storage_min")
    kwh_chf = g("cooling_kwh_per_m2_y") * g("electricity_price_chf_kwh")
    cons_space = (g("hub_m2_per_eup_day") * (rent_cons * (1 - chilled) + max(rent_cons, cold) * chilled) / days
                  + g("cooling_at_consolidation_hub") * g("hub_m2_per_eup_day") * chilled * kwh_chf / days)
    # Off-hours (routed mode only; the formula keeps the sheet's method inside the tour cost)
    night_premium = lastmile is not None and g("switch_night_premium") == 1
    offhours_road = 0.0
    if lastmile is not None:
        if night_premium:
            # full-cost view: drivers get the legal night supplement (ArG) for hours 23:00-06:00 only
            night_road = night_overlap_h(g("road_tour_start_h"), h_road, g("night_start_h"), g("night_end_h"))
            off_new = g("night_premium_share") * staff * wage_f * night_road * min(1.0, veh_road / tours_road)
        else:
            off_new = off_road  # Citytrans market surcharge on the full hourly rate (sheet method)
        transport_road = (tour_cost_road - off_road) / eup_road
        offhours_road = off_new / eup_road
    road_cost = transport_road + service_road + handling_road + cons_space + offhours_road

    # ---- road vs customer windows (routed mode: windows come from the customer mix)
    road_windows = None
    if lastmile is not None and lastmile.window_mix:
        start_h = g("road_tour_start_h")
        transport_h = main_km / g("road_access_speed_kmh") + acc_km / rv.city_kmh
        step_h = dstop_road / rv.city_kmh + fixed_stop_h + drop_road * unload_h_per_eup

        def first_arrival(n: float) -> float:
            return start_h + load_h(min(n * drop_road, q_road)) + transport_h

        def on_time(n: int, window_end: float) -> int:
            """Stops of an n-stop tour reached before window_end (stop i arrives at first + i*step)."""
            first = first_arrival(n)
            return 0 if window_end < first else min(n, int(math.floor((window_end - first) / step_h + 1e-9)) + 1)

        def tour_cost(n: int) -> float:
            e = min(n * drop_road, q_road)
            km = 2 * main_km + 2 * acc_km + (n - 1) * dstop_road
            h = (2 * main_km / g("road_access_speed_kmh") + 2 * acc_km / rv.city_kmh + (n - 1) * dstop_road / rv.city_kmh
                 + n * fixed_stop_h + e * unload_h_per_eup + load_h(e))
            base = km * rv.variable_chf_km + h * road_rate
            if night_premium:
                off = g("night_premium_share") * staff * wage_f * night_overlap_h(start_h, h, g("night_start_h"), g("night_end_h"))
            else:
                off = g("switch_offhours") * g("offhours_surcharge_share") * road_rate * max(0.0, min(h, deadline - start_h))
            return base * (1 + pct_road) + off + g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * base, h

        n_full = int(n_road)
        deliveries = total_eup / drop_road
        missed = 0.0
        tours_w, cost_w, early_tours, rest_tour_h, impossible = 0.0, 0.0, 0.0, 0.0, []
        for end_h, share in lastmile.window_mix:
            stops_g = deliveries * share
            k = on_time(n_full, end_h)
            missed += stops_g * (n_full - k) / n_full
            if k >= n_full:  # full tours already make it
                t = stops_g / n_full
                c, h = tour_cost(n_full)
                tours_w, cost_w, rest_tour_h = tours_w + t, cost_w + t * c, rest_tour_h + t * h
                continue
            # shorter tours: the longest k where all k stops are in time (loading shrinks with k);
            # each such tour needs its own truck inside the window
            fits = [kk for kk in range(1, n_full + 1) if on_time(kk, end_h) >= kk]
            if not fits:  # even one stop is late: the night ban + 50 km main haul make it impossible
                impossible.append((end_h, stops_g, first_arrival(1)))
            k = max(fits) if fits else 1
            t = math.ceil(stops_g / k - 1e-9)
            c, h = tour_cost(k)
            tours_w, cost_w, early_tours = tours_w + t, cost_w + t * c, early_tours + t
        trucks = max(early_tours, _ceil(rest_tour_h / g("max_shift_h"))) if early_tours else _ceil(
            tours_w * h_road / g("max_shift_h"))
        road_windows = {
            "deliveries": deliveries, "missed": missed, "trucks_now": veh_road,
            "trucks_needed": trucks, "extra_trucks": max(0.0, trucks - veh_road), "tours_needed": tours_w,
            "cost_per_pallet": cost_w / total_eup + service_road + handling_road + cons_space,
            "first_arrival_h": first_arrival(n_full), "impossible": impossible,
        }

    # ---- CST chain (system B)
    edge = scenario.hub_location == "City edge"
    hub_rent = g("rent_dist_hub_city_edge") if edge else g("rent_dist_hub_inner_city")
    hub_km = g("hub_distance_city_edge_km") if edge else g("hub_distance_inner_city_km")
    hub_area = max(g("hub_min_area_m2"), g("hub_m2_per_eup_day") * total_eup)
    cst_a_handling = g("handling_steps_cst_consolidation") * handling * chilled_handling
    main_haul = g("main_haul_price_chf_eup")
    cst_unload = g("unload_container_factor") * handling * chilled_handling / g("eup_per_container")
    cst_load_lm = g("handling_steps_cst_distribution") * handling * chilled_handling
    hub_space = hub_area * (hub_rent * (1 - chilled) + max(hub_rent, cold) * chilled) / (total_eup * days)
    hub_cooling = g("cooling_at_distribution_hub") * hub_area * chilled * kwh_chf / (total_eup * days)

    lv = vehicles[scenario.lm_vehicle]
    is_bike = lv.name == E_CARGO_BIKE
    lm_chf_h = staff + g("ebike_own_cost_chf_h") if is_bike else lv.fixed_chf_h
    q_lm = capacity(lv)
    n_lm = stops_per_tour(q_lm, drop_cst)
    eup_lm = min(n_lm * drop_cst, q_lm)
    tours_lm = _ceil(total_eup / eup_lm)
    km_lm = 2 * hub_km + (n_lm - 1) * dstop_cst
    lm_in_area_h = (n_lm - 1) * dstop_cst / lv.city_kmh + n_lm * fixed_stop_h + eup_lm * unload_h_per_eup
    h_lm = 2 * hub_km / lv.city_kmh + lm_in_area_h + load_h(eup_lm)
    base_lm = km_lm * lv.variable_chf_km + h_lm * lm_chf_h
    pct_lm = (g("congestion_surcharge") * g("switch_congestion") * lv.congestion
              + g("fuel_surcharge_diesel") * g("switch_fuel") * lv.diesel)
    lm_start = max(g("lm_start_h"), g("hgv_night_ban_end_h")) if lv.hgv else g("lm_start_h")
    pre7_lm = max(0.0, min(h_lm, deadline - lm_start))
    veh_lm = _ceil(tours_lm * h_lm / g("max_shift_h"))
    off_lm = (g("switch_offhours") * g("offhours_surcharge_share") * lm_chf_h * pre7_lm
              * min(1.0, veh_lm / tours_lm))
    chilled_lm = g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * base_lm
    tour_cost_lm = base_lm * (1 + pct_lm) + off_lm + chilled_lm
    last_mile = tour_cost_lm / eup_lm
    hub_fixed_ops = (g("hub_supervision_h_per_day") * staff * wage_f + g("hub_fixed_equipment_chf_y") / days) / total_eup
    lm_lines = {"Last-mile tour": last_mile}
    lm_km_pp, lm_min_pp = km_lm / eup_lm, h_lm * 60 / eup_lm
    stops_lm_day = stops_cst
    if lastmile is not None:
        R = lastmile
        if R.pallets <= 0:
            raise InputError("routed last mile delivered no pallets")
        # CST hourly rates include the driver: split them, never add wages on top.
        driver_rate = staff * wage_f
        vehicle_rate = g("ebike_own_cost_chf_h") if is_bike else lv.fixed_chf_h - staff
        if vehicle_rate < 0:
            warnings.append(f"{lv.name}: hourly rate below the driver rate; vehicle time set to 0")
            vehicle_rate = 0.0
        km_cost = R.km * lv.variable_chf_km
        veh_cost = R.vehicle_h * vehicle_rate
        drv_cost = R.driver_h * driver_rate
        base = km_cost + veh_cost + drv_cost
        if night_premium:
            off = g("night_premium_share") * driver_rate * R.driver_night_h
        else:
            off = g("switch_offhours") * g("offhours_surcharge_share") * lm_chf_h * R.pre_deadline_vehicle_h
        surcharges = base * pct_lm + g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * base
        lm_lines = {
            "Last-mile vehicle km": km_cost / R.pallets,
            "Last-mile vehicle time": veh_cost / R.pallets,
            "Last-mile driver": drv_cost / R.pallets,
            "Last-mile surcharges": surcharges / R.pallets,
        }
        last_mile = sum(lm_lines.values())
        offhours_cst = off / R.pallets
        lm_lines["Off-hours"] = offhours_cst
        last_mile += offhours_cst
        tours_lm, veh_lm, stops_lm_day = R.tours, R.vehicles, R.stops
        eup_lm = R.pallets_per_tour
        lm_km_pp, lm_min_pp = R.km_per_pallet, R.vehicle_min_per_pallet
        q_lm = R.capacity_eup
        if R.unserved_stops:
            warnings.append(f"routed: {R.unserved_stops} deliveries ({R.unserved_eup:g} EUP) not served")
    charging = (1 if lv.electric else 0) * veh_lm * g("charging_chf_per_vehicle_y") / (total_eup * days)

    cst_excl_m = (cst_a_handling + cons_space + cst_unload + cst_load_lm + hub_space + hub_cooling
                  + hub_fixed_ops + last_mile + charging)
    cst_cost = cst_excl_m + main_haul
    m_max = road_cost - cst_excl_m
    saving = road_cost - cst_cost
    verdict = "CST cheaper" if saving > 0.005 else "Road cheaper" if saving < -0.005 else "Equal"

    # ---- lead time and feasibility
    funicular_h = g("funicular_distance_km") / g("funicular_speed_kmh")
    road_transport_h = main_km / g("road_access_speed_kmh") + acc_km / rv.city_kmh
    road_lead = load_h(eup_road) + road_transport_h + 0.5 * in_area_h
    road_last = g("road_tour_start_h") + load_h(eup_road) + road_transport_h + in_area_h
    cst_lead = (g("handling_min_per_step") / 60 + g("induction_min") / 60 + funicular_h
                + g("container_transfer_min") / 60 + g("dwell_min") / 60 + load_h(eup_lm)
                + hub_km / lv.city_kmh + 0.5 * ((n_lm - 1) * dstop_cst / lv.city_kmh
                                                + n_lm * fixed_stop_h + eup_lm * unload_h_per_eup))
    cst_last = lm_start + load_h(eup_lm) + hub_km / lv.city_kmh + (n_lm - 1) * dstop_cst / lv.city_kmh \
        + n_lm * fixed_stop_h + eup_lm * unload_h_per_eup
    if lastmile is not None:  # time from the routed schedule (load at hub -> delivery)
        cst_lead = (g("handling_min_per_step") / 60 + g("induction_min") / 60 + funicular_h
                    + g("container_transfer_min") / 60 + g("dwell_min") / 60 + lastmile.mean_lead_h)
        cst_last = lastmile.last_delivery_h
    checks = {
        "road tour fits one shift": "OK" if h_road <= g("max_shift_h") else "Tour longer than shift",
        "road start vs HGV night ban": ("Violates 22:00-05:00 ban"
                                        if rv.hgv and g("road_tour_start_h") < g("hgv_night_ban_end_h") else "OK"),
        "last-mile vehicle vs night ban": ("HGV start moved to 05:00"
                                           if lv.hgv and g("lm_start_h") < g("hgv_night_ban_end_h") else "OK"),
        "CST meets pre-07:00 window": (("OK" if cst_last <= deadline else "Misses 07:00") if lastmile is None else
                                       ("OK, every stop in its own window" if not lastmile.unserved_stops
                                        else f"{lastmile.unserved_stops} stops miss their window")),
        "road meets pre-07:00 window": "OK" if road_last <= deadline else "Misses 07:00",
        "funicular capacity": ("OK" if total_eup / g("eup_per_container") <= g("funicular_capacity_containers_day")
                               else "Exceeds system capacity"),
    }
    # ---- emissions, kg CO2-eq per EUP (life cycle; CST factors where the data pack has them)
    elec = g("co2_electricity_kg_kwh")
    road_km_pp = km_road / eup_road
    cool_cons_kwh = g("cooling_at_consolidation_hub") * g("hub_m2_per_eup_day") * chilled * g("cooling_kwh_per_m2_y") / days
    cool_dist_kwh = g("cooling_at_distribution_hub") * hub_area * chilled * g("cooling_kwh_per_m2_y") / (total_eup * days)
    co2_road = {
        "Consolidation hub cooling": cool_cons_kwh * elec,
        "Road truck": road_km_pp * vehicle_co2_kg_km(P, rv.name),
    }
    co2_cst = {
        "Consolidation hub cooling": cool_cons_kwh * elec,
        "Funicular main haul": g("funicular_distance_km") * g("funicular_kwh_per_eup_km") * elec,
        "Distribution hub cooling": cool_dist_kwh * elec,
        "Last-mile vehicle": lm_km_pp * vehicle_co2_kg_km(P, lv.name),
    }
    road_co2, cst_co2 = sum(co2_road.values()), sum(co2_cst.values())

    steps_total = g("handling_steps_cst_consolidation") + g("unload_container_factor") + g("handling_steps_cst_distribution")

    return Result(
        road_cost=road_cost, cst_cost=cst_cost, cst_cost_excl_main_haul=cst_excl_m, m_max=m_max,
        saving=saving, saving_pct=saving / road_cost if road_cost else 0.0, verdict=verdict,
        road_breakdown={
            "Consolidation hub handling": handling_road,
            "Consolidation hub space + cooling": cons_space,
            "Road transport (truck tour)": transport_road,
            "Road service surcharges": service_road,
            **({"Off-hours": offhours_road} if lastmile is not None else {}),
        },
        cst_breakdown={
            "Consolidation hub handling": cst_a_handling,
            "Consolidation hub space + cooling": cons_space,
            "Main haul M": main_haul,
            "Unloading CST container": cst_unload,
            "Load last-mile vehicle": cst_load_lm,
            "Distribution hub space": hub_space,
            "Distribution hub cooling": hub_cooling,
            "Distribution hub fixed operations": hub_fixed_ops,
            **lm_lines,
            "Charging infrastructure": charging,
        },
        total_eup_per_day=total_eup, stops_per_day_cst=stops_lm_day,
        road_tours_per_day=tours_road, lm_tours_per_day=tours_lm,
        road_vehicles=veh_road, lm_vehicles=veh_lm,
        road_utilisation=eup_road / q_road, lm_utilisation=eup_lm / q_lm,
        road_lead_time_h=road_lead, cst_lead_time_h=cst_lead,
        road_last_drop_clock_h=road_last, cst_last_drop_clock_h=cst_last,
        hub_staff_hours_per_day=total_eup * steps_total * g("handling_min_per_step") / 60,
        road_cost_per_day=road_cost * total_eup, cst_cost_per_day=cst_cost * total_eup,
        annual_saving=(road_cost - cst_cost) * total_eup * days,
        checks=checks, warnings=warnings,
        lm_capacity_eup=q_lm, avg_weight_kg=avg_weight,
        lm_km_per_pallet=lm_km_pp, lm_vehicle_min_per_pallet=lm_min_pp,
        lastmile_mode="formula" if lastmile is None else "routed", road_windows=road_windows,
        road_co2_kg=road_co2, cst_co2_kg=cst_co2, road_co2_breakdown=co2_road, cst_co2_breakdown=co2_cst,
        co2_saving_pct=(road_co2 - cst_co2) / road_co2 if road_co2 else 0.0,
        annual_co2_saving_t=(road_co2 - cst_co2) * total_eup * days / 1000,
        road_km_per_pallet=road_km_pp,
    )
