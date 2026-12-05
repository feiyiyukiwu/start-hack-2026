"""Fetch delivery customers for one Zurich district from OpenStreetMap and cache them.

Run once (needs network and osmnx, see Prototype/requirements.txt), from Prototype/:
    ../.venv/bin/python tools/fetch_customers.py                 # default: Kreis 4 + Kreis 5
    ../.venv/bin/python tools/fetch_customers.py --district "Kreis 1" --district "Kreis 2"

Writes, under Prototype/data/public/:
    customers_<slug>.csv      osm_id, name, category, lat, lon   (one row per customer)
    district_<slug>.geojson   the district polygon(s)
The main model only reads these cached files, so the demo runs offline.
Data (c) OpenStreetMap contributors, ODbL.
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
import warnings
from pathlib import Path

PROTOTYPE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROTOTYPE_DIR))

from src.customers import CUSTOMER_TAGS, district_slug, public_files  # noqa: E402

DEFAULT_DISTRICTS = ["Kreis 4", "Kreis 5"]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--district", action="append", help="Zurich district name, repeatable (default: Kreis 4, Kreis 5)")
    args = ap.parse_args()
    districts = args.district or DEFAULT_DISTRICTS

    warnings.filterwarnings("ignore")
    import osmnx as ox  # imported here so the rest of the prototype never needs it
    from shapely.ops import unary_union

    ox.settings.cache_folder = str(PROTOTYPE_DIR / "outputs" / "osmnx_cache")  # git-ignored

    gdfs = [ox.geocode_to_gdf(f"{d}, Zürich, Switzerland") for d in districts]
    for d, g in zip(districts, gdfs):
        print(f"{d}: OSM relation {g.osm_id.iloc[0]} ({g.display_name.iloc[0]})")
    polygon = unary_union([g.geometry.iloc[0] for g in gdfs])

    feats = ox.features_from_polygon(polygon, {k: sorted(v) for k, v in CUSTOMER_TAGS.items()})
    rows, seen = [], set()
    for (el_type, osm_id), f in feats.iterrows():
        category = None
        for key, values in CUSTOMER_TAGS.items():
            val = f.get(key)
            if isinstance(val, str) and val in values:
                category = val
                break
        if category is None:
            continue
        pt = f.geometry if f.geometry.geom_type == "Point" else f.geometry.representative_point()
        if not polygon.contains(pt):
            continue
        key = f"{el_type}/{osm_id}"
        if key in seen:
            continue
        seen.add(key)
        name = f.get("name")
        rows.append({"osm_id": key, "name": name if isinstance(name, str) else "(unnamed)",
                     "category": category, "lat": round(pt.y, 7), "lon": round(pt.x, 7)})
    rows.sort(key=lambda r: r["osm_id"])

    csv_path, geo_path = public_files(district_slug(districts))
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=["osm_id", "name", "category", "lat", "lon"])
        w.writeheader()
        w.writerows(rows)
    geo = {"type": "FeatureCollection",
           "features": [{"type": "Feature", "properties": {"district": d, "osm_id": int(g.osm_id.iloc[0])},
                         "geometry": json.loads(g.geometry.to_json())["features"][0]["geometry"]}
                        for d, g in zip(districts, gdfs)],
           "license": "Data (c) OpenStreetMap contributors, ODbL"}
    geo_path.write_text(json.dumps(geo), encoding="utf-8")
    counts = {}
    for r in rows:
        counts[r["category"]] = counts.get(r["category"], 0) + 1
    print(f"{len(rows)} customers -> {csv_path.relative_to(PROTOTYPE_DIR)}")
    print("by category: " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items(), key=lambda t: -t[1])))


if __name__ == "__main__":
    main()
