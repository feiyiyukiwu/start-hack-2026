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
  function routeFleet(P, vehicle, stops, hub, capUnits, step, road) {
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
      D[o] = havKm(pos[i], pos[j]) * detour;
      TM[o] = D[o] / kmh * 60;
    }
    if (straightPairs) warnings.push(`${straightPairs} stop pairs have no street route for ${vehicle.name} (one-way streets or an HGV ban): straight line x detour factor used for them`);
    const dist = (i, j) => D[i * n + j];
    const tmin = (i, j) => TM[i * n + j];
    const service = nodes.map((x) => (x.hub ? 0 : P.stop_service_fixed_min + x.eup * P.stop_service_min_per_eup));
    const win = nodes.map((x) => [x.ws * 60, x.we * 60]);

    const startH = vehicle.hgv ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h;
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

  /**
   * Mixed fleet: several vehicle types serve the same customers, each customer by the type that is cheapest for it.
   * 1. every candidate type plans ALL stops alone (real tours, real streets for that type);
   * 2. each customer's cost under a type = its own drive and service minutes + an equal share of the tour's
   *    loading and return, at the type's hourly rate + km cost. Big drops are cheap on a big vehicle (one stop instead of
   *    several van trips), tiny drops are cheap on a van (cheaper hour, same stop time);
   * 3. every customer goes to its cheapest type; each type then re-plans its own customers (fuller tours);
   * 4. if one type alone is cheaper per pallet than the mix, that single type is used (the mix is never worse).
   * mix: { vehicles: [vehicle], roadFor(vehicle) -> street matrix or null, streetRule: bool, hubIdx, urban }
   * Returns { fleet (merged), byVehicle, summary } or null when fewer than two types can carry a pallet.
   */
  function planMixed(P, mix, stops, hub, step, avgW) {
    const warnings = [];
    const rateOf = (v) => (v.fixed_chf_h > 0 ? v.fixed_chf_h : (P.staff_cost_chf_h || 0) + (P.ebike_own_cost_chf_h || 0));
    const minShift = (P.min_driver_shift_h || 0) * 60;
    const cands = [];
    for (const v of mix.vehicles) {
      const cap = capacityUnits(v, step, avgW);
      if (cap < 1) { warnings.push(`${v.name} cannot carry one ${step}-EUP unit and is left out of the mixed fleet`); continue; }
      const mat = mix.roadFor ? mix.roadFor(v) : null;
      cands.push({ v, cap, road: mat ? { mat, hubIdx: mix.hubIdx, urban: mix.urban } : null });
    }
    if (cands.length < 2) return null;
    const run = (c, list) => routeFleet(P, c.v, list, hub, c.cap, step, c.road);
    const proxy = (c, f) => f.tours.reduce((s, t) => s + t.km * c.v.variable_chf_km, 0)
      + f.shifts.reduce((s, sh) => s + Math.max(sh.end - sh.start, minShift) / 60 * rateOf(c.v), 0);

    // customers on narrow streets (living street, service road) are not served by heavy vehicles (ASSUMPTION switch)
    const narrow = new Set();
    const ref = cands.find((c) => c.road && c.road.mat.g);
    if (mix.streetRule && ref) {
      const g = ref.road.mat.g;
      for (const s of stops) {
        const pt = ref.road.mat.pts[2 + s.cust];
        const nm = pt ? g.classes[g.ecls[pt.e]] : "";
        if (nm === "living_street" || nm === "service") narrow.add(s.cust);
      }
    }

    // 1 + 2: every type alone, cost per customer
    const full = cands.map((c) => run(c, stops));
    const cost = cands.map((c, ci) => {
      const f = full[ci], rate = rateOf(c.v), m = new Map(), served = new Map();
      for (const t of f.tours) {
        const n = t.seq.length, over = (t.loadMin + t.legMin[n]) / n;
        t.seq.forEach((node, k) => {
          const cu = f.nodes[node].cust;
          m.set(cu, (m.get(cu) || 0) + (t.legMin[k] + t.svc[k] + over) / 60 * rate + t.km / n * c.v.variable_chf_km);
          served.set(cu, (served.get(cu) || 0) + f.nodes[node].eup);
        });
      }
      for (const s of stops) {
        if ((served.get(s.cust) || 0) < s.eup - 1e-6 || (c.v.hgv && narrow.has(s.cust))) m.set(s.cust, Infinity);
      }
      return m;
    });

    // 3: every customer to its cheapest type, each type re-plans its own customers
    const lists = cands.map(() => []);
    for (const s of stops) {
      let best = -1, bc = Infinity;
      cands.forEach((c, ci) => { const x = cost[ci].get(s.cust); if (x !== undefined && x < bc) { bc = x; best = ci; } });
      if (best < 0) best = Math.max(0, cands.findIndex((c) => !(c.v.hgv && narrow.has(s.cust))));
      lists[best].push(s);
    }
    const parts = [];
    cands.forEach((c, ci) => { if (lists[ci].length) parts.push({ c, fleet: run(c, lists[ci]) }); });
    const perPallet = (c, f) => (f.totals.pallets > 0 ? proxy(c, f) / f.totals.pallets : Infinity);
    const mixedProxy = parts.reduce((s, p) => s + proxy(p.c, p.fleet), 0);
    const mixedPallets = parts.reduce((s, p) => s + p.fleet.totals.pallets, 0);
    const singles = cands.map((c, ci) => ({ name: c.v.name, chf_per_pallet: perPallet(c, full[ci]), pallets: full[ci].totals.pallets, hgv: !!c.v.hgv }));

    // 4: never worse than the best single type
    let chosen = parts, usedSingle = null;
    let bestSingle = -1;
    // a heavy type alone would also serve the narrow streets, which the street rule forbids: it is not an option then
    singles.forEach((s, i) => {
      const allowed = !(s.hgv && narrow.size > 0);
      s.allowed = allowed;
      if (allowed && s.pallets >= mixedPallets - 1e-6 && (bestSingle < 0 || s.chf_per_pallet < singles[bestSingle].chf_per_pallet)) bestSingle = i;
    });
    const mixedPer = mixedPallets > 0 ? mixedProxy / mixedPallets : Infinity;
    if (parts.length < 2 || (bestSingle >= 0 && singles[bestSingle].chf_per_pallet <= mixedPer + 1e-9)) {
      const i = bestSingle >= 0 ? bestSingle : 0;
      chosen = [{ c: cands[i], fleet: full[i] }];
      usedSingle = cands[i].v.name;
    }

    // merged fleet: one node list, tours and shifts re-indexed, every tour keeps its vehicle type and street matrix
    const nodes = [], tours = [], shifts = [];
    for (const { c, fleet } of chosen) {
      const no = nodes.length, to = tours.length, so = shifts.length;
      fleet.nodes.forEach((n) => nodes.push(n));
      fleet.tours.forEach((t) => tours.push(Object.assign({}, t, { seq: t.seq.map((i) => i + no), shift: t.shift + so, hubNode: no, vehicle: c.v, road: c.road })));
      fleet.shifts.forEach((s) => shifts.push(Object.assign({}, s, { tours: s.tours.map((i) => i + to), vehicle: c.v })));
      for (const w of fleet.warnings) if (!warnings.includes(w)) warnings.push(w);
    }
    const totals = Object.assign({}, chosen[0].fleet.totals);
    for (const f of ADDITIVE) totals[f] = chosen.reduce((s, p) => s + p.fleet.totals[f], 0);
    const pal = totals.pallets || 1;
    totals.mean_lead_h = chosen.reduce((s, p) => s + p.fleet.totals.mean_lead_h * p.fleet.totals.pallets, 0) / pal;
    totals.last_delivery_h = Math.max(...chosen.map((p) => p.fleet.totals.last_delivery_h));
    totals.capacity_eup = chosen.reduce((s, p) => s + p.fleet.totals.capacity_eup * p.fleet.totals.pallets, 0) / pal;
    const byVehicle = chosen.map((p) => ({ vehicle: p.c.v, totals: p.fleet.totals }));
    const summary = {
      rows: chosen.map((p) => {
        const T = p.fleet.totals;
        return { name: p.c.v.name, stops: T.stops, pallets: T.pallets, tours: T.tours, vehicles: T.vehicles, capacity: T.capacity_eup,
          pallets_per_tour: T.tours ? T.pallets / T.tours : 0, stops_per_tour: T.tours ? T.stops / T.tours : 0, chf_per_pallet: perPallet(p.c, p.fleet), hgv: !!p.c.v.hgv };
      }),
      singles, usedSingle, mixedPerPallet: mixedPer, narrowStops: narrow.size, streetRule: !!mix.streetRule && !!ref,
    };
    return { fleet: { totals, tours, shifts, nodes, warnings, departEarliest: Math.min(...chosen.map((p) => p.fleet.departEarliest)), startH: chosen[0].fleet.startH }, byVehicle, summary, warnings };
  }

  /**
   * Plan one day of last-mile tours.
   * opts: { hub: "inner" | "edge", hubLatLon: [lat, lon] (optional custom), enabled: {category: bool},
   *         mixed: { vehicles, roadFor, streetRule } (optional: mixed fleet, needs bundling) }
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
    const stops = buildStops(customers, categories, P.drop_scale, P.demand_factor, opts.enabled);
    if (!stops.length) return { ok: false, errors: ["no deliveries: every customer category is switched off or has no demand"] };
    let volume = 0;
    for (const cu of customers) {
      const c = categories[cu[2]];
      if (c && (!opts.enabled || opts.enabled[cu[2]] !== false)) volume += c.eup_per_day * custFactor(cu);
    }
    volume *= P.demand_factor;
    const ends = new Map();
    for (const s of stops) ends.set(s.we, (ends.get(s.we) || 0) + 1);
    const windowMix = [...ends.entries()].sort((a, b) => a[0] - b[0]).map(([e, c]) => [e, c / stops.length]);

    const nShip = P.shippers_bundled;
    const bundled = P.lm_bundling === 1 || nShip === 1;
    const even = P.bundling_even_split === 1;
    let fleets, mixed = null;
    if (opts.mixed && opts.mixed.vehicles && opts.mixed.vehicles.length > 1 && bundled && !opts.hubLatLon) {
      mixed = planMixed(P, Object.assign({ hubIdx: opts.hub === "edge" ? 1 : 0, urban: P.urban_speed_factor > 0 ? P.urban_speed_factor : 1 }, opts.mixed), stops, hub, step, avgW);
    }
    if (mixed) {
      fleets = [mixed.fleet];
    } else if (bundled) {
      fleets = [routeFleet(P, vehicle, stops, hub, cap, step, road)];
    } else if (even) {
      const one = routeFleet(P, vehicle, stops.map((s) => Object.assign({}, s, { eup: s.eup / nShip })), hub, cap, step, road);
      for (const f of ADDITIVE) one.totals[f] *= nShip;
      one.scaled = nShip;
      fleets = [one];
    } else {
      fleets = assignShippers(stops, nShip, P.address_overlap_share).filter((l) => l.length)
        .map((l) => routeFleet(P, vehicle, l, hub, cap, step, road));
    }
    const totals = Object.assign({}, fleets[0].totals);
    if (fleets.length > 1) {
      for (const f of ADDITIVE) totals[f] = fleets.reduce((s, x) => s + x.totals[f], 0);
      totals.mean_lead_h = totals.pallets ? fleets.reduce((s, x) => s + x.totals.mean_lead_h * x.totals.pallets, 0) / totals.pallets : 0;
      totals.last_delivery_h = Math.max(...fleets.map((x) => x.totals.last_delivery_h));
    }
    Object.assign(totals, { volume_eup: volume, avg_weight_kg: avgW, chilled_share: chilled, window_mix: windowMix, customer_stops: stops.length });
    if (mixed) Object.assign(totals, { byVehicle: mixed.byVehicle, mix: mixed.summary });
    const warnings = [...new Set(fleets.flatMap((f) => f.warnings))];
    if (opts.mixed && opts.mixed.vehicles && opts.mixed.vehicles.length > 1 && !mixed) {
      warnings.push(bundled ? "Mixed fleet: fewer than two of the chosen vehicle types can carry a pallet, single vehicle used"
        : "Mixed fleet needs the bundled last mile (one CST fleet for all shippers): single vehicle used");
    }
    return { ok: true, totals, fleets, fleetCount: bundled ? 1 : nShip, hub, warnings, vehicle, road };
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

  function priceRouted(P, vehicles, scenario, overrides, plan, areaKm2) {
    if (!plan || !plan.ok) return { ok: false, errors: (plan && plan.errors) || ["no routed plan"] };
    const merged = Object.assign({}, P, overrides || {});
    const area = areaKm2 ?? districtAreaKm2(window.CST_DATA && window.CST_DATA.district);
    const dist = districtOverrides(merged, plan.totals, area);
    const r = evaluate(P, vehicles, scenario, Object.assign({}, overrides || {}, dist), plan.totals);
    if (r.ok) { r.warnings = r.warnings.concat(plan.warnings); r.district = dist; }
    return r;
  }

  window.CSTRouting = { planDay, priceRouted, districtOverrides, districtAreaKm2, havKm, fmtClock };
})();
