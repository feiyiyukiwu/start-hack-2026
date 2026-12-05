"""Vehicle table. CST rates and our own assumptions live in separate files and
are merged here, so the origin of every column stays visible.

    <repo>/data/cst_vehicles.csv           payload, CHF/km, CHF/h  (CST data pack, 6 trucks and vans)
    Prototype/data/vehicle_assumptions.csv floor capacity (EUP and roll containers), city speed, flags,
                                           and whole rows for vehicles CST does not cover (e-cargo bike, e-truck 7.5 t)
"""
from __future__ import annotations

import csv
from dataclasses import dataclass
from pathlib import Path
from typing import Dict

from .params import CST_DIR, PROTOTYPE_DIR

CST_VEHICLES_FILE = CST_DIR / "cst_vehicles.csv"
ASSUMED_VEHICLES_FILE = PROTOTYPE_DIR / "data" / "vehicle_assumptions.csv"
E_CARGO_BIKE = "E-cargo bike"


@dataclass(frozen=True)
class Vehicle:
    name: str
    payload_t: float
    variable_chf_km: float
    fixed_chf_h: float  # includes the driver (CST or assumed); 0 for the bike, whose hourly cost is staff + bike cost
    floor_eup: float
    floor_roll_containers: float
    city_kmh: float
    diesel: bool
    congestion: bool
    electric: bool
    hgv: bool  # heavier than 3.5 t: night-driving ban applies


def _rows(path: Path):
    if not path.exists():
        raise FileNotFoundError(f"vehicle file not found: {path}")
    with path.open(newline="", encoding="utf-8") as f:
        yield from csv.DictReader(f)


def load_vehicles(cst_file: Path = CST_VEHICLES_FILE,
                  assumed_file: Path = ASSUMED_VEHICLES_FILE) -> Dict[str, Vehicle]:
    cst = {r["name"].strip(): r for r in _rows(cst_file)}
    vehicles: Dict[str, Vehicle] = {}
    for r in _rows(assumed_file):
        name = r["name"].strip()
        c = cst.get(name)
        # CST rate wins; a vehicle may not carry the same value in both files
        for col in ("payload_t", "variable_chf_km", "fixed_chf_h"):
            if c is not None and r[col].strip():
                raise ValueError(f"{name!r}: {col} given both as CST data and as assumption")
        src = c if c is not None else r
        if c is None and not (r["payload_t"].strip() and r["variable_chf_km"].strip()):
            raise ValueError(f"{name!r}: not in CST data, so payload_t and variable_chf_km are required")
        vehicles[name] = Vehicle(
            name=name,
            payload_t=float(src["payload_t"]),
            variable_chf_km=float(src["variable_chf_km"]),
            fixed_chf_h=float(c["fixed_chf_h"]) if c is not None else float(r["fixed_chf_h"].strip() or 0),
            floor_eup=float(r["floor_eup"]),
            floor_roll_containers=float(r["floor_roll_containers"]),
            city_kmh=float(r["city_kmh"]),
            diesel=r["diesel"].strip() == "1",
            congestion=r["congestion"].strip() == "1",
            electric=r["electric"].strip() == "1",
            hgv=r["hgv"].strip() == "1",
        )
    unknown = set(cst) - set(vehicles)
    if unknown:
        raise ValueError(f"CST vehicles without assumptions row: {sorted(unknown)}")
    return vehicles
