/* In-browser last-mile routing for one planning day (ports the logic of Prototype/src/lastmile.py).
 *
 * The Python prototype solves a VRP with time windows on the OSM road graph (OR-Tools).
 * Here we need answers in a few milliseconds while the jury drags sliders, so we use a
 * transparent heuristic instead:
 *   1. deliveries per customer from customer_categories.csv (drop_scale, demand_factor)
 *   2. split deliveries larger than one vehicle into parts (capacity in roll-container units)
 *   3. per delivery window: angular sweep around the hub, fill a tour while capacity and every
 *      stop's window still hold; stop order by nearest neighbour + 2-opt
 *   4. chain tours into driver shifts (schedule_shifts, same rules as the prototype)
 * Distances and drive times: the fastest street route on the OSM road graph (js/roadnet.js: one-way streets, speed
 * limits, vehicle top speed, urban_speed_factor). Fallback when roads are off or a pair is unreachable: straight
 * line x routing_detour_factor at the vehicle's city km/h (ASSUMPTIONs).
 */
(function () {
  "use strict";
  const { nightOverlapH, evaluate } = window.CSTModel;
  const EPS = 1e-9;

  function havKm(a, b) {
    const R = 6371.0088, rad = Math.PI / 180;
    const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  /** Area of the district polygons in km2 (local equirectangular projection; fine at city scale). */
  function districtAreaKm2(geojson) {
    let total = 0;
    for (const f of (geojson && geojson.features) || []) {
      const polys = f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates;
      for (const poly of polys) {
        poly.forEach((ring, i) => {
          const lat0 = ring.reduce((s, p) => s + p[1], 0) / ring.length * Math.PI / 180;
          const kx = 111.320 * Math.cos(lat0), ky = 110.574;
          let a = 0;
          for (let j = 0, k = ring.length - 1; j < ring.length; k = j++) {
            a += (ring[k][0] * kx) * (ring[j][1] * ky) - (ring[j][0] * kx) * (ring[k][1] * ky);
          }
          total += (i === 0 ? 1 : -1) * Math.abs(a) / 2;
        });
      }
    }
    return total;
  }

  /** Relative demand of one customer vs. its category mean (workbook customers carry it as cu[4]; default 1). */
  const custFactor = (cu) => (typeof cu[4] === "number" && cu[4] >= 0 ? cu[4] : 1);

  function demandMix(customers, categories) {
    let tot = 0, w = 0, c = 0;
    for (const cu of customers) {
      const cat = categories[cu[2]];
      if (!cat || cat.eup_per_day <= 0) continue;
      const e = cat.eup_per_day * custFactor(cu);
      tot += e; w += e * cat.weight_kg; c += e * cat.chilled_share;
    }
    return tot ? [w / tot, c / tot] : [0, 0];
  }

  function buildStops(customers, categories, dropScale, factor, enabled) {
    const stops = [];
    let acc = 0;
    customers.forEach((cu, idx) => {
      const cat = categories[cu[2]];
      if (!cat || cat.eup_per_day <= 0) return;
      if (enabled && enabled[cu[2]] === false) return;
      const before = acc; acc += 1 / dropScale;
      if (Math.floor(acc + EPS) > Math.floor(before + EPS)) {
        stops.push({ cust: idx, lat: cu[0], lon: cu[1], cat: cu[2], name: cu[3],
          eup: cat.eup_per_day * custFactor(cu) * dropScale * factor, ws: cat.window_start_h, we: cat.window_end_h });
      }
    });
    return stops;
  }

  function capacityUnits(v, step, avgW) {
    const byFloor = Math.floor(v.floor_eup / step + EPS);
    const byRc = Math.floor(v.floor_roll_containers + EPS);
    const byPayload = Math.floor(v.payload_t * 1000 / avgW / step + EPS);
    return Math.max(0, Math.min(byFloor, byRc, byPayload));
  }

  function assignShippers(stops, n, overlap) {
    if (n <= 1) return [stops.slice()];
    const s = overlap >= 1 ? 1 : overlap / (n * (1 - overlap) + overlap);
    const lists = Array.from({ length: n }, () => []);
    let acc = 0, rr = 0;
    for (const st of stops) {
      const before = acc; acc += s;
      if (Math.floor(acc + EPS) > Math.floor(before + EPS)) {
        for (let k = 0; k < n; k++) lists[k].push(Object.assign({}, st, { eup: st.eup / n }));
      } else {
        lists[rr % n].push(st); rr++;
      }
    }
    return lists;
  }

  const ADDITIVE = ["pallets", "stops", "tours", "vehicles", "km", "drive_h", "service_h", "wait_h", "load_h", "vehicle_h",
    "driver_h", "pre_deadline_vehicle_h", "driver_night_h", "unserved_stops", "unserved_eup", "split_stops"];

  /** Route one fleet over `stops` from `hub`. All times in minutes after midnight. */
  function routeFleet(P, vehicle, stops, hub, capUnits, step, road, startMin, strict) {
    const warnings = [];
    const detour = P.routing_detour_factor > 0 ? P.routing_detour_factor : 1;
    const kmh = vehicle.city_kmh;
    // nodes: index 0 = hub, then (split) deliveries
    const nodes = [{ lat: hub[0], lon: hub[1], eup: 0, units: 0, ws: 0, we: 24, hub: true, pidx: road ? road.hubIdx : -1 }];
    let nSplit = 0;
    for (const s of stops) {
      const u = Math.max(1, Math.ceil(s.eup / step - EPS));
      const parts = Math.max(1, Math.ceil(u / capUnits));
      if (parts > 1) nSplit++;
      for (let k = 0; k < parts; k++) {
        const part = Math.min(capUnits, u - k * capUnits);
        nodes.push(Object.assign({}, s, { eup: s.eup * part / u, units: part, pidx: road ? 2 + s.cust : -1 }));
      }
    }
    const n = nodes.length;
    const pos = nodes.map((x) => [x.lat, x.lon]);
    // D: kilometres, TM: drive minutes. On the road network both come from the fastest street route
    // (one-way streets make them asymmetric); otherwise straight line x detour factor at the vehicle's city speed.
    const D = new Float64Array(n * n), TM = new Float64Array(n * n);
    let straightPairs = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const o = i * n + j;
      if (road) {
        const sec = road.mat.T[nodes[i].pidx * road.mat.n + nodes[j].pidx];
        if (isFinite(sec)) {
          D[o] = road.mat.M[nodes[i].pidx * road.mat.n + nodes[j].pidx] / 1000;
          TM[o] = sec / road.urban / 60;
          continue;
        }
        straightPairs++;
      }
      if (strict && road) { // regulation layer on: a pair with no legal street route is never joined by a straight line
        D[o] = 1e5; TM[o] = 1e5;
        continue;
      }
      D[o] = havKm(pos[i], pos[j]) * detour;
      TM[o] = D[o] / kmh * 60;
    }
    if (straightPairs && strict) warnings.push(`${straightPairs} stop pairs have no LEGAL street route for ${vehicle.name} (one-way streets, vehicle limits or regulations): they are never combined in one tour and no straight line is drawn`);
    else if (straightPairs) warnings.push(`${straightPairs} stop pairs have no street route for ${vehicle.name} (one-way streets or an HGV ban): straight line x detour factor used for them`);
    const dist = (i, j) => D[i * n + j];
    const tmin = (i, j) => TM[i * n + j];
    const service = nodes.map((x) => (x.hub ? 0 : P.stop_service_fixed_min + x.eup * P.stop_service_min_per_eup));
    const win = nodes.map((x) => [x.ws * 60, x.we * 60]);

    let startH = vehicle.hgv ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h;
    if (startMin !== undefined && startMin !== null) startH = Math.max(startH, startMin / 60); // regulations: earliest legal start
    const fullLoadMin = P.loading_fixed_min + capUnits * step * P.loading_per_eup_min;
    const departEarliest = startH * 60 + fullLoadMin;
    const maxShiftMin = P.max_shift_h * 60;
    const tourMax = maxShiftMin - fullLoadMin;
    win[0] = [startH * 60, 24 * 60];

    function simulate(seq, depart) {
      let t = depart, prev = 0, wait = 0, drive = 0, km = 0;
      const arr = [];
      for (const node of seq) {
        t += tmin(prev, node); drive += tmin(prev, node); km += dist(prev, node);
        if (t > win[node][1] + 1e-6) return null;
        if (t < win[node][0]) { wait += win[node][0] - t; t = win[node][0]; }
        arr.push(t);
        t += service[node];
        prev = node;
      }
      drive += tmin(prev, 0); km += dist(prev, 0);
      return { arr, ret: t + tmin(prev, 0), wait, drive, km };
    }
    function latestDeparture(seq, lo, hi) {
      if (!simulate(seq, lo)) return null;
      for (let i = 0; i < 30 && hi - lo >= 0.05; i++) {
        const mid = (lo + hi) / 2;
        if (simulate(seq, mid)) lo = mid; else hi = mid;
      }
      return lo;
    }
    function tourLength(seq) {
      let s = dist(0, seq[0]) + dist(seq[seq.length - 1], 0);
      for (let i = 1; i < seq.length; i++) s += dist(seq[i - 1], seq[i]);
      return s;
    }
    function driveTime(seq) {
      let s = tmin(0, seq[0]) + tmin(seq[seq.length - 1], 0);
      for (let i = 1; i < seq.length; i++) s += tmin(seq[i - 1], seq[i]);
      return s;
    }
    function orderTour(set) {
      // nearest neighbour from the hub, then 2-opt on drive time. One-way streets make the legs asymmetric,
      // so every reversal is judged on the full tour time, not on the two changed legs.
      const left = new Set(set);
      let seq = [];
      let cur = 0;
      while (left.size) {
        let best = -1, bd = Infinity;
        for (const j of left) { const d = tmin(cur, j); if (d < bd) { bd = d; best = j; } }
        seq.push(best); left.delete(best); cur = best;
      }
      let now = driveTime(seq), improved = true, guard = 0;
      while (improved && guard++ < 50) {
        improved = false;
        for (let i = 0; i < seq.length - 1; i++) {
          for (let k = i + 1; k < seq.length; k++) {
            const cand = seq.slice(0, i).concat(seq.slice(i, k + 1).reverse(), seq.slice(k + 1));
            const t = driveTime(cand);
            if (t < now - 1e-9) { seq = cand; now = t; improved = true; }
          }
        }
      }
      return seq;
    }
    function feasible(seq) {
      // every stop inside its window when leaving as late as possible, and the tour fits one shift
      const dep = latestDeparture(seq, departEarliest, 24 * 60);
      if (dep === null) return false;
      const sim = simulate(seq, dep);
      return !!sim && sim.ret - dep <= tourMax + 1e-6;
    }

    // ---- construction: per window group, angular sweep, fill while feasible
    const groups = new Map();
    const unserved = [];
    for (let i = 1; i < n; i++) {
      const node = nodes[i];
      if (!simulate([i], departEarliest)) { unserved.push(i); continue; }
      const key = node.ws + "-" + node.we;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    }
    if (unserved.length) {
      warnings.push(`${unserved.length} deliveries close before the first ${vehicle.name} can reach them (leaves ${fmtClock(departEarliest / 60)}): not served`);
    }
    const ang = (i) => Math.atan2(pos[i][0] - hub[0], (pos[i][1] - hub[1]) * Math.cos(hub[0] * Math.PI / 180));
    const toursRaw = [];
    for (const [, members] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      // start the sweep at the largest angular gap so a tour never wraps across the hub's far side
      members.sort((a, b) => ang(a) - ang(b));
      let gapAt = 0, gap = -1;
      for (let i = 0; i < members.length; i++) {
        const a = ang(members[i]), b = i + 1 < members.length ? ang(members[i + 1]) : ang(members[0]) + 2 * Math.PI;
        if (b - a > gap) { gap = b - a; gapAt = (i + 1) % members.length; }
      }
      const ordered = members.slice(gapAt).concat(members.slice(0, gapAt));
      let cur = [], units = 0, curSeq = [];
      for (const i of ordered) {
        const u = nodes[i].units;
        if (cur.length && units + u <= capUnits) {
          const trySeq = orderTour(cur.concat([i]));
          if (feasible(trySeq)) { cur.push(i); units += u; curSeq = trySeq; continue; }
        }
        if (cur.length) toursRaw.push(curSeq);
        cur = [i]; units = u; curSeq = [i];
      }
      if (cur.length) toursRaw.push(curSeq);
    }

    // ---- timing and shifts (port of schedule_shifts)
    const tours = toursRaw.map((seq) => {
      const units = seq.reduce((s, i) => s + nodes[i].units, 0);
      return { seq, units, loadMin: P.loading_fixed_min + units * step * P.loading_per_eup_min };
    });
    const info = tours.map((t, i) => {
      let latest = latestDeparture(t.seq, departEarliest, 24 * 60);
      if (latest === null) latest = departEarliest;
      const first = t.seq[0];
      const noWait = Math.max(departEarliest, Math.min(latest, win[first][0] - tmin(0, first)));
      return [latest, noWait, i];
    }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const shifts = [];
    for (const [latest, noWait, i] of info) {
      const t = tours[i];
      let best = null, bestDep = null;
      for (const s of shifts) {
        const dep = Math.max(s.end + t.loadMin, noWait);
        if (dep > latest + 1e-6) continue;
        const sim = simulate(t.seq, dep);
        if (!sim || sim.ret - s.start > maxShiftMin + 1e-6) continue;
        if (!best || s.end > best.end) { best = s; bestDep = dep; }
      }
      const dep = best ? bestDep : noWait;
      const sim = simulate(t.seq, dep) || simulate(t.seq, departEarliest);
      Object.assign(t, { depart: dep, arr: sim.arr, ret: sim.ret, wait: sim.wait, drive: sim.drive, km: sim.km });
      t.svc = t.seq.map((i2) => service[i2]);
      // drive minutes of every leg: hub -> stop 1 -> ... -> last stop -> hub (the simulation moves vehicles by these)
      t.legMin = [tmin(0, t.seq[0])];
      for (let k = 1; k < t.seq.length; k++) t.legMin.push(tmin(t.seq[k - 1], t.seq[k]));
      t.legMin.push(tmin(t.seq[t.seq.length - 1], 0));
      t.serviceMin = t.svc.reduce((s, x) => s + x, 0);
      if (best) { best.tours.push(i); best.end = t.ret; t.shift = shifts.indexOf(best); }
      else { shifts.push({ tours: [i], start: dep - t.loadMin, end: t.ret }); t.shift = shifts.length - 1; }
    }

    const minShift = (P.min_driver_shift_h || 0) * 60;
    const deadline = P.offhours_deadline_h * 60;
    let pre = 0, palletMin = 0, delivered = 0, last = 0;
    for (const t of tours) {
      pre += Math.max(0, Math.min(t.ret, deadline) - (t.depart - t.loadMin));
      t.seq.forEach((node, k) => {
        const e = nodes[node].eup;
        palletMin += e * (t.arr[k] - (t.depart - t.loadMin));
        delivered += e;
        last = Math.max(last, t.arr[k]);
      });
    }
    const sum = (f) => tours.reduce((s, t) => s + f(t), 0);
    const totals = {
      pallets: delivered, stops: sum((t) => t.seq.length), tours: tours.length, vehicles: shifts.length,
      km: sum((t) => t.km), drive_h: sum((t) => t.drive) / 60, service_h: sum((t) => t.serviceMin) / 60,
      wait_h: sum((t) => t.wait) / 60, load_h: sum((t) => t.loadMin) / 60,
      vehicle_h: (sum((t) => t.ret - t.depart) + sum((t) => t.loadMin)) / 60,
      driver_h: shifts.reduce((s, x) => s + Math.max(x.end - x.start, minShift), 0) / 60,
      pre_deadline_vehicle_h: pre / 60,
      mean_lead_h: delivered ? palletMin / delivered / 60 : 0, last_delivery_h: last / 60,
      capacity_eup: capUnits * step,
      driver_night_h: shifts.reduce((s, x) => s + nightOverlapH(x.start / 60, Math.max(x.end - x.start, minShift) / 60,
        P.night_start_h ?? 23, P.night_end_h ?? 6), 0),
      unserved_stops: unserved.length, unserved_eup: unserved.reduce((s, i) => s + nodes[i].eup, 0),
      split_stops: nSplit,
    };
    return { totals, tours, shifts, nodes, warnings, departEarliest, startH };
  }

  function fmtClock(h) {
    const m = Math.round(h * 60);
    return String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
  }

  // ---------------------------------------------------------------- regulation layer (js/regulations.js)
  /**
   * Hard legal filter on the stops of one vehicle.
   * regs: { ctx: {day, holiday, permits}, dest(cust) -> {kreis, edges, lat, lon}, kreis: [districts] }
   * Returns { stops (legal, windows narrowed to the legal interval), flagged, excluded, startMin, adjustments, info }.
   */
  function applyRegulations(P, vehicle, stops, regs) {
    const RG = window.CSTRegs, ST = RG.STATUS;
    const baseStart = (vehicle.hgv ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h) * 60;
    const st = RG.earliestStart(vehicle, regs.ctx, regs.kreis, baseStart);
    const out = { stops: [], flagged: [], excluded: [], startMin: st.minute, wantedStartMin: baseStart, adjustments: [], noLegalTime: st.none, info: new Map() };
    if (st.adjusted) out.adjustments.push({ what: "start", from: baseStart, to: st.minute, reasons: st.reasons.map((r) => r.why) });
    if (st.none) out.adjustments.push({ what: "no legal start", reasons: st.reasons.map((r) => r.why) });
    for (const stop of stops) {
      const dest = regs.dest(stop.cust);
      const w = RG.legalWindow(vehicle, dest, regs.ctx, Math.max(stop.ws * 60, st.minute), stop.we * 60);
      const rec = { cust: stop.cust, name: stop.name, status: w.status, usable: w.usable, reasons: w.reasons, next: w.next, window: [w.a, w.b], wanted: [stop.ws * 60, stop.we * 60], vehicle: vehicle.name };
      out.info.set(stop.cust, rec);
      if (st.none || w.none || !(w.b > w.a)) {
        out.excluded.push(Object.assign({ stop }, rec, { status: st.none && w.status === ST.OK ? ST.INF : w.status, reasons: st.none ? st.reasons.map((r) => r) .concat(w.reasons || []) : w.reasons }));
        continue;
      }
      const legal = Object.assign({}, stop, { ws: w.a / 60, we: w.b / 60, reg: rec });
      out.stops.push(legal);
      if (w.status !== ST.OK) out.flagged.push(rec);
    }
    return out;
  }

  /** Cheapest legal alternative per excluded stop. candidates: vehicle objects; proxy(v): CHF per capacity-hour (lower is better). */
  function assignAlternatives(P, excluded, main, regs) {
    const RG = window.CSTRegs, ST = RG.STATUS;
    const groups = new Map(), unassigned = [];
    for (const ex of excluded) {
      const opts = [];
      for (const v of regs.candidates) {
        if (v.name === main.name) continue;
        const startMin = Math.max((v.hgv ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h) * 60, RG.earliestStart(v, regs.ctx, regs.kreis, P.lm_start_h * 60).minute);
        const w = RG.legalWindow(v, regs.dest(ex.stop.cust), regs.ctx, Math.max(ex.stop.ws * 60, startMin), ex.stop.we * 60);
        const early = RG.earliestStart(v, regs.ctx, regs.kreis, startMin);
        if (w.usable && !early.none && w.b > w.a) opts.push({ v, w, cost: regs.proxy(v) });
      }
      opts.sort((a, b) => a.cost - b.cost);
      if (!opts.length) { unassigned.push(ex); continue; }
      const pick = opts[0];
      if (!groups.has(pick.v.name)) groups.set(pick.v.name, { vehicle: pick.v, stops: [], rejected: new Map() });
      const g = groups.get(pick.v.name);
      g.stops.push(Object.assign({}, ex.stop, { ws: pick.w.a / 60, we: pick.w.b / 60, reg: Object.assign({}, ex, { stop: undefined, status: pick.w.status, usable: true, assigned: pick.v.name, replaced: main.name }) }));
    }
    return { groups: [...groups.values()], unassigned };
  }

  /**
   * Plan one day of last-mile tours.
   * opts: { hub: "inner" | "edge", hubLatLon: [lat, lon] (optional custom), enabled: {category: bool} }
   */
  function planDay(P, vehicle, customers, categories, opts) {
    opts = opts || {};
    const problems = [];
    const num = (n) => (typeof P[n] === "number" && isFinite(P[n]));
    for (const n of ["drop_scale", "demand_factor", "max_shift_h", "capacity_rounding_step_eup", "stop_service_fixed_min",
      "stop_service_min_per_eup", "shippers_bundled", "address_overlap_share", "lm_start_h", "loading_fixed_min", "loading_per_eup_min"]) {
      if (!num(n)) problems.push(n + " must be a number");
    }
    if (!vehicle) problems.push("unknown last-mile vehicle");
    if (problems.length) return { ok: false, errors: problems };
    if (!(P.drop_scale >= 1)) problems.push("drop_scale must be >= 1");
    if (!(P.demand_factor > 0 && P.demand_factor <= 20)) problems.push("demand_factor must be in (0, 20]");
    if (!(P.max_shift_h > 0) || !(P.capacity_rounding_step_eup > 0)) problems.push("max_shift_h and capacity_rounding_step_eup must be > 0");
    if (P.stop_service_fixed_min < 0 || P.stop_service_min_per_eup < 0) problems.push("service times must be >= 0");
    if (!(P.shippers_bundled >= 1 && Number.isInteger(P.shippers_bundled))) problems.push("shippers_bundled must be a whole number >= 1");
    if (!(P.address_overlap_share >= 0 && P.address_overlap_share <= 1)) problems.push("address_overlap_share must be between 0 and 1");
    if (!(vehicle.city_kmh > 0)) problems.push(vehicle.name + ": city speed must be > 0");
    if (typeof P.urban_speed_factor === "number" && !(P.urban_speed_factor > 0 && P.urban_speed_factor <= 2)) problems.push("urban_speed_factor must be in (0, 2]");
    if (P.routing_use_roads === 1) {
      for (const k of Object.keys(P)) if (k.startsWith("speed_kmh_") && !(P[k] > 0 && P[k] <= 200)) problems.push(k + " must be a speed in (0, 200] km/h");
    }
    if (problems.length) return { ok: false, errors: problems };

    const hub = opts.hubLatLon || (opts.hub === "edge" ? [P.hub_edge_lat, P.hub_edge_lon] : [P.hub_lat, P.hub_lon]);
    // street network: points 0 and 1 of the matrix are the two urban hubs, customer c is point 2 + c
    const road = opts.roads && !opts.hubLatLon
      ? { mat: opts.roads, hubIdx: opts.hub === "edge" ? 1 : 0, urban: P.urban_speed_factor > 0 ? P.urban_speed_factor : 1 } : null;
    const step = P.capacity_rounding_step_eup;
    const [avgW, chilled] = demandMix(customers, categories);
    if (!(avgW > 0)) return { ok: false, errors: ["no customer has demand > 0"] };
    const cap = capacityUnits(vehicle, step, avgW);
    if (cap < 1) return { ok: false, errors: [`${vehicle.name} cannot carry one ${step}-EUP unit at ${avgW.toFixed(0)} kg/EUP`] };
    const allStops = buildStops(customers, categories, P.drop_scale, P.demand_factor, opts.enabled);
    if (!allStops.length) return { ok: false, errors: ["no deliveries: every customer category is switched off or has no demand"] };
    // regulation layer: legal windows, legal start time, vehicle exclusions (hard constraints)
    const regs = opts.regs && window.CSTRegs && window.CSTRegs.ready() ? opts.regs : null;
    let regulatory = null, stops = allStops;
    if (regs) {
      regulatory = applyRegulations(P, vehicle, allStops, regs);
      stops = regulatory.stops;
    }
    const strict = !!(regs && road);
    let volume = 0;
    for (const cu of customers) {
      const c = categories[cu[2]];
      if (c && (!opts.enabled || opts.enabled[cu[2]] !== false)) volume += c.eup_per_day * custFactor(cu);
    }
    volume *= P.demand_factor;
    const ends = new Map();
    for (const s of allStops) ends.set(s.we, (ends.get(s.we) || 0) + 1);
    const windowMix = [...ends.entries()].sort((a, b) => a[0] - b[0]).map(([e, c]) => [e, c / allStops.length]);

    // stops the chosen vehicle may not serve legally: cheapest legal alternative vehicle (own tours, own street matrix)
    let altFleets = [];
    if (regs && regulatory.excluded.length) {
      const alt = assignAlternatives(P, regulatory.excluded, vehicle, regs);
      regulatory.unassigned = alt.unassigned;
      altFleets = alt.groups.map((g) => {
        const rd = regs.roadFor ? regs.roadFor(g.vehicle) : null;
        const roadAlt = rd && !opts.hubLatLon ? { mat: rd, hubIdx: opts.hub === "edge" ? 1 : 0, urban: P.urban_speed_factor > 0 ? P.urban_speed_factor : 1 } : null;
        const startMin = window.CSTRegs.earliestStart(g.vehicle, regs.ctx, regs.kreis, (g.vehicle.hgv ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h) * 60).minute;
        const capA = capacityUnits(g.vehicle, step, avgW);
        if (capA < 1) return null;
        const fleet = routeFleet(P, g.vehicle, g.stops, hub, capA, step, roadAlt, startMin, !!roadAlt);
        return { vehicle: g.vehicle, fleet, stops: g.stops, road: roadAlt };
      }).filter(Boolean);
    } else if (regs) regulatory.unassigned = [];

    const nShip = P.shippers_bundled;
    const bundled = P.lm_bundling === 1 || nShip === 1;
    const even = P.bundling_even_split === 1;
    const sm = regulatory && regulatory.startMin;
    let fleets = [];
    if (stops.length) {
      if (bundled) {
        fleets = [routeFleet(P, vehicle, stops, hub, cap, step, road, sm, strict)];
      } else if (even) {
        const one = routeFleet(P, vehicle, stops.map((s) => Object.assign({}, s, { eup: s.eup / nShip })), hub, cap, step, road, sm, strict);
        for (const f of ADDITIVE) one.totals[f] *= nShip;
        one.scaled = nShip;
        fleets = [one];
      } else {
        fleets = assignShippers(stops, nShip, P.address_overlap_share).filter((l) => l.length)
          .map((l) => routeFleet(P, vehicle, l, hub, cap, step, road, sm, strict));
      }
    }
    if (!fleets.length) {
      const noTime = regulatory && regulatory.adjustments.find((a) => a.what === "no legal start");
      const why = !regulatory ? [] : noTime ? [...new Set(noTime.reasons)].slice(0, 4)
        : [...new Set(regulatory.excluded.flatMap((e) => (e.reasons || []).filter((r) => r.status === e.status).map((r) => r.why)))].slice(0, 4);
      const best = altFleets.slice().sort((a, b) => b.fleet.totals.pallets - a.fleet.totals.pallets)[0];
      return { ok: false, needsVehicle: best ? best.vehicle.name : null, regulatory, vehicle,
        errors: [`${vehicle.name} may not legally serve any delivery in this plan${best ? "; legal alternative: " + best.vehicle.name : " and no legal alternative vehicle exists"}.`].concat(why) };
    }
    const totals = Object.assign({}, fleets[0].totals);
    if (fleets.length > 1) {
      for (const f of ADDITIVE) totals[f] = fleets.reduce((s, x) => s + x.totals[f], 0);
      totals.mean_lead_h = totals.pallets ? fleets.reduce((s, x) => s + x.totals.mean_lead_h * x.totals.pallets, 0) / totals.pallets : 0;
      totals.last_delivery_h = Math.max(...fleets.map((x) => x.totals.last_delivery_h));
    }
    Object.assign(totals, { volume_eup: volume, avg_weight_kg: avgW, chilled_share: chilled, window_mix: windowMix, customer_stops: allStops.length });
    const warnings = [...new Set(fleets.flatMap((f) => f.warnings).concat(altFleets.flatMap((a) => a.fleet.warnings.map((w) => `[${a.vehicle.name}] ${w}`))))];
    if (regs && !road) warnings.push("Regulations: the street network is switched off, so street-level rules (weights, heights, widths, time-dependent streets) cannot be checked on the routes: results are NEEDS_VERIFICATION.");
    if (regulatory) { regulatory.altFleets = altFleets; regulatory.road = !!road; }
    return { ok: true, totals, fleets, altFleets, regulatory, fleetCount: bundled ? 1 : nShip, hub, warnings, vehicle, road };
  }

  /**
   * Fastest-route matrix hubs + customers on the OSM street graph for one vehicle (null = street routing off or unavailable).
   * ctx: regulation context {day, holiday, permits} or null; blocked: Set of arcs closed because they were illegal at their arrival time.
   */
  function streetMatrix(P, vehicle, customers, ctx, blocked) {
    if (P.routing_use_roads !== 1 || !vehicle || !window.CSTRoads || !window.CSTRoads.available()) return null;
    let reg = null;
    if (ctx && window.CSTRegs && window.CSTRegs.ready()) {
      const g = window.CSTRoads.build();
      const t = window.CSTRegs.edgeTable(vehicle, ctx, g.E);
      let nClosed = 0;
      for (let e = 0; e < g.E; e++) if (t.closed[e]) nClosed++;
      const b = blocked || new Set();
      reg = { closed: t.closed, destOnly: t.destOnly, blocked: b, sig: JSON.stringify([ctx, nClosed, [...b].sort((p, q) => p - q)]) };
    }
    const pts = [[P.hub_lat, P.hub_lon], [P.hub_edge_lat, P.hub_edge_lon]].concat(customers.map((c) => [c[0], c[1]]));
    return window.CSTRoads.matrix(P, vehicle, pts, [P.hub_lat, P.hub_lon, P.hub_edge_lat, P.hub_edge_lon].join(","), reg);
  }

  /**
   * planDay + audit loop: plan, check every drive at its arrival time, close the street arcs that were illegal then (and arcs that
   * cannot be shown to be open, as through routes), plan again. At most 5 passes; what is still illegal after that is reported.
   * opts.roadsFor(vehicle, blockedArcSet) -> street matrix (or null); opts.regs as for planDay.
   */
  function planLegal(P, vehicle, customers, categories, opts) {
    const R = window.CSTRegs;
    // arcs found illegal in earlier plans for the same vehicle and rule context are closed from the start (fewer passes, never less legal)
    const memKey = (v) => v.name + "|" + JSON.stringify(opts.regs && opts.regs.ctx);
    const mem = opts.memory || new Map();
    const blocked = new Map();
    if (opts.regs) for (const v of [vehicle].concat(opts.regs.candidates || [])) { const m = mem.get(memKey(v)); if (m) blocked.set(v.name, new Set(m)); }
    let plan = null, audit = null, passes = 0;
    for (; passes < 5; passes++) {
      const regs = opts.regs && R && R.ready() ? Object.assign({}, opts.regs, { roadFor: (v) => (opts.roadsFor ? opts.roadsFor(v, blocked.get(v.name)) : null) }) : null;
      plan = planDay(P, vehicle, customers, categories, Object.assign({}, opts, { regs, roads: opts.roadsFor ? opts.roadsFor(vehicle, blocked.get(vehicle.name)) : opts.roads }));
      if (!regs || !plan.ok) break;
      audit = auditPlan(plan, P, regs);
      let added = 0;
      for (const v of audit.violations.concat(audit.verify.filter((x) => !(x.ev && x.ev.status === R.STATUS.COND && x.ev.permit && x.ev.permit.held.length)))) {
        const set = blocked.get(v.vehicle) || new Set();
        if (!set.has(v.arc)) { set.add(v.arc); added++; }
        blocked.set(v.vehicle, set);
      }
      if (!added) break;
    }
    if (opts.regs) for (const [name, set] of blocked) mem.set(name + "|" + JSON.stringify(opts.regs.ctx), new Set(set));
    if (plan.ok && plan.regulatory) { plan.audit = audit; plan.passes = passes + 1; plan.regulatory.audit = audit; plan.blockedArcs = [...blocked.values()].reduce((s, x) => s + x.size, 0); }
    return plan;
  }

  /**
   * Check every drive of a plan against the time-dependent regulations at the minute the vehicle is really on each street.
   * Returns { violations: [{ vehicle, arc, e, dir, t, ev }], verify: [...], checked }.
   */
  function auditPlan(plan, P, regs) {
    const out = { violations: [], verify: [], checked: 0 };
    if (!plan || !plan.ok || !regs || !window.CSTRegs || !window.CSTRoads) return out;
    const each = [{ vehicle: plan.vehicle, fleets: plan.fleets, road: plan.road }]
      .concat((plan.altFleets || []).map((a) => ({ vehicle: a.vehicle, fleets: [a.fleet], road: a.road })));
    for (const grp of each) {
      if (!grp.road || !grp.road.mat) continue;
      const mat = grp.road.mat, urban = grp.road.urban || 1;
      const arcs = [];
      for (const f of grp.fleets) for (const t of f.tours) {
        const seq = [0].concat(t.seq, [0]);
        for (let k = 0; k + 1 < seq.length; k++) {
          const a = f.nodes[seq[k]], b = f.nodes[seq[k + 1]];
          const start = k === 0 ? t.depart : t.arr[k - 1] + t.svc[k - 1];
          const la = window.CSTRoads.legArcs(mat, a.pidx, b.pidx);
          if (!la) continue;
          for (const x of la) arcs.push({ e: x.e, dir: x.dir, t: start + x.s0 / urban / 60, endpoint: x.first || x.last });
        }
      }
      const r = window.CSTRegs.audit(grp.vehicle, regs.ctx, arcs, 0);
      out.checked += r.checked;
      for (const v of r.violations) out.violations.push(Object.assign({ vehicle: grp.vehicle.name, arc: 2 * v.e + v.dir }, v));
      for (const v of r.verify) out.verify.push(Object.assign({ vehicle: grp.vehicle.name, arc: 2 * v.e + v.dir }, v));
    }
    return out;
  }

  /** District inputs for the sheet formulas (port of main.Routed.district_overrides). */
  function districtOverrides(P, totals, areaKm2) {
    const N = P.shippers_bundled;
    const ovl = P.bundling_even_split === 1 ? 1 : P.address_overlap_share;
    const customerDrop = totals.customer_stops ? totals.volume_eup / totals.customer_stops : P.drop_size_eup;
    const d = {
      daily_volume_per_shipper: totals.volume_eup / N,
      drop_size_eup: customerDrop * (1 - ovl * (N - 1) / N),
      address_overlap_share: ovl,
    };
    if (areaKm2 > 0) d.service_area_km2 = areaKm2;
    return d;
  }

  /**
   * Deliveries the chosen vehicle may not serve legally are driven by a legal alternative vehicle (plan.altFleets). Its cost per
   * pallet uses the same rate logic as the model (CHF/km, CHF/h without driver + driver at the wage rate, congestion / fuel / chilled
   * surcharges). The last-mile lines of the main fleet are scaled to its share of the pallets and a separate line is added, so the
   * total is the average over ALL pallets.
   */
  function priceAlternatives(r, P, plan) {
    const staff = P.staff_cost_chf_h, wage = P.wage_factor ?? 1, chilled = plan.totals.chilled_share || 0;
    const mainP = plan.totals.pallets;
    let altP = 0, altCost = 0;
    const detail = [];
    for (const a of plan.altFleets) {
      const v = a.vehicle, t = a.fleet.totals;
      if (!(t.pallets > 0)) continue;
      const isBike = v.name === window.CSTModel.E_CARGO_BIKE;
      const rate = Math.max(0, isBike ? P.ebike_own_cost_chf_h : v.fixed_chf_h - staff);
      const base = t.km * v.variable_chf_km + t.vehicle_h * rate + t.driver_h * staff * wage;
      const pct = P.congestion_surcharge * P.switch_congestion * (v.congestion ? 1 : 0) + P.fuel_surcharge_diesel * P.switch_fuel * (v.diesel ? 1 : 0)
        + P.switch_chilled * P.chilled_vehicle_surcharge * chilled;
      const cost = base * (1 + pct);
      altP += t.pallets; altCost += cost;
      detail.push({ vehicle: v.name, pallets: t.pallets, stops: t.stops, km: t.km, cost, per_pallet: cost / t.pallets });
    }
    if (!(altP > 0) || !(mainP > 0)) return;
    const tot = mainP + altP, share = mainP / tot;
    let before = 0, after = 0;
    for (const k of Object.keys(r.cst_breakdown)) {
      if (/^Last-mile|^Off-hours/.test(k)) { before += r.cst_breakdown[k]; r.cst_breakdown[k] *= share; after += r.cst_breakdown[k]; }
    }
    const altLine = altCost / tot;
    r.cst_breakdown["Last-mile: legal alternative vehicles"] = altLine;
    const delta = after + altLine - before;
    r.cst_cost += delta; r.cst_cost_excl_main_haul += delta; r.m_max -= delta;
    r.saving = r.road_cost - r.cst_cost;
    r.saving_pct = r.road_cost ? r.saving / r.road_cost : 0;
    r.verdict = r.saving > 0.005 ? "CST cheaper" : r.saving < -0.005 ? "Road cheaper" : "Equal";
    r.cst_cost_per_day = r.cst_cost * r.total_eup_per_day;
    const days = P.operating_days_per_year;
    r.annual_saving = (r.road_cost - r.cst_cost) * r.total_eup_per_day * days;
    r.alt_vehicles = detail;
    r.warnings.push(`${altP.toFixed(1)} of ${tot.toFixed(1)} pallets/day go by a legal alternative vehicle (${detail.map((d) => d.vehicle).join(", ")}): ${plan.vehicle.name} may not serve them. Priced at ${(altLine).toFixed(2)} CHF/pallet on top of the scaled main fleet.`);
  }

  function priceRouted(P, vehicles, scenario, overrides, plan, areaKm2) {
    if (!plan || !plan.ok) return { ok: false, errors: (plan && plan.errors) || ["no routed plan"] };
    const merged = Object.assign({}, P, overrides || {});
    const area = areaKm2 ?? districtAreaKm2(window.CST_DATA && window.CST_DATA.district);
    const dist = districtOverrides(merged, plan.totals, area);
    const r = evaluate(P, vehicles, scenario, Object.assign({}, overrides || {}, dist), plan.totals);
    if (r.ok) { r.warnings = r.warnings.concat(plan.warnings); r.district = dist; }
    if (r.ok && plan.altFleets && plan.altFleets.length) priceAlternatives(r, P, plan);
    return r;
  }

  window.CSTRouting = { planDay, planLegal, streetMatrix, auditPlan, priceRouted, districtOverrides, districtAreaKm2, havKm, fmtClock };
})();
