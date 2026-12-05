/* App state and wiring: every change goes through schedule() -> compute() -> render. */
(function () {
  "use strict";
  const D = window.CST_DATA, CONTENT = window.CST_CONTENT;
  const BASE = Object.fromEntries(Object.entries(D.params).map(([k, p]) => [k, p.value]));
  const BASE_SC = { road_vehicle: "Truck 18 t, diesel", lm_vehicle: "Delivery van 3.5 t, electric", hub_location: "Inner city" };
  const AREA = window.CSTRouting.districtAreaKm2(D.district);
  const ROUTE_PARAMS = ["drop_scale", "demand_factor", "shippers_bundled", "address_overlap_share", "lm_bundling", "bundling_even_split",
    "capacity_rounding_step_eup", "stop_service_fixed_min", "stop_service_min_per_eup", "loading_fixed_min", "loading_per_eup_min",
    "max_shift_h", "lm_start_h", "hgv_night_ban_end_h", "routing_detour_factor", "min_driver_shift_h", "offhours_deadline_h",
    "night_start_h", "night_end_h", "hub_lat", "hub_lon", "hub_edge_lat", "hub_edge_lon",
    "routing_use_roads", "urban_speed_factor", ...Object.keys(D.params).filter((k) => k.startsWith("speed_kmh_"))];

  const WB = D.workbook || null;
  /** Rank-1 hub of each group is the default (project workbook); rank 2 can be picked on the map or in the hub card. */
  const defaultHubSel = () => {
    const o = {};
    if (WB) WB.hubs.forEach((h) => { if (h.rank === 1) o[h.category] = h.id; });
    return o;
  };
  const deepCats = () => JSON.parse(JSON.stringify(D.categories));
  const state = {
    P: Object.assign({}, BASE), sc: Object.assign({}, BASE_SC), mode: "routed", preset: "base", hubSel: defaultHubSel(),
    enabled: Object.fromEntries(Object.keys(D.categories).map((c) => [c, true])), cats: deepCats(),
    // regulation layer: planning day (0 = Monday), public holiday flag and the permits recorded as valid (workbook permit IDs)
    reg: { enabled: true, day: 1, holiday: false, permits: [], pick: null },
  };
  const wtp = JSON.parse(JSON.stringify(CONTENT.WTP));
  wtp.offered = wtp.services.map(() => true);
  let lastGood = null, clockMin = 240, playing = null, inputsFilter = { q: "", o: "" }, extraNotes = [];

  // ---------------------------------------------------------------- regulation layer
  const RG = () => (window.CSTRegs && window.CSTRegs.ready() ? window.CSTRegs : null);
  const regOn = () => !!(RG() && state.reg.enabled);
  const regCtx = () => ({ day: state.reg.day, holiday: state.reg.holiday, permits: state.reg.permits.slice() });
  const activeKreis = () => (WB && WB.active_kreis) || [4, 5];
  const destCache = new Map();
  /** Delivery address as the engine needs it: district, nearest street piece of the network (within a few tens of metres). */
  function destOf(i) {
    if (destCache.has(i)) return destCache.get(i);
    const c = D.customers[i], det = WB && WB.detail && WB.detail[i] && WB.detail[i].name === c[3] ? WB.detail[i] : null;
    const near = window.CSTRoads && window.CSTRoads.available() ? window.CSTRoads.nearest(c[0], c[1]) : null;
    const maxM = RG() ? RG().DELIVERY_DIST_M : 60;
    const d = { lat: c[0], lon: c[1], kreis: det ? det.kreis : null, address: det ? det.address : c[3], name: c[3],
      edges: near && near.d <= maxM ? [near.e] : [], edgeDist: near ? near.d : null };
    destCache.set(i, d);
    return d;
  }
  // ---------------------------------------------------------------- street network
  /** Fastest-route matrix between both hubs and all customers on the OSM road graph (null = roads switched off). */
  function roadMatrix(P, vehicle, blocked) {
    return window.CSTRouting.streetMatrix(P, vehicle, D.customers, regOn() ? regCtx() : null, blocked);
  }

  // ---------------------------------------------------------------- routing with a small cache
  const planCache = new Map();
  const blockedMemory = new Map(); // illegal-at-arrival arcs per vehicle and rule context (see CSTRouting.planLegal)
  const lmCandidates = () => Object.values(D.vehicles).filter((v) => !v.name.startsWith("Semi"));
  const proxyCost = (P) => (v) => {
    const hourly = v.name === window.CSTModel.E_CARGO_BIKE ? (P.staff_cost_chf_h || 0) + (P.ebike_own_cost_chf_h || 0) : v.fixed_chf_h;
    return (hourly + v.variable_chf_km * v.city_kmh) / Math.max(0.5, v.floor_eup);
  };
  function regsOpts(P) {
    if (!regOn()) return null;
    return { ctx: regCtx(), kreis: activeKreis(), dest: destOf, candidates: lmCandidates(), proxy: proxyCost(P) };
  }
  function getPlan(P, lmVehicle, hubLocation) {
    const key = JSON.stringify([lmVehicle, hubLocation, ROUTE_PARAMS.map((n) => P[n]), state.enabled, state.cats, regOn() ? [regCtx()] : 0]);
    if (planCache.has(key)) return planCache.get(key);
    const vehicle = D.vehicles[lmVehicle];
    const plan = window.CSTRouting.planLegal(P, vehicle, D.customers, state.cats,
      { hub: hubLocation === "City edge" ? "edge" : "inner", enabled: state.enabled, regs: regsOpts(P), memory: blockedMemory, roadsFor: (v, blocked) => roadMatrix(P, v, blocked) });
    planCache.set(key, plan);
    if (planCache.size > 40) planCache.delete(planCache.keys().next().value);
    return plan;
  }

  function priced(P, sc, mode) {
    let plan = getPlanSafe(P, sc);
    let replaced = null;
    // the chosen last-mile vehicle may not legally serve any delivery: use the cheapest legal alternative instead (and say so)
    if (!plan.ok && plan.needsVehicle && plan.needsVehicle !== sc.lm_vehicle) {
      replaced = sc.lm_vehicle;
      sc = Object.assign({}, sc, { lm_vehicle: plan.needsVehicle });
      plan = getPlanSafe(P, sc);
      if (plan.ok) plan.replaced = replaced;
    }
    const out = { sc, replaced };
    if (mode === "formula") return Object.assign(out, { result: window.CSTModel.evaluate(P, D.vehicles, sc, {}), plan });
    if (!plan.ok) return Object.assign(out, { result: { ok: false, errors: plan.errors }, plan });
    return Object.assign(out, { result: window.CSTRouting.priceRouted(P, D.vehicles, sc, {}, plan, AREA), plan });
  }
  function getPlanSafe(P, sc) {
    try { return getPlan(P, sc.lm_vehicle, sc.hub_location); } catch (e) { return { ok: false, errors: ["routing error: " + e.message] }; }
  }

  // ---------------------------------------------------------------- legal operating times
  let PEcur = null;
  const PE = () => PEcur || state.P;
  /**
   * Start times of the road truck and the last-mile vehicle are pushed to the earliest legal minute (national night / Sunday ban,
   * local night-ban zones). The user's own value stays in the control; the legal one is what the model uses and is reported.
   */
  function legalParams(P) {
    const adj = [], P2 = Object.assign({}, P);
    const R = RG();
    if (!R || !state.reg.enabled) return { P2, adj };
    const ctx = regCtx();
    // last mile: the legal minute is the DEPARTURE from the hub, so the shift (loading) starts earlier by the fixed loading time
    const one = (label, param, vehicleName) => {
      const v = D.vehicles[vehicleName];
      if (!v) return;
      const want = P[param] * 60;
      const e = R.earliestStart(v, ctx, activeKreis(), want);
      if (e.none) adj.push({ label, param, vehicle: vehicleName, status: R.STATUS.INF, wanted: want, legal: null, reasons: e.reasons.map((x) => x.why), cites: e.reasons.map((x) => x.cite) });
      else if (e.adjusted) { P2[param] = param === "lm_start_h" ? Math.max(0, e.minute - (P.loading_fixed_min || 0)) / 60 : e.minute / 60; adj.push({ label, param, vehicle: vehicleName, status: R.STATUS.OK, wanted: want, legal: e.minute, reasons: e.reasons.map((x) => x.why), cites: e.reasons.map((x) => x.cite) }); }
    };
    one("Last-mile start", "lm_start_h", state.sc.lm_vehicle);
    one("Road truck start", "road_tour_start_h", state.sc.road_vehicle);
    return { P2, adj };
  }

  // ---------------------------------------------------------------- break-even sweeps (sheet formula)
  function sweep(param, xs) {
    return xs.map((x) => {
      const r = window.CSTModel.evaluate(PE(), D.vehicles, state.sc, { [param]: x });
      return r.ok ? r.m_max : NaN;
    });
  }
  const range = (lo, hi, n) => Array.from({ length: n }, (_, i) => lo + (hi - lo) * i / (n - 1));
  function sweeps() {
    const P = PE();
    const one = (param, title, xs, unit, xFmt) => {
      const ys = sweep(param, xs);
      const x0 = P[param];
      const r0 = window.CSTModel.evaluate(P, D.vehicles, state.sc, {});
      return { title, xs, ys, x0, y0: r0.ok ? r0.m_max : NaN, unit, xFmt };
    };
    const stopKm = (() => { const r = window.CSTModel.evaluate(P, D.vehicles, state.sc, {}); return r.ok ? r.detail.dstop_cst : 0.5; })();
    const sd = one("stop_distance_override_km", "vs. distance between stops (km)", range(0.1, 4, 40), "km between stops");
    sd.x0 = P.stop_distance_override_km > 0 ? P.stop_distance_override_km : stopKm;
    return [
      one("drop_size_eup", "vs. pallets per stop", range(0.25, 12, 48), "pallets per stop"),
      one("daily_volume_per_shipper", "vs. daily volume per shipper", range(20, 1200, 60), "pallets/day per shipper"),
      one("shippers_bundled", "vs. shippers bundled N", range(1, 12, 12), "shippers"),
      sd,
    ];
  }

  // ---------------------------------------------------------------- comparisons
  function compareHub() {
    const out = {};
    for (const loc of ["Inner city", "City edge"]) out[loc] = priced(PE(), Object.assign({}, state.sc, { hub_location: loc }), state.mode).result;
    return out;
  }
  function compareBundle(cur) {
    const N = PE().shippers_bundled;
    if (state.mode === "routed") {
      if (!(N > 1)) return null;
      const on = PE().lm_bundling === 1;
      const alt = priced(Object.assign({}, PE(), { lm_bundling: on ? 0 : 1 }), state.sc, "routed").result;
      const a = on ? cur : alt, b = on ? alt : cur;
      const diff = a.ok && b.ok ? a.cst_cost - b.cst_cost : NaN;
      return {
        aTitle: `Bundled: one CST fleet for ${N} shippers`, a, bTitle: `Unbundled: ${N} separate fleets`, b, aOn: on,
        note: isFinite(diff) ? `Bundling ${diff <= 0 ? "saves" : "costs"} <b>${window.CSTResults.chf(Math.abs(diff))} CHF per pallet</b> in the CST chain: fewer, fuller tours to the same customers.` : "",
      };
    }
    const single = window.CSTModel.evaluate(PE(), D.vehicles, state.sc, { shippers_bundled: 1 });
    if (!(N > 1)) return null;
    const diff = cur.ok && single.ok ? single.cst_cost - cur.cst_cost : NaN;
    return {
      aTitle: `${N} shippers bundled at the hub`, a: cur, bTitle: "One shipper alone", b: single, aOn: true,
      note: isFinite(diff) ? `Bundling ${N} shippers saves <b>${window.CSTResults.chf(diff)} CHF per pallet</b> (sheet formula: shared addresses become one stop).` : "",
    };
  }

  // ---------------------------------------------------------------- compute + render
  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; compute(); });
  }

  function compute() {
    window.CSTControls.sync(state);
    let out;
    const lp = legalParams(state.P);
    PEcur = lp.P2;
    try { out = priced(PEcur, state.sc, state.mode); } catch (e) { out = { result: { ok: false, errors: ["unexpected error: " + e.message] }, plan: null, sc: state.sc }; }
    const r = out.result;
    const effState = out.sc && out.sc !== state.sc ? Object.assign({}, state, { sc: out.sc }) : state;
    if (window.CSTRegUI) window.CSTRegUI.render({ state, effState, plan: out.plan, result: r, adj: lp.adj, replaced: out.replaced, destOf, regCtx, lmCandidates: lmCandidates(), P: PEcur, onChange: schedule });
    const errBox = document.getElementById("errors");
    window.CSTResults.live(r, state.P.main_haul_price_chf_eup);
    const busy = document.getElementById("road-busy");
    if (busy) busy.hidden = true;
    if (out.plan) window.CSTMap.update({ plan: out.plan, hub_location: state.sc.hub_location, hubSel: state.hubSel, enabled: state.enabled, P: PEcur });
    if (window.CSTWorkbook) window.CSTWorkbook.render(state, selectHub);
    updateMapCard(out.plan, r, effState);
    tick();
    if (!r.ok) {
      errBox.hidden = false;
      errBox.innerHTML = "<b>These inputs cannot be calculated:</b> " + r.errors.map((e) => window.CSTControls.esc(e)).join(" · ") + (lastGood ? "<br>The results below still show the last valid calculation." : "");
      document.getElementById("results").style.opacity = lastGood ? 0.55 : 1;
      return;
    }
    errBox.hidden = true;
    document.getElementById("results").style.opacity = 1;
    lastGood = r;
    const ctx = {
      state: effState, result: r, plan: out.plan, sweeps: sweeps(), cmpHub: compareHub(), cmpBundle: compareBundle(r),
      wtp, onWtp: () => window.CSTResults.render(Object.assign(ctx, {})), inputsFilter, extraNotes, clockMin,
    };
    window.CSTResults.render(ctx);
    lastCtx = ctx;
  }
  let lastCtx = null;

  function updateMapCard(plan, r, st) {
    const card = document.getElementById("map-card");
    const lv = (st || state).sc.lm_vehicle;
    if (!plan || !plan.ok) {
      card.innerHTML = `<h4>Routing</h4><div class="row">${window.CSTControls.esc((plan && plan.errors || ["not available"]).join("; "))}</div>`;
      return;
    }
    const T = plan.totals;
    const fmt = window.CSTResults.chf;
    card.innerHTML = `<h4>${state.mode === "routed" ? "Routed last mile" : "Map tours (illustration)"}</h4>
      <div class="row">Vehicle<b>${window.CSTControls.esc(lv)}</b></div>
      <div class="row">Pallets / day<b>${fmt(T.pallets, 1)}</b></div>
      <div class="row">Stops · tours<b>${Math.round(T.stops)} · ${Math.round(T.tours)}</b></div>
      <div class="row">Vehicles (shifts)<b>${Math.round(T.vehicles)}</b></div>
      <div class="row">Km per pallet<b>${fmt(T.km / T.pallets)}</b></div>
      <div class="row">Routing<b>${plan.road ? "OSM streets" : "Straight line × detour"}</b></div>
      <div class="row">Avg. driving speed<b>${T.drive_h > 0 ? fmt(T.km / T.drive_h, 1) : "–"} km/h</b></div>
      <div class="row">Last delivery<b>${window.CSTResults.clock(T.last_delivery_h)}</b></div>
      ${r && r.ok ? `<div class="row">CST CHF / pallet<b style="color:var(--mint)">${fmt(r.cst_cost)}</b></div>` : ""}
      ${plan.fleetCount > 1 ? `<div class="row" style="color:var(--amber)">Showing shipper 1 of ${plan.fleetCount} fleets</div>` : ""}
      <div class="legend">${Object.entries(window.CSTCharts.WINDOW_COLORS).map(([e, c]) => `<div><span class="swatch" style="background:${c}"></span>tour for window until ${String(e).padStart(2, "0")}:00</div>`).join("")}
        <div><span class="dot" style="background:#fff"></span>customer served by now</div></div>`;
    document.getElementById("map-note").innerHTML = state.mode === "routed"
      ? (plan.road
        ? "Tours: in-browser heuristic (sweep per delivery window, nearest neighbour + 2-opt on drive time, shifts ≤ max shift). Every leg is the fastest route on the OpenStreetMap street network: one-way streets, speed limits (or our class defaults where OSM has none), the vehicle's top speed and an urban traffic factor. Numbers on the vehicles are driver shifts."
        : "Tours: in-browser heuristic. Street routing is switched off, so distances are straight lines × detour factor and the lines on the map are not street routes.")
      : "The cost now uses the sheet formula; the tours on the map are the routed plan for the same settings, shown for illustration.";
  }

  // ---------------------------------------------------------------- clock / animation
  let simSpeed = 40; // simulated minutes per real second
  function tick() {
    const s = window.CSTMap.setClock(clockMin, playing !== null);
    document.getElementById("clock-label").textContent = window.CSTResults.clock(clockMin / 60);
    document.getElementById("clock").value = clockMin;
    const pct = s.total ? s.delivered / s.total * 100 : 0;
    document.getElementById("clock-stats").innerHTML = s.total
      ? `<b>${s.onRoad}</b> on the road · <b>${s.loading}</b> loading at the hub · <b>${s.delivered.toFixed(1)}</b> / ${s.total.toFixed(1)} pallets delivered (${pct.toFixed(0)} %)${s.scaled ? ` · per shipper` : ""}`
      : "";
    if (window.CSTFleet) window.CSTFleet.render(s.states || [], s.sim, clockMin);
    const g = document.getElementById("gantt");
    if (g) window.CSTCharts.moveGanttClock(g, clockMin);
  }
  function togglePlay() {
    const btn = document.getElementById("play");
    if (playing) { clearInterval(playing); playing = null; btn.textContent = "▶"; return; }
    if (clockMin >= 700) clockMin = 180;
    btn.textContent = "❚❚";
    playing = setInterval(() => {
      clockMin += simSpeed * 0.04;
      if (clockMin >= 720) { clockMin = 720; togglePlay(); }
      tick();
    }, 40);
  }

  // ---------------------------------------------------------------- handlers
  // Changing a road-class speed means a new search over the whole street network (about a second), so wait
  // until the slider rests. Everything else, including urban_speed_factor, recalculates immediately.
  let slowTimer = null;
  /** Use one of the workbook's hub candidates: moves the hub of its group and switches to that group. */
  function selectHub(category, id) {
    const h = WB && id ? WB.hubs.find((x) => x.id === id && x.category === category) : null;
    if (h) {
      state.hubSel[category] = h.id;
      if (category === "Inner city") { state.P.hub_lat = h.lat; state.P.hub_lon = h.lon; }
      else { state.P.hub_edge_lat = h.lat; state.P.hub_edge_lon = h.lon; }
    }
    state.sc.hub_location = category;
    state.preset = null;
    schedule();
  }

  function setParam(n, v) {
    state.P[n] = v;
    state.preset = null;
    if (n.startsWith("speed_kmh_")) {
      clearTimeout(slowTimer);
      const el = document.getElementById("road-busy");
      if (el) el.hidden = false;
      slowTimer = setTimeout(() => { schedule(); }, 350);
    } else schedule();
  }
  function applyPreset(id) {
    const pr = CONTENT.PRESETS.find((p) => p.id === id);
    state.P = Object.assign({}, BASE);
    state.sc = Object.assign({}, BASE_SC);
    state.hubSel = defaultHubSel();
    extraNotes = [];
    if (pr.p) Object.assign(state.P, pr.p);
    if (pr.scale) for (const [k, f] of Object.entries(pr.scale)) state.P[k] = BASE[k] * f;
    if (pr.sc) Object.assign(state.sc, pr.sc);
    if (pr.fromParam) for (const [k, src] of Object.entries(pr.fromParam)) state.P[k] = BASE[src];
    if (pr.special === "breakdown") {
      const shuttle = roadShuttleCost(state.P);
      state.P.main_haul_price_chf_eup = +shuttle.toFixed(2);
      const shuttleCo2 = roadShuttleCo2(state.P);
      if (state.P.co2_electricity_kg_kwh > 0 && state.P.funicular_distance_km > 0) {
        state.P.funicular_kwh_per_eup_km = shuttleCo2 / (state.P.funicular_distance_km * state.P.co2_electricity_kg_kwh);
        extraNotes.push(`Funicular breakdown: main-haul emissions = the truck shuttle's ${shuttleCo2.toFixed(2)} kg CO2-eq/pallet ("funicular energy per pallet-km" set to the equivalent).`);
      }
      state.P.funicular_speed_kmh = state.P.road_access_speed_kmh;
      extraNotes.push(`Funicular breakdown (team ASSUMPTION): M replaced by a full 18 t truck shuttle from the consolidation hub to the urban hub = ${shuttle.toFixed(2)} CHF/pallet (CST truck rates, ${state.P.funicular_distance_km} km each way); "funicular speed" set to the road speed.`);
    }
    state.preset = id;
    schedule();
  }
  /** Pallets per full 18 t diesel shuttle truck (payload or floor space). */
  function shuttleLoad(P) {
    const v = D.vehicles["Truck 18 t, diesel"];
    const w = window.CSTModel.averageWeightKg(P) || 300;
    const step = P.capacity_rounding_step_eup;
    return Math.max(step, Math.min(v.floor_eup, Math.floor(v.payload_t * 1000 / w / step + 1e-9) * step));
  }
  /** kg CO2-eq per pallet of that shuttle, there and back. */
  function roadShuttleCo2(P) {
    return 2 * P.funicular_distance_km * window.CSTModel.vehicleCo2KgKm(P, "Truck 18 t, diesel") / shuttleLoad(P);
  }
  /** Fallback main haul when the funicular is down: full 18 t diesel truck there and back, per pallet (CST rates). */
  function roadShuttleCost(P) {
    const v = D.vehicles["Truck 18 t, diesel"];
    const w = window.CSTModel.averageWeightKg(P) || 300;
    const step = P.capacity_rounding_step_eup;
    const q = Math.max(step, Math.min(v.floor_eup, Math.floor(v.payload_t * 1000 / w / step + 1e-9) * step));
    const km = 2 * P.funicular_distance_km;
    const h = km / P.road_access_speed_kmh + (P.loading_fixed_min + q * P.loading_per_eup_min) / 60 + q * w / 1000 * P.unload_min_per_1000kg / 60;
    const pct = P.congestion_surcharge * P.switch_congestion + P.fuel_surcharge_diesel * P.switch_fuel;
    return (km * v.variable_chf_km + h * v.fixed_chf_h) * (1 + pct) / q;
  }

  function buildChips() {
    const box = document.getElementById("cat-chips");
    const counts = {};
    D.customers.forEach((c) => { counts[c[2]] = (counts[c[2]] || 0) + 1; });
    box.innerHTML = Object.keys(D.categories).filter((c) => counts[c]).map((c) =>
      `<span class="chip on" data-cat="${c}"><span class="dot" style="background:${window.CSTMap.catColor(c, D.categories)}"></span>${c.replace("_", " ")} <small>${counts[c]}</small></span>`).join("") +
      '<span class="fine" style="align-self:center;margin:0 0 0 6px">Click a category to drop it from today\'s deliveries.</span>';
    box.querySelectorAll(".chip").forEach((ch) => ch.addEventListener("click", () => {
      const c = ch.dataset.cat;
      state.enabled[c] = state.enabled[c] === false;
      ch.classList.toggle("on", state.enabled[c]); ch.classList.toggle("off", !state.enabled[c]);
      state.preset = null;
      schedule();
    }));
  }

  function initInputsTable() {
    document.getElementById("inputs-search").addEventListener("input", (e) => { inputsFilter.q = e.target.value.trim().toLowerCase(); if (lastCtx) window.CSTResults.render(lastCtx); });
    document.querySelectorAll("#inputs-origin button").forEach((b) => b.addEventListener("click", () => {
      document.querySelectorAll("#inputs-origin button").forEach((x) => x.classList.toggle("on", x === b));
      inputsFilter.o = b.dataset.o;
      if (lastCtx) window.CSTResults.render(lastCtx);
    }));
  }

  function start() {
    const selectVehicle = (id) => { window.CSTMap.select(id); if (window.CSTFleet) window.CSTFleet.refresh(); tick(); };
    window.CSTMap.init({ onHubSelect: selectHub, onVehicleSelect: selectVehicle, onCustomerSelect: (i) => window.CSTRegUI && window.CSTRegUI.selectCustomer(i) });
    if (window.CSTFleet) window.CSTFleet.init({ onSelect: selectVehicle });
    document.querySelectorAll("#sim-speed button").forEach((b) => b.addEventListener("click", () => {
      simSpeed = +b.dataset.s;
      document.querySelectorAll("#sim-speed button").forEach((x) => x.classList.toggle("on", x === b));
    }));
    window.CSTControls.init(state, {
      onParam: (n, v, isReset) => { setParam(n, v); if (isReset) window.CSTControls.sync(state); },
      onScenario: (k, v) => { state.sc[k] = v; state.preset = null; schedule(); },
      onMode: (m) => { state.mode = m; schedule(); },
      onPreset: applyPreset,
      onResetAll: () => {
        state.cats = deepCats();
        Object.keys(state.enabled).forEach((c) => { state.enabled[c] = true; });
        document.querySelectorAll("#cat-chips .chip").forEach((ch) => { ch.classList.add("on"); ch.classList.remove("off"); });
        window.CSTControls.syncCategories(state);
        applyPreset("base");
      },
      onCategory: (cat, f, v) => { state.cats[cat][f] = v; state.preset = null; schedule(); },
    });
    buildChips();
    initInputsTable();
    document.getElementById("play").addEventListener("click", togglePlay);
    document.getElementById("clock").addEventListener("input", (e) => { clockMin = +e.target.value; tick(); });
    compute();
  }

  window.CSTApp = { state, compute, applyPreset };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
