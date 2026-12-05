"""Build the website's workbook data from the stored tables (Prototype/data/workbook/*.csv).

    python3 tools/build_web_data.py            (run from Prototype/)

Writes Website/js/data/workbook.js. Only districts whose status is `active` in
data/workbook/districts.csv are written. Hidden districts (Kreis 1 for now) stay in the CSV
tables but never reach the browser: not in the markers, the customer list, the demand totals,
the hub distances or the rankings.

To switch a district on later: set its status to `active` in districts.csv and run this script
again. No Excel re-import and no other change is needed.

The website loads workbook.js after the older OSM data (geo.js, params.js) and overrides:
  - CST_DATA.customers   -> the workbook's restaurants and supermarkets of the active districts
  - CST_DATA.categories  -> 'restaurant' and 'supermarket' demand and windows from the workbook
  - hub_lat/hub_lon, hub_edge_lat/hub_edge_lon -> the two rank-1 hubs of the workbook
"""
from __future__ import annotations

import csv
import json
import re
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "workbook"
OUT = ROOT.parent / "Website" / "js" / "data" / "workbook.js"
SRC = "Hack_locations_Hub_optimization_cleaned.xlsx"
EXCLUDED_HUBS = {"IC3"}  # Druckzentrum Zuerich (inner city #2): dropped by team decision, stays in the CSVs
BASIS = "workbook estimate (OSM-based customer list, demand model of the workbook)"

# hub text that mixes in figures computed on the full workbook demand base is not shown
BLENDED = re.compile(r"km|\bmin\b|%|CHF|demand|average day|peak|pallet|tours|vehicles|Kreis 1|Altstadt|Kreis \d\s*/", re.I)


