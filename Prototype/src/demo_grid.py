"""Lever values of the live demo (Streamlit app) and the route grid pre-solved for it.

Route levers change the tours (they need a solve or a route-cache hit); price levers
(main-haul M, wage factor, off-hours method) only re-run the cost model. The app offers
route levers only at the values below, and tools/precompute_demo.py solves them ahead
of the pitch, so the jury never waits for the solver.
"""
from __future__ import annotations

import dataclasses
from dataclasses import dataclass
from typing import Dict, Iterator, Mapping, Tuple

LM_VEHICLES = ("Delivery van 3.5 t, electric", "E-truck 7.5 t, electric", "Truck 18 t, electric")
# label -> (costmodel hub_location, lat parameter, lon parameter)
HUB_SITES: Dict[str, Tuple[str, str, str]] = {
    "Inner city: Pfingstweidstrasse 31": ("Inner city", "hub_lat", "hub_lon"),
    "City edge: Altstetten (provisional)": ("City edge", "hub_edge_lat", "hub_edge_lon"),
}
DROP_SCALES = (1.0, 2.0, 3.0, 5.0, 10.0)
SHIPPERS = (1, 2, 3, 5)
DEMAND_FACTORS = (0.5, 1.0, 1.5, 2.0)
BUNDLING_MODES = ("overlap", "even")


@dataclass(frozen=True)
class RouteLevers:
    """Every lever that changes the routed tours. Hashable: the app caches plans by it."""
    vehicle: str = LM_VEHICLES[0]
    hub: str = next(iter(HUB_SITES))
    drop_scale: float = 1.0
    shippers: int = 5
    bundling: bool = True
    mode: str = "overlap"
    demand: float = 1.0

    def normalised(self) -> "RouteLevers":
        """One shipper is always 'bundled'; when bundled, the mode does not change the routes."""
        if self.shippers == 1 or self.bundling:
            return dataclasses.replace(self, bundling=True, mode="overlap")
        return self

    def plan_kwargs(self, params: Mapping[str, float], base_scenario) -> dict:
        """Keyword arguments for main.Routed.plan."""
        loc, lat, lon = HUB_SITES[self.hub]
        return dict(vehicle=self.vehicle, drop_scale=float(self.drop_scale), hub=(params[lat], params[lon]),
                    scenario=dataclasses.replace(base_scenario, hub_location=loc),
                    shippers_bundled=int(self.shippers), lm_bundling=1 if self.bundling else 0,
                    bundling_even_split=1 if self.mode == "even" else 0, demand_factor=float(self.demand))


def base_levers(params: Mapping[str, float]) -> RouteLevers:
    """Headline levers from the parameter files (snapped to the demo grid)."""
    def snap(x, options):
        return min(options, key=lambda o: abs(o - x))
    return RouteLevers(drop_scale=snap(params["drop_scale"], DROP_SCALES),
                       shippers=snap(int(params["shippers_bundled"]), SHIPPERS),
                       bundling=params["lm_bundling"] == 1,
                       mode="even" if params["bundling_even_split"] == 1 else "overlap",
                       demand=snap(params.get("demand_factor", 1.0), DEMAND_FACTORS))


def chart_series(lv: RouteLevers):
    """Route levers behind the app's two charts at the current levers."""
    by_n = {(n, b): dataclasses.replace(lv, shippers=n, bundling=b).normalised()
            for n in SHIPPERS for b in (True, False)}
    by_drop = {f: dataclasses.replace(lv, drop_scale=f).normalised() for f in DROP_SCALES}
    return by_n, by_drop


def demo_grid(base: RouteLevers, full: bool = False, vehicles=LM_VEHICLES, hubs=tuple(HUB_SITES)) -> Iterator[RouteLevers]:
    """Every route-lever combination the demo can reach by moving one lever (or, with
    full=True, also drop scale x shippers x bundling x mode), without duplicates."""
    seen = set()
    for v in vehicles:
        for h in hubs:
            b = dataclasses.replace(base, vehicle=v, hub=h)
            pts = [b]
            pts += [dataclasses.replace(b, drop_scale=f) for f in DROP_SCALES]
            pts += [dataclasses.replace(b, demand=d) for d in DEMAND_FACTORS]
            drops = DROP_SCALES if full else (b.drop_scale,)
            pts += [dataclasses.replace(b, drop_scale=f, shippers=n, bundling=on, mode=m)
                    for f in drops for n in SHIPPERS for on in (True, False) for m in BUNDLING_MODES]
            for p in pts:
                p = p.normalised()
                if p not in seen:
                    seen.add(p)
                    yield p
