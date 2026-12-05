# Website: interactive CST last-mile model

A one-page site for the pitch. It has three parts:

1. **Map:** Zurich Kreis 4 and 5, with 747 OSM customers, both urban hub sites, the CST funicular and the routed tours. A clock plays through the morning.
2. **Variables:** every parameter as a slider with a number field. Each one is tagged **CST** or **ASSUMPTION** and shows its source on hover. Preset scenarios are included (demand peak, funicular breakdown, edge hub, e-cargo bikes, …).
3. **Results:** CHF per pallet for the direct truck and the CST chain, M_max, a TCO breakdown, lead times, break-even sweeps, hub edge vs. centre, bundling, a typical day (vehicle Gantt), Swiss-rule checks, a willingness-to-pay matrix, the pilot, and every input with its source.

It is plain HTML, CSS and JavaScript with no build step. Leaflet and the fonts load from a CDN, and the map tiles come from OpenStreetMap, so the map needs internet. The cost model works offline.

## Open it

Run this from the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File Website/serve.ps1
```

Then open http://localhost:8080. You can also open `Website/index.html` directly from disk.

## Files

| File | What it does |
|---|---|
| `js/model.js` | Line-by-line port of `Prototype/src/costmodel.py` `evaluate()`, covering both formula and routed mode. Never throws; returns `{ok:false, errors}` instead. |
| `js/routing.js` | In-browser last mile, ported from `Prototype/src/lastmile.py` (stops, splitting, bundling, `schedule_shifts`, totals). The tours come from a fast heuristic (sweep per delivery window, nearest neighbour + 2-opt) on straight-line distance × `routing_detour_factor`, not from OR-Tools on the road graph. |
| `js/content.js` | Control layout, presets, WTP matrix and pilot. The WTP and pilot numbers are team placeholders, labelled ASSUMPTION in the UI. |
| `js/map.js`, `js/controls.js`, `js/results.js`, `js/charts.js`, `js/app.js` | The UI. |
| `js/data/*.js` | **Generated** from the CSV files. Do not edit by hand. |
| `tools/build-data.ps1` | Regenerates `js/data/*.js`. It applies the same rules as `params.py`: one home per name, and a source on every row. |
| `tests.html` | Golden values from `Prototype/tests/test_costmodel.py`, plus odd-input and routing checks. Open it in a browser; the title shows PASS/FAIL. |

After changing any CSV in `data/` or `Prototype/data/`, run:

```powershell
powershell -ExecutionPolicy Bypass -File Website/tools/build-data.ps1
```

## Confidentiality

`js/data/params.js` contains CST data. The site is for START Hack 2026 only, so keep it local and do not deploy or publish it. The repo rules in `CLAUDE.md` apply to these generated files too.
