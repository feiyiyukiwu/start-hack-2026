"""Live demo: CST chain vs direct road truck, cost per pallet (START Hack 2026).

Run locally only (CST data must not be published; never deploy to Streamlit Cloud or any public host):

    streamlit run Prototype/app.py

Before the pitch, pre-solve the routes the levers can reach (from Prototype/):

    ../.venv/bin/python tools/precompute_demo.py

UI only: every number comes from main.Routed (routing) and src.costmodel.evaluate (cost).
Route levers (vehicle, hub, drop scale, shippers, bundling, demand) read pre-solved routes;
price levers (main haul M, wage factor, off-hours method) re-run the cost model instantly.
"""
from __future__ import annotations

import csv
import dataclasses
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import altair as alt  # noqa: E402
import pandas as pd  # noqa: E402
import pydeck as pdk  # noqa: E402
import streamlit as st  # noqa: E402

from main import Routed, solve_note  # noqa: E402
from src.costmodel import InputError, Scenario, evaluate  # noqa: E402
from src.customers import CATEGORIES_FILE, DEFAULT_DISTRICT  # noqa: E402
from src.demo_grid import (BUNDLING_MODES, DEMAND_FACTORS, DROP_SCALES, HUB_SITES, LM_VEHICLES, SHIPPERS,  # noqa: E402
                           RouteLevers, base_levers, chart_series)
from src.lastmile import NotCached  # noqa: E402
from src.params import load_params  # noqa: E402
from src.vehicles import ASSUMED_VEHICLES_FILE, CST_VEHICLES_FILE, load_vehicles  # noqa: E402

st.set_page_config(page_title="CST vs road: cost per pallet", layout="wide")

ERRORS = (InputError, FileNotFoundError, ValueError, KeyError, ZeroDivisionError)
TOUR_COLORS = [(31, 119, 180), (255, 127, 14), (44, 160, 44), (214, 39, 40), (148, 103, 189), (140, 86, 75),
               (227, 119, 194), (127, 127, 127), (188, 189, 34), (23, 190, 207)]


# ------------------------------------------------------------------ model access (cached)

@st.cache_resource(show_spinner="Loading parameters, customers and road network…")
def context():
    loaded = load_params()
    params = {n: p.value for n, p in loaded.items()}
    vehicles = load_vehicles()
    try:
        rt = Routed(params, vehicles, Scenario(), DEFAULT_DISTRICT, params["solver_time_limit_s"])
    except (FileNotFoundError, InputError):
        rt = None  # no OSM customer cache: formula mode only
    return loaded, params, vehicles, rt


@st.cache_data(show_spinner=False, max_entries=500)
def cached_plan(_rt: Routed, key: tuple):
    """Routes for one set of route levers, from the disk route cache only (raises NotCached).
    Exceptions are not cached, so routes solved later are picked up."""
    lv = RouteLevers(*key)
    return _rt.plan(cache_only=True, **lv.plan_kwargs(_rt.params, _rt.scenario))


def solve(rt: Routed, lv: RouteLevers) -> None:
    """Solve and write the route cache (slow: up to the solver limit)."""
    rt.plan(**lv.plan_kwargs(rt.params, rt.scenario))


def key(lv: RouteLevers) -> tuple:
    return dataclasses.astuple(lv.normalised())


def routed_result(rt: Routed, lv: RouteLevers, price: dict):
    """(Result, plan, ov) for cached routes, or None if the routes are not pre-computed."""
    try:
        plan, ov, sc = cached_plan(rt, key(lv))
    except NotCached:
        return None
    r, _ = rt.price(plan, ov, sc, **price)
    return r, plan, ov


def formula_result(params, vehicles, lv: RouteLevers, price: dict):
    """The team sheet's formula with the same levers mapped onto its inputs."""
    sc = Scenario(lm_vehicle=lv.vehicle, hub_location=HUB_SITES[lv.hub][0])
    ov = {"main_haul_price_chf_eup": price["main_haul_price_chf_eup"], "shippers_bundled": lv.shippers,
          "daily_volume_per_shipper": params["daily_volume_per_shipper"] * lv.demand,
          "drop_size_eup": params["drop_size_eup"] * lv.drop_scale}
    return evaluate(params, vehicles, sc, ov)


