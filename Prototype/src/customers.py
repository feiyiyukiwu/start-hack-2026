"""Delivery customers of one district and their daily demand.

Customers come from the cached OSM extract written by tools/fetch_customers.py
(Prototype/data/public/customers_<slug>.csv). Demand and delivery windows per
customer category are our ASSUMPTIONs in Prototype/data/customer_categories.csv;
every row needs a source, like the parameter files.

Pure functions only: a front end can call `build_stops` with slider values.
"""
from __future__ import annotations

import csv
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Mapping, Sequence

from .params import PROTOTYPE_DIR

PUBLIC_DIR = PROTOTYPE_DIR / "data" / "public"
CATEGORIES_FILE = PROTOTYPE_DIR / "data" / "customer_categories.csv"
DEFAULT_DISTRICT = "kreis4_5"

# OSM tags pulled by the fetch script (food & drink receivers of pallets / roll containers)
CUSTOMER_TAGS: Dict[str, set] = {
    "amenity": {"restaurant", "cafe", "bar", "fast_food", "pub"},
    "shop": {"bakery", "supermarket", "convenience", "butcher", "greengrocer", "deli", "beverages", "kiosk"},
}
CATEGORY_COLUMNS = ["category", "group", "eup_per_day", "window_start_h", "window_end_h",
                    "weight_kg", "chilled_share", "source", "note"]


@dataclass(frozen=True)
class Customer:
    osm_id: str
    name: str
    category: str
    lat: float
    lon: float


@dataclass(frozen=True)
class Category:
    name: str
    group: str  # e.g. gastronomy / retail, for reporting
    eup_per_day: float
    window_start_h: float
    window_end_h: float
    source: str
    note: str = ""
    weight_kg: float = 300.0  # per EUP
    chilled_share: float = 0.0  # share of this category's pallets that are chilled


@dataclass(frozen=True)
class Stop:
    """One delivery on the planning day (several customers' worth when drops are bundled)."""
    customer: Customer
    eup: float
    window_start_h: float
    window_end_h: float


def district_slug(districts: Sequence[str]) -> str:
    """["Kreis 4", "Kreis 5"] -> "kreis4_5"."""
    parts = [d.lower().replace("kreis", "").strip().replace(" ", "") for d in districts]
    return "kreis" + "_".join(parts) if all(p.isdigit() for p in parts) else "_".join(
        d.lower().replace(" ", "") for d in districts)


def public_files(slug: str):
    return PUBLIC_DIR / f"customers_{slug}.csv", PUBLIC_DIR / f"district_{slug}.geojson"


def load_customers(slug: str = DEFAULT_DISTRICT, path: Path = None) -> List[Customer]:
    path = path or public_files(slug)[0]
    if not path.exists():
        raise FileNotFoundError(
            f"customer cache {path} not found; build it once with: ../.venv/bin/python tools/fetch_customers.py")
    with path.open(newline="", encoding="utf-8") as f:
        return [Customer(r["osm_id"], r["name"], r["category"], float(r["lat"]), float(r["lon"]))
                for r in csv.DictReader(f)]


def load_categories(path: Path = CATEGORIES_FILE) -> Dict[str, Category]:
    if not path.exists():
        raise FileNotFoundError(f"category file not found: {path}")
    cats: Dict[str, Category] = {}
    with path.open(newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        missing = set(CATEGORY_COLUMNS) - set(reader.fieldnames or [])
        if missing:
            raise ValueError(f"{path}: missing columns {sorted(missing)}")
        for line, r in enumerate(reader, start=2):
            name = r["category"].strip()
            if not name:
                continue
            if name in cats:
                raise ValueError(f"{path}:{line}: duplicate category {name!r}")
            if not r["source"].strip():
                raise ValueError(f"{path}:{line}: category {name!r} has no source")
            try:
                eup, a, b = float(r["eup_per_day"]), float(r["window_start_h"]), float(r["window_end_h"])
                wkg, chill = float(r["weight_kg"]), float(r["chilled_share"])
            except ValueError:
                raise ValueError(f"{path}:{line}: category {name!r} has a non-numeric value")
            if eup < 0 or not 0 <= a < b <= 24 or wkg <= 0 or not 0 <= chill <= 1:
                raise ValueError(f"{path}:{line}: category {name!r}: need eup_per_day >= 0, 0 <= start < end <= 24, "
                                 "weight_kg > 0 and 0 <= chilled_share <= 1")
            cats[name] = Category(name, r["group"].strip(), eup, a, b, r["source"].strip(), r["note"].strip(),
                                  wkg, chill)
    return cats


def build_stops(customers: Sequence[Customer], categories: Mapping[str, Category],
                drop_scale: float = 1.0, eup_factor: float = 1.0) -> List[Stop]:
    """Deliveries for one planning day.

    drop_scale f >= 1 bundles f days of a customer's demand into one delivery
    every f days: each stop carries f times the daily demand and only every
    f-th customer (deterministic) is visited today. Daily volume stays the
    same, drops get bigger and stops sparser. f = 1 is daily delivery.
    `eup_factor` scales every customer's demand (volume sensitivity, 1/N for one
    of N unbundled shippers).
    """
    if not drop_scale or not math.isfinite(drop_scale) or drop_scale < 1:
        raise ValueError("drop_scale must be a number >= 1")
    stops: List[Stop] = []
    acc = 0.0
    for c in customers:
        cat = categories.get(c.category)
        if cat is None or cat.eup_per_day <= 0:
            continue
        # visit a customer when the running share crosses a whole number: exactly 1/f of them, evenly spread
        before, acc = acc, acc + 1.0 / drop_scale
        if math.floor(acc + 1e-9) > math.floor(before + 1e-9):
            stops.append(Stop(c, cat.eup_per_day * drop_scale * eup_factor, cat.window_start_h, cat.window_end_h))
    return stops


def daily_volume(customers: Sequence[Customer], categories: Mapping[str, Category]) -> float:
    """District volume in EUP/day: sum of every customer's assumed daily demand."""
    return sum(categories[c.category].eup_per_day for c in customers if c.category in categories)


def district_area_km2(slug: str = DEFAULT_DISTRICT) -> float:
    """Area of the cached district polygon(s) in km2 (local flat projection, fine at city scale)."""
    path = public_files(slug)[1]
    if not path.exists():
        return 0.0
    data = json.loads(path.read_text(encoding="utf-8"))
    total = 0.0

    def ring_area(ring) -> float:
        lat0 = sum(p[1] for p in ring) / len(ring)
        kx, ky = 111.320 * math.cos(math.radians(lat0)), 110.540
        pts = [(p[0] * kx, p[1] * ky) for p in ring]
        return abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(pts, pts[1:] + pts[:1]))) / 2

    for f in data.get("features", []):
        g = f["geometry"]
        polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"] if g["type"] == "MultiPolygon" else []
        for poly in polys:
            total += ring_area(poly[0]) - sum(ring_area(h) for h in poly[1:])
    return total


def demand_mix(customers: Sequence[Customer], categories: Mapping[str, Category]):
    """Demand-weighted average pallet weight (kg/EUP) and chilled share of the district's customers."""
    tot = w = c = 0.0
    for cu in customers:
        cat = categories.get(cu.category)
        if cat is None or cat.eup_per_day <= 0:
            continue
        tot += cat.eup_per_day
        w += cat.eup_per_day * cat.weight_kg
        c += cat.eup_per_day * cat.chilled_share
    return (w / tot, c / tot) if tot else (0.0, 0.0)
