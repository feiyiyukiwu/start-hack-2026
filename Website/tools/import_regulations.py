"""Import the Zurich traffic-regulation workbook into the regulation database.

    python3 tools/import_regulations.py [workbook.xlsx]       (run from Website/)

Reads data/regulations/source/Zurich_Traffic_Regulations_Kreis_1_4_5.xlsx (read-only, never modified) and writes

  data/regulations/raw/<sheet>.json   every sheet, cell for cell (nothing is discarded)
  data/regulations/*.json             normalised tables: rules, time_restrictions, vehicle_classes, speed_rules,
                                      loading_zones, permits, sources, scenarios, gaps, edge_matches, unmatched
  js/data/regulations.js              what the browser loads: ALL districts that are `active` in
                                      data/sheet/districts.csv plus the national rules. Hidden districts (Kreis 1)
                                      stay in the JSON tables here and never reach the browser.

The import is idempotent: every record is keyed by its workbook ID and the output is deterministic
(no timestamps), so running it again rewrites identical files and never creates duplicates. A record that is
removed from the workbook disappears from the output; a changed record is updated in place.

Nothing is invented. Values are copied from the workbook; the only things this script adds are
  - parsed forms of the workbook text (minutes since midnight, weekday lists, district lists) next to the raw text,
  - `status`: the workbook's verification wording mapped to VERIFIED / OSM_UNVERIFIED / CONFLICT / UNVERIFIED,
  - `match`: where a rule could be tied to the drivable OSM graph used by the website (see below).

Matching rules to the road graph (Website/js/data/roads.js):
  * rules with an OSM way ID (Street_ID `osm:way:...`, or way IDs listed in the segment text): the way geometry comes
    from map/zurich_roads.json (the same OSM extract the graph was built from); every graph edge lying on the way
    (all sample points within 5 m) gets the rule, with the edge's direction relative to the way.
  * named segments between two cross streets (Langstrasse, Brauerstrasse -> Dienerstrasse): the OSM ways of that
    street between its shared vertices with the two cross streets.
  * zone rules without a perimeter (Altstadt, H1, K1, L1, C1, S1) and network-wide rules: not tied to edges. They are kept,
    flagged `needs_matching`, and the engine treats them conservatively (see Website/js/routing/regulations.js).
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import sys
from pathlib import Path

import numpy as np
import openpyxl

ROOT = Path(__file__).resolve().parent.parent          # Website/
REPO = ROOT.parent
DB = ROOT / "data" / "regulations"
SRC_DEFAULT = DB / "source" / "Zurich_Traffic_Regulations_Kreis_1_4_5.xlsx"
OUT_JS = ROOT / "js" / "data" / "regulations.js"
ROADS_JS = ROOT / "js" / "data" / "roads.js"
OSM_ROADS = REPO / "map" / "zurich_roads.json"
DISTRICTS = ROOT / "data" / "sheet" / "districts.csv"
MAPPING = DB / "vehicle_mapping.csv"

DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
DAY_ABBR = {"mo": 0, "mon": 0, "tu": 1, "tue": 1, "we": 2, "wed": 2, "th": 3, "thu": 3, "fr": 4, "fri": 4,
            "sa": 5, "sat": 5, "su": 6, "sun": 6}

STATUS = {"verified – official source": "VERIFIED", "osm data – not officially verified": "OSM_UNVERIFIED",
          "conflict – see conditions": "CONFLICT", "unverified": "UNVERIFIED"}


# ------------------------------------------------------------------ workbook-stated interpretations
# 'Conflict' rules: official sources disagree on the end of the night ban in zones K1 and L1 (22-03 / 22-05 / 22-05:30).
# The workbook instructs "use the conservative interpretation until confirmed" and lists "conservative end 05:30 for K1/L1
# until confirmed" (sheets Routing_Logic_Ready notes, Summary_and_Gaps item 4, Time_Restrictions TR010).
CONSERVATIVE_UNTIL = {"RL033": 330, "RL034": 330}
# RL046 (zero-emission heavy vehicle <= 4.25 t) "Overrides RL042" (its condition text); V13 and V11 say the exemption covers the
# Sunday/night ban, so it is applied to the Sunday ban TR013 as well.
EXEMPTIONS = {"RL046": ["RL042", "TR013"]}
# Which permit covers which rule: matched on the zone code in the permit's "Street / zone" text and the rule's name, plus the
# national permits. PM007 (general exceptional trip, reason must be shown) and PM012 (proposed, not in force) cover nothing.
PERMIT_ZONES = {"PM001": ["A1", "B1"], "PM002": ["Altstadt"], "PM003": ["C1"], "PM004": ["H1"], "PM005": ["K1", "L1"], "PM006": ["S1"]}
PERMIT_RULES = {"PM008": ["RL042", "TR013"], "PM009": ["RL044", "RL045"]}


def permit_cover(pm_id, rules):
    out = []
    for r in rules:
        name = f"{r['street_name']} {r['restriction_type']}"
        if r["id"] in PERMIT_RULES.get(pm_id, []):
            out.append(r["id"])
        elif any(z in name for z in PERMIT_ZONES.get(pm_id, [])) and ("ban" in str(r["restriction_type"]).lower() or "driving" in str(r["restriction_type"]).lower()):
            out.append(r["id"])
    return out


# ------------------------------------------------------------------ small parsers
def clean(v):
    if v is None:
        return None
    if isinstance(v, float) and v.is_integer():
        return int(v)
    if isinstance(v, str):
        v = v.strip()
        return v or None
    return v


def norm_status(s):
    s = (s or "").strip().lower().replace("-", "–")
    return STATUS.get(s, "UNVERIFIED")


def minutes(v):
    """'05:30' -> 330, '24:00' -> 1440, anything else (Unknown, 'Mo,Tu 08:30') -> None."""
    m = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*", str(v)) if v is not None else None
    return int(m[1]) * 60 + int(m[2]) if m else None


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def parse_districts(txt):
    """'Kreis 1/4' -> [1, 4]; 'All (Kreis 1, 4, 5)', 'All', 'City of Zurich' -> 'ALL'."""
    t = str(txt or "")
    if t.lower().startswith(("all", "city of zurich")):
        return "ALL"
    m = re.match(r"Kreis\s+([\d/]+)", t)
    return sorted({int(x) for x in m[1].split("/") if x}) if m else "ALL"


def day_range(a, b):
    i, j = DAY_ABBR[a.lower()[:3] if a.lower()[:3] in DAY_ABBR else a.lower()[:2]], DAY_ABBR[b.lower()[:3] if b.lower()[:3] in DAY_ABBR else b.lower()[:2]]
    return list(range(i, j + 1)) if i <= j else list(range(i, 7)) + list(range(0, j + 1))


def parse_weekdays(txt, default_from, default_until):
    """Weekday spec -> (days, day_windows, days_known).

    day_windows maps weekday -> [from, until] only where the text gives a different window for a day
    (e.g. 'Su–Th (Fr 21:30–06:30, Sa 21:30–07:30)'). days is the list of weekdays the base window applies to.
    Text that cannot be parsed ('Unknown', 'Opening hours per OSM') gives days_known=False and all seven days:
    the engine then applies the rule on every day (conservative) and flags it.
    """
    t = str(txt or "").strip()
    base = re.split(r"\(", t)[0].strip()
    m = re.fullmatch(r"([A-Za-z]{2,3})\s*[–-]\s*([A-Za-z]{2,3})", base)
    if not m:
        return list(range(7)), {}, False
    days = day_range(m[1], m[2])
    wins = {}
    for part in re.findall(r"\(([^)]*)\)", t):
        for d, a, b in re.findall(r"([A-Za-z]{2,3})\s+(\d{1,2}:\d{2})\s*[–-]\s*(\d{1,2}:\d{2})", part):
            wins[DAY_ABBR[d.lower()[:3] if d.lower()[:3] in DAY_ABBR else d.lower()[:2]]] = [minutes(a), minutes(b)]
    return days, wins, True


def way_ids(*texts):
    out = []
    for t in texts:
        for m in re.finditer(r"osm:way:(\d+)", str(t or "")):
            out.append(int(m[1]))
        for m in re.finditer(r"OSM ways? ([\d,\s]+)", str(t or "")):
            out += [int(x) for x in re.findall(r"\d+", m[1])]
    return list(dict.fromkeys(out))


# ------------------------------------------------------------------ workbook
def read_sheets(path):
    wb = openpyxl.load_workbook(path, data_only=True)
    sheets = {}
    for ws in wb:
        rows = [[clean(c) for c in r] for r in ws.iter_rows(values_only=True)]
        while rows and all(c is None for c in rows[-1]):
            rows.pop()
        sheets[ws.title] = rows
    return sheets


def table(rows, id_prefix=None):
    """Find the header row (first row whose first cell ends in _ID / is 'Sheet') and return list of dicts."""
    for i, r in enumerate(rows):
        if r and isinstance(r[0], str) and (r[0].endswith("_ID") or r[0] in ("Sheet",) or r[0] == "Regulation_ID" or r[0] == "District"):
            hdr = r
            out = []
            for rr in rows[i + 1:]:
                if rr[0] is None or (id_prefix and not re.match(id_prefix, str(rr[0]))):
                    continue
                out.append({h: rr[k] if k < len(rr) else None for k, h in enumerate(hdr) if h})
            return out
    return []


# ------------------------------------------------------------------ geometry / graph matching
def load_roads():
    txt = ROADS_JS.read_text(encoding="utf-8")

    def arr(name):
        i = txt.index(name + ":", txt.index("window.CST_DATA.roads")) + len(name) + 1
        while txt[i] in " \n":
            i += 1
        depth, j = 0, i
        while True:
            c = txt[j]
            depth += c == "["
            depth -= c == "]"
            j += 1
            if depth == 0:
                break
        return json.loads(re.sub(r',(\s*[\]}])', r'\1', txt[i:j]))

    scale = 1_000_000
    nodes, edges = arr("nodes"), arr("edges")
    lat = [nodes[2 * i] / scale for i in range(len(nodes) // 2)]
    lon = [nodes[2 * i + 1] / scale for i in range(len(nodes) // 2)]
    out = []
    for a, b, cls, ms, flags, length, sh in edges:
        pts = [(lat[a], lon[a])]
        pla, plo = round(lat[a] * scale), round(lon[a] * scale)
        for j in range(0, len(sh), 2):
            pla += sh[j]
            plo += sh[j + 1]
            pts.append((pla / scale, plo / scale))
        pts.append((lat[b], lon[b]))
        out.append(pts)
    sig = hashlib.sha256(json.dumps([len(edges), edges[:50], edges[-50:]], separators=(",", ":")).encode()).hexdigest()[:16]
    return out, f"{len(edges)}:{sig}"


KY = 111194.9


def to_xy(pts, lat0):
    kx = KY * math.cos(math.radians(lat0))
    return np.array([[(p[1]) * kx, (p[0]) * KY] for p in pts])


def densify(xy, step=2.0):
    out, cum = [xy[0]], [0.0]
    for a, b in zip(xy[:-1], xy[1:]):
        d = float(np.hypot(*(b - a)))
        n = max(1, int(d // step))
        for k in range(1, n + 1):
            out.append(a + (b - a) * k / n)
            cum.append(cum[-1] + d / n)
    return np.array(out), np.array(cum)


def edge_samples(pts):
    s = list(pts)
    for a, b in zip(pts[:-1], pts[1:]):
        s.append(((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))
    return s


def match_edges(edge_pts, way_geom_list, lat0, tol=5.0):
    """Edges lying on any of the given way polylines. Returns {edge: aligned(1/0)}."""
    found = {}
    polys = []
    for g in way_geom_list:
        d, c = densify(to_xy(g, lat0))
        polys.append((d, c))
    for e, pts in enumerate(edge_pts):
        xy = to_xy(edge_samples(pts), lat0)
        for d, c in polys:
            dist = np.sqrt(((xy[:, None, :] - d[None, :, :]) ** 2).sum(-1)).min(axis=1)
            if dist.max() <= tol:
                a = to_xy([pts[0]], lat0)[0]
                b = to_xy([pts[-1]], lat0)[0]
                ia = int(np.argmin(((d - a) ** 2).sum(1)))
                ib = int(np.argmin(((d - b) ** 2).sum(1)))
                found[e] = 1 if c[ia] <= c[ib] else 0
                break
    return found


def street_between(osm, street, frm, to):
    """Ways named `street` on the path between its shared vertices with ways named `frm` and `to`."""
    def named(n):
        return [w for w in osm if w.get("tags", {}).get("name") == n]

    def verts(w):
        return [(round(g["lat"], 7), round(g["lon"], 7)) for g in w["geometry"]]

    s_ways, f_ways, t_ways = named(street), named(frm), named(to)
    sv = {w["id"]: verts(w) for w in s_ways}
    fset = {v for w in f_ways for v in verts(w)}
    tset = {v for w in t_ways for v in verts(w)}
    f_pts = {v for vs in sv.values() for v in vs if v in fset}
    t_pts = {v for vs in sv.values() for v in vs if v in tset}
    if not f_pts or not t_pts:
        return []
    # graph over the street's ways (nodes = shared vertices), shortest chain from a `frm` junction to a `to` junction
    ends = {wid: (vs[0], vs[-1]) for wid, vs in sv.items()}
    best = None
    for start in f_pts:
        for goal in t_pts:
            seen = {start: []}
            frontier = [start]
            while frontier and goal not in seen:
                nxt = []
                for v in frontier:
                    for wid, (a, b) in ends.items():
                        for u, w2 in ((a, b), (b, a)):
                            if u == v and w2 not in seen:
                                seen[w2] = seen[v] + [wid]
                                nxt.append(w2)
                frontier = nxt
            if goal in seen and (best is None or len(seen[goal]) < len(best)):
                best = seen[goal]
    return best or []


# ------------------------------------------------------------------ normalised tables
def build(path):
    sheets = read_sheets(path)
    sha = hashlib.sha256(Path(path).read_bytes()).hexdigest()

    rl = table(sheets["Routing_Logic_Ready"], r"RL\d+")
    sr = {r["Regulation_ID"].replace("SR", "RL"): r for r in table(sheets["Street_Level_Restrictions"], r"SR\d+")}
    tr = table(sheets["Time_Restrictions"], r"TR\d+")
    vc = table(sheets["Vehicle_Classification"], r"V\d+")
    sp = table(sheets["Speed_and_Road_Rules"], r"SP\d+")
    lz = table(sheets["Loading_and_Delivery_Areas"], r"LZ\d+")
    pm = table(sheets["Permits_and_Exceptions"], r"PM\d+")
    so = table(sheets["Sources_and_Verification"], r"S\d+")
    sc = table(sheets["CST_Scenarios"], r"\d+")
    src_by_id = {s["Source_ID"]: s for s in so}

    rules = []
    for r in rl:
        s = sr.get(r["Rule_ID"].replace("RL", "RL"), {})
        same = s and (s.get("Street name") == r["Street name"])
        s = s if same else {}
        h = r["Valid from"], r["Valid until"]
        f_min, u_min = minutes(r["Valid from"]), minutes(r["Valid until"])
        days, day_windows, days_known = parse_weekdays(r["Valid weekdays"], f_min, u_min)
        osm_ref = r["Street_ID"]
        seg_text = " ".join(str(x) for x in (s.get("Street segment / from"), s.get("Street segment / to")) if x)
        if osm_ref and str(osm_ref).startswith("osm:node"):
            scope = "facility"
        elif osm_ref and str(osm_ref).startswith("osm:way"):
            scope = "way"
        elif re.match(r"All", str(r["District"])) or str(r["Street name"]).startswith("All public roads"):
            scope = "network"
        elif re.search(r"zone|quarter|Altstadt|Inner Kreis", str(r["Street name"]), re.I):
            scope = "zone"
        else:
            scope = "segment"
        rules.append({
            "id": r["Rule_ID"], "origin_sheet": "Routing_Logic_Ready", "street_level_id": s.get("Regulation_ID"),
            "districts": parse_districts(r["District"]), "district_text": r["District"],
            "scope": scope, "osm_ref": osm_ref, "street_name": r["Street name"],
            "segment_from": s.get("Street segment / from"), "segment_to": s.get("Street segment / to"),
            "vehicle_class": r["Vehicle class"], "affected_vehicles_text": s.get("Affected vehicle category"),
            "restriction_type": r["Restriction type"],
            "access": r["Access allowed"], "delivery": r["Delivery allowed"], "permit": r["Permit required"],
            "max_weight_kg": num(r["Max weight (kg)"]), "max_height_m": num(r["Max height (m)"]),
            "max_width_m": num(r["Max width (m)"]), "max_length_m": num(r["Max length (m)"]),
            "max_axle_t": num(s.get("Maximum axle load (t)")), "max_speed_kmh": num(r["Max speed (km/h)"]),
            "weekdays_text": r["Valid weekdays"], "weekdays": days, "day_windows": day_windows, "days_known": days_known,
            "from": h[0], "until": h[1], "from_min": f_min, "until_min": u_min, "time_known": f_min is not None and u_min is not None,
            "weekend_text": s.get("Weekend restrictions"), "holiday_text": s.get("Public holiday restrictions"),
            "direction": r["Direction"], "condition": r["Condition"],
            "source_ids": [x.strip() for x in str(r["Source_ID"] or "").split(";") if x.strip()],
            "source_url": s.get("Source URL"), "legal_reference": s.get("Legal reference"),
            "confidence": r["Confidence level"], "status": norm_status(r["Verification status"]), "status_text": r["Verification status"],
            "last_checked": s.get("Last checked"),
            "lat": num(s.get("Start latitude")), "lon": num(s.get("Start longitude")),
            "way_ids": way_ids(osm_ref, seg_text),
        })
        if not rules[-1]["source_url"] and rules[-1]["source_ids"] and rules[-1]["source_ids"][0] in src_by_id:
            rules[-1]["source_url"] = src_by_id[rules[-1]["source_ids"][0]]["URL"]

    # Time_Restrictions rows that are not just a duplicate of a Routing_Logic_Ready rule are evaluated as rules too.
    represented = {"TR001": "RL001", "TR002": "RL001", "TR003": "RL004", "TR004": "RL004", "TR005": "RL005", "TR006": "RL006",
                   "TR007": "RL021", "TR008": "RL023", "TR009": "RL033", "TR011": "RL034", "TR012": "RL042",
                   "TR014": "RL046", "TR017": "RL040"}
    tr_class = {"TR010": "motor_vehicle", "TR013": "hgv_gt3.5t"}
    time_rows = []
    for t in tr:
        days = [i for i, d in enumerate(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) if str(t[d]).lower().startswith("yes")]
        row = {
            "id": t["TimeRestriction_ID"], "districts": parse_districts(t["District"]), "district_text": t["District"],
            "zone": t["Street / zone"], "vehicle_text": t["Vehicle category"], "weekdays": days,
            "public_holidays": t["Public holidays"], "from": t["Start time"], "until": t["End time"],
            "from_min": minutes(t["Start time"]), "until_min": minutes(t["End time"]),
            "restriction_type": t["Restriction type"], "delivery_exemption": t["Delivery exemption"],
            "permit_conditions": t["Permit conditions"], "source_url": t["Source URL"],
            "status": norm_status(t["Verification status"]), "status_text": t["Verification status"],
            "represented_by": represented.get(t["TimeRestriction_ID"]),
        }
        time_rows.append(row)
        if row["id"] in tr_class:
            rules.append({
                "id": row["id"], "origin_sheet": "Time_Restrictions", "street_level_id": None,
                "districts": row["districts"], "district_text": row["district_text"], "scope": "network" if row["id"] == "TR013" else "zone",
                "osm_ref": None, "street_name": row["zone"], "segment_from": None, "segment_to": None,
                "vehicle_class": tr_class[row["id"]], "affected_vehicles_text": row["vehicle_text"],
                "restriction_type": row["restriction_type"], "access": "No", "delivery": "No",
                "permit": "Yes" if "permit" in str(row["permit_conditions"]).lower() else "Unknown",
                "max_weight_kg": None, "max_height_m": None, "max_width_m": None, "max_length_m": None, "max_axle_t": None,
                "max_speed_kmh": None, "weekdays_text": ", ".join(DAYS[d] for d in days), "weekdays": days, "day_windows": {},
                "days_known": True, "from": row["from"], "until": row["until"], "from_min": row["from_min"], "until_min": row["until_min"],
                "time_known": row["from_min"] is not None and row["until_min"] is not None,
                "weekend_text": None, "holiday_text": f"public holidays: {row['public_holidays']}",
                "applies_on_public_holidays": str(row["public_holidays"]).lower().startswith("yes"),
                "direction": "Both", "condition": row["permit_conditions"], "source_ids": [],
                "source_url": row["source_url"], "legal_reference": None, "confidence": None,
                "status": row["status"], "status_text": row["status_text"], "last_checked": None, "lat": None, "lon": None, "way_ids": [],
            })
    for r in rules:
        r.setdefault("applies_on_public_holidays", None)
        r["conservative_until_min"] = CONSERVATIVE_UNTIL.get(r["id"])
        r["exempted_by"] = [k for k, v in EXEMPTIONS.items() if r["id"] in v]

    permits = []
    for p in pm:
        permits.append({"id": p["Permit_ID"], "districts": parse_districts(p["District"]), "district_text": p["District"],
                        "zone": p["Street / zone"], "type": p["Permit type"], "eligible_vehicles": p["Eligible vehicle categories"],
                        "reason": p["Reason for permit"], "authority": p["Application authority"], "url": p["Application URL"],
                        "period": p["Permitted access period"], "max_dimensions": p["Maximum vehicle dimensions"],
                        "max_weight": p["Maximum weight"], "conditions": p["Conditions"], "validity": p["Validity period"],
                        "source_url": p["Source URL"], "notes": p["Notes"], "covers": permit_cover(p["Permit_ID"], rules)})

    return {
        "sheets": sheets, "sha": sha, "rules": rules, "time_restrictions": time_rows, "vehicle_classes": vc,
        "speed_rules": sp, "loading_zones": lz, "permits": permits, "sources": so, "scenarios": sc,
        "gaps": sheets["Summary_and_Gaps"],
    }


def attach_matches(db):
    """Fill rule['match'] and the edge table."""
    rules = db["rules"]
    try:
        edge_pts, sig = load_roads()
        osm = json.loads(OSM_ROADS.read_text(encoding="utf-8"))["elements"]
    except FileNotFoundError:
        for r in rules:
            r["match"] = {"state": "unmatched", "method": None, "edges": 0, "note": "road graph or OSM extract missing"}
        return {"graph": None, "edges": {}}
    by_id = {w["id"]: w for w in osm}
    lat0 = sum(p[0] for pts in edge_pts for p in pts[:1]) / len(edge_pts)
    edges = {}
    for r in rules:
        ways, method = list(r["way_ids"]), None
        if ways:
            method = "osm_way_id"
        elif r["scope"] == "segment" and r["segment_from"] and r["segment_to"] and r["street_name"]:
            chain = street_between(osm, r["street_name"], r["segment_from"], r["segment_to"])
            if chain:
                ways, method = chain, "osm_named_street_between_cross_streets"
        r["match"] = {"state": "unmatched", "method": None, "edges": 0, "note": None}
        if r["scope"] == "facility":
            r["match"]["note"] = "facility (garage) rule: not a street segment, never applied to routes"
            continue
        named_zone = re.fullmatch(r"([^(/]+?)\s*\(zone [A-Z]\d\)", str(r["street_name"]))
        if r["scope"] == "zone" and not ways and named_zone:
            # the zone is named after one street (Müllerstrasse, zone S1): the street itself is certainly inside the zone
            ways = [w["id"] for w in osm if w.get("tags", {}).get("name") == named_zone[1].strip() and w.get("tags", {}).get("highway")]
            method = "osm_named_street (zone named after the street)"
            if ways:
                r["scope"] = "segment"
        if r["scope"] in ("zone", "network") and not ways:
            r["match"]["note"] = ("network-wide rule" if r["scope"] == "network"
                                  else "zone perimeter not available as geometry: flagged for later matching")
            if r["scope"] == "network":
                r["match"]["state"] = "network"
            continue
        if not ways:
            r["match"]["note"] = "no OSM way ID or resolvable cross streets: flagged for later matching"
            continue
        geoms = [[(g["lat"], g["lon"]) for g in by_id[w]["geometry"]] for w in ways if w in by_id]
        if not geoms:
            r["match"]["note"] = "OSM way not in the extract: flagged for later matching"
            continue
        found = match_edges(edge_pts, geoms, lat0)
        r["match"] = {"state": "matched" if found else "not_in_graph", "method": method, "edges": len(found),
                      "note": None if found else "way is not part of the drivable graph (pedestrian, private or excluded access)"}
        if found and method.startswith("osm_named_street ("):
            r["match"]["partial"] = True
            r["match"]["note"] = "only the named street is matched; the permit zone may extend to other streets (perimeter not in the workbook)"
        for e, al in found.items():
            edges.setdefault(str(e), []).append([r["id"], al])
    return {"graph": sig, "edges": {k: edges[k] for k in sorted(edges, key=int)}}


# ------------------------------------------------------------------ output
def dump(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1, sort_keys=False) + "\n", encoding="utf-8")


def read_active():
    import csv
    with open(DISTRICTS, newline="", encoding="utf-8-sig") as f:  # the sheet CSVs carry a BOM (for Excel)
        return sorted(int(d["kreis"]) for d in csv.DictReader(f) if d["status"].strip().lower() == "active")


def write_all(db, em):
    DB.mkdir(parents=True, exist_ok=True)
    (DB / "raw").mkdir(exist_ok=True)
    keep = set()
    for name, rows in db["sheets"].items():
        p = DB / "raw" / f"{name}.json"
        dump(p, rows)
        keep.add(p.name)
    for old in (DB / "raw").glob("*.json"):
        if old.name not in keep:
            old.unlink()
    unmatched = [{"id": r["id"], "districts": r["districts"], "street_name": r["street_name"], "scope": r["scope"],
                  "state": r["match"]["state"], "reason": r["match"]["note"], "restriction_type": r["restriction_type"]}
                 for r in db["rules"] if r["match"]["state"] in ("unmatched", "not_in_graph") or r["match"].get("partial")]
    meta = {"workbook": "Zurich_Traffic_Regulations_Kreis_1_4_5.xlsx", "sha256": db["sha"],
            "research_date": "2026-12-05 (as stated in the workbook)", "graph_signature": em["graph"],
            "counts": {k: len(db[k]) for k in ("rules", "time_restrictions", "vehicle_classes", "speed_rules", "loading_zones",
                                               "permits", "sources", "scenarios")},
            "disclaimer": "Not legal advice. Source: the workbook's own research; confirm with the authorities before operating."}
    for k in ("rules", "time_restrictions", "vehicle_classes", "speed_rules", "loading_zones", "permits", "sources", "scenarios"):
        dump(DB / f"{k}.json", db[k])
    dump(DB / "gaps.json", db["gaps"])
    dump(DB / "edge_matches.json", em)
    dump(DB / "unmatched.json", unmatched)
    dump(DB / "meta.json", meta)
    return unmatched, meta


def web_struct(db, em, meta, active, everything=False):
    ok = (lambda d: True) if everything else (lambda d: d == "ALL" or bool(set(d) & set(active)))
    rules = [r for r in db["rules"] if ok(r["districts"])]
    keep_ids = {r["id"] for r in rules}
    edges = {k: [x for x in v if x[0] in keep_ids] for k, v in em["edges"].items()}
    edges = {k: v for k, v in edges.items() if v}
    permits = [p for p in db["permits"] if ok(p["districts"])]
    used = {s for r in rules for s in r["source_ids"]}
    return {
        "meta": {"workbook": meta["workbook"], "sha256": meta["sha256"], "research_date": meta["research_date"],
                 "active_kreis": sorted(active), "graph_signature": em["graph"], "disclaimer": meta["disclaimer"],
                 "all_districts": everything},
        "rules": rules, "time_restrictions": [t for t in db["time_restrictions"] if ok(t["districts"])],
        "permits": permits, "sources": [s for s in db["sources"] if s["Source_ID"] in used],
        "vehicle_classes": db["vehicle_classes"], "vehicle_mapping": read_mapping(),
        "speed_rules": [s for s in db["speed_rules"] if ok(parse_districts(s["District"]))],
        "loading_zones": [z for z in db["loading_zones"] if ok(parse_districts(z["District"]))],
        "edge_rules": edges,
    }


def write_web(db, em, meta):
    web = web_struct(db, em, meta, read_active())
    body = json.dumps(web, ensure_ascii=False, separators=(",", ":"))
    OUT_JS.write_text("// GENERATED by Website/tools/import_regulations.py from the Zurich traffic-regulation workbook. Do not edit by hand.\n"
                      "// Only districts that are `active` in Website/data/sheet/districts.csv are included (Kreis 1 stays in the backend tables).\n"
                      "window.CST_DATA = window.CST_DATA || {};\nwindow.CST_DATA.regulations = " + body + ";\n", encoding="utf-8")
    # backend copy with EVERY district (Kreis 1 included): same structure the engine reads; used by the tests and when Kreis 1 goes live
    dump(DB / "engine_all_districts.json", web_struct(db, em, meta, read_active(), everything=True))
    return web


def read_mapping():
    import csv
    with open(MAPPING, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    for r in rows:
        for k in ("gvw_t", "height_m", "width_m", "length_m"):
            r[k] = num(r[k])
        r["electric"] = int(r["electric"])
        r["bike"] = int(r["bike"])
    return rows


def main(argv):
    path = Path(argv[1]) if len(argv) > 1 else SRC_DEFAULT
    if not path.exists():
        raise SystemExit(f"workbook not found: {path}\nCopy it to {SRC_DEFAULT} or pass its path.")
    db = build(path)
    em = attach_matches(db)
    unmatched, meta = write_all(db, em)
    web = write_web(db, em, meta)
    n_edges = len(em["edges"])
    print(f"imported {meta['counts']['rules']} rules, {meta['counts']['time_restrictions']} time rows, "
          f"{meta['counts']['permits']} permits, {meta['counts']['sources']} sources from {path.name}")
    print(f"matched to {n_edges} graph edges; {len(unmatched)} rules flagged for later matching (data/regulations/unmatched.json)")
    print(f"website: {len(web['rules'])} rules for active Kreis {web['meta']['active_kreis']} + national -> {OUT_JS.relative_to(REPO)}")


if __name__ == "__main__":
    main(sys.argv)