# ------------------------------------------------------------------ sidebar

loaded, params, vehicles, rt = context()
base = base_levers(params)

sb = st.sidebar
sb.header("Levers")
modes = ["routed", "formula"] if rt is not None else ["formula"]
lm_mode = sb.radio("Last mile", modes, horizontal=True,
                   help="routed = OR-Tools tours over the 747 real Kreis 4+5 customers; formula = the team sheet")
routed = lm_mode == "routed"
if rt is None:
    sb.info("No OSM customer cache: formula only (build it with tools/fetch_customers.py).")

sb.subheader("Route levers (pre-solved)")
vehicle = sb.selectbox("Last-mile vehicle", LM_VEHICLES)
hub = sb.radio("Hub site", list(HUB_SITES), help="City edge site is provisional (Altstetten station point)")
drop = sb.select_slider("Drop scale (days of demand per delivery)", DROP_SCALES, value=base.drop_scale,
                        format_func=lambda f: f"{f:g}×")
shippers = sb.select_slider("Shippers N", SHIPPERS, value=base.shippers)
bundling = sb.toggle("Bundling at the CST hub", value=base.bundling, disabled=not routed,
                     help="off = every shipper runs its own last-mile fleet (routed only)")
mode = sb.radio("Bundling mode (who serves whom without bundling)", BUNDLING_MODES,
                index=BUNDLING_MODES.index(base.mode), horizontal=True, disabled=not routed or bundling,
                help="overlap: own customers + address_overlap_share shared; even: every shipper serves every customer")
demand = sb.select_slider("Demand factor", DEMAND_FACTORS, value=base.demand, format_func=lambda f: f"{f:g}×")

sb.subheader("Price levers (instant)")
M = sb.slider("Main-haul cost M (CHF/pallet)", 0.0, 60.0, float(params["main_haul_price_chf_eup"]), 0.5,
              help="CST has no figure; the model derives M_max, the highest M at which CST still matches road")
wage = sb.slider("Wage factor (drivers, hub staff)", 0.6, 1.5, float(params.get("wage_factor", 1.0)), 0.05,
                 disabled=not routed)
offhours = sb.radio("Off-hours method", ["Night premium (ArG 25 %)", "Citytrans surcharge (sheet)"],
                    index=0 if params["switch_night_premium"] == 1 else 1, disabled=not routed)
price = {"main_haul_price_chf_eup": M, "wage_factor": wage,
         "switch_night_premium": 1.0 if offhours.startswith("Night") else 0.0}
lv = RouteLevers(vehicle, hub, drop, shippers, bundling, mode, demand)
sb.caption("Local demo only. CST data is confidential; do not deploy or share this app publicly.")

# ------------------------------------------------------------------ headline result

st.title("CST chain vs direct road truck: cost per pallet")
plan = ov = None
try:
    if routed:
        t0 = time.time()
        res = routed_result(rt, lv, price)
        status = "routes cached"
        if res is None:
            with st.spinner("solving… routes for these levers were not pre-computed (up to ~30 s)"):
                solve(rt, lv)
            res = routed_result(rt, lv, price)
            status = "solved now"
        r, plan, ov = res
        fleets = f" · bundling off: {plan.fleets} separate shipper fleets" if plan.fleets > 1 else ""
        st.caption(f"{status} ({time.time() - t0:.1f} s) · {solve_note(plan)}{fleets} · "
                   f"Kreis 4 + 5: {len(rt.customers)} OSM customers, {rt.area:.2f} km², "
                   f"{plan.totals.volume_eup:,.0f} EUP/day")
    else:
        r = formula_result(params, vehicles, lv, price)
        st.caption("formula (team sheet): evenly spaced stops, full tours, no delivery windows · "
                   "bundling, wage and off-hours levers apply to the routed mode only")
