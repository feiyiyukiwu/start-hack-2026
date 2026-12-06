# Website: interactive CST last-mile model

A one-page site for the pitch. It has three parts:

1. **Map:** Zurich Kreis 4 and 5, with 747 OSM customers, both urban hub sites, the CST funicular and the routed tours. A clock plays through the morning.
2. **Variables:** every parameter as a slider with a number field. Each one is tagged **CST** or **ASSUMPTION** and shows its source on hover. Preset scenarios are included (demand peak, funicular breakdown, edge hub, e-cargo bikes, …).
3. **Results:** CHF per pallet for the direct truck and the CST chain, M_max, a TCO breakdown, lead times, break-even sweeps, hub edge vs. centre, bundling, a typical day (vehicle Gantt), Swiss-rule checks, a willingness-to-pay matrix, the pilot, and every input with its source.

It is plain HTML, CSS and JavaScript with no build step. Leaflet and the fonts load from a CDN, and the map tiles come from OpenStreetMap, so the map needs internet. The cost model works offline.

The website is self-contained: it needs nothing from `Prototype/`. The only files it reads from outside
`Website/` are the read-only CST files in the repo-root `data/` (and `map/zurich_roads.json` for `build-roads.ps1`),
and only when the data files are rebuilt, never at runtime.

## Folder layout

```
Website/
  index.html                  the app (open in a browser)
  serve.ps1                   tiny local web server
  css/style.css               styles
  js/
    core/                     cost model (model.js), page content and presets (content.js), operating policy
    routing/                  everything that plans the day: road graph (roadnet.js), tours (routing.js),
                              optimiser (optimizer.js), street rules (regulations.js), vehicle simulation (sim.js)
    ui/                       map, controls, results, charts, panels (*-ui.js) and app.js, which wires it all
    data/                     GENERATED data the pages load (do not edit by hand)
  data/                       source tables the generators read: our ASSUMPTION data, OSM customers,
                              customer and hub sheet (sheet/), regulation database (regulations/)
  tools/                      generators (PowerShell + Python)
  tests/                      tests.html, tests-regulations.html (browser), test-policy.cjs, run-regs-tests.sh
                              (headless) and the Python test of the regulation importer
```

## Open it

