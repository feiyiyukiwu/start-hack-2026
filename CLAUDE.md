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

## Hard rules (these apply to all code and outputs)
- **Every figure is per pallet.** Report cost/time outputs as CHF/pallet and min/pallet.
- **CST data and our own assumptions are kept separate**, in code, data files and the UI. Each value carries its source: `CST` (data pack / handbook) or `ASSUMPTION` (with a short reason or public source such as OSM or BFS). Never mix the two silently or hard-code a number without a label.
- **Feasible under Swiss rules today:** driver working hours, night and Sunday driving bans, city delivery windows, and current vehicles only.
- The live demo is part of the pitch, so the cost model must recalculate instantly and must not crash when a jury member enters an odd value.

## Status / open decisions
- Scenario (city, hub location, product groups, customers): **not yet chosen**.
- CST data pack and case handbook: **not yet in the repo**. When added, put them under `data/cst/` and treat them as read-only.
- Stack: the prototype is in Python; the later version will be JavaScript. Libraries (e.g. OR-Tools or SimPy) are not chosen yet. Add run and test commands here once they exist.
- Team, roles, deadline: to fill in.
