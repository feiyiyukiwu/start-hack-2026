"""Places (hub and customers) taken from the OSM extract in STARTHACK/map/."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import List

from .roadnet import haversine_m

MAP_DIR = Path(__file__).resolve().parents[2] / "map"
ROADS_FILE = MAP_DIR / "zurich_roads.json"
PLACES_FILE = MAP_DIR / "zurich_places.json"

# OSM tags of places that plausibly receive pallets (hairdressers, clothes etc. do not)
CUSTOMER_AMENITIES = {"restaurant", "cafe", "fast_food", "bar", "pub"}
CUSTOMER_SHOPS = {"supermarket", "convenience", "bakery", "kiosk", "florist"}


@dataclass(frozen=True)
class Place:
    name: str
    lat: float
    lon: float
    kind: str


def load_places(path: Path = PLACES_FILE) -> List[Place]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    places = []
    for el in data.get("elements", []):
        tags = el.get("tags", {})
        pos = el if "lat" in el else el.get("center")
        if not pos:
            continue
        kind = tags.get("amenity") or tags.get("shop") or ""
        places.append(Place(tags.get("name", "(unnamed)"), pos["lat"], pos["lon"], kind))
    return places


def is_customer(p: Place) -> bool:
    return p.kind in CUSTOMER_AMENITIES or p.kind in CUSTOMER_SHOPS


def pick_stops(places: List[Place], hub: Place, count: int, radius_km: float) -> List[Place]:
    """Deterministic demo selection: customer-type places within the radius,
    spread evenly over distance from the hub (not only the nearest ones)."""
    near = sorted(
        ((haversine_m(hub.lat, hub.lon, p.lat, p.lon), p) for p in places if is_customer(p)),
        key=lambda t: t[0],
    )
    near = [p for d, p in near if d <= radius_km * 1000.0]
    if count <= 0 or not near:
        return []
    step = max(1, len(near) // count)
    return near[::step][:count]