Run this from the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File Website/serve.ps1
```

Then open http://localhost:8080. You can also open `Website/index.html` directly from disk.

## Customer and hub sheet (`data/sheet/`)

Customers (restaurants, supermarket branches) and the hubs come from the team workbook
`Hack_locations_Hub_optimization_cleaned.xlsx`, reduced to one compact sheet: plain CSV tables that open in
Excel or Google Sheets. It holds **every** district, Kreis 1 included. Everything the website shows about
customers and hubs comes from here.

| Table | One row per | Columns |
|---|---|---|
| `customers.csv` | customer | `id`, `name`, `category` (supermarket / restaurant), `type`, `brand`, `kreis`, `address`, `lat`, `lon`, **`roll_containers_day`**, `delivery_window`, `delivery_days_week`, `deliveries_week_bundled`, `deliveries_week_separate`, `load_carrier` |
| `hubs.csv` | hub shown on the site | position, `in_use` (`yes` = the hub the site uses by default, `alternative` = selectable), rank and score, property, access, capacity, evaluation, pros / cons / conditions, demand-weighted distance to the active districts |
| `hub_district_access.csv` | hub and district | demand-weighted km and minutes |
| `categories.csv` | category | delivery window used by the router (hand-maintained) |
| `demand_peak.csv` | factor | peak weekday and month factors |
| `districts.csv` | district | `status` = `active` or `hidden` (hand-maintained) |

**Demand is one number per customer:** `roll_containers_day`, whole roll containers per delivery day.
1 roll container = 0.5 EUP, so pallets per day go in 0.5 steps. The workbook's pallets per day were rounded
**up** to the next whole roll container (minimum 1): that is what physically goes on the vehicle. Labelled ASSUMPTION.

| Step | Command (from `Website/`) | What it does |
|---|---|---|
| Edit the sheet | open `data/sheet/*.csv` | Change a customer's roll containers, a hub's `in_use`, a district's `status`, … |
| Publish to the site | `powershell -ExecutionPolicy Bypass -File tools/build-sheet.ps1` (also run by `build-data.ps1`) | Sheet → `js/data/workbook.js`, **active districts only**. Checks every value and refuses a hidden district leaking out. |
| New workbook version | `python3 tools/import_workbook.py [workbook.xlsx]`, then `powershell -ExecutionPolicy Bypass -File tools/make-sheet.ps1` | Workbook → full tables in `data/workbook/` → compact sheet. **Overwrites** `customers.csv`, `hubs.csv`, `hub_district_access.csv`, `demand_peak.csv`. |

Kreis 4 and 5 are `active`; **Kreis 1 is `hidden`**: stored, but not in any file the browser loads. To show Kreis 1
later, set its status to `active` and run `build-sheet.ps1` (no re-import). The district outline in
`js/data/geo.js` covers Kreis 4 and 5 only, so a Kreis 1 outline has to be added for the map when it goes live.
The hub distances in `hubs.csv` are weighted over the active districts; run `make-sheet.ps1` after changing `districts.csv`.

## Files

| File | What it does |
|---|---|
| `js/core/model.js` | Cost model, `evaluate()`, covering both formula and routed mode (originally ported from the Python prototype's `costmodel.py`). Never throws; returns `{ok:false, errors}` instead. |
| `js/routing/routing.js` | In-browser last mile, originally ported from the Python prototype's `lastmile.py` (stops, splitting, bundling, `schedule_shifts`, totals). The tours come from a fast heuristic (sweep per delivery window, nearest neighbour + 2-opt) on straight-line distance × `routing_detour_factor`, not from OR-Tools on the road graph. |
| `js/core/content.js` | Control layout, presets, WTP matrix and pilot. The WTP and pilot numbers are team placeholders, labelled ASSUMPTION in the UI. |
| `js/ui/map.js`, `js/ui/controls.js`, `js/ui/results.js`, `js/ui/charts.js`, `js/ui/app.js` | The UI. |
| `js/data/*.js` | **Generated** from the CSV files (`workbook.js` by `tools/build-sheet.ps1`, `regulations.js` by `tools/import_regulations.py`, `roads.js` by `tools/build-roads.ps1`, the rest by `tools/build-data.ps1`). Do not edit by hand. |
| `data/` | Source tables for the generators. `assumptions.csv`, `vehicle_assumptions.csv`, `customer_categories.csv` (ASSUMPTION rows, each with a source), `public/` (OSM customers and district outline), `sheet/` (compact customer and hub sheet the site uses), `workbook/` (full workbook import, input of `make-sheet.ps1`), `regulations/` (regulation database). |
| `js/data/pages.js` | Scenario pages that ship with the repo (Page 2). Stores only the differences from the base data. A browser with no saved pages starts with these; one that has its own keeps them. To update it, run `CSTExportPages()` in the browser console and paste the result into the file. |
| `js/ui/workbook-ui.js` | Hub-candidate and customers-and-demand panels. |
| `tools/build-data.ps1` | Regenerates `js/data/*.js`. It applies the same rules as `params.py`: one home per name, and a source on every row. |
| `js/routing/regulations.js`, `js/ui/regulations-ui.js`, `js/data/regulations.js` | Zurich traffic-regulation engine, its panel and its generated data (from the workbook). See [REGULATIONS.md](REGULATIONS.md). |
| `tests/tests-regulations.html` | Regulation tests A–H in a browser. Headless: `bash Website/tests/run-regs-tests.sh`. |
| `js/ui/consolidation-ui.js` | Consolidation card: customers sharing a vehicle, before / after against one vehicle journey per customer, stop-order weights (time, cost, CO₂) with the trade-off table, and every tour with the load left after each stop. The logic is in `routeFleet` in `js/routing/routing.js`. |
| `js/ui/premium-ui.js` | Premium early delivery card: on/off button, surcharge and times, which premium customers were served early. Premium customers = column `premium_early` of `data/sheet/customers.csv` (preferred window opens before 06:00, ASSUMPTION); values = `premium_*` rows of `data/assumptions.csv`. When on, `routeFleet` gives a premium stop the window premium start → deadline on a night-work tour, and the optimiser has an early twin of every vehicle type, so it decides per customer whether the surcharge pays for the extra night tours. The surcharge is a negative line in the CST TCO breakdown. Off = the plan without premium. `hub_preload` (ASSUMPTION): without night work the first tour of a shift leaves at 06:00 already loaded. |
| `tests/tests.html` | Golden values from the Python prototype's cost-model tests, plus odd-input and routing checks. Open it in a browser; the title shows PASS/FAIL. |

After changing any CSV in the repo-root `data/` or in `Website/data/`, run:

```powershell
powershell -ExecutionPolicy Bypass -File Website/tools/build-data.ps1
```

## Confidentiality

`js/data/params.js` contains CST data. The site is for START Hack 2026 only, so keep it local and do not deploy or publish it. The repo rules in `CLAUDE.md` apply to these generated files too.
