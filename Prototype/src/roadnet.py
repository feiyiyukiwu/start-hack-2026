"""Drivable road network built from the OSM extract (STARTHACK/map/zurich_roads.json).

Pure geography: distances and drive times between places. No costs here.
Speeds come from the OSM maxspeed tag when present, otherwise from the
per-road-type defaults passed in (those defaults are ASSUMPTIONs, see
data/assumptions.csv), always multiplied by `urban_factor`.
"""
from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Dict, List, Sequence, Tuple

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components, dijkstra
from scipy.spatial import cKDTree

EARTH_RADIUS_M = 6371000.0
MIN_EDGE_S = 0.01  # scipy treats 0 weights as "no edge", so never store 0


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(a))


def _oneway(tags: dict) -> int:
    """1 = only along the way, -1 = only against it, 0 = both directions."""
    v = tags.get("oneway")
    if v in ("yes", "true", "1"):
        return 1
    if v == "-1":
        return -1
    if v in ("no", "false", "0"):
        return 0
    if tags.get("junction") in ("roundabout", "circular"):
        return 1
    if tags.get("highway") in ("motorway", "motorway_link"):
        return 1
    return 0


def _speed_kmh(tags: dict, speeds: Dict[str, float]):
    m = re.match(r"\s*(\d+)\s*(mph)?\s*$", str(tags.get("maxspeed", "")))
    if m and not m.group(2):
        return float(m.group(1))
    hw = tags.get("highway", "")
    return speeds.get(hw) or speeds.get(hw.replace("_link", ""))


def _blocked(tags: dict) -> bool:
    for key in ("access", "motor_vehicle", "vehicle"):
        if tags.get(key) in ("no", "private"):
            return True
    return False


class RoadNet:
    def __init__(self, lat: np.ndarray, lon: np.ndarray, edges: Dict[Tuple[int, int], Tuple[float, float]]):
        """`edges` maps (from_node, to_node) to (length_m, time_s)."""
        n = len(lat)
        self.lat, self.lon = lat, lon
        self.edge_len = {k: v[0] for k, v in edges.items()}
        rows = np.fromiter((k[0] for k in edges), dtype=np.int64, count=len(edges))
        cols = np.fromiter((k[1] for k in edges), dtype=np.int64, count=len(edges))
        times = np.fromiter((v[1] for v in edges.values()), dtype=float, count=len(edges))
        self.time = csr_matrix((times, (rows, cols)), shape=(n, n))
        self._lat0 = float(lat.mean())
        self._lon0 = float(lon.mean())
        self._tree = cKDTree(self._xy(lat, lon))

    @property
    def n_nodes(self) -> int:
        return len(self.lat)

    @property
    def n_edges(self) -> int:
        return len(self.edge_len)

    def _xy(self, lat, lon) -> np.ndarray:
        x = (np.asarray(lon) - self._lon0) * math.cos(math.radians(self._lat0)) * 111320.0
        y = (np.asarray(lat) - self._lat0) * 110540.0
        return np.column_stack([x, y])

    @classmethod
    def from_osm_json(cls, path: Path, speeds: Dict[str, float], urban_factor: float) -> "RoadNet":
        if urban_factor <= 0:
            raise ValueError("urban_factor must be > 0")
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        # The extract has no node ids, so a junction is identified by its exact
        # coordinates (OSM stores them at fixed precision, shared nodes match exactly).
        index: Dict[Tuple[float, float], int] = {}
        lats: List[float] = []
        lons: List[float] = []
        edges: Dict[Tuple[int, int], Tuple[float, float]] = {}

        def node(p: dict) -> int:
            key = (p["lat"], p["lon"])
            i = index.get(key)
            if i is None:
                i = index[key] = len(lats)
                lats.append(p["lat"])
                lons.append(p["lon"])
            return i

        for el in data.get("elements", []):
            if el.get("type") != "way":
                continue
            tags = el.get("tags", {})
            if _blocked(tags):
                continue
            speed = _speed_kmh(tags, speeds)
            geom = el.get("geometry", [])
            if not speed or len(geom) < 2:
                continue
            ms = speed * urban_factor / 3.6
            direction = _oneway(tags)
            for k in range(len(geom) - 1):
                a, b = node(geom[k]), node(geom[k + 1])
                if a == b:
                    continue
                length = haversine_m(lats[a], lons[a], lats[b], lons[b])
                t = max(length / ms, MIN_EDGE_S)
                for u, v, ok in ((a, b, direction >= 0), (b, a, direction <= 0)):
                    if ok and ((u, v) not in edges or t < edges[(u, v)][1]):
                        edges[(u, v)] = (length, t)

        if not edges:
            raise ValueError(f"no drivable roads found in {path}")
        return cls._largest_component(np.array(lats), np.array(lons), edges)

    @classmethod
    def _largest_component(cls, lat, lon, edges) -> "RoadNet":
        """Keep only nodes that can reach each other, so every snapped place is routable."""
        n = len(lat)
        rows = np.fromiter((k[0] for k in edges), dtype=np.int64, count=len(edges))
        cols = np.fromiter((k[1] for k in edges), dtype=np.int64, count=len(edges))
        g = csr_matrix((np.ones(len(edges)), (rows, cols)), shape=(n, n))
        _, labels = connected_components(g, directed=True, connection="strong")
        keep = labels == np.bincount(labels).argmax()
        new_id = np.cumsum(keep) - 1
        kept = {(int(new_id[u]), int(new_id[v])): val
                for (u, v), val in edges.items() if keep[u] and keep[v]}
        return cls(lat[keep], lon[keep], kept)

    def snap(self, lat: float, lon: float) -> Tuple[int, float]:
        """Nearest road node and the straight-line distance to it in metres."""
        d, i = self._tree.query(self._xy([lat], [lon])[0])
        return int(i), float(d)

    def matrices(self, points: Sequence[Tuple[float, float]]):
        """Drive time (min) and road distance (km) between all (lat, lon) points.

        Returns (time_min, dist_km, snap_m) where snap_m is how far each point
        was moved onto the road network.
        """
        snapped = [self.snap(lat, lon) for lat, lon in points]
        nodes = [s[0] for s in snapped]
        n = len(nodes)
        time_min = [[0.0] * n for _ in range(n)]
        dist_km = [[0.0] * n for _ in range(n)]
        for i, src in enumerate(nodes):
            dist_s, pred = dijkstra(self.time, directed=True, indices=src, return_predecessors=True)
            for j, dst in enumerate(nodes):
                if i == j or src == dst:
                    continue
                if not np.isfinite(dist_s[dst]):
                    raise ValueError(f"point {j} is not reachable from point {i}")
                length, cur = 0.0, dst
                while cur != src:
                    p = int(pred[cur])
                    length += self.edge_len[(p, cur)]
                    cur = p
                time_min[i][j] = float(dist_s[dst]) / 60.0
                dist_km[i][j] = length / 1000.0
        return time_min, dist_km, [s[1] for s in snapped]
