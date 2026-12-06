# Zurich traffic regulations in the CST website

The workbook `Zurich_Traffic_Regulations_Kreis_1_4_5.xlsx` is the only source of rules. Legality is a hard constraint: illegal vehicle, time or route combinations are removed first, and cost is optimised only among what is left. Nothing here is legal advice; every rule keeps its workbook status and source URL.

## Data flow

```
Website/data/regulations/source/*.xlsx        unmodified copy of the workbook (read-only)
        |  python3 tools/import_regulations.py   (run from Website/)
        v
Website/data/regulations/*.json               backend database, ALL districts incl. Kreis 1
Website/js/data/regulations.js                browser data: Kreis 4/5 + network-wide rules only
```

- The import is idempotent: same workbook in, same files out (`tests/test_regulations_import.py`).
- `raw/*.json` keeps every sheet as read. `rules.json`, `time_restrictions.json`, `vehicle_classes.json`, `speed_rules.json`, `loading_zones.json`, `permits.json`, `sources.json`, `scenarios.json` are the structured tables. `gaps.json` keeps the workbook's own list of missing information.
- `edge_matches.json` ties rules to road-graph edges (OSM way geometry within 5 m). `unmatched.json` lists the rules that could not be tied to a street; they are flagged, not dropped.
- `vehicle_mapping.csv` is hand-maintained. It maps each website vehicle to a workbook vehicle ID (V04, V05, ...) with weight and dimensions. Every row is labelled ASSUMPTION with its reason; dimensions use the upper end of the workbook's typical range, so a limit is never missed.
- Kreis 1 is stored in the backend files but is not in the browser data. Activate it only on explicit instruction (change `active_kreis` in the importer).

## Checking logic (`js/routing/regulations.js`, `window.CSTRegs`)

Every check returns one of four statuses: **Compliant**, **Conditional** (needs a permit), **Infeasible**, **Needs verification**. Combination order: Infeasible > Needs verification > Conditional > Compliant. A result is usable only if Compliant, or Conditional with the permit recorded as held.

- `assess(vehicle, destination, time, ctx)`: all rules for the district, the street and the vehicle class, at the given minute of the given weekday. Returns reasons, each with the rule ID, legal reference and source.
- `legalWindow` / `earliestStart` / `intervals`: allowed time intervals. Windows can cross midnight; a window belongs to the day it starts on (e.g. RL040: Su–Th 21:30→05:30, Fr to 06:30, Sa to 07:30).
- `eligibility`: vehicle versus district and street (weight, width, class bans, Kreis 1 lane limits).
- Backend enforcement, not only UI: `applyRegulations` in `routing.js` gives every stop an earliest start and a legal window before routing, and `planDay` returns only legally served stops. The UI just displays the result.

Interpretation choices (kept conservative):

- Restrictions are always applied. Exemptions apply only if the workbook marks them VERIFIED (RL046 is the one coded exemption).
- Conflicting rules use the stricter reading (RL033/RL034: no driving until 05:30).
- Status `OSM_UNVERIFIED` and `CONFLICT` rules are applied and shown as such.
- Rules without hours in the workbook (e.g. RL024) are treated as needing verification, not as free access.
- The zero-emission exemption of the night/Sunday ban covers only vehicles up to 4.25 t.

## Vehicle selection

1. Each delivery gets every website vehicle assessed at its legal arrival time.
2. The preferred vehicle is used when usable. If it is prohibited at that address or time, the cheapest usable alternative is chosen (`assignAlternatives`, cost proxy per pallet-capacity) and the reason is shown.
3. If no vehicle works, the delivery is marked Infeasible and listed. It is never silently served.
4. If the chosen last-mile vehicle can serve none of the deliveries (for example the 18 t truck on a Sunday), `plan.needsVehicle` names the replacement and the UI says so.
5. Direct-truck baseline and each CST leg (road truck, funicular/hub, last mile) are checked independently.

## Route generation

