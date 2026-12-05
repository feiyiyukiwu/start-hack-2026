# start-hack-2026

START Hack 2026, Cargo sous terrain (CST) challenge: cost per pallet of the CST chain vs. a direct road truck. See [CLAUDE.md](CLAUDE.md) and [docs/challenge.md](docs/challenge.md).

## Run the prototype

```bash
python3 -m venv .venv && .venv/bin/pip install -r Prototype/requirements.txt
cd Prototype
../.venv/bin/python main.py --lastmile routed          # routed last mile, full output (~80 s incl. sensitivities)
../.venv/bin/python main.py --lastmile routed --quick  # main run only (~30 s)
../.venv/bin/python main.py --lastmile formula         # the team sheet's formula (instant)
../.venv/bin/python -m unittest discover tests
```

Levers for the live demo: `--vehicle "E-truck 7.5 t, electric"`, `--drop-scale 3`, `--hub 47.3913,8.4893`, `--shippers 3 --no-bundling --bundling-mode overlap|even`, `--offhours citytrans`.

Solved routes are cached in `Prototype/outputs/routes/` (git-ignored), keyed by a hash of every routing input. The search stops after a fixed number of solutions (`solver_solution_limit`), not after a time, so the same inputs always give the same routes. A cached run takes about 3 s, and the output says whether the routes were cached or solved and how long solving took.

## Live demo (Streamlit)

```bash
cd Prototype
../.venv/bin/python tools/precompute_demo.py   # pre-solve every route the levers can reach (first run up to ~1 h, then seconds)
cd ..
.venv/bin/streamlit run Prototype/app.py        # opens http://localhost:8501
```

**Local only.** The app reads CST data, which may not be published: never deploy it to Streamlit Cloud or any other public host, and don't share the port outside the room.

- **Route levers** (vehicle, hub site, drop scale, shippers N, bundling on/off and mode, demand factor) change the tours. The app offers them only at the values that `tools/precompute_demo.py` solves (`src/demo_grid.py`), and reads those routes from the route cache. If a combination is missing, the app solves it once and shows "solving…" with the time.
- **Price levers** (main-haul M, wage factor, off-hours method) only re-run the cost model on routes already in memory, so the results update instantly.
- Charts: M_max vs N (bundling on vs off) and M_max vs drop scale, both at the current levers. Points that were not pre-computed show as gaps, with a button to solve them. `precompute_demo.py --full` also solves drop scale × N.
- The app holds no cost logic: it calls `Routed.plan` (routing) and `Routed.price` (`costmodel.evaluate`) from `main.py`. The formula mode uses `evaluate` on the sheet inputs.

## Routed last mile

The sheet's formula spreads stops evenly over an area (`k·√(area/stops)`), fills every tour and ignores delivery windows. The routed mode replaces it with tours over real customers on real roads:

1. **Customers:** every restaurant, cafe, bar, pub, fast-food place, bakery, supermarket, convenience store, kiosk, butcher, greengrocer, deli and drinks shop in **Kreis 4 + 5** (OSM, 747 places). They are fetched once with `tools/fetch_customers.py` (osmnx) and cached in `Prototype/data/public/customers_kreis4_5.csv`, so the demo runs offline. Other districts: `--district "Kreis 1"` in the fetch script.
2. **Demand and windows:** each category has an assumed EUP/day and delivery window in `Prototype/data/customer_categories.csv`. District volume = the sum over customers: **487 EUP/day** instead of the sheet's fixed 2,000.
3. **Roads:** the OSM road network (`map/zurich_roads.json`), clipped to the district, with OSM speed limits × `urban_speed_factor`. Shortest-time routes give both minutes and km between all stops.
4. **Tours:** OR-Tools VRP with vehicle capacity (the tightest of floor EUP, roll containers and payload ÷ average pallet weight), time windows, service time per stop (fixed + per EUP) and the HGV night ban (> 3.5 t not before 05:00). Customers larger than a vehicle get split deliveries. The solver time limit is 25 s.
5. **Vehicles and drivers:** tours are retimed within their windows and chained into shifts of at most `max_shift_h`. A tour starts after the previous one returns and the vehicle is reloaded. Driver hours are the paid shift lengths, at least `min_driver_shift_h`.
6. **Cost:** last mile per pallet = (km × CHF/km + vehicle hours × (CST hourly rate − driver rate) + driver hours × driver rate + congestion/fuel and chilled surcharges) ÷ pallets delivered. Off-hours is its own line for road and CST: by default the ArG night premium (25 %) on driver hours between 23:00 and 06:00, because the model is full cost and the Citytrans surcharge is a market price. CST hourly rates already include the driver, so they are split, not topped up. The driver rate is CST `staff_cost_chf_h`. Vehicles, tours, charging and lead time come from the routed plan too. The road chain is unchanged; it gets the same district volume, drop size and area.
7. **Road vs windows:** with the customers' windows, the road check works out which stops of a sheet-style truck tour still arrive in time. The truck leaves at 05:00 (night ban), then loads and drives 50 km. It reports missed deliveries, the extra tours and trucks needed to meet every window, and that scenario's cost per pallet as a separate line.
8. **Comparison:** `main.py` prints the last mile three ways: formula with sheet inputs, formula with district inputs, and routed with district inputs. The gap between the last two is the method, not the inputs.

