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
  index.html, tests.html, tests-regulations.html   the pages (open in a browser)
  css/, js/                                        the app; runs fully in the browser
  js/data/*.js                                     GENERATED data the pages load (do not edit by hand)
  data/                                            source tables the generators read (our ASSUMPTION data,
                                                   OSM customers, workbook tables, regulation database)
  tools/                                           generators (PowerShell + Python) and the local server helper
  tests/                                           Python test of the regulation importer
```

## Open it

Run this from the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File Website/serve.ps1
```

Then open http://localhost:8080. You can also open `Website/index.html` directly from disk.

## Project workbook data and district visibility

Customers (restaurants, supermarket branches) and the hub candidates come from the team workbook
`Hack_locations_Hub_optimization_cleaned.xlsx`. The "database" is a set of CSV tables in
`Website/data/workbook/` that holds **every** district, Kreis 1 included.

| Step | Command (from `Website/`) | What it does |
|---|---|---|
| Import | `python3 tools/import_workbook.py [workbook.xlsx]` | Workbook → CSV tables. Keeps `districts.csv` as it is. |
| Publish to the site | `python3 tools/build_web_data.py` | CSV tables → `Website/js/data/workbook.js`, **active districts only**. |

`Website/data/workbook/districts.csv` has one row per district with `status` = `active` or `hidden`.
Kreis 4 and 5 are `active`; **Kreis 1 is `hidden`**: stored, but not in any file the browser loads. To show Kreis 1
later, set its status to `active` and run `build_web_data.py` again (no re-import). The district outline in
`js/data/geo.js` covers Kreis 4 and 5 only, so a Kreis 1 outline has to be added for the map when it goes live.

Hubs: the two best-ranked eligible candidates of each type (workbook rank, as is) are shown; rank 1 is the default.
Customer demand is per restaurant and branch (workbook estimate, labelled ASSUMPTION).

## Files

| File | What it does |
|---|---|
| `js/model.js` | Cost model, `evaluate()`, covering both formula and routed mode (originally ported from the Python prototype's `costmodel.py`). Never throws; returns `{ok:false, errors}` instead. |
| `js/routing.js` | In-browser last mile, originally ported from the Python prototype's `lastmile.py` (stops, splitting, bundling, `schedule_shifts`, totals). The tours come from a fast heuristic (sweep per delivery window, nearest neighbour + 2-opt) on straight-line distance × `routing_detour_factor`, not from OR-Tools on the road graph. |
| `js/content.js` | Control layout, presets, WTP matrix and pilot. The WTP and pilot numbers are team placeholders, labelled ASSUMPTION in the UI. |
| `js/map.js`, `js/controls.js`, `js/results.js`, `js/charts.js`, `js/app.js` | The UI. |
| `js/data/*.js` | **Generated** from the CSV files (`workbook.js` by `tools/build_web_data.py`, `regulations.js` by `tools/import_regulations.py`, `roads.js` by `tools/build-roads.ps1`, the rest by `tools/build-data.ps1`). Do not edit by hand. |
| `data/` | Source tables for the generators. `assumptions.csv`, `vehicle_assumptions.csv`, `customer_categories.csv` (ASSUMPTION rows, each with a source), `public/` (OSM customers and district outline), `workbook/` (team workbook tables), `regulations/` (regulation database). |
| `js/data/pages.js` | Scenario pages that ship with the repo (Page 2). Stores only the differences from the base data. A browser with no saved pages starts with these; one that has its own keeps them. To update it, run `CSTExportPages()` in the browser console and paste the result into the file. |
| `js/workbook-ui.js` | Hub-candidate and customers-and-demand panels. |
| `tools/build-data.ps1` | Regenerates `js/data/*.js`. It applies the same rules as `params.py`: one home per name, and a source on every row. |
| `js/regulations.js`, `js/regulations-ui.js`, `js/data/regulations.js` | Zurich traffic-regulation engine, its panel and its generated data (from the workbook). See [REGULATIONS.md](REGULATIONS.md). |
| `tests-regulations.html` | Regulation tests A–H in a browser. Headless: `bash Website/tools/run-regs-tests.sh`. |
| `js/consolidation-ui.js` | Consolidation card: customers sharing a vehicle, before / after against one vehicle journey per customer, stop-order weights (time, cost, CO₂) with the trade-off table, and every tour with the load left after each stop. The logic is in `routeFleet` in `js/routing.js`. |
| `tests.html` | Golden values from the Python prototype's cost-model tests, plus odd-input and routing checks. Open it in a browser; the title shows PASS/FAIL. |

After changing any CSV in the repo-root `data/` or in `Website/data/`, run:

```powershell
powershell -ExecutionPolicy Bypass -File Website/tools/build-data.ps1
```

## Confidentiality

`js/data/params.js` contains CST data. The site is for START Hack 2026 only, so keep it local and do not deploy or publish it. The repo rules in `CLAUDE.md` apply to these generated files too.