except ERRORS as e:
    st.error(f"Cannot calculate with these inputs: {e}")
    st.stop()

diff = r.road_cost - r.cst_cost
c = st.columns(6)
c[0].metric("Road CHF/pallet", f"{r.road_cost:.2f}")
c[1].metric("CST CHF/pallet", f"{r.cst_cost:.2f}", help=f"incl. main haul M = {M:.2f}")
c[2].metric("Difference CHF/pallet", f"{diff:+.2f}", f"{r.verdict} ({r.saving_pct:+.1%})",
            delta_color="normal" if abs(diff) > 0.005 else "off", help="road − CST; + means CST is cheaper")
c[3].metric("M_max CHF/pallet", f"{r.m_max:.2f}", f"{r.m_max - M:+.2f} vs M",
            help="highest main-haul cost per pallet at which CST still matches road")
c[4].metric("Lead time road", f"{r.road_lead_time_h * 60:.0f} min", help=f"min per pallet ({r.road_lead_time_h:.2f} h), consolidation hub to customer")
c[5].metric("Lead time CST", f"{r.cst_lead_time_h * 60:.0f} min",
            f"{(r.cst_lead_time_h - r.road_lead_time_h) * 60:+.0f} min vs road", delta_color="inverse",
            help=f"min per pallet ({r.cst_lead_time_h:.2f} h), consolidation hub to customer")
st.caption(f"{r.total_eup_per_day:,.0f} pallets/day · {r.stops_per_day_cst:,.0f} CST stops/day · "
           f"last mile {r.lm_tours_per_day:,.0f} tours, {r.lm_vehicles:,.0f} vehicles, "
           f"{r.lm_km_per_pallet:.2f} km/pallet, {r.lm_vehicle_min_per_pallet:.1f} vehicle-min/pallet · "
           f"road {r.road_tours_per_day:,.0f} tours/day")

# ------------------------------------------------------------------ cost breakdown + charts

left, right = st.columns([1.1, 1])
with left:
    st.subheader("Cost per pallet by component")
    rows = [(chain, comp, val) for chain, bd in (("Road", r.road_breakdown), ("CST", r.cst_breakdown))
            for comp, val in bd.items() if abs(val) > 1e-9]
    bd = pd.DataFrame(rows, columns=["chain", "component", "CHF/pallet"])
    order = list(dict.fromkeys(list(r.road_breakdown) + list(r.cst_breakdown)))
    bd["component_order"] = bd["component"].map(order.index)
    bars = alt.Chart(bd).mark_bar().encode(
        y=alt.Y("chain:N", title=None, sort=["Road", "CST"], axis=alt.Axis(labelFontSize=14)),
        x=alt.X("sum(CHF/pallet):Q", title="CHF/pallet"),
        color=alt.Color("component:N", sort=order, legend=alt.Legend(orient="right", title=None, labelLimit=220)),
        order=alt.Order("component_order:Q"),
        stroke=alt.condition(alt.datum.component == "Main haul M", alt.value("black"), alt.value(None)),
        strokeWidth=alt.condition(alt.datum.component == "Main haul M", alt.value(2), alt.value(0)),
        tooltip=["chain", "component", alt.Tooltip("CHF/pallet:Q", format=".2f")],
    ).properties(height=290)
    st.altair_chart(bars, use_container_width=True)
    with st.expander("Breakdown table"):
        tab = pd.DataFrame({"Road": r.road_breakdown, "CST": r.cst_breakdown}).fillna(0.0)
        tab.loc["TOTAL"] = [r.road_cost, r.cst_cost]
        st.dataframe(tab.style.format("{:.2f}"), width="stretch")

