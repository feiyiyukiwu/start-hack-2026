"""Import Hack_locations_Hub_optimization_cleaned.xlsx into the project's data store.

The workbook is the source of truth for customers (restaurants, supermarkets) and hub
candidates. This script copies the relevant sheets into plain CSV tables under
Prototype/data/workbook/ (our "database"; one row per record, every Kreis kept).

    python3 tools/import_workbook.py [path/to/workbook.xlsx]       (run from Prototype/)

Rules
- ALL districts are stored, Kreis 1 included. Nothing is dropped or altered.
- Which district the website shows is NOT decided here. See data/workbook/districts.csv
  (status active/hidden) and tools/build_web_data.py. districts.csv is created on the first
  import and never overwritten afterwards, so a re-import cannot re-hide or re-show a district.
- Hubs: the two best-ranked eligible candidates of each group (workbook 'Rank in group
  (eligible)' on sheet 'Hub Scoring & Sensitivity') are stored in hubs.csv. The workbook
  ranking is used as is; no alternative is chosen here.
- Restaurants and supermarkets are taken exactly as retained in the cleaned workbook
  (entries without an OSM street address were already removed there and are not re-added).
"""
from __future__ import annotations

import csv
import re
import sys
from pathlib import Path

import openpyxl

OUT_DIR = Path(__file__).resolve().parent.parent / "data" / "workbook"
DEFAULT_XLSX = Path.home() / "Documents" / "Hackthon 4-6 december " / "Hack_locations_Hub_optimization_cleaned.xlsx"
SRC = "Hack_locations_Hub_optimization_cleaned.xlsx"

DISTRICT_ROWS = [
    {"kreis": 1, "name": "Kreis 1 (Altstadt)", "status": "hidden",
     "note": "Stored in full, not shown on the website. Set status to active only when the team says so."},
    {"kreis": 4, "name": "Kreis 4 (Aussersihl)", "status": "active", "note": "Shown on the website."},
    {"kreis": 5, "name": "Kreis 5 (Industriequartier)", "status": "active", "note": "Shown on the website."},
]
# Postal codes of the three districts (Stadt Zürich); used only as a consistency check.
POSTAL_KREIS = {"8001": 1, "8004": 4, "8005": 5}


def sheet_rows(wb, name, id_header):
    """Rows of a sheet as dicts, header = the first row whose first cell is id_header.
    Rows stop at the first empty ID. For repeated header names the first column wins."""
    ws = wb[name]
    rows = list(ws.iter_rows(values_only=True))
    hi = next(i for i, r in enumerate(rows) if r and r[0] == id_header)
    head = rows[hi]
    out = []
    for r in rows[hi + 1:]:
        if not r or r[0] in (None, ""):
            break
        d = {}
        for h, v in zip(head, r):
            if h is None or h in d:
                continue
            d[str(h).strip()] = v
        out.append(d)
    return out


