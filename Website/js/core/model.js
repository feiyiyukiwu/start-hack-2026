/* Cost per pallet (EUP): direct road truck vs. the CST chain.
 * Originally a line-by-line JavaScript port of the Python prototype's costmodel.py (evaluate).
 * This file is now the website's own cost model; it needs nothing from Prototype/.
 * Every number comes from the params object (CST or ASSUMPTION rows); nothing is hard-coded.
 * evaluate() never throws for bad input: it returns { ok: false, errors: [...] }.
 */
(function () {
  "use strict";

  const E_CARGO_BIKE = "E-cargo bike";

  const REQUIRED_PARAMS = [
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
  ];

  // Emission inputs per vehicle: [method, energy parameter, production parameter] (port of CO2_INPUTS in costmodel.py).
  // "cst" = life-cycle factor straight from the CST data pack (mobitool); otherwise energy/km x factor + production/km.
  const CO2_INPUTS = {
    "Delivery van 3.5 t, diesel": ["cst", "co2_van_diesel_kg_km", null],
    "Delivery van 3.5 t, electric": ["electric", "kwh_km_van_electric", "production_co2_kg_km_van_electric"],
    "E-truck 7.5 t, electric": ["electric", "kwh_km_etruck_7_5t", "production_co2_kg_km_etruck_7_5t"],
    "Truck 18 t, diesel": ["diesel", "diesel_l_km_truck_18t", "production_co2_kg_km_truck_18t_diesel"],
    "Truck 18 t, electric": ["electric", "kwh_km_truck_18t_electric", "production_co2_kg_km_truck_18t_electric"],
    "Semi-trailer 40 t, diesel": ["diesel", "diesel_l_km_semi_40t", "production_co2_kg_km_semi_40t_diesel"],
    "Semi-trailer 40 t, electric": ["electric", "kwh_km_semi_40t_electric", "production_co2_kg_km_semi_40t_electric"],
    [E_CARGO_BIKE]: ["electric", "kwh_km_ecargo_bike", "production_co2_kg_km_ecargo_bike"],
  };

  /** Life-cycle kg CO2-eq per vehicle-km; throws InputError for an unknown vehicle or a missing input. */
  function vehicleCo2KgKm(P, name) {
    const spec = CO2_INPUTS[name];
    if (!spec) throw new InputError(`no emission inputs for vehicle '${name}'`);
    const [method, energy, production] = spec;
    for (const n of [energy, production]) {
      if (n && !(typeof P[n] === "number" && isFinite(P[n]))) throw new InputError("missing parameter " + n);
    }
    if (method === "cst") return P[energy];
    const perUnit = method === "electric" ? P.co2_electricity_kg_kwh : P.co2_diesel_kg_per_l;
    return P[energy] * perUnit + P[production];
  }
  const CO2_NAMES = new Set(["co2_electricity_kg_kwh", "co2_diesel_kg_per_l", "funicular_kwh_per_eup_km",
    ...Object.values(CO2_INPUTS).flatMap((s) => s.slice(1).filter(Boolean))]);

  const MIX = ["groceries_ambient", "groceries_chilled", "gastronomy", "electronics"];

  function averageWeightKg(P) {
    return MIX.reduce((s, k) => s + P["share_" + k] * P["weight_kg_" + k], 0);
  }

  /**
   * Goods + bundling levers -> the parameters the model and the router read.
   * multi_goods 0: all pallets are ambient groceries, one wholesaler. 1: every product group with a share > 0 is a good,
   * each good has its own wholesaler (so N = number of goods). Total district demand stays daily_volume_per_shipper x
   * shippers_bundled (the reference N), whatever the number of goods. lm_bundling 0: every good is delivered by its own
   * fleet (CST chain); road_bundle_shippers only counts while bundling is on. mode "formula": the sheet formula prices the
   * unbundled last mile itself (_unbundledLm); in routed mode the router builds one fleet per good (_goodShares).
   */
  function applyLevers(P, mode) {
    if (!P || !("multi_goods" in P)) return P;
    const Q = Object.assign({}, P);
    const multi = P.multi_goods === 1;
    const goods = multi ? MIX.filter((k) => P["share_" + k] > 0) : ["groceries_ambient"];
    if (!goods.length) return Q; // all shares 0: the input check reports it
    const n = goods.length, total = P.daily_volume_per_shipper * P.shippers_bundled;
    if (!multi) for (const k of MIX) Q["share_" + k] = k === "groceries_ambient" ? 1 : 0;
    const sum = goods.reduce((s, k) => s + Q["share_" + k], 0);
    const bundled = P.lm_bundling === 1 || n === 1;
    Object.assign(Q, {
      shippers_bundled: n,
      daily_volume_per_shipper: total / n,
      lm_bundling: bundled ? 1 : 0,
      road_bundle_shippers: bundled && P.road_bundle_shippers === 1 ? 1 : 0,
      bundling_even_split: 1, // unbundled: each good serves every customer
      _goodShares: goods.map((k) => Q["share_" + k] / sum),
      _ambientOnly: multi ? 0 : 1,
      _unbundledLm: !bundled && mode === "formula" ? 1 : 0,
    });
    return Q;
  }

  /** Hours of [start, start + duration] inside the night window (which wraps past midnight). */
  function nightOverlapH(start, dur, nightStart = 23, nightEnd = 6) {
    if (!(dur > 0)) return 0;
    const end = start + dur;
    let total = 0;
    for (const day of [-24, 0, 24]) {
      const a = nightStart + day - 24, b = nightEnd + day;
      total += Math.max(0, Math.min(end, b) - Math.max(start, a));
    }
    return total;
  }

  const floorTo = (x, step) => Math.floor(x / step + 1e-9) * step;
  const roundHalfUp = (x) => Math.floor(x + 0.5);
  const ceil = (x) => Math.ceil(x - 1e-9);

  function checkInputs(P, vehicles, sc) {
    const problems = [];
    const missing = REQUIRED_PARAMS.filter((n) => !(n in P));
    if (missing.length) return ["missing parameters: " + missing.join(", ")];
    for (const n of REQUIRED_PARAMS) {
      if (typeof P[n] !== "number" || !isFinite(P[n])) problems.push(n + " must be a finite number");
    }
    if (problems.length) return problems;
    const need = (cond, msg) => { if (!cond) problems.push(msg); };
    need(P.daily_volume_per_shipper > 0, "daily_volume_per_shipper must be > 0");
    need(P.shippers_bundled >= 1, "shippers_bundled must be >= 1");
    need(P.address_overlap_share >= 0 && P.address_overlap_share <= 1, "address_overlap_share must be between 0 and 1");
    need(P.drop_size_eup > 0, "drop_size_eup must be > 0");
    need(P.service_area_km2 > 0, "service_area_km2 must be > 0");
    need(P.route_constant_k >= 0, "route_constant_k must be >= 0");
    need(P.vehicle_utilisation > 0 && P.vehicle_utilisation <= 1, "vehicle_utilisation must be in (0, 1]");
    need(P.capacity_rounding_step_eup > 0, "capacity_rounding_step_eup must be > 0");
    need(P.operating_days_per_year > 0, "operating_days_per_year must be > 0");
    need(P.eup_per_container > 0, "eup_per_container must be > 0");
    need(P.max_shift_h > 0, "max_shift_h must be > 0");
    need(P.road_access_speed_kmh > 0, "road_access_speed_kmh must be > 0");
    need(P.funicular_speed_kmh > 0, "funicular_speed_kmh must be > 0");
    need(averageWeightKg(P) > 0, "average weight per EUP must be > 0");
    need(P.share_groceries_chilled >= 0 && P.share_groceries_chilled <= 1, "share_groceries_chilled must be between 0 and 1");
    for (const n of CO2_NAMES) if (n in P) need(P[n] >= 0 && isFinite(P[n]), n + " must be >= 0");
    need(sc.hub_location === "Inner city" || sc.hub_location === "City edge", "hub_location must be 'Inner city' or 'City edge'");
    for (const [label, name] of [["road", sc.road_vehicle], ["last-mile", sc.lm_vehicle]]) {
      const v = vehicles[name];
      need(!!v, `unknown ${label} vehicle '${name}'`);
      if (v) need(v.city_kmh > 0, `${name}: city speed must be > 0`);
    }
    return problems;
  }

  class InputError extends Error {}

  /**
   * params: name -> number; vehicles: name -> vehicle; scenario: {road_vehicle, lm_vehicle, hub_location};
   * overrides: name -> number for one run; lastmile: routed totals (null = sheet formula).
   */
  function evaluate(params, vehicles, scenario, overrides, lastmile) {
    try {
      return evaluateUnsafe(params, vehicles, scenario, overrides, lastmile || null);
    } catch (e) {
      return { ok: false, errors: [e instanceof InputError ? e.message : "model error: " + e.message] };
    }
  }

  function evaluateUnsafe(params, vehicles, scenario, overrides, lastmile) {
    const sc = Object.assign({ road_vehicle: "Truck 18 t, diesel", lm_vehicle: "Delivery van 3.5 t, electric", hub_location: "Inner city" }, scenario || {});
    const P = Object.assign({}, params, overrides || {});
    const problems = checkInputs(P, vehicles, sc);
    if (problems.length) return { ok: false, errors: problems };
    const g = (n) => {
      if (!(n in P)) throw new InputError("missing parameter " + n);
      return P[n];
    };
    const warnings = [];

    // ---- demand and density
    const V = g("daily_volume_per_shipper"), N = g("shippers_bundled"), ovl = g("address_overlap_share"), d = g("drop_size_eup");
    const area = g("service_area_km2"), k = g("route_constant_k"), dovr = g("stop_distance_override_km");
    const days = g("operating_days_per_year");
    const total_eup = V * N;
    const unbundled_cst = P._unbundledLm === 1; // every good with its own fleet: no merged addresses, per-wholesaler stop density
    const stops_cst = unbundled_cst ? N * (V / d) : N * (V / d) * (1 - ovl * (N - 1) / N);
    const drop_cst = total_eup / stops_cst;
    const bundled_road = g("road_bundle_shippers") === 1;
    const drop_road = bundled_road ? drop_cst : d;
    const road_net_stops = bundled_road ? stops_cst : V / d;
    const dstop_cst = dovr > 0 ? dovr : k * Math.sqrt(area / (unbundled_cst ? V / d : stops_cst));
    const dstop_road = dovr > 0 ? dovr : k * Math.sqrt(area / road_net_stops);

    const shares = MIX.map((m) => g("share_" + m));
    let avg_weight = averageWeightKg(P);
    let chilled = g("share_groceries_chilled");
    if (lastmile && lastmile.avg_weight_kg > 0) {
      avg_weight = lastmile.avg_weight_kg;
      chilled = lastmile.chilled_share;
    }
    const shareSum = shares.reduce((a, b) => a + b, 0);
    if (Math.abs(shareSum - 1) > 1e-6 && !lastmile) warnings.push(`product shares sum to ${shareSum.toFixed(3)}, not 1`);

    const step = g("capacity_rounding_step_eup");
    const u = g("vehicle_utilisation");
    const handling = g("handling_cost_chf_per_step");
    const staff = g("staff_cost_chf_h");
    const wage_f = lastmile ? (P.wage_factor ?? 1) : 1;
    if (!(wage_f > 0 && isFinite(wage_f))) throw new InputError("wage_factor must be > 0");
    const road_rate = vehicles[sc.road_vehicle].fixed_chf_h + (wage_f - 1) * staff;
    const fixed_stop_h = (g("fixed_time_per_stop_min") + g("waiting_min_per_stop")) / 60;
    const unload_h_per_eup = avg_weight / 1000 * g("unload_min_per_1000kg") / 60;
    const load_h = (eup) => (g("loading_fixed_min") + eup * g("loading_per_eup_min")) / 60;
    const chilled_handling = 1 + g("chilled_handling_surcharge") * chilled;

    const capacity = (v) => {
      const q = Math.min(v.floor_eup, floorTo(v.payload_t * 1000 / avg_weight, step));
      if (!(q > 0)) throw new InputError(`${v.name} cannot carry one EUP at this weight per pallet`);
      return q;
    };
    const stops_per_tour = (q, drop) => Math.max(1, Math.min(Math.floor(q / drop + 1e-9), roundHalfUp(q * u / drop)));

    // ---- road benchmark (system A)
    const rv = vehicles[sc.road_vehicle];
    const q_road = capacity(rv);
    const n_road = stops_per_tour(q_road, drop_road);
    const eup_road = Math.min(n_road * drop_road, q_road);
    const tours_road = ceil(total_eup / eup_road);
    const main_km = g("road_main_distance_km"), acc_km = g("road_edge_to_centre_km");
    const km_road = 2 * main_km + 2 * acc_km + (n_road - 1) * dstop_road;
    const in_area_h = (n_road - 1) * dstop_road / rv.city_kmh + n_road * fixed_stop_h + eup_road * unload_h_per_eup;
    const h_road = 2 * main_km / g("road_access_speed_kmh") + 2 * acc_km / rv.city_kmh + in_area_h + load_h(eup_road);
    const base_road = km_road * rv.variable_chf_km + h_road * road_rate;
    const pct_road = g("congestion_surcharge") * g("switch_congestion") * (rv.congestion ? 1 : 0)
      + g("fuel_surcharge_diesel") * g("switch_fuel") * (rv.diesel ? 1 : 0);
    const deadline = g("offhours_deadline_h");
    const pre7_road = Math.max(0, Math.min(h_road, deadline - g("road_tour_start_h")));
    const veh_road = ceil(tours_road * h_road / g("max_shift_h"));
    const off_road = g("switch_offhours") * g("offhours_surcharge_share") * road_rate * pre7_road * Math.min(1, veh_road / tours_road);
    const chilled_road = g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * base_road;
    const tour_cost_road = base_road * (1 + pct_road) + off_road + chilled_road;
    let transport_road = tour_cost_road / eup_road;
    const service_road = g("service_surcharge_chf_per_shipment") / drop_road;
    const handling_road = g("handling_steps_road") * handling * chilled_handling;

    const rent_cons = g("rent_consolidation_hub"), cold = g("rent_cold_storage_min");
    const kwh_chf = g("cooling_kwh_per_m2_y") * g("electricity_price_chf_kwh");
    const cons_space = g("hub_m2_per_eup_day") * (rent_cons * (1 - chilled) + Math.max(rent_cons, cold) * chilled) / days
      + g("cooling_at_consolidation_hub") * g("hub_m2_per_eup_day") * chilled * kwh_chf / days;
    const night_premium = !!lastmile && g("switch_night_premium") === 1;
    let offhours_road = 0;
    if (lastmile) {
      let off_new;
      if (night_premium) {
        const night_road = nightOverlapH(g("road_tour_start_h"), h_road, g("night_start_h"), g("night_end_h"));
        off_new = g("night_premium_share") * staff * wage_f * night_road * Math.min(1, veh_road / tours_road);
      } else {
        off_new = off_road;
      }
      transport_road = (tour_cost_road - off_road) / eup_road;
      offhours_road = off_new / eup_road;
    }
    const road_cost = transport_road + service_road + handling_road + cons_space + offhours_road;

    // ---- road vs customer windows (routed mode)
    let road_windows = null;
    if (lastmile && lastmile.window_mix && lastmile.window_mix.length) {
      const start_h = g("road_tour_start_h");
      const transport_h = main_km / g("road_access_speed_kmh") + acc_km / rv.city_kmh;
      const step_h = dstop_road / rv.city_kmh + fixed_stop_h + drop_road * unload_h_per_eup;
      const first_arrival = (n) => start_h + load_h(Math.min(n * drop_road, q_road)) + transport_h;
      const on_time = (n, end) => {
        const first = first_arrival(n);
        return end < first ? 0 : Math.min(n, Math.floor((end - first) / step_h + 1e-9) + 1);
      };
      const tour_cost = (n) => {
        const e = Math.min(n * drop_road, q_road);
        const km = 2 * main_km + 2 * acc_km + (n - 1) * dstop_road;
        const h = 2 * main_km / g("road_access_speed_kmh") + 2 * acc_km / rv.city_kmh + (n - 1) * dstop_road / rv.city_kmh
          + n * fixed_stop_h + e * unload_h_per_eup + load_h(e);
        const base = km * rv.variable_chf_km + h * road_rate;
        const off = night_premium
          ? g("night_premium_share") * staff * wage_f * nightOverlapH(start_h, h, g("night_start_h"), g("night_end_h"))
          : g("switch_offhours") * g("offhours_surcharge_share") * road_rate * Math.max(0, Math.min(h, deadline - start_h));
        return [base * (1 + pct_road) + off + g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * base, h];
      };
      const n_full = Math.trunc(n_road);
      const deliveries = total_eup / drop_road;
      let missed = 0, tours_w = 0, cost_w = 0, early_tours = 0, rest_tour_h = 0;
      const impossible = [];
      for (const [end_h, share] of lastmile.window_mix) {
        const stops_g = deliveries * share;
        let kk = on_time(n_full, end_h);
        missed += stops_g * (n_full - kk) / n_full;
        if (kk >= n_full) {
          const t = stops_g / n_full;
          const [c, h] = tour_cost(n_full);
          tours_w += t; cost_w += t * c; rest_tour_h += t * h;
          continue;
        }
        const fits = [];
        for (let j = 1; j <= n_full; j++) if (on_time(j, end_h) >= j) fits.push(j);
        if (!fits.length) impossible.push([end_h, stops_g, first_arrival(1)]);
        kk = fits.length ? Math.max(...fits) : 1;
        const t = Math.ceil(stops_g / kk - 1e-9);
        const [c] = tour_cost(kk);
        tours_w += t; cost_w += t * c; early_tours += t;
      }
      const trucks = early_tours ? Math.max(early_tours, ceil(rest_tour_h / g("max_shift_h"))) : ceil(tours_w * h_road / g("max_shift_h"));
      road_windows = {
        deliveries, missed, trucks_now: veh_road, trucks_needed: trucks, extra_trucks: Math.max(0, trucks - veh_road),
        tours_needed: tours_w, cost_per_pallet: cost_w / total_eup + service_road + handling_road + cons_space,
        first_arrival_h: first_arrival(n_full), impossible,
      };
    }

    // ---- CST chain (system B)
    const edge = sc.hub_location === "City edge";
    const hub_rent = edge ? g("rent_dist_hub_city_edge") : g("rent_dist_hub_inner_city");
    const hub_km = edge ? g("hub_distance_city_edge_km") : g("hub_distance_inner_city_km");
    const hub_area = Math.max(g("hub_min_area_m2"), g("hub_m2_per_eup_day") * total_eup);
    const cst_a_handling = g("handling_steps_cst_consolidation") * handling * chilled_handling;
    const main_haul = g("main_haul_price_chf_eup");
    const cst_unload = g("unload_container_factor") * handling * chilled_handling / g("eup_per_container");
    const cst_load_lm = g("handling_steps_cst_distribution") * handling * chilled_handling;
    const hub_space = hub_area * (hub_rent * (1 - chilled) + Math.max(hub_rent, cold) * chilled) / (total_eup * days);
    const hub_cooling = g("cooling_at_distribution_hub") * hub_area * chilled * kwh_chf / (total_eup * days);

    const lv = vehicles[sc.lm_vehicle];
    const is_bike = lv.name === E_CARGO_BIKE;
    const lm_chf_h = is_bike ? staff + g("ebike_own_cost_chf_h") : lv.fixed_chf_h;
    let q_lm = capacity(lv);
    const n_lm = stops_per_tour(q_lm, drop_cst);
    let eup_lm = Math.min(n_lm * drop_cst, q_lm);
    let tours_lm = ceil(total_eup / eup_lm);
    const km_lm = 2 * hub_km + (n_lm - 1) * dstop_cst;
    const lm_in_area_h = (n_lm - 1) * dstop_cst / lv.city_kmh + n_lm * fixed_stop_h + eup_lm * unload_h_per_eup;
    const h_lm = 2 * hub_km / lv.city_kmh + lm_in_area_h + load_h(eup_lm);
    const base_lm = km_lm * lv.variable_chf_km + h_lm * lm_chf_h;
    const pct_lm = g("congestion_surcharge") * g("switch_congestion") * (lv.congestion ? 1 : 0)
      + g("fuel_surcharge_diesel") * g("switch_fuel") * (lv.diesel ? 1 : 0);
    const lm_start = lv.hgv ? Math.max(g("lm_start_h"), g("hgv_night_ban_end_h")) : g("lm_start_h");
    const pre7_lm = Math.max(0, Math.min(h_lm, deadline - lm_start));
    let veh_lm = ceil(tours_lm * h_lm / g("max_shift_h"));
    const off_lm = g("switch_offhours") * g("offhours_surcharge_share") * lm_chf_h * pre7_lm * Math.min(1, veh_lm / tours_lm);
    const chilled_lm = g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * base_lm;
    const tour_cost_lm = base_lm * (1 + pct_lm) + off_lm + chilled_lm;
    let last_mile = tour_cost_lm / eup_lm;
    const hub_fixed_ops = (g("hub_supervision_h_per_day") * staff * wage_f + g("hub_fixed_equipment_chf_y") / days) / total_eup;
    let lm_lines = { "Last-mile tour": last_mile };
    let lm_km_pp = km_lm / eup_lm, lm_min_pp = h_lm * 60 / eup_lm;
    let charging_vehicles = lv.electric ? veh_lm : 0, lm_co2_pp = null, lm_hgv = !!lv.hgv; // routed mixed fleets override these
    let stops_lm_day = stops_cst;
    if (lastmile) {
      const R = lastmile;
      if (!(R.pallets > 0)) throw new InputError("routed last mile delivered no pallets");
      const driver_rate = staff * wage_f;
      // a mixed fleet brings one set of totals per vehicle type; a single fleet is the one-element case
      const fleetParts = R.byVehicle && R.byVehicle.length ? R.byVehicle : [{ vehicle: lv, totals: R }];
      let km_cost = 0, veh_cost = 0, drv_cost = 0, base = 0, off = 0, surcharges = 0, electric_vehicles = 0, co2_km = 0;
      for (const { vehicle: pv, totals: T } of fleetParts) {
        const pbike = pv.name === E_CARGO_BIKE;
        let vehicle_rate = pbike ? g("ebike_own_cost_chf_h") : pv.fixed_chf_h - staff;
        if (vehicle_rate < 0) {
          warnings.push(`${pv.name}: hourly rate below the driver rate; vehicle time set to 0`);
          vehicle_rate = 0;
        }
        const pk = T.km * pv.variable_chf_km, pv_ = T.vehicle_h * vehicle_rate, pd = T.driver_h * driver_rate;
        const pbase = pk + pv_ + pd;
        const ppct = g("congestion_surcharge") * g("switch_congestion") * (pv.congestion ? 1 : 0)
          + g("fuel_surcharge_diesel") * g("switch_fuel") * (pv.diesel ? 1 : 0);
        km_cost += pk; veh_cost += pv_; drv_cost += pd; base += pbase;
        off += night_premium
          ? g("night_premium_share") * driver_rate * T.driver_night_h
          : g("switch_offhours") * g("offhours_surcharge_share") * (pbike ? staff + g("ebike_own_cost_chf_h") : pv.fixed_chf_h) * T.pre_deadline_vehicle_h;
        surcharges += pbase * ppct + g("switch_chilled") * g("chilled_vehicle_surcharge") * chilled * pbase;
        if (pv.electric) electric_vehicles += T.vehicles;
        co2_km += T.km * vehicleCo2KgKm(P, pv.name);
      }
      charging_vehicles = electric_vehicles;
      lm_co2_pp = co2_km / R.pallets;
      lm_hgv = fleetParts.some((p) => p.vehicle.hgv);
      lm_lines = {
        "Last-mile vehicle km": km_cost / R.pallets,
        "Last-mile vehicle time": veh_cost / R.pallets,
        "Last-mile driver": drv_cost / R.pallets,
        "Last-mile surcharges": surcharges / R.pallets,
      };
      last_mile = Object.values(lm_lines).reduce((a, b) => a + b, 0);
      const offhours_cst = off / R.pallets;
      lm_lines["Off-hours"] = offhours_cst;
      last_mile += offhours_cst;
      tours_lm = R.tours; veh_lm = R.vehicles; stops_lm_day = R.stops;
      eup_lm = R.tours ? R.pallets / R.tours : 0;
      lm_km_pp = R.km / R.pallets; lm_min_pp = R.vehicle_h * 60 / R.pallets;
      q_lm = R.capacity_eup;
      if (R.unserved_stops) warnings.push(`routed: ${R.unserved_stops} deliveries (${+R.unserved_eup.toFixed(2)} EUP) not served`);
    }
    const charging = charging_vehicles * g("charging_chf_per_vehicle_y") / (total_eup * days);

    const cst_excl_m = cst_a_handling + cons_space + cst_unload + cst_load_lm + hub_space + hub_cooling + hub_fixed_ops + last_mile + charging;
    const cst_cost = cst_excl_m + main_haul;
    const m_max = road_cost - cst_excl_m;
    const saving = road_cost - cst_cost;
    const verdict = saving > 0.005 ? "CST cheaper" : saving < -0.005 ? "Road cheaper" : "Equal";

    // ---- lead time and feasibility
    const funicular_h = g("funicular_distance_km") / g("funicular_speed_kmh");
    const road_transport_h = main_km / g("road_access_speed_kmh") + acc_km / rv.city_kmh;
    const road_lead = load_h(eup_road) + road_transport_h + 0.5 * in_area_h;
    const road_last = g("road_tour_start_h") + load_h(eup_road) + road_transport_h + in_area_h;
    const cst_pre_h = g("handling_min_per_step") / 60 + g("induction_min") / 60 + funicular_h + g("container_transfer_min") / 60 + g("dwell_min") / 60;
    let cst_lead = cst_pre_h + load_h(eup_lm) + hub_km / lv.city_kmh
      + 0.5 * ((n_lm - 1) * dstop_cst / lv.city_kmh + n_lm * fixed_stop_h + eup_lm * unload_h_per_eup);
    let cst_last = lm_start + load_h(eup_lm) + hub_km / lv.city_kmh + (n_lm - 1) * dstop_cst / lv.city_kmh
      + n_lm * fixed_stop_h + eup_lm * unload_h_per_eup;
    if (lastmile) {
      cst_lead = cst_pre_h + lastmile.mean_lead_h;
      cst_last = lastmile.last_delivery_h;
    }
    const checks = {
      "Road tour fits one shift": h_road <= g("max_shift_h") ? "OK" : "Tour longer than shift",
      "Road start vs HGV night ban": rv.hgv && g("road_tour_start_h") < g("hgv_night_ban_end_h") ? "Violates 22:00-05:00 ban" : "OK",
      "Last-mile vehicle vs night ban": lm_hgv && g("lm_start_h") < g("hgv_night_ban_end_h") ? "HGV start moved to 05:00" : "OK",
      "CST meets pre-07:00 window": !lastmile ? (cst_last <= deadline ? "OK" : "Misses 07:00")
        : (!lastmile.unserved_stops ? "OK, every stop in its own window" : `${lastmile.unserved_stops} stops miss their window`),
      "Road meets pre-07:00 window": road_last <= deadline ? "OK" : "Misses 07:00",
      "Funicular capacity": total_eup / g("eup_per_container") <= g("funicular_capacity_containers_day") ? "OK" : "Exceeds system capacity",
    };
    // ---- emissions, kg CO2-eq per EUP (life cycle; CST factors where the data pack has them)
    const elec = g("co2_electricity_kg_kwh");
    const road_km_pp = km_road / eup_road;
    const cool_cons_kwh = g("cooling_at_consolidation_hub") * g("hub_m2_per_eup_day") * chilled * g("cooling_kwh_per_m2_y") / days;
    const cool_dist_kwh = g("cooling_at_distribution_hub") * hub_area * chilled * g("cooling_kwh_per_m2_y") / (total_eup * days);
    const road_co2_breakdown = {
      "Consolidation hub cooling": cool_cons_kwh * elec,
      "Road truck": road_km_pp * vehicleCo2KgKm(P, rv.name),
    };
    const cst_co2_breakdown = {
      "Consolidation hub cooling": cool_cons_kwh * elec,
      "Funicular main haul": g("funicular_distance_km") * g("funicular_kwh_per_eup_km") * elec,
      "Distribution hub cooling": cool_dist_kwh * elec,
      "Last-mile vehicle": lm_co2_pp !== null ? lm_co2_pp : lm_km_pp * vehicleCo2KgKm(P, lv.name),
    };
    const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
    const road_co2 = sum(road_co2_breakdown), cst_co2 = sum(cst_co2_breakdown);

    const steps_total = g("handling_steps_cst_consolidation") + g("unload_container_factor") + g("handling_steps_cst_distribution");

    const road_breakdown = {
      "Consolidation hub handling": handling_road,
      "Consolidation hub space + cooling": cons_space,
      "Road transport (truck tour)": transport_road,
      "Road service surcharges": service_road,
    };
    if (lastmile) road_breakdown["Off-hours"] = offhours_road;
    const cst_breakdown = Object.assign({
      "Consolidation hub handling": cst_a_handling,
      "Consolidation hub space + cooling": cons_space,
      "Main haul M": main_haul,
      "Unloading CST container": cst_unload,
      "Load last-mile vehicle": cst_load_lm,
      "Distribution hub space": hub_space,
      "Distribution hub cooling": hub_cooling,
      "Distribution hub fixed operations": hub_fixed_ops,
    }, lm_lines, { "Charging infrastructure": charging });

    const result = {
      ok: true,
      road_cost, cst_cost, cst_cost_excl_main_haul: cst_excl_m, m_max, saving,
      saving_pct: road_cost ? saving / road_cost : 0, verdict, road_breakdown, cst_breakdown,
      total_eup_per_day: total_eup, stops_per_day_cst: stops_lm_day,
      road_tours_per_day: tours_road, lm_tours_per_day: tours_lm,
      road_vehicles: veh_road, lm_vehicles: veh_lm,
      road_utilisation: eup_road / q_road, lm_utilisation: q_lm ? eup_lm / q_lm : 0,
      road_lead_time_h: road_lead, cst_lead_time_h: cst_lead,
      road_last_drop_clock_h: road_last, cst_last_drop_clock_h: cst_last,
      hub_staff_hours_per_day: total_eup * steps_total * g("handling_min_per_step") / 60,
      road_cost_per_day: road_cost * total_eup, cst_cost_per_day: cst_cost * total_eup,
      annual_saving: (road_cost - cst_cost) * total_eup * days,
      checks, warnings,
      lm_capacity_eup: q_lm, avg_weight_kg: avg_weight,
      lm_km_per_pallet: lm_km_pp, lm_vehicle_min_per_pallet: lm_min_pp,
      lastmile_mode: lastmile ? "routed" : "formula", road_windows,
      road_co2_kg: road_co2, cst_co2_kg: cst_co2, road_co2_breakdown, cst_co2_breakdown,
      co2_saving_pct: road_co2 ? (road_co2 - cst_co2) / road_co2 : 0,
      annual_co2_saving_t: (road_co2 - cst_co2) * total_eup * days / 1000,
      road_km_per_pallet: road_km_pp,
      // extra detail for the operations view
      detail: {
        drop_cst, drop_road, dstop_cst, dstop_road, n_road, n_lm, eup_road, q_road, h_road, h_lm, lm_start,
        km_road, km_lm, hub_area, funicular_h, cst_pre_h, road_transport_h, hub_km,
        road_start_h: g("road_tour_start_h"), deadline,
      },
    };
    // a NaN anywhere means an input combination the formulas cannot handle
    for (const key of ["road_cost", "cst_cost", "m_max"]) {
      if (!isFinite(result[key])) return { ok: false, errors: [`${key} is not a finite number for these inputs`] };
    }
    return result;
  }

  window.CSTModel = { evaluate, applyLevers, vehicleCo2KgKm, CO2_INPUTS, nightOverlapH, averageWeightKg, REQUIRED_PARAMS, E_CARGO_BIKE };
})();