with right:
    st.subheader("M_max: how expensive may the funicular be?")
    by_n, by_drop = chart_series(lv)
    n_rows, d_rows, missing = [], [], []
    if routed:
        for (n, b), p in by_n.items():
            res = routed_result(rt, p, price)
            if res is None:
                missing.append(p)
            else:
                n_rows.append((n, "bundling on" if b else "bundling off", res[0].m_max))
        for f, p in by_drop.items():
            res = routed_result(rt, p, price)
            if res is None:
                missing.append(p)
            else:
                d_rows.append((f, f"N = {p.shippers}, " + ("bundled" if p.bundling else "not bundled"), res[0].m_max))
    else:
        for n in SHIPPERS:
            try:
                n_rows.append((n, "bundled (formula)",
                               formula_result(params, vehicles, dataclasses.replace(lv, shippers=n), price).m_max))
            except ERRORS:
                pass
        for f in DROP_SCALES:
            try:
                d_rows.append((f, "formula",
                               formula_result(params, vehicles, dataclasses.replace(lv, drop_scale=f), price).m_max))
            except ERRORS:
                pass

    def m_chart(rows, xtitle):
        df = pd.DataFrame(rows, columns=["x", "series", "M_max"])
        line = alt.Chart(df).mark_line(point=True).encode(
            x=alt.X("x:O", title=xtitle), y=alt.Y("M_max:Q", title="M_max CHF/pallet"),
            color=alt.Color("series:N", legend=alt.Legend(orient="top", title=None)),
            tooltip=["x", "series", alt.Tooltip("M_max:Q", format=".2f")])
        rule = alt.Chart(pd.DataFrame({"y": [M]})).mark_rule(strokeDash=[4, 4], color="gray").encode(y="y:Q")
        txt = alt.Chart(pd.DataFrame({"y": [M], "t": [f"current M = {M:g}"]})).mark_text(
            align="left", dx=4, dy=-6, color="gray").encode(y="y:Q", text="t:N")
        return (line + rule + txt).properties(height=230)

    t1, t2 = st.tabs(["vs shippers N", "vs drop scale"])
    with t1:
        st.altair_chart(m_chart(n_rows, "shippers N"), use_container_width=True)
    with t2:
        st.altair_chart(m_chart(d_rows, "drop scale (days of demand per delivery)"), use_container_width=True)
    st.caption("Above the dashed line CST beats road at the current M. Each point re-routes the day.")
    if missing:
        st.info(f"{len(missing)} chart point(s) not pre-computed for these levers (gaps in the lines).")
        if st.button(f"Solve {len(missing)} missing chart point(s) (~10–30 s each)"):
            bar = st.progress(0.0)
            for i, p in enumerate(missing, 1):
                try:
                    solve(rt, p)
                except ERRORS as e:
                    st.warning(f"{p}: {e}")
                bar.progress(i / len(missing))
            st.rerun()

# ------------------------------------------------------------------ map + checks

