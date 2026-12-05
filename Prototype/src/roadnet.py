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
from typing import Dict, List, Optional, Sequence, Tuple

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
        lengths = np.fromiter((v[0] for v in edges.values()), dtype=float, count=len(edges))
        self.time = csr_matrix((times, (rows, cols)), shape=(n, n))
        self.length = csr_matrix((lengths, (rows, cols)), shape=(n, n))
        self._time_rev = None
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
    def from_osm_json(cls, path: Path, speeds: Dict[str, float], urban_factor: float,
                      bbox: Optional[Tuple[float, float, float, float]] = None) -> "RoadNet":
        """`bbox` = (lat_min, lat_max, lon_min, lon_max): keep only ways touching this box (faster)."""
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
            if bbox and not any(bbox[0] <= q["lat"] <= bbox[1] and bbox[2] <= q["lon"] <= bbox[3] for q in geom):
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

    def _trees(self, sources: Sequence[int], reverse: bool):
        """Shortest-time trees from (or, reverse=True, towards) each source node.

        Returns (time_s, length_m): arrays sources x nodes. Lengths follow the
        fastest path; they are summed along the tree by pointer jumping, which
        is vectorised and much faster than walking every path in Python.
        """
        if reverse and self._time_rev is None:
            self._time_rev = self.time.T.tocsr()
        graph = self._time_rev if reverse else self.time
        n = self.n_nodes
        idx = np.arange(n)
        out_t = np.empty((len(sources), n))
        out_l = np.empty((len(sources), n))
        for c0 in range(0, len(sources), 64):
            chunk = list(sources[c0:c0 + 64])
            dist, pred = dijkstra(graph, directed=True, indices=chunk, return_predecessors=True)
            for r, src in enumerate(chunk):
                anc = pred[r].astype(np.int64)
                anc[anc < 0] = src  # source itself and unreachable nodes
                anc[src] = src
                # edge from the tree parent to the node (forward) or node to parent (reverse)
                el = (np.asarray(self.length[idx, anc] if reverse else self.length[anc, idx]).ravel())
                el[anc == idx] = 0.0
                acc = el.copy()
                while True:
                    nxt = anc[anc]
                    if np.array_equal(nxt, anc):
                        break
                    acc = acc + acc[anc]
                    anc = nxt
                out_t[c0 + r] = dist[r]
                out_l[c0 + r] = acc
        return out_t, out_l

    def snap_all(self, points: Sequence[Tuple[float, float]]):
        return [self.snap(lat, lon) for lat, lon in points]

    def matrices(self, points: Sequence[Tuple[float, float]]):
        """Drive time (min) and road distance (km) between all (lat, lon) points.

        Returns (time_min, dist_km, snap_m) where snap_m is how far each point
        was moved onto the road network.
        """
        t, d, snap_m = self.matrices_np(points)
        return t.tolist(), d.tolist(), snap_m

    def matrices_np(self, points: Sequence[Tuple[float, float]]):
        """Like `matrices`, as numpy arrays."""
        snapped = self.snap_all(points)
        nodes = [s[0] for s in snapped]
        t_s, l_m = self._trees(nodes, reverse=False)
        t = t_s[:, nodes] / 60.0
        d = l_m[:, nodes] / 1000.0
        if not np.all(np.isfinite(t)):
            i, j = map(int, np.argwhere(~np.isfinite(t))[0])
            raise ValueError(f"point {j} is not reachable from point {i}")
        same = np.equal.outer(nodes, nodes)
        t[same] = 0.0
        d[same] = 0.0
        return t, d, [s[1] for s in snapped]

    def to_and_from(self, point: Tuple[float, float], others: Sequence[Tuple[float, float]]):
        """Times (min) and distances (km) from `point` to each of `others` and back.

        Returns (t_out, d_out, t_back, d_back, snap_m_of_point). Used to move the hub
        without recomputing the customer-to-customer matrix.
        """
        src, snap_m = self.snap(*point)
        nodes = [s[0] for s in self.snap_all(others)]
        tf, lf = self._trees([src], reverse=False)
        tb, lb = self._trees([src], reverse=True)
        res = [tf[0, nodes] / 60.0, lf[0, nodes] / 1000.0, tb[0, nodes] / 60.0, lb[0, nodes] / 1000.0]
        if not all(np.all(np.isfinite(a)) for a in res[::2]):
            raise ValueError("hub is not connected to every customer on the road network")
        for a in res:
            a[np.array(nodes) == src] = 0.0
        return (*res, snap_m)
