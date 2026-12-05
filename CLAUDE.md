# CLAUDE.md

START Hack 2026, Cargo sous terrain (CST) challenge. Full brief: [docs/challenge.md](docs/challenge.md).

## Goal
Design the last mile from a CST urban distribution hub so the whole chain (consolidation hub → freight funicular → urban hub → customer) is competitive **per pallet**, on cost and time, with a direct truck. Prove it with an interactive model the jury can change live during the pitch.

## Deliverables (see brief for detail)
1. Cost per pallet (TCO), hub model vs. direct truck, including the **maximum funicular main-haul cost per pallet** at which the chain stays competitive.
2. Operational concept: vehicles, tours, delivery windows, staffing, one typical day.
3. Business case: break-even (pallets/stop, distance, daily volume), bundling of several shippers, hub position (edge vs. centre), load carriers and transfer cost.
4. Revenue: willingness-to-pay matrix (shippers vs. receivers) plus extra revenue streams.
5. Minimum Viable Pilot: neighbourhood, duration, cost, partners, KPIs.

Prototype: **required** interactive cost model + **required** route optimisation (OR-Tools / OpenRouteService) *or* operations simulation (SimPy). **Bonus:** digital twin (e.g. Streamlit) with scenarios such as a demand peak or a funicular breakdown.

## Approach
1. **Prototype first:** `Prototype/` holds an executable Python script that covers every task in the brief and meets our own requirements. Correctness and completeness come before polish.
2. **Better version later:** an interactive front end, probably with JavaScript sliders, built on top of the working prototype's logic.

## Prototype layout
```
Prototype/
  main.py                  entry point: python3 main.py (run from Prototype/)
  src/params.py            loads parameters, tags each one CST or ASSUMPTION
  src/                     model code (cost model, routing/simulation, ...)
  data/assumptions.csv     our own assumptions, one row each with a source
  data/public/             raw public data (OSM, BFS)
  outputs/                 generated results (git-ignored)
  tests/                   python3 -m unittest discover tests
```
**CST data has one home: `data/` at the repo root** (handbook, data pack, emission factors, pitch), read-only. Values taken from it go in `data/cst_parameters.csv`. Code finds these paths through `src/params.py` (`CST_DIR`, `CST_DATA_PACK`, `CST_FILE`); don't keep copies anywhere else. Zurich map data is in `map/` at the repo root.

Parameter CSVs use the columns `name,value,unit,source,note`. A name may live in only one of the two files, and every row needs a source; `load_params()` rejects anything else. Python 3.9 in the repo `.venv` (`pip install -r Prototype/requirements.txt`): numpy, scipy, OR-Tools; osmnx only for `tools/fetch_customers.py`.

## Hard rules (these apply to all code and outputs)
- **Every figure is per pallet.** Report cost/time outputs as CHF/pallet and min/pallet.
- **CST data and our own assumptions are kept separate**, in code, data files and the UI. Each value carries its source: `CST` (data pack / handbook) or `ASSUMPTION` (with a short reason or public source such as OSM or BFS). Never mix the two silently or hard-code a number without a label.
- **Feasible under Swiss rules today:** driver working hours, night and Sunday driving bans, city delivery windows, and current vehicles only.
- The live demo is part of the pitch, so the cost model must recalculate instantly and must not crash when a jury member enters an odd value.

## Status / open decisions
- Scenario (city, hub location, product groups, customers): **not yet chosen**.
- Stack: the prototype is in Python; the later version will be JavaScript. Libraries (e.g. OR-Tools or SimPy) are not chosen yet.
- Team, roles, deadline: to fill in.

## CST data use
CST files are in Git history. CST allows use only for this hack: the repo must stay private, and after the event the files must be deleted. Deleting them in a new commit is not enough; remove them from history or start a fresh repo without them.