mleft, mright = st.columns([1.4, 1])
with mleft:
    st.subheader("Routed tours from the hub")
    if not routed or plan is None:
        st.info("The map shows routed tours: switch the last mile to 'routed'.")
    else:
        try:
            hub_lat, hub_lon = ov["hub_lat"], ov["hub_lon"]
            all_tours = sorted(plan.tours, key=lambda t: t.depart_min)
            hours = sorted({int(t.depart_min // 60) for t in all_tours})
            lo_h, hi_h = (hours[0], hours[-1]) if hours else (0, 0)
            if hi_h > lo_h:
                lo_h, hi_h = st.slider("Tours leaving the hub between (hour)", hours[0], hours[-1] + 1,
                                       (hours[0], hours[0] + 1))
            else:
                hi_h = lo_h + 1
            paths, legs, stops = [], [], []
            for i, t in enumerate(all_tours):
                if not lo_h * 60 <= t.depart_min < hi_h * 60:
                    continue
                col = TOUR_COLORS[i % len(TOUR_COLORS)]
                pts = [plan.nodes[s - 1] for s in t.stops]
                clock = f"{int(t.depart_min // 60):02d}:{int(t.depart_min % 60):02d}"
                name = f"tour {i + 1}, leaves {clock}, {len(pts)} stops, {t.km:.1f} km"
                body = [[n.customer.lon, n.customer.lat] for n in pts]
                paths.append({"path": body, "color": col, "name": name})
                legs += [{"path": [[hub_lon, hub_lat], body[0]], "color": col, "name": name},
                         {"path": [body[-1], [hub_lon, hub_lat]], "color": col, "name": name}]
                stops += [{"lon": n.customer.lon, "lat": n.customer.lat, "color": col,
                           "name": f"{n.customer.name} ({n.customer.category}), {n.eup:g} EUP, "
                                   f"window {n.window_start_h:g}–{n.window_end_h:g} h, {name}"} for n in pts]
            tours = [t for t in all_tours if lo_h * 60 <= t.depart_min < hi_h * 60]
            custs = [{"lon": c_.lon, "lat": c_.lat, "name": f"{c_.name} ({c_.category})"} for c_ in rt.customers]
            layers = [
                pdk.Layer("ScatterplotLayer", custs, get_position="[lon, lat]", get_radius=18,
                          get_fill_color=[160, 160, 160, 110], pickable=True),
                pdk.Layer("PathLayer", legs, get_path="path", get_color="color", width_min_pixels=1,
                          get_width=1, opacity=0.18, pickable=False),
                pdk.Layer("PathLayer", paths, get_path="path", get_color="color", width_min_pixels=3,
                          get_width=4, opacity=0.9, pickable=True),
                pdk.Layer("ScatterplotLayer", stops, get_position="[lon, lat]", get_radius=25,
                          get_fill_color="color", pickable=True),
                pdk.Layer("ScatterplotLayer", [{"lon": hub_lon, "lat": hub_lat, "name": f"Hub: {hub}"}],
                          get_position="[lon, lat]", get_radius=90, get_fill_color=[0, 0, 0, 230], pickable=True),
            ]
            clat = sum(c_.lat for c_ in rt.customers) / len(rt.customers)
            clon = sum(c_.lon for c_ in rt.customers) / len(rt.customers)
            view = pdk.ViewState(latitude=(clat + hub_lat) / 2, longitude=(clon + hub_lon) / 2, zoom=13.3)
            st.pydeck_chart(pdk.Deck(layers=layers, initial_view_state=view, map_provider="carto", map_style="light",
                                     tooltip={"text": "{name}"}), use_container_width=True)
            who = (f"one shipper's fleet of {plan.fleets} (bundling off)" if plan.fleets > 1
                   else "the bundled CST fleet")
            st.caption(f"{len(tours)} of {len(all_tours)} tours of {who} shown ({lo_h:02d}:00–{hi_h:02d}:00). "
                       "Bold lines join stops in visiting order, faint lines are the hub legs (straight segments, "
                       "not street geometry); costs use real road times and km. Grey: all district customers.")
            with st.expander("Tour table"):
                st.dataframe(pd.DataFrame([{
                    "tour": i + 1, "leaves": f"{int(t.depart_min // 60):02d}:{int(t.depart_min % 60):02d}",
                    "back": f"{int(t.return_min // 60):02d}:{int(t.return_min % 60):02d}",
                    "stops": len(t.stops), "EUP": round(sum(plan.nodes[s - 1].eup for s in t.stops), 2),
                    "km": round(t.km, 1)} for i, t in enumerate(all_tours)]), hide_index=True, width="stretch")
        except ERRORS as e:
            st.warning(f"Map unavailable: {e}")

with mright:
    st.subheader("Checks (Swiss rules today)")
    for name, val in r.checks.items():
        ok = str(val).startswith("OK")
        st.markdown(f"{'✅' if ok else '⚠️'} **{name}**: {val}")
    w = r.road_windows
    if w:
        share = w["missed"] / w["deliveries"] if w["deliveries"] else 0.0
        st.markdown(f"{'✅' if not w['missed'] else '⚠️'} **road vs customer windows**: {w['missed']:,.0f} of "
                    f"{w['deliveries']:,.0f} road deliveries/day miss their window ({share:.0%}); meeting all windows "
                    f"needs {w['trucks_needed']:,.0f} trucks (+{w['extra_trucks']:,.0f}) → road "
                    f"{w['cost_per_pallet']:.2f} CHF/pallet, M_max {w['cost_per_pallet'] - r.cst_cost_excl_main_haul:.2f}")
        for end_h, n_stops, first in w["impossible"]:
            st.markdown(f"⚠️ road cannot reach {n_stops:,.0f} deliveries due by {end_h:05.2f} h "
                        f"(first truck arrives {first:.2f} h)")
    if plan is not None and plan.totals.unserved_stops:
        st.markdown(f"⚠️ **unserved**: {plan.totals.unserved_stops} CST deliveries "
                    f"({plan.totals.unserved_eup:g} EUP) do not fit the windows")
    for msg in dict.fromkeys(r.warnings):
        st.warning(msg)

# ------------------------------------------------------------------ inputs table

st.subheader("Inputs: CST data vs our assumptions")
lever_values = {"main_haul_price_chf_eup": M, "shippers_bundled": shippers, "demand_factor": demand}
if routed:
    lever_values.update({"drop_scale": drop, "lm_bundling": 1.0 if bundling else 0.0,
                         "bundling_even_split": 1.0 if mode == "even" else 0.0, "wage_factor": wage,
                         "switch_night_premium": price["switch_night_premium"]})
rows = []
for p in loaded.values():
    used = lever_values.get(p.name, p.value)
    note = p.note + (" [PROVISIONAL hub site]" if p.name.startswith("hub_edge") else "")
    rows.append({"name": p.name, "value": p.value, "used": used, "unit": p.unit, "origin": p.origin,
                 "lever": "lever" if p.name in lever_values and used != p.value else "", "source": p.source,
                 "note": note})


def csv_rows(path):
    if not path.exists():
        return []
    with path.open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


for cat in csv_rows(CATEGORIES_FILE):
    rows.append({"name": f"customer category: {cat['category']}", "value": float(cat["eup_per_day"] or 0),
                 "used": float(cat["eup_per_day"] or 0) * (demand if routed else 1), "unit":
                 f"EUP/day, window {cat['window_start_h']}–{cat['window_end_h']} h, {cat['weight_kg']} kg/EUP",
                 "origin": "ASSUMPTION", "lever": "lever" if demand != 1 and routed else "",
                 "source": cat["source"], "note": cat["note"]})
cst_v = {v["name"]: v for v in csv_rows(CST_VEHICLES_FILE)}
for v in csv_rows(ASSUMED_VEHICLES_FILE):
    if v["name"] not in (Scenario().road_vehicle, vehicle):
        continue
    c_ = cst_v.get(v["name"])
    for col, unit in (("payload_t", "t"), ("variable_chf_km", "CHF/km"), ("fixed_chf_h", "CHF/h"),
                      ("floor_eup", "EUP"), ("floor_roll_containers", "roll containers"), ("city_kmh", "km/h")):
        src = c_ if (c_ is not None and col in c_ and c_[col].strip()) else v
        if not src.get(col, "").strip():
            continue
        rows.append({"name": f"vehicle {v['name']}: {col}", "value": float(src[col]), "used": float(src[col]),
                     "unit": unit, "origin": "CST" if src is c_ else "ASSUMPTION", "lever": "",
                     "source": src["source"], "note": src["note"]})
inputs = pd.DataFrame(rows)
f1, f2 = st.columns([1, 2])
origins = f1.multiselect("Origin", ["CST", "ASSUMPTION"], default=["CST", "ASSUMPTION"])
query = f2.text_input("Search name / source", "")
shown = inputs[inputs["origin"].isin(origins)]
if query:
    q = query.lower()
    shown = shown[shown["name"].str.lower().str.contains(q, regex=False)
                  | shown["source"].str.lower().str.contains(q, regex=False)]
n_cst = int((inputs["origin"] == "CST").sum())
st.caption(f"{n_cst} CST values, {len(inputs) - n_cst} assumptions. 'used' is the value in this run; "
           "'lever' marks values the sidebar changed.")
st.dataframe(shown.sort_values(["origin", "name"]), hide_index=True, width="stretch",
             column_config={"value": st.column_config.NumberColumn(format="%.4g"),
                            "used": st.column_config.NumberColumn(format="%.4g")})