def write_csv(name, rows, cols):
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with open(OUT_DIR / name, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for r in rows:
            w.writerow(["" if r.get(c) is None else r.get(c) for c in cols])
    print(f"  {name}: {len(rows)} rows")


def num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def r6(v):
    v = num(v)
    return None if v is None else round(v, 6)


def clean(v):
    if v is None:
        return None
    return re.sub(r"\s+", " ", str(v)).strip() or None


def time_str(v):
    """Excel stores 04:49:25 as a time/timedelta; keep HH:MM."""
    if v is None:
        return None
    if hasattr(v, "hour"):
        return f"{v.hour:02d}:{v.minute:02d}"
    return clean(v)


# ------------------------------------------------------------------ customers
def build_customers(wb):
    dist = {r["Customer ID"]: r for r in sheet_rows(wb, "Customer-to-Hub Distances", "Customer ID")}
    load = {r["Customer ID"]: r for r in sheet_rows(wb, "Vehicle & Load Carrier Req.", "Customer ID")}
    acc = {r["Customer ID"]: r for r in sheet_rows(wb, "Customer Accessibility", "Customer ID")}

    def common(cid):
        d, l, a = dist[cid], load[cid], acc[cid]
        return {
            "eup_day": r6(d["Daily EUP"]),
            "delivery_period": clean(d["Delivery period"]),
            "refrigerated": clean(d["Refrigerated delivery"]),
            "access_zone": clean(a["Zone / access class"]),
            "pedestrian_zone": clean(a["Pedestrian zone"]),
            "delivery_time_restriction": clean(a["Delivery time restriction"]),
            "loading_bay": clean(a["Loading bay"]),
            "parking_unloading": clean(a["Parking & unloading"]),
            "vehicle_weight_restriction": clean(a["Vehicle weight restriction"]),
            "suitable_e_van": clean(a["Suitable for electric van"]),
            "suitable_cargo_bike": clean(a["Suitable for cargo bike"]),
            "eup_per_delivery": r6(l["EUP per delivery"]),
            "roll_containers_per_delivery": r6(l["Roll containers per delivery"]),
            "cst_containers_per_delivery": num(l["CST containers required (per delivery)"]),
            "load_carrier": clean(l["Most suitable load carrier"]),
            "suitable_vehicle": clean(l["Suitable vehicle"]),
            "load_carrier_reason": clean(l["Reasoning"]),
        }

    # --- restaurants
    rest = sheet_rows(wb, "Restaurant Database", "Restaurant ID")
    prof = {r["Restaurant ID"]: r for r in sheet_rows(wb, "Restaurant Delivery Profiles", "Restaurant ID")}
    dem = {r["Restaurant ID"]: r for r in sheet_rows(wb, "Restaurant Product Demand", "Restaurant ID")}
    r_rows = []
    for r in rest:
        cid = r["Restaurant ID"]
        p, dm = prof[cid], dem[cid]
        row = {
            "id": cid, "name": clean(r["Restaurant name"]), "kreis": int(r["Kreis"]),
            "street": clean(r["Street"]), "street_number": clean(r["Street number"]),
            "postal_code": clean(r["Postal code"]), "city": "Zürich", "full_address": clean(r["Full address"]),
            "lat": r6(r["Latitude"]), "lon": r6(r["Longitude"]),
            "type": clean(r["Restaurant type"]), "cuisine_group": clean(r["Cuisine group"]),
            "seats": num(r["Estimated seating capacity"]), "covers_day": num(r["Estimated daily customers (covers)"]),
            "opening_days_week": num(r["Opening days / week"]), "opening_hours": clean(r["Opening hours"]),
            "rank_overall": num(r["Rank overall"]), "rank_in_kreis": num(r["Rank in Kreis"]),
            "eup_week": r6(p["EUP / week"]), "chilled_frozen_eup_day": r6(dm["Chilled+frozen EUP / day"]),
            "separate_deliveries_week": r6(p["Separate deliveries / week"]),
            "bundled_deliveries_week": r6(p["Bundled deliveries / week"]),
            "preferred_days": clean(p["Preferred delivery days"]), "preferred_window": clean(p["Preferred time window"]),
            "window_start_h": num(p["Window start (h)"]), "early_morning_required": clean(p["Early-morning delivery required"]),
            "same_day_replenishment": clean(p["Same-day replenishment needed"]),
            "recommended_frequency": clean(p["Recommended delivery frequency"]),
            "delivery_zone": clean(p["Zone"]), "loading_access": clean(r["Loading access"]),
            "source": clean(r["Source"]), "confidence": clean(r["Confidence"]),
        }
        row.update(common(cid))
        r_rows.append(row)

    # --- supermarkets
    sm = sheet_rows(wb, "Supermarket Database", "Store ID")
    sprof = {r["Store ID"]: r for r in sheet_rows(wb, "Supermarket Delivery Profiles", "Store ID")}
    sdem = {r["Store ID"]: r for r in sheet_rows(wb, "Supermarket Product Demand", "Store ID")}
    s_rows = []
    for r in sm:
        cid = r["Store ID"]
        p, dm = sprof[cid], sdem[cid]
        street = clean(r["Street"])
        no = clean(r["Street number"])
        brand = clean(r["Brand"])
        row = {
            "id": cid, "brand": brand, "name": clean(r["Store name"]),
            "branch": " ".join(x for x in (brand, street, no) if x),
            "kreis": int(r["Kreis"]), "street": street, "street_number": no,
            "postal_code": clean(r["Postal code"]), "city": "Zürich", "full_address": clean(r["Full address"]),
            "lat": r6(r["Latitude"]), "lon": r6(r["Longitude"]),
            "store_format": clean(r["Store format"]), "format_group": clean(dm["Format group"]),
            "sales_area_m2": num(r["Sales area used (m²)"]), "loading_facilities": clean(r["Loading facilities"]),
            "opening_hours": clean(r["Opening hours (OSM)"]), "opening_days_week": num(r["Opening days / week"]),
            "rank_overall": num(r["Rank overall"]), "rank_in_brand": num(r["Rank in brand"]), "rank_in_kreis": num(r["Rank in Kreis"]),
            "eup_week": r6(p["Total EUP per week"]), "deliveries_week": r6(p["Deliveries per week"]),
            "deliveries_day": r6(p["Deliveries per day"]), "delivery_profile": clean(p["Delivery profile"]),
            "preferred_days": clean(p["Preferred delivery days"]), "preferred_window": clean(p["Preferred time window"]),
            "window_start_h": num(p["Window start (h)"]), "delivery_zone": clean(p["Zone"]),
            "fresh_frequency": clean(p["Fresh delivery frequency"]), "chilled_frequency": clean(p["Chilled delivery frequency"]),
            "frozen_frequency": clean(p["Frozen delivery frequency"]),
            "source": clean(r["Source"]), "confidence": clean(r["Confidence"]),
        }
        row.update(common(cid))
        s_rows.append(row)
    return r_rows, s_rows, dist


# ------------------------------------------------------------------ hubs
def split_items(ws_rows, start_label, stop_labels, col):
    items = []
    on = False
    for r in ws_rows:
        a = r[0]
        if a == start_label:
            on = True
            continue
        if on and a in stop_labels:
            break
        if on and isinstance(a, str) and re.match(r"^\d+\.$", a) and r[col]:
            items.append(clean(r[col]))
    return items


def build_hubs(wb, dist):
    cand = {r["Hub ID"]: r for r in sheet_rows(wb, "Hub Candidates", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}
    score = {r["Hub ID"]: r for r in sheet_rows(wb, "Hub Scoring & Sensitivity", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}
    cost = {r["Hub ID"]: r for r in sheet_rows(wb, "Hub Rental & Operating Costs", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}
    accs = {r["Hub ID"]: r for r in sheet_rows(wb, "Accessibility Assessment", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}
    wins = {r["Hub ID"]: r for r in sheet_rows(wb, "Delivery Time Optimization", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}
    dw = {r["Hub ID"]: r for r in sheet_rows(wb, "Demand-Weighted Optimization", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}
    rdis = {r["Hub ID"]: r for r in sheet_rows(wb, "Route Disruption Analysis", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}
    hdis = {r["Hub ID"]: r for r in sheet_rows(wb, "Hub Disruption Analysis", "Hub ID") if str(r["Hub ID"]).startswith(("IC", "CE"))}

    # ranking of all candidates (kept as is)
    ranking = []
    for hid, s in score.items():
        c = cost[hid]
        ranking.append({
            "hub_id": hid, "property": clean(s["Property"]), "group": clean(s["Group"]),
            "eligible": clean(s["Eligible to win"]), "critical_blocker": clean(s["Critical blocker"]),
            "capacity_check": clean(s["Capacity check"]), "weighted_score": r6(s["Weighted score – base"]),
            "rank_in_group": clean(s["Rank in group (eligible)"]),
            "ranking_basis": "workbook base weights; demand basis Kreis 1+4+5 (826.8 EUP/day)",
        })
    selected = [r["hub_id"] for r in ranking if str(r["rank_in_group"]) in ("1", "2")]
    assert len(selected) == 4, selected

    # pros / cons / conditions of the two winners (sheet 'Selected Hubs Pros & Cons')
    pc_rows = list(wb["Selected Hubs Pros & Cons"].iter_rows(values_only=True))
    winners = {"IC1": 1, "CE1": 2}  # column of the hub in that sheet
    pros, cons, conds, verdict = {}, {}, {}, {}
    for hid, col in winners.items():
        pros[hid] = split_items(pc_rows, "PROS", {"CONS"}, col)
        cons[hid] = split_items(pc_rows, "CONS", {"CONDITIONS BEFORE SIGNING"}, col)
        conds[hid] = split_items(pc_rows, "CONDITIONS BEFORE SIGNING", {"VERDICT"}, col)
        verdict[hid] = next((clean(r[col]) for r in pc_rows if r[0] == "Recommendation"), None)

    hubs = []
    for hid in selected:
        c, s, k, a, w, d, rd, hd = cand[hid], score[hid], cost[hid], accs[hid], wins[hid], dw[hid], rdis.get(hid, {}), hdis.get(hid, {})
        addr = clean(c["Address"])
        m = re.search(r"\b(\d{4})\s+([^(,]+?)(?:\s*\(|$)", addr or "")
        hubs.append({
            "hub_id": hid, "name": clean(c["Property"]), "category": clean(c["Group"]),
            "rank_in_category": int(s["Rank in group (eligible)"]), "weighted_score": r6(s["Weighted score – base"]),
            "eligible": clean(s["Eligible to win"]), "address": addr,
            "postal_code": m.group(1) if m else None, "city": clean(m.group(2)) if m else None,
            "district_note": next((x for x in re.findall(r"\(([^)]*)\)", addr or "") if x.startswith("Kreis")), None),
            "lat": r6(c["Latitude"]), "lon": r6(c["Longitude"]),
            "available_area_m2": num(c["Available area (m²)"]), "min_lettable_m2": num(c["Minimum lettable area (m²)"]),
            "usable_share": num(c["Usable share of gross area (assumption)"]),
            "rent_chf_m2_year": num(c["Rent (CHF/m²/yr)"]), "rent_note": clean(c["Rent note"]),
            "annual_rent_chf": r6(k["Annual rent (CHF)"]), "area_rented_m2": r6(k["Area rented (m²)"]),
            "rent_status": clean(k["Rent status"]),
            "available_from": clean(c["Available from"]), "lease_term": clean(c["Lease term / security"]),
            "floor_level": clean(c["Floor / level"]), "clear_height_m": num(c["Clear height (m)"]),
            "floor_load_t_m2": num(c["Floor load (t/m²)"]), "loading_facilities": clean(c["Ramp / lift / loading"]),
            "truck_access": clean(a["Truck access (18 t)"]), "van_access": clean(a["Van access"]),
            "staging_parking": clean(a["Staging / parking"]), "operating_hour_restrictions": clean(a["Operating-hour restrictions"]),
            "cst_network_link": clean(c["CST network link (SUG)"]),
            "daily_eup_capacity": r6(k["Daily EUP capacity"]), "capacity_check": clean(k["Capacity check"]),
            "peak_day_check": clean(k["Peak-day check"]), "equipment_needed": clean(k["Equipment & infrastructure needed"]),
            "hub_opex_day_excl_rent_chf": r6(k["Hub opex/day excl. rent (CHF)"]),
            "accessibility_score": r6(a["Accessibility score"]), "physical_score": num(a["Physical score"]),
            "legal_score": num(a["Legal score"]), "operational_score": num(a["Operational score"]),
            "access_verified": clean(a["Access verified (Y/N)"]), "main_access_road": clean(a["Main access road (OSRM → Kreis 1)"]),
            "feasibility_score": num(s["Feasibility base (1–10)"]), "resilience_score": r6(s["Resilience (route + hub)"]),
            "evaluation_note": clean(s["Feasibility rationale"]),
            "window_feasibility": clean(w["Window feasibility"]),
            "vehicles_early_wave": num(w["Vehicles – early wave (S)"]), "vehicles_morning_wave": num(w["Vehicles – morning wave (R)"]),
            "vehicles_afternoon_wave": num(w["Vehicles – afternoon wave"]),
            "future_risks": clean(hd.get("Future risks (construction, regulation, development)")),
            "backup_hub": clean(hd.get("Best backup hub")), "recovery_days": num(hd.get("Recovery time (days)")),
            "verification_status": clean(c["Verification status"]), "source_link": clean(c["Source link"]),
            "source_description": clean(c["Source description"]),
            "pros": " | ".join(pros.get(hid, [])), "cons": " | ".join(cons.get(hid, [])),
            "conditions": " | ".join(conds.get(hid, [])), "verdict": verdict.get(hid),
            "source": SRC,
        })

    # per-hub, per-Kreis metrics straight from the workbook (K1 kept here, never shown unless active)
    hk = []
    for hid in selected:
        d, rd = dw[hid], rdis.get(hid, {})
        for k in (1, 4, 5):
            hk.append({
                "hub_id": hid, "kreis": k,
                "dw_km": r6(d[f"DW km – Kreis {k}"]), "dw_min_adjusted": r6(d[f"DW min adj. – Kreis {k}"]),
                "route_primary_km": r6(rd.get(f"K{k} primary km")), "route_primary_min": r6(rd.get(f"K{k} primary min")),
                "route_main_road": clean(rd.get(f"K{k} main road")),
                "route_alt_km": r6(rd.get(f"K{k} alt km")), "route_alt_min": r6(rd.get(f"K{k} alt min")),
                "route_alt_source": clean(rd.get(f"K{k} alt source")),
            })

    # customer -> hub distances for the selected hubs only
    cd = []
    for cid, r in dist.items():
        for hid in selected:
            cd.append({"customer_id": cid, "hub_id": hid, "kreis": int(r["Kreis"]),
                       "km": r6(r[f"{hid} km"]), "min_free_flow": r6(r[f"{hid} min (free-flow)"]),
                       "min_adjusted": r6(r[f"{hid} min (adjusted)"])})
    return hubs, ranking, hk, cd


# ------------------------------------------------------------------ demand tables
def build_demand(wb):
    peak = {}
    for r in wb["Peak Demand & Seasonality"].iter_rows(values_only=True):
        if r[0] and r[1] is not None:
            peak[str(r[0])] = r[1]
    rows = [
        {"name": "peak_weekday_factor_supermarket", "value": peak["Peak weekday factor – supermarkets"], "unit": "x",
         "note": "Peak Demand & Seasonality"},
        {"name": "peak_weekday_factor_restaurant", "value": peak["Peak weekday factor – restaurants"], "unit": "x",
         "note": "Peak Demand & Seasonality"},
        {"name": "peak_month_factor_supermarket", "value": peak["Peak month factor (Dec) – supermarkets / restaurants"], "unit": "x",
         "note": "December; Peak Demand & Seasonality"},
        {"name": "peak_month_factor_restaurant", "value": None, "unit": "x", "note": "December; Peak Demand & Seasonality"},
    ]
    for r in wb["Peak Demand & Seasonality"].iter_rows(values_only=True):
        if r[0] == "Peak month factor (Dec) – supermarkets / restaurants":
            rows[2]["value"], rows[3]["value"] = r[1], r[2]
    seas = []
    ws = list(wb["Peak Demand & Seasonality"].iter_rows(values_only=True))
    for r in ws:
        if r[0] in ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"):
            seas.append({"kind": "weekday", "label": r[0], "supermarket_factor": r[1], "restaurant_factor": r[2]})
        if r[0] in ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"):
            seas.append({"kind": "month", "label": r[0], "supermarket_factor": r[1], "restaurant_factor": r[2]})
    return rows, seas


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_XLSX
    if not path.exists():
        sys.exit(f"workbook not found: {path}")
    print(f"reading {path.name}")
    wb = openpyxl.load_workbook(path, data_only=True)

    rest, sm, dist = build_customers(wb)
    hubs, ranking, hk, cd = build_hubs(wb, dist)
    peak_rows, seas = build_demand(wb)

    # checks
    for table, rows in (("restaurants", rest), ("supermarkets", sm)):
        miss = [r["id"] for r in rows if not r["full_address"] or r["lat"] is None or r["lon"] is None]
        bad_postal = [r["id"] for r in rows if POSTAL_KREIS.get(r["postal_code"]) not in (None, r["kreis"])]
        print(f"  check {table}: {len(rows)} rows, missing address/coords: {miss}, postal code not matching Kreis: {bad_postal}")
    assert len({r["id"] for r in rest + sm}) == len(rest) + len(sm)
    assert abs(sum(r["eup_day"] for r in rest + sm) - 826.782043983602) < 1e-3, "demand does not reconcile with the workbook total"

    write_csv("restaurants.csv", rest, list(rest[0].keys()))
    write_csv("supermarkets.csv", sm, list(sm[0].keys()))
    write_csv("hubs.csv", hubs, list(hubs[0].keys()))
    write_csv("hub_ranking.csv", ranking, list(ranking[0].keys()))
    write_csv("hub_kreis_metrics.csv", hk, list(hk[0].keys()))
    write_csv("customer_hub_distances.csv", cd, list(cd[0].keys()))
    write_csv("demand_peak_factors.csv", peak_rows, ["name", "value", "unit", "note"])
    write_csv("demand_seasonality.csv", seas, ["kind", "label", "supermarket_factor", "restaurant_factor"])
    dpath = OUT_DIR / "districts.csv"
    if dpath.exists():
        print("  districts.csv exists: kept as is (activation status is never overwritten)")
    else:
        write_csv("districts.csv", DISTRICT_ROWS, ["kreis", "name", "status", "note"])
    print("done. Next: python3 tools/build_web_data.py")


if __name__ == "__main__":
    main()
