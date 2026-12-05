/* Page content: control layout, labels, presets, and the revenue / pilot assumptions.
 * The numbers in WTP and PILOT are team placeholders (origin ASSUMPTION) to be validated in
 * interviews and in the pilot; the UI shows them with that label and lets the jury edit them.
 */
(function () {
  "use strict";

  // mode: "both" | "routed" (only used when the last mile is routed on the map) | "formula" (sheet only)
  const GROUPS = [
    { id: "key", title: "Key levers", tag: "Key", open: true, items: [
      { n: "main_haul_price_chf_eup", label: "Main-haul price M (funicular)", tag: "Funicular", min: 0, max: 60, step: 0.5, key: true },
      { n: "demand_factor", label: "Demand factor (district)", tag: "Demand", min: 0.25, max: 3, step: 0.05, mode: "routed", key: true },
      { n: "drop_scale", label: "Delivery every n days (bigger drops)", tag: "Demand", min: 1, max: 10, step: 1, mode: "routed", key: true },
      { n: "shippers_bundled", label: "Shippers bundled N", tag: "Demand", min: 1, max: 10, step: 1, key: true },
      { n: "lm_bundling", label: "Bundle all shippers in one fleet", tag: "Demand", kind: "switch", mode: "routed", key: true },
      { n: "wage_factor", label: "Wage factor (driver + staff)", tag: "Costs", min: 0.6, max: 1.6, step: 0.05, mode: "routed", key: true },
      { n: "handling_cost_chf_per_step", label: "Handling cost per step", tag: "Hubs", min: 0, max: 15, step: 0.05, key: true },
      { n: "daily_volume_per_shipper", label: "Daily volume per shipper", tag: "Demand", min: 10, max: 1500, step: 10, mode: "formula", key: true },
      { n: "drop_size_eup", label: "Pallets per stop (drop size)", tag: "Demand", min: 0.25, max: 15, step: 0.25, mode: "formula", key: true },
    ] },
    { id: "demand", title: "Demand & bundling", tag: "Demand", items: [
      { n: "address_overlap_share", label: "Address overlap between shippers", min: 0, max: 1, step: 0.05 },
      { n: "bundling_even_split", label: "Unbundled: every shipper serves every customer", kind: "switch", mode: "routed" },
      { n: "road_bundle_shippers", label: "Direct trucks also bundle shippers", kind: "switch" },
      { n: "service_area_km2", label: "Service area", min: 0.5, max: 60, step: 0.5, mode: "formula" },
      { n: "route_constant_k", label: "Route constant k", min: 0.3, max: 2, step: 0.01, mode: "formula" },
      { n: "stop_distance_override_km", label: "Stop distance override (0 = formula)", min: 0, max: 10, step: 0.1, mode: "formula" },
    ] },
    { id: "cost", title: "Costs & wages", tag: "Costs", items: [
      { n: "staff_cost_chf_h", label: "Staff cost", min: 15, max: 70, step: 0.5 },
      { n: "handling_cost_low_chf_per_step", label: "Handling cost, low case (reference)", min: 0, max: 15, step: 0.05, info: true },
      { n: "rent_consolidation_hub", label: "Rent consolidation hub", min: 0, max: 400, step: 5 },
      { n: "rent_dist_hub_inner_city", label: "Rent urban hub, inner city", min: 0, max: 600, step: 5 },
      { n: "rent_dist_hub_city_edge", label: "Rent urban hub, city edge", min: 0, max: 600, step: 5 },
      { n: "rent_cold_storage_min", label: "Rent cold storage (minimum)", min: 0, max: 600, step: 5 },
      { n: "electricity_price_chf_kwh", label: "Electricity price", min: 0, max: 1.5, step: 0.01 },
      { n: "cooling_kwh_per_m2_y", label: "Cooling energy", min: 0, max: 500, step: 5 },
      { n: "hub_supervision_h_per_day", label: "Hub supervision", min: 0, max: 48, step: 1 },
      { n: "hub_fixed_equipment_chf_y", label: "Hub fixed equipment", min: 0, max: 300000, step: 1000 },
      { n: "charging_chf_per_vehicle_y", label: "Charging per e-vehicle", min: 0, max: 15000, step: 100 },
      { n: "ebike_own_cost_chf_h", label: "E-cargo bike own cost", min: 0, max: 15, step: 0.5 },
      { n: "service_surcharge_chf_per_shipment", label: "Road service surcharge per shipment", min: 0, max: 50, step: 0.5 },
    ] },
    { id: "hub", title: "Hubs & handling", tag: "Hubs", items: [
      { n: "handling_steps_road", label: "Handling steps, road chain", min: 0, max: 4, step: 1 },
      { n: "handling_steps_cst_consolidation", label: "Handling steps, CST consolidation", min: 0, max: 4, step: 1 },
      { n: "unload_container_factor", label: "Container unloading (handling steps)", min: 0, max: 3, step: 0.1 },
      { n: "handling_steps_cst_distribution", label: "Handling steps, CST urban hub", min: 0, max: 4, step: 1 },
      { n: "eup_per_container", label: "Pallets per CST container", min: 0.5, max: 4, step: 0.5 },
      { n: "hub_m2_per_eup_day", label: "Hub area per pallet and day", min: 0, max: 5, step: 0.1 },
      { n: "hub_min_area_m2", label: "Hub minimum area", min: 0, max: 5000, step: 50 },
      { n: "hub_distance_inner_city_km", label: "Hub → area, inner-city hub", min: 0, max: 15, step: 0.5, mode: "formula" },
      { n: "hub_distance_city_edge_km", label: "Hub → area, city-edge hub", min: 0, max: 20, step: 0.5, mode: "formula" },
      { n: "handling_min_per_step", label: "Handling time per step", min: 0, max: 30, step: 1 },
      { n: "induction_min", label: "Induction into CST", min: 0, max: 60, step: 1 },
      { n: "container_transfer_min", label: "Container transfer", min: 0, max: 60, step: 1 },
      { n: "dwell_min", label: "Dwell time at urban hub", min: 0, max: 240, step: 5 },
      { n: "chilled_handling_surcharge", label: "Chilled handling surcharge", min: 0, max: 1, step: 0.05 },
      { n: "cooling_at_consolidation_hub", label: "Cooling at consolidation hub", kind: "switch" },
      { n: "cooling_at_distribution_hub", label: "Cooling at urban hub", kind: "switch" },
    ] },
    { id: "tours", title: "Tours & timing", tag: "Tours", items: [
      { n: "lm_start_h", label: "Last-mile start (clock)", min: 0, max: 12, step: 0.25, clock: true },
      { n: "road_tour_start_h", label: "Direct truck start (clock)", min: 0, max: 12, step: 0.25, clock: true },
      { n: "max_shift_h", label: "Max shift (ARV 1)", min: 4, max: 13, step: 0.5 },
      { n: "min_driver_shift_h", label: "Minimum paid driver shift", min: 0, max: 8, step: 0.5, mode: "routed" },
      { n: "vehicle_utilisation", label: "Vehicle utilisation target", min: 0.3, max: 1, step: 0.01, mode: "formula" },
      { n: "fixed_time_per_stop_min", label: "Fixed time per stop", min: 0, max: 30, step: 1, mode: "formula" },
      { n: "waiting_min_per_stop", label: "Waiting per stop", min: 0, max: 30, step: 1, mode: "formula" },
      { n: "stop_service_fixed_min", label: "Stop service, fixed", min: 0, max: 30, step: 1, mode: "routed" },
      { n: "stop_service_min_per_eup", label: "Stop service per pallet", min: 0, max: 15, step: 0.5, mode: "routed" },
      { n: "loading_fixed_min", label: "Loading, fixed", min: 0, max: 60, step: 1 },
      { n: "loading_per_eup_min", label: "Loading per pallet", min: 0, max: 10, step: 0.5 },
      { n: "unload_min_per_1000kg", label: "Unloading per 1000 kg", min: 0, max: 20, step: 0.5 },
      { n: "capacity_rounding_step_eup", label: "Capacity step (roll container)", min: 0.25, max: 1, step: 0.25 },
      { n: "road_main_distance_km", label: "Direct truck main distance", min: 5, max: 200, step: 5 },
      { n: "road_access_speed_kmh", label: "Direct truck access speed", min: 20, max: 100, step: 5 },
      { n: "road_edge_to_centre_km", label: "City edge → centre", min: 0, max: 20, step: 0.5 },
    ] },
    { id: "rules", title: "Surcharges & Swiss rules", tag: "Rules", items: [
      { n: "switch_congestion", label: "Apply congestion surcharge", kind: "switch" },
      { n: "congestion_surcharge", label: "Congestion surcharge", min: 0, max: 0.5, step: 0.005, pct: true },
      { n: "switch_fuel", label: "Apply diesel fuel surcharge", kind: "switch" },
      { n: "fuel_surcharge_diesel", label: "Fuel surcharge (diesel)", min: 0, max: 0.5, step: 0.005, pct: true },
      { n: "switch_offhours", label: "Apply off-hours surcharge (sheet)", kind: "switch" },
      { n: "offhours_surcharge_share", label: "Off-hours surcharge before 07:00", min: 0, max: 1, step: 0.05, pct: true },
      { n: "switch_night_premium", label: "Night premium per ArG instead", kind: "switch", mode: "routed" },
      { n: "night_premium_share", label: "Night premium (ArG 17b)", min: 0, max: 1, step: 0.05, pct: true, mode: "routed" },
      { n: "switch_chilled", label: "Apply chilled vehicle surcharge", kind: "switch" },
      { n: "chilled_vehicle_surcharge", label: "Chilled vehicle surcharge", min: 0, max: 1, step: 0.05, pct: true },
      { n: "offhours_deadline_h", label: "Delivery deadline (clock)", min: 4, max: 12, step: 0.25, clock: true },
      { n: "hgv_night_ban_end_h", label: "HGV night ban ends (clock)", min: 0, max: 8, step: 0.25, clock: true },
      { n: "night_start_h", label: "Legal night starts (clock)", min: 20, max: 24, step: 0.5, clock: true, mode: "routed" },
      { n: "night_end_h", label: "Legal night ends (clock)", min: 4, max: 8, step: 0.5, clock: true, mode: "routed" },
    ] },
    { id: "streets", title: "Streets & driving speed", tag: "Streets", items: [
      { n: "routing_use_roads", label: "Drive on the real street network (off = straight line × detour)", kind: "switch", mode: "routed", key: true },
      { n: "urban_speed_factor", label: "Urban traffic factor (all road speeds ×)", min: 0.3, max: 1.2, step: 0.05, mode: "routed", key: true },
      { n: "speed_kmh_motorway", label: "Free-flow speed, motorway", min: 20, max: 120, step: 5, mode: "routed" },
      { n: "speed_kmh_trunk", label: "Free-flow speed, trunk road", min: 20, max: 100, step: 5, mode: "routed" },
      { n: "speed_kmh_primary", label: "Free-flow speed, primary road", min: 10, max: 80, step: 5, mode: "routed" },
      { n: "speed_kmh_secondary", label: "Free-flow speed, secondary road", min: 10, max: 80, step: 5, mode: "routed" },
      { n: "speed_kmh_tertiary", label: "Free-flow speed, tertiary road", min: 10, max: 80, step: 5, mode: "routed" },
      { n: "speed_kmh_unclassified", label: "Free-flow speed, minor road", min: 10, max: 60, step: 5, mode: "routed" },
      { n: "speed_kmh_residential", label: "Free-flow speed, residential street", min: 5, max: 50, step: 5, mode: "routed" },
      { n: "speed_kmh_living_street", label: "Free-flow speed, living street", min: 5, max: 30, step: 1, mode: "routed" },
      { n: "speed_kmh_service", label: "Free-flow speed, service road", min: 5, max: 30, step: 1, mode: "routed" },
      { n: "routing_detour_factor", label: "Road detour factor (only without street network)", min: 1, max: 2, step: 0.05, mode: "routed" },
    ] },
    { id: "cst", title: "Funicular system", tag: "Funicular", items: [
      { n: "funicular_distance_km", label: "Funicular distance", min: 5, max: 200, step: 5 },
      { n: "funicular_speed_kmh", label: "Funicular speed", min: 5, max: 80, step: 1 },
      { n: "funicular_capacity_containers_day", label: "Funicular capacity", min: 0, max: 200000, step: 1000 },
      { n: "operating_days_per_year", label: "Operating days per year", min: 200, max: 365, step: 1 },
    ] },
    { id: "co2", title: "Emissions (kg CO2-eq)", tag: "Emissions", items: [
      { n: "co2_electricity_kg_kwh", label: "Electricity factor (ewz mix)", min: 0, max: 0.6, step: 0.001 },
      { n: "co2_diesel_kg_per_l", label: "Diesel, well-to-wheel per litre", min: 0, max: 4, step: 0.01 },
      { n: "co2_van_diesel_kg_km", label: "Diesel van per km (mobitool)", min: 0, max: 1, step: 0.01 },
      { n: "diesel_l_km_truck_18t", label: "18 t diesel truck consumption", min: 0, max: 0.6, step: 0.01 },
      { n: "kwh_km_van_electric", label: "E-van energy per km", min: 0, max: 1, step: 0.01 },
      { n: "production_co2_kg_km_van_electric", label: "E-van production per km", min: 0, max: 0.5, step: 0.01 },
      { n: "funicular_kwh_per_eup_km", label: "Funicular energy per pallet-km", min: 0, max: 0.2, step: 0.005 },
    ] },
    { id: "mix", title: "Product mix (sheet formula)", tag: "Mix", items: [
      { n: "share_groceries_ambient", label: "Share groceries ambient", min: 0, max: 1, step: 0.05, mode: "formula", pct: true },
      { n: "share_groceries_chilled", label: "Share groceries chilled", min: 0, max: 1, step: 0.05, mode: "formula", pct: true },
      { n: "share_gastronomy", label: "Share gastronomy", min: 0, max: 1, step: 0.05, mode: "formula", pct: true },
      { n: "share_electronics", label: "Share electronics", min: 0, max: 1, step: 0.05, mode: "formula", pct: true },
      { n: "weight_kg_groceries_ambient", label: "Weight groceries ambient", min: 50, max: 800, step: 10, mode: "formula" },
      { n: "weight_kg_groceries_chilled", label: "Weight groceries chilled", min: 50, max: 800, step: 10, mode: "formula" },
      { n: "weight_kg_gastronomy", label: "Weight gastronomy", min: 50, max: 800, step: 10, mode: "formula" },
      { n: "weight_kg_electronics", label: "Weight electronics", min: 50, max: 800, step: 10, mode: "formula" },
    ] },
  ];

  // presets: overrides on top of the base data; sc = scenario changes; special = app-level flags
  const PRESETS = [
    { id: "base", label: "Base case", desc: "All values as in the data files" },
    { id: "peak", label: "Demand peak ×1.5", desc: "Pre-Christmas week: 50 % more pallets", p: { demand_factor: 1.5 }, scale: { daily_volume_per_shipper: 1.5 } },
    { id: "breakdown", label: "Funicular breakdown", desc: "CST tunnel down: pallets shuttle from the consolidation hub to the urban hub by full 18 t trucks", special: "breakdown" },
    { id: "edge", label: "City-edge hub", desc: "Urban hub at Zurich Altstetten", sc: { hub_location: "City edge" } },
    { id: "etruck", label: "E-truck 7.5 t", desc: "Bigger electric vehicle; night ban applies", sc: { lm_vehicle: "E-truck 7.5 t, electric" } },
    { id: "bike", label: "E-cargo bikes", desc: "Last mile on e-cargo bikes", sc: { lm_vehicle: "E-cargo bike" } },
    { id: "lowhandling", label: "Automated handling", desc: "CST's low handling cost per step", fromParam: { handling_cost_chf_per_step: "handling_cost_low_chf_per_step" } },
    { id: "nobundle", label: "No bundling", desc: "Every shipper runs its own fleet", p: { lm_bundling: 0 } },
    { id: "bigdrops", label: "Bigger drops", desc: "Deliver every 3rd day (3× drop size)", p: { drop_scale: 3 }, scale: { drop_size_eup: 3 } },
  ];

  const WTP_SOURCE = "Team placeholder (ASSUMPTION): estimate before customer interviews; to be validated in the pilot";
  // rows: who pays; cols: service; value: extra CHF per pallet they would pay; uptake: share of pallets that buy it
  const WTP = {
    services: [
      { id: "early", label: "Delivery before 07:00" },
      { id: "single", label: "One consolidated drop" },
      { id: "window", label: "±15 min time slot" },
      { id: "zero", label: "Zero-emission certificate" },
      { id: "returns", label: "Empties & returns pick-up" },
    ],
    payers: [
      { id: "s_food", side: "Shipper", label: "Food wholesaler", values: [2.0, 1.5, 1.0, 1.0, 1.5], uptake: 0.6 },
      { id: "s_bev", side: "Shipper", label: "Beverage distributor", values: [1.5, 1.0, 0.5, 0.5, 2.5], uptake: 0.5 },
      { id: "s_ecom", side: "Shipper", label: "E-commerce / parcel", values: [0.5, 2.0, 1.5, 1.5, 1.0], uptake: 0.3 },
      { id: "r_gastro", side: "Receiver", label: "Restaurants & cafés", values: [3.0, 2.0, 1.5, 0.5, 1.0], uptake: 0.4 },
      { id: "r_retail", side: "Receiver", label: "Retail & supermarkets", values: [1.0, 1.5, 2.0, 0.5, 1.0], uptake: 0.3 },
    ],
    streams: [
      { label: "Micro-warehousing at the urban hub (storage days sold to shippers)", chf_per_pallet: 0.8 },
      { label: "Backhaul: empties, packaging and recyclables to the consolidation hub", chf_per_pallet: 0.6 },
      { label: "Parcel and e-commerce cross-docking in idle hub hours", chf_per_pallet: 0.5 },
      { label: "Data service: delivery tracking and CO₂ reporting for shippers", chf_per_pallet: 0.2 },
    ],
  };

  const PILOT = {
    source: "Team placeholder (ASSUMPTION): pilot design; cost figures come from the model",
    area: "Zurich Kreis 4 & 5 (Langstrasse, Escher Wyss, Hard): dense gastronomy, narrow streets, strict morning windows",
    months: 6,
    share: 0.2, // share of the district's demand served in the pilot
    partners: [
      "CST (funicular operator, consolidation hub)",
      "One food wholesaler and one beverage distributor (anchor shippers)",
      "20 to 40 restaurants and shops in Kreis 5 (receivers)",
      "City of Zurich (night delivery permits, loading zones)",
      "E-van leasing partner and a carrier for the last mile",
    ],
    kpis: [
      "Cost per pallet vs. direct truck (CHF/pallet)",
      "On-time share inside each delivery window",
      "Pallets per stop and stops per tour",
      "Vehicle km and vehicle minutes per pallet",
      "Truck trips removed from the inner city per day",
    ],
  };

  window.CST_CONTENT = { GROUPS, PRESETS, WTP, WTP_SOURCE, PILOT };
})();