- `roadnet.js` builds time-aware edge costs from the OSM graph: rule-matched edges are closed to the vehicle, or destination-only, for the checked context. First and last pieces of a route use a separate "destination" profile.
- Routes are never straight lines. Strict mode refuses the straight-line fallback; a stop that has no legal street route is reported.
- Time-dependent restrictions are checked at the **arrival time on each segment**: `auditPlan` walks every arc with its ETA (`CSTRoads.legArcs`). Violating arcs are blocked and the plan is recomputed (`planLegal`, bounded loop, results cached in `blockedMemory`). The result is legal by construction; it can be slightly longer than a true time-dependent optimum.
- Anything the engine cannot enforce is flagged in the panel (see below).

### Earliest legal delivery and time-aware routes

- **Departure:** the earliest legal minute (e.g. 05:30) limits when a vehicle may **leave the hub**, not when loading starts. Loading happens before it, so the first tours leave exactly at the legal minute.
- **Street legality by time of day:** every street found illegal for a vehicle gets a profile of 144 ten-minute slots (`CSTRegs.arcProfile`). The conservative table keeps a street closed if it is illegal at any hour. When a tour is scheduled, each leg is driven on the streets that are legal during that leg (`simulateTD` in `routing.js`), so a street that opens at 08:00 is used again from 08:00 and never before. The audit still checks every arc at its arrival minute.
- **Wait or reroute:** a tour that starts a new shift also tests leaving a little later (up to 3 h, at the minutes where a known street opens or closes). The candidate with the earliest pallet-weighted deliveries wins.
- **Sequence:** within a tour, the order is changed only if it delivers pallets earlier without driving more and every stop stays inside its legal window.
- **Loading / unloading bans:** a rule whose type is "No loading / unloading / stopping" makes the delivery infeasible in its hours, but never closes the street for through traffic. The workbook currently has no such rule; it is supported so one can be added.
- **Limits:** the street profiles are filled in when a street is first found illegal, and a stop that is unreachable at every hour is still reported as infeasible. Zone perimeters without geometry (K1, L1, H1) are still handled by the district-wide start time.

## UI

Section "Regulations" (`js/ui/regulations-ui.js`): overall badge, weekday / public-holiday / permit controls, legal start-time adjustments (e.g. vans start 05:30 on a weekday because of the conservative zone bans), the direct-truck baseline, a table per leg, a vehicle table per address with legal windows and citations, a time test that proposes the next legal window, the non-compliant deliveries, and the rules not yet tied to a street. Clicking a customer on the map selects it.

## Not (fully) integrated

| Rules | What is missing | Handling |
|---|---|---|
| RL001–RL006 (Altstadt A1/B1/C1 zones, goods-handling hours), TR010 | No perimeter geometry | Stored for Kreis 1 (hidden). Flagged unmatched. |
| RL023 (H1), RL033 (K1), RL034 (L1) | Zone perimeters not in the data | Applied district-wide as time gates with the conservative start (05:30). Addresses stay "Needs verification" unless matched to a street. |
| RL024 (Müllerstrasse, zone S1) | Hours unknown; only the named street matched | Street avoided; rest of the zone not modelled. |
| RL009, RL010, RL012, RL015, RL041 | Way is not part of the drivable graph (pedestrian, bridge, passage, tram area) | Flagged `not_in_graph`. |
| RL016–RL020, RL031, RL032 | Garages are facilities, not street segments | Never routed through; recorded only. |
| Public-holiday dates | The workbook has no date list | Manual "public holiday" switch. |
| CST permit eligibility | Unknown in the workbook | A permit counts only when the user records it as held. |
| Consolidation-hub street | No exact street for the hub | Hub legs checked at district/network level only. |
| About 12 deliveries | Customer address not matched to any street | Status Needs verification, listed in the panel. |

The complete machine-readable list is `Website/data/regulations/unmatched.json` and `gaps.json`.

## Updating when the workbook changes

```bash
cp NEW_WORKBOOK.xlsx Website/data/regulations/source/Zurich_Traffic_Regulations_Kreis_1_4_5.xlsx
cd Website && python3 tools/import_regulations.py
python3 -m unittest discover tests
cd .. && bash Website/tests/run-regs-tests.sh
```

Then read `Website/data/regulations/unmatched.json` for new rules to match. If a new vehicle or class appears, add a row to `vehicle_mapping.csv` with a source. After a road-graph change the importer recomputes the matches (a graph signature guards against stale ones).