def read(name):
    with open(DB / name, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def f(v, default=None):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def i(v):
    x = f(v)
    return None if x is None else int(x)


def window(txt):
    m = re.match(r"(\d{1,2}):(\d{2})\D+(\d{1,2}):(\d{2})", txt or "")
    return (int(m[1]) + int(m[2]) / 60, int(m[3]) + int(m[4]) / 60) if m else (None, None)


def hhmm(h):
    return f"{int(h):02d}:{int(round((h - int(h)) * 60)):02d}"


def main():
    districts = read("districts.csv")
    active = sorted(int(d["kreis"]) for d in districts if d["status"].strip().lower() == "active")
    if not active:
        raise SystemExit("no active district in districts.csv")
    act = set(active)
    dnames = {int(d["kreis"]): d["name"] for d in districts}

    rest = [r for r in read("restaurants.csv") if int(r["kreis"]) in act]
    sm = [r for r in read("supermarkets.csv") if int(r["kreis"]) in act]
    rest_all = {r["id"]: r for r in read("restaurants.csv")}
    sm_all = {r["id"]: r for r in read("supermarkets.csv")}

    mean_r = sum(f(r["eup_day"]) for r in rest) / len(rest)
    mean_s = sum(f(r["eup_day"]) for r in sm) / len(sm)

    # ---- customers: [lat, lon, category, name, demand factor vs category mean]
    tuples, detail = [], []
    for kind, rows, mean in (("supermarket", sm, mean_s), ("restaurant", rest, mean_r)):
        for r in rows:
            name = r["branch"] if kind == "supermarket" else r["name"]
            tuples.append([f(r["lat"]), f(r["lon"]), kind, name, round(f(r["eup_day"]) / mean, 4)])
            d = {
                "id": r["id"], "kind": kind, "name": name, "kreis": int(r["kreis"]), "address": r["full_address"],
                "type": r["type"] if kind == "restaurant" else r["store_format"],
                "eup_day": round(f(r["eup_day"]), 3), "window": r["preferred_window"],
                "per_week_separate": f(r.get("separate_deliveries_week") or r.get("deliveries_week")),
                "per_week_bundled": f(r.get("bundled_deliveries_week")),
                "carrier": r["load_carrier"], "vehicle": r["suitable_vehicle"],
                "refrigerated": r["refrigerated"], "loading": r.get("loading_access") or r.get("loading_facilities"),
                "restriction": r["delivery_time_restriction"],
            }
            if kind == "supermarket":
                d["brand"] = r["brand"]
            detail.append(d)

    # ---- demand summary (active districts only)
    ids = {d["id"] for d in detail}
    by_kreis = {}
    for d in detail:
        k = by_kreis.setdefault(d["kreis"], {"kreis": d["kreis"], "supermarkets": 0, "restaurants": 0, "eup_supermarkets": 0.0, "eup_restaurants": 0.0})
        if d["kind"] == "supermarket":
            k["supermarkets"] += 1
            k["eup_supermarkets"] += d["eup_day"]
        else:
            k["restaurants"] += 1
            k["eup_restaurants"] += d["eup_day"]
    kreis_rows = [dict(v, eup_total=round(v["eup_supermarkets"] + v["eup_restaurants"], 2),
                       eup_supermarkets=round(v["eup_supermarkets"], 2), eup_restaurants=round(v["eup_restaurants"], 2))
                  for _, v in sorted(by_kreis.items())]
    eup_s = sum(d["eup_day"] for d in detail if d["kind"] == "supermarket")
    eup_r = sum(d["eup_day"] for d in detail if d["kind"] == "restaurant")
    pk = {r["name"]: f(r["value"]) for r in read("demand_peak_factors.csv")}
    peak = eup_s * pk["peak_weekday_factor_supermarket"] * pk["peak_month_factor_supermarket"] \
        + eup_r * pk["peak_weekday_factor_restaurant"] * pk["peak_month_factor_restaurant"]
    brands = {}
    for r in sm:
        b = brands.setdefault(r["brand"], {"brand": r["brand"], "stores": 0, "eup_day": 0.0})
        b["stores"] += 1
        b["eup_day"] += f(r["eup_day"])
    types = {}
    for r in rest:
        t = types.setdefault(r["type"], {"type": r["type"], "count": 0, "eup_day": 0.0})
        t["count"] += 1
        t["eup_day"] += f(r["eup_day"])
    carriers = {}
    for d in detail:
        c = carriers.setdefault(d["carrier"], {"carrier": d["carrier"], "customers": 0, "eup_day": 0.0})
        c["customers"] += 1
        c["eup_day"] += d["eup_day"]
    sep_week = sum(d["per_week_separate"] or 0 for d in detail)
    bun_week = sum((d["per_week_bundled"] if d["per_week_bundled"] is not None else d["per_week_separate"]) or 0 for d in detail if d["kind"] == "restaurant")
    # supermarkets are delivered by one profile only (separate = bundled in the workbook)
    bun_week += sum(d["per_week_separate"] or 0 for d in detail if d["kind"] == "supermarket")
    summary = {
        "customers": len(detail), "supermarkets": len(sm), "restaurants": len(rest),
        "eup_day": round(eup_s + eup_r, 2), "eup_supermarkets": round(eup_s, 2), "eup_restaurants": round(eup_r, 2),
        "eup_week": round(sum(f(r["eup_week"]) for r in rest + sm), 1), "peak_eup_day": round(peak, 1),
        "peak_ratio": round(peak / (eup_s + eup_r), 3),
        "deliveries_day_separate": round(sep_week / 7, 1), "deliveries_day_bundled": round(bun_week / 7, 1),
        "by_kreis": kreis_rows,
        "brands": sorted(({"brand": b["brand"], "stores": b["stores"], "eup_day": round(b["eup_day"], 2)} for b in brands.values()), key=lambda x: -x["eup_day"]),
        "restaurant_types": sorted(({"type": t["type"], "count": t["count"], "eup_day": round(t["eup_day"], 2)} for t in types.values()), key=lambda x: -x["count"]),
        "load_carriers": sorted(({"carrier": c["carrier"], "customers": c["customers"], "eup_day": round(c["eup_day"], 2)} for c in carriers.values()), key=lambda x: -x["customers"]),
        "top_supermarkets": [{"name": d["name"], "kreis": d["kreis"], "eup_day": d["eup_day"]} for d in sorted((d for d in detail if d["kind"] == "supermarket"), key=lambda d: -d["eup_day"])[:8]],
        "top_restaurants": [{"name": d["name"], "kreis": d["kreis"], "type": d["type"], "eup_day": d["eup_day"]} for d in sorted((d for d in detail if d["kind"] == "restaurant"), key=lambda d: -d["eup_day"])[:8]],
    }

    # ---- categories (demand per customer = mean of the active customers; the factor above restores each customer)
    sm_w = [window(r["preferred_window"]) for r in sm]
    cats = {
        "restaurant": {"eup_per_day": round(mean_r, 4), "window_start_h": 5.0, "window_end_h": 10.5,
                       "source": f"{SRC}, sheets 'Restaurant Delivery Profiles' and 'Delivery Time Optimization'; {BASIS}",
                       "note": f"mean of {len(rest)} restaurants in Kreis {'/'.join(map(str, active))}; each restaurant keeps its own demand (factor); delivery windows 05:00-10:30"},
        "supermarket": {"eup_per_day": round(mean_s, 4), "window_start_h": min(w[0] for w in sm_w), "window_end_h": max(w[1] for w in sm_w),
                        "source": f"{SRC}, sheet 'Supermarket Delivery Profiles'; {BASIS}",
                        "note": f"mean of {len(sm)} branches in Kreis {'/'.join(map(str, active))}; each branch keeps its own demand (factor); delivery window 04:30-10:00"},
    }

    # ---- hubs
    hubs_db = read("hubs.csv")
    hk = read("hub_kreis_metrics.csv")
    dist = read("customer_hub_distances.csv")
    eup_of = {d["id"]: d["eup_day"] for d in detail}
    hubs = []
    for h in hubs_db:
        hid = h["hub_id"]
        if hid in EXCLUDED_HUBS:
            continue
        rows =[r for r in dist if r["hub_id"] == hid and r["customer_id"] in eup_of]
        w = sum(eup_of[r["customer_id"]] for r in rows)
        km = sum(eup_of[r["customer_id"]] * f(r["km"]) for r in rows) / w
        mn = sum(eup_of[r["customer_id"]] * f(r["min_adjusted"]) for r in rows) / w
        within10 = sum(eup_of[r["customer_id"]] for r in rows if f(r["min_adjusted"]) <= 10) / w
        per_k = [{"kreis": int(r["kreis"]), "dw_km": round(f(r["dw_km"]), 2), "dw_min": round(f(r["dw_min_adjusted"]), 1),
                  "route_primary_min": round(f(r["route_primary_min"]), 1) if r["route_primary_min"] else None,
                  "route_alt_min": round(f(r["route_alt_min"]), 1) if r["route_alt_min"] else None,
                  "route_main_road": r["route_main_road"] or None}
                 for r in hk if r["hub_id"] == hid and int(r["kreis"]) in act]
        cap = f(h["daily_eup_capacity"])
        keep = lambda txt: [x.strip() for x in (txt or "").split(" | ") if x.strip() and not BLENDED.search(x)]
        strip = lambda x: re.sub(r"^[+−•\-]\s*", "", x)
        hubs.append({
            "id": hid, "name": h["name"], "category": h["category"], "rank": int(h["rank_in_category"]),
            "score": round(f(h["weighted_score"]), 2), "address": h["address"], "postal_code": h["postal_code"], "city": h["city"],
            "district_note": h["district_note"] or None, "lat": f(h["lat"]), "lon": f(h["lon"]),
            "area_m2": f(h["available_area_m2"]), "min_lettable_m2": f(h["min_lettable_m2"]),
            "rent_chf_m2_year": f(h["rent_chf_m2_year"]), "rent_note": h["rent_note"] or None,
            "available_from": h["available_from"] or None, "lease_term": h["lease_term"] or None,
            "floor": h["floor_level"] or None, "clear_height_m": f(h["clear_height_m"]), "floor_load_t_m2": f(h["floor_load_t_m2"]),
            "loading": h["loading_facilities"] or None, "truck_access": h["truck_access"] or None, "van_access": h["van_access"] or None,
            "staging": h["staging_parking"] or None, "operating_hours": h["operating_hour_restrictions"] or None,
            "cst_link": h["cst_network_link"] or None, "capacity_eup_day": cap,
            "capacity_vs_avg_day": round(cap / summary["eup_day"], 2), "capacity_vs_peak_day": round(cap / summary["peak_eup_day"], 2),
            "accessibility_score": round(f(h["accessibility_score"]), 1), "feasibility_score": f(h["feasibility_score"]),
            "access_verified": h["access_verified"], "evaluation_note": h["evaluation_note"] or None,
            "window_feasibility": h["window_feasibility"] or None, "equipment": h["equipment_needed"] or None,
            "future_risks": h["future_risks"] or None, "backup_hub": h["backup_hub"] or None,
            "verification": h["verification_status"] or None, "source_link": h["source_link"] or None, "source_note": h["source_description"] or None,
            "pros": [strip(x) for x in keep(h["pros"])], "cons": [strip(x) for x in keep(h["cons"])], "conditions": [strip(x) for x in keep(h["conditions"])],
            "dw_km": round(km, 2), "dw_min": round(mn, 1), "share_within_10min": round(within10, 3), "by_kreis": per_k,
        })

    # ---- params override: rank-1 hubs are the website's two default hubs
    top = {h["category"]: h for h in hubs if h["rank"] == 1}
    ic, ce = top["Inner city"], top["City edge"]
    src = f"{SRC}, sheets 'Hub Candidates' and 'Hub Scoring & Sensitivity' (rank 1 of its group); workbook geocoding"
    params = {
        "hub_lat": {"value": ic["lat"], "origin": "ASSUMPTION", "source": src, "note": f"inner-city hub: {ic['name']}, {ic['address']}"},
        "hub_lon": {"value": ic["lon"], "origin": "ASSUMPTION", "source": src, "note": f"inner-city hub: {ic['name']}"},
        "hub_edge_lat": {"value": ce["lat"], "origin": "ASSUMPTION", "source": src, "note": f"city-edge hub: {ce['name']}, {ce['address']}"},
        "hub_edge_lon": {"value": ce["lon"], "origin": "ASSUMPTION", "source": src, "note": f"city-edge hub: {ce['name']}"},
    }

    data = {
        "source": SRC, "generated": date.today().isoformat(), "active_kreis": active,
        "districts": [{"kreis": k, "name": dnames[k]} for k in active],
        "summary": summary, "hubs": hubs, "detail": detail,
        "seasonality": [s for s in read("demand_seasonality.csv")],
        "note_ranking": "Ranking and score are taken as is from the workbook (base weights).",
    }
    # the seasonality table carries no district data, but keep numbers clean
    for s in data["seasonality"]:
        s["supermarket_factor"], s["restaurant_factor"] = f(s["supermarket_factor"]), f(s["restaurant_factor"])

    js = ("// GENERATED by Prototype/tools/build_web_data.py from Prototype/data/workbook/*.csv. Do not edit by hand.\n"
          f"// Active districts: Kreis {', '.join(map(str, active))}. Hidden districts are not in this file. CST project data: keep local.\n"
          "window.CST_DATA = window.CST_DATA || {};\n"
          "window.CST_DATA.workbook = " + json.dumps(data, ensure_ascii=False, separators=(",", ":")) + ";\n"
          "window.CST_DATA.customers = " + json.dumps(tuples, ensure_ascii=False, separators=(",", ":")) + ";\n"
          "Object.keys(" + json.dumps(cats) + ").forEach(function (k) { Object.assign(window.CST_DATA.categories[k], "
          + json.dumps(cats, ensure_ascii=False) + "[k]); });\n"
          "Object.assign(window.CST_DATA.params, " + json.dumps(params, ensure_ascii=False) + ");\n")

    # leak check: nothing of a hidden district may be in the output
    hidden = [int(d["kreis"]) for d in districts if int(d["kreis"]) not in act]
    hidden_ids = {r["id"] for r in list(rest_all.values()) + list(sm_all.values()) if int(r["kreis"]) in hidden}
    for hk_ in hidden:
        assert f"Kreis {hk_}" not in js.replace(f"Kreis {hk_}0", ""), f"text 'Kreis {hk_}' found in the output"
    for hid_ in hidden_ids:
        assert f'"{hid_}"' not in js, f"hidden record {hid_} found in the output"
    for r in list(rest_all.values()) + list(sm_all.values()):
        if int(r["kreis"]) in hidden:
            assert r["full_address"] not in js and (r["lat"] not in js or r["lon"] not in js), f"hidden customer {r['id']} leaked"

    OUT.write_text(js, encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT.parent)} ({OUT.stat().st_size // 1024} KB): active Kreis {active}, "
          f"{len(sm)} supermarkets + {len(rest)} restaurants = {summary['eup_day']} EUP/day; hidden: Kreis {hidden or '-'}")
    for h in hubs:
        print(f"  {h['id']} {h['name'][:40]:40s} rank {h['rank']}  DW {h['dw_km']} km / {h['dw_min']} min  within10: {h['share_within_10min']:.0%}")


if __name__ == "__main__":
    main()
