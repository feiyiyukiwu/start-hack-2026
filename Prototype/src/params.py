"""Load model parameters, keeping CST data and our own assumptions apart.

Every parameter is one row of a CSV file with the columns
    name, value, unit, source, note
where `source` is the place the value comes from (CST data pack sheet,
OSM query, BFS table, our estimate, ...). Only two files are read:

    <repo>/data/cst_parameters.csv       values taken from the CST data pack / handbook
    Prototype/data/assumptions.csv       everything we assume ourselves

The CST originals live only in <repo>/data/ (the single source); treat them as read-only.
A name may appear in only one of the two files, so nothing is mixed silently.
"""
from __future__ import annotations

import csv
from dataclasses import dataclass
from pathlib import Path
from typing import Dict

PROTOTYPE_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = PROTOTYPE_DIR.parent

# CST data: single source at the repo root, read-only
CST_DIR = REPO_ROOT / "data"
CST_DATA_PACK = CST_DIR / "2_Data_Pack" / "CST_Case_Data_Pack_START_Hack_2026_EN.xlsx"
CST_HANDBOOK = CST_DIR / "1_Read_me_first" / "CST_Case_Handbuch_START_Hack_2026_EN.pdf"
CST_FILE = CST_DIR / "cst_parameters.csv"

# Our own assumptions
ASSUMPTIONS_FILE = PROTOTYPE_DIR / "data" / "assumptions.csv"

COLUMNS = ["name", "value", "unit", "source", "note"]


@dataclass(frozen=True)
class Param:
    name: str
    value: float
    unit: str
    origin: str  # "CST" or "ASSUMPTION"
    source: str
    note: str = ""


def _read(path: Path, origin: str) -> Dict[str, Param]:
    if not path.exists():
        return {}
    params: Dict[str, Param] = {}
    with path.open(newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        missing = set(COLUMNS) - set(reader.fieldnames or [])
        if missing:
            raise ValueError(f"{path}: missing columns {sorted(missing)}")
        for line, row in enumerate(reader, start=2):
            name = row["name"].strip()
            if not name:
                continue
            if name in params:
                raise ValueError(f"{path}:{line}: duplicate parameter {name!r}")
            if not row["source"].strip():
                raise ValueError(f"{path}:{line}: {name!r} has no source")
            try:
                value = float(row["value"])
            except ValueError:
                raise ValueError(f"{path}:{line}: {name!r} value {row['value']!r} is not a number")
            params[name] = Param(name, value, row["unit"].strip(), origin,
                                 row["source"].strip(), row["note"].strip())
    return params


def load_params() -> Dict[str, Param]:
    """Return all parameters by name, each tagged CST or ASSUMPTION."""
    cst = _read(CST_FILE, "CST")
    own = _read(ASSUMPTIONS_FILE, "ASSUMPTION")
    clash = sorted(set(cst) & set(own))
    if clash:
        raise ValueError(f"defined both as CST data and as assumption: {clash}")
    return {**cst, **own}