## Tests

- `bash Website/tests/run-regs-tests.sh`: headless on macOS (JavaScriptCore), includes the hidden Kreis 1 data. Scenarios A (time), B (vehicle), C (routing), D (district), E (legs), F (night/Sunday/windows), G (uncertainty), H (full plan).
- `Website/tests/tests-regulations.html`: the same tests in a browser (Kreis 4/5 only).
- `python3 -m unittest discover tests` in `Website/`: importer tests (needs numpy and openpyxl).

## Integrated operating-law and scenario layer

This branch is based on Linya’s existing route engine and leaves its workbook rules,
Kreis 4/5 geometry, UI address checks, bundling and route audit in place. It does
not merge in the older independent policy route evaluator.

- Current law: the BAZG tariff (https://www.bazg.admin.ch/de/lsva-berechnung) is
  CHF 0.0326/t-km for Euro 0–V, CHF 0.0239/t-km for Euro VI; model unknown diesel
  uses the higher tariff pending the registration certificate. Zero-emission
  trucks are exempt in the current baseline (https://www.bazg.admin.ch/de/faq-lsva).
  LSVA uses registered maximum gross weight and actual model kilometres, not
  delivered pallet weight. Vehicle type nominal weights are assumptions until
  confirmed; charging device / Swiss mileage records are still operator tasks.
- Road access permits are declarations per side and vehicle group, not transferable
  blanket exemptions. Confirm each vehicle, shipment, date, road and movement.
  No automatic food exemption is granted without manifests and eligibility of
  each movement (including the return); proposed PM012 is not used.
- The same route engine enforces the federal driving interval on each entire
  tour and checks local street passages. Current HGV night hours are fixed by
  law (https://www.astra.admin.ch/de/sonntags-und-nachtfahrten). Work authorization
  is a separate declaration; absence of night authorization uses 06:00–23:00
  only, and Sunday/holiday work is excluded unless declared. Shift scheduling
  is conservative: at most 6 hours continuous work, HGV drive at most 4.5 hours
  per tour, 9 per shift, 45 minutes between tours. It is not a complete ARV
  roster, and individual rest, weekly limits and authorization need evidence.
- Employment supplements: regular night work 10% paid time equivalent, temporary
  night work 25%, temporary Sunday/holiday work 50%, where applicable; estimated
  labour cost using the CST staff rate. See https://www.seco.admin.ch/de/nacht-und-sonntagsarbeit
  and https://www.seco.admin.ch/de/arbeits-und-ruhezeiten. Commercial off-hours
  charges are separate; the adjustable duplicate statutory premium is removed.
  Confirm actual hub staff hours, applicable legal regime, replacement rest.
- Direct city routing uses the edge hub as proxy entry and adds model round-trip
  trunk km and time; the actual external depot route and feeder/hub streets are
  not available. No unmodelled feeder LSVA amount is invented. Cost comparisons and verdicts are displayed as model estimates; unequal
  scheduled demand is explicitly flagged. Annual savings are projections at
  the stated demand, not verified like-for-like savings. Formula-only costs remain estimates.
- Alternative selection checks accessible round-trip paths before choosing a
  cheaper type; the test district recovers Akaraka, Bernerhof and roots with
  cargo bikes. Clube Social Summergarte stays in demand pending a confirmed
  connection within the workbook's 60 m matching criterion.
- Hypotheticals are independent reruns with an isolated rule context/cache key:
  diesel multiplier, electric-HGV tariff, federal night driving hours and CST
  per-pallet support. No actual-law setting or current plan is overwritten.

The expanded hypothetical scenario additionally supports a common diesel tariff,
Sunday/holiday driving relaxation, electric HGV night relaxation, urban
zero-emission and weight restrictions, citywide driving windows, motor entry
fees, curbside fees, diesel urban mileage fees, and assumed diesel CO₂ charges.
Urban time windows are conservatively enforced over the complete model tour
(including the Direct trunk). Work authorization and current street rules
remain unchanged. Routed km, tours and stops drive the hypothetical charges;
fallback formula estimates are flagged. All scenario controls reset to the
baseline defaults and no customers are deleted.