Drop size in routed mode: `drop_scale` = f bundles f days of a customer's demand into one delivery every f days. Volume stays the same, while drops get bigger and stops sparser. This also fixes the formula artefact where CST cost stayed at 47.45 for drops of 3 to 10: once a drop fills the van, every formula tour becomes hub → 1 stop → hub and stop spacing drops out.

### New assumptions (all tagged ASSUMPTION, with source and reason in the CSVs)

| Name | Value | Why |
|---|---|---|
| `customer_categories.csv` | restaurant/cafe/bar/pub/fast food/bakery 0.5 EUP, 04:00–07:00; supermarket 4 EUP, 05:00–09:00; convenience 1 EUP, 05:00–10:00; kiosk/butcher/deli 0.5 EUP, 05:00–09:00; greengrocer 1 EUP; drinks shop 1.5 EUP, 06:00–11:00 | team estimates; gastronomy and bakeries before 07:00 per the brief |
| `hub_lat`, `hub_lon` | 47.3880147, 8.5163542 | inner-city hub: Pfingstweidstrasse 31, 8005 Zürich (office building), geocoded with OSM Nominatim |
| `hub_edge_lat`, `hub_edge_lon` | 47.3913167, 8.4893332 | city-edge hub: Gewerbehaus at Zürich Altstetten station, represented by the station point (Altstetterplatz 12) because the building is not in OSM (team decision) |
| `weight_kg`, `chilled_share` (customer_categories.csv) | 200–450 kg/EUP, 5–90% chilled by category | routed mode takes the average pallet weight and chilled share from the district's customer mix instead of the sheet's product shares |
| `lm_bundling`, `demand_factor`, `wage_factor` | 1, 1, 1 | levers: bundling off = each of N shippers (`shippers_bundled`) runs its own fleet (space rounds up to whole roll containers); volume and wage sensitivities (wage scales the driver share of the hourly rates and hub staff) |
| `bundling_even_split` | 0 | who serves whom without bundling. 0 = address overlap: each shipper has its own customers, and `address_overlap_share` (0.3) of its addresses are also served by every other shipper, which reproduces the sheet's 1 − ovl·(N−1)/N stop ratio. 1 = even split, where every shipper serves every customer (upper bound). The headline prints N and equals the matching row of the bundling table |
| `solver_solution_limit`, `sensitivity_solution_limit` | 300, 120 | deterministic stop; `solver_time_limit_s` / `sensitivity_time_limit_s` (30 s / 15 s) are only safety caps |
| `switch_night_premium`, `night_premium_share`, `night_start_h`, `night_end_h` | 1, 25%, 23:00, 06:00 | full-cost off-hours: Swiss ArG night supplement on driver hours 23:00–06:00, road and CST alike; 0 = sheet method (Citytrans 50% of the full hourly rate before 07:00), also `--offhours citytrans` |
| `stop_service_fixed_min` / `stop_service_min_per_eup` | 10 min / 1.5 min | same as the formula's stop time; ≈ CST 5 min per 1,000 kg × 312 kg |
| `min_driver_shift_h` | 4 h | short early shifts; idle driver time is a real cost |
| `drop_scale` | 1 | daily delivery |
| `solver_time_limit_s` / `sensitivity_time_limit_s` | 25 s / 5 s | live demo stays under ~30 s |
| `max_routes`, `solver_tour_penalty_min`, `road_net_buffer_km`, `hub_min_distance_to_customer_m` | 400, 30 min, 1 km, 50 m | solver settings and plausibility check, not costs |
| `E-truck 7.5 t, electric` (vehicle_assumptions.csv) | 3 t payload, 12 EUP / 24 roll containers, CHF 0.75/km, CHF 80/h | not in the CST data pack; rates interpolated between the CST e-van and e-truck 18 t |
| `floor_roll_containers` (all vehicles) | about 2 per EUP of floor | one roll container = 0.5 EUP = `capacity_rounding_step_eup` |
