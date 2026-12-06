/* In-browser last-mile routing for one planning day (originally ported from the Python prototype's lastmile.py;
 * it needs nothing from Prototype/).
 *
 * The Python prototype solves a VRP with time windows on the OSM road graph (OR-Tools).
 * Here we need answers in a few milliseconds while the jury drags sliders, so we use a
 * transparent heuristic instead:
 *   1. deliveries per customer from customer_categories.csv (drop_scale, demand_factor)
 *   2. split deliveries larger than one vehicle into parts (capacity in roll-container units)
 *   3. per delivery window: angular sweep around the hub, fill a tour while capacity and every
 *      stop's window still hold; stop order by nearest neighbour + 2-opt
 *   4. chain tours into driver shifts (schedule_shifts, same rules as the prototype)
 * Distances and drive times: the fastest street route on the OSM road graph (js/routing/roadnet.js: one-way streets, speed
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

  /** Willing to pay for premium early delivery: 6th value of the customer (data/sheet/customers.csv premium_early). A customer
   *  list rebuilt by the page (own basket, switched off) keeps the same index, so the base data answers for it. */
  const custPremium = (cu, idx) => {
    if (cu.length > 5) return cu[5] === 1;
    const base = window.CST_DATA && window.CST_DATA.customers && window.CST_DATA.customers[idx];
    return !!base && base[5] === 1;
  };

  /** Premium early delivery (switch premium_delivery, all ASSUMPTION): null when off; odd input is clamped, never thrown. */
  function premiumCfg(P) {
    if (!P || P.premium_delivery !== 1) return null;
    const num = (x, d) => (typeof x === "number" && isFinite(x) ? x : d);
    const start = Math.min(12, Math.max(0, num(P.premium_start_h, 4)));
    const deadline = Math.min(24, Math.max(start, num(P.premium_deadline_h, 6)));
    return { start, deadline, surcharge: Math.max(0, num(P.premium_surcharge_chf_per_pallet, 0)) };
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
          eup: cat.eup_per_day * custFactor(cu) * dropScale * factor, ws: cat.window_start_h, we: cat.window_end_h, premium: custPremium(cu, idx) });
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
    "driver_h", "pre_deadline_vehicle_h", "driver_night_h", "unserved_stops", "unserved_eup", "split_stops", "cost_proxy", "co2_kg",
    "premium_eup", "premium_stops", "premium_wanted_eup"];

  /** Route one fleet over `stops` from `hub`. All times in minutes after midnight. */
  function routeFleet(P, vehicle, stops, hub, capUnits, step, road, startMin, strict, mode) {
    const warnings = [];
    mode = mode || {};
    const detour = P.routing_detour_factor > 0 ? P.routing_detour_factor : 1;
    const kmh = vehicle.city_kmh;
    // nodes: index 0 = hub, then (split) deliveries
    const nodes = [{ lat: hub[0], lon: hub[1], eup: 0, units: 0, ws: 0, we: 24, hub: true, pidx: road ? road.hubIdx : -1 }];
    let nSplit = 0;
    // premium early delivery: an EARLY stop gets the window [premium start, premium deadline] (legal part of it when the regulation
    // layer gave ews/ewe) and may ride on a night-work tour; every other stop keeps its window, and without night work it is never
    // served before 06:00 (a night tour must not deliver a non-paying customer early). The optimiser decides s.early; without it
    // every premium customer is served early when that is possible.
    const prem = premiumCfg(P);
    const work0 = P._policy && window.CSTPolicy ? window.CSTPolicy.settings(P._policy, P._policySide || "cst") : null;
    const dayStartH = work0 && !work0.night ? 6 : 0;
    for (const s of stops) {
      // floor space: the stop's own load carriers when the optimiser chose them (s.slot, EUP), else the drop rounded up to the step
      const u = Math.max(1, Math.ceil((s.slot > 0 ? s.slot : s.eup) / step - EPS));
      const parts = Math.max(1, Math.ceil(u / capUnits));
      if (parts > 1) nSplit++;
      let win0 = { ws: s.ws, we: s.we, nws: s.ws, nwe: s.we, early: false };
      if (prem) {
        const want = s.early === true || (s.early === undefined && s.premium);
        const ews = s.ews ?? prem.start, ewe = s.ewe ?? Math.min(s.we, prem.deadline);
        if (want && ewe > ews + EPS) win0 = { ws: ews, we: ewe, nws: Math.max(s.ws, dayStartH), nwe: s.we, early: true };
        else win0 = { ws: Math.max(s.ws, dayStartH), we: s.we, nws: Math.max(s.ws, dayStartH), nwe: s.we, early: false };
      }
      for (let k = 0; k < parts; k++) {
        const part = Math.min(capUnits, u - k * capUnits);
        nodes.push(Object.assign({}, s, win0, { eup: s.eup * part / u, units: part, pidx: road ? 2 + s.cust : -1 }));
      }
    }
    const n = nodes.length;
    const pos = nodes.map((x) => [x.lat, x.lon]);
    // D: kilometres, TM: drive minutes. On the road network both come from the fastest street route
    // (one-way streets make them asymmetric); otherwise straight line x detour factor at the vehicle's city speed.
    /** Distance (km) and drive-minute tables between all nodes for one street matrix (null = straight line x detour factor). */
    function buildDT(mat) {
      const D = new Float64Array(n * n), TM = new Float64Array(n * n);
      let straightPairs = 0;
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const o = i * n + j;
        if (mat) {
          const sec = mat.T[nodes[i].pidx * mat.n + nodes[j].pidx];
          if (isFinite(sec)) {
            D[o] = mat.M[nodes[i].pidx * mat.n + nodes[j].pidx] / 1000;
            TM[o] = sec / road.urban / 60;
            continue;
          }
          straightPairs++;
        }
        if (strict && mat) { // regulation layer on: a pair with no legal street route is never joined by a straight line
          D[o] = 1e5; TM[o] = 1e5;
          continue;
        }
        D[o] = havKm(pos[i], pos[j]) * detour;
        TM[o] = D[o] / kmh * 60;
      }
      return { D, TM, straightPairs };
    }
    let cur = buildDT(road ? road.mat : null);
    const straightPairs = cur.straightPairs;
    const dtCache = new Map();
    const base = cur; // the conservative table (arcs that are illegal at any time of the day stay closed)
    if (straightPairs && strict) warnings.push(`${straightPairs} stop pairs have no LEGAL street route for ${vehicle.name} (one-way streets, vehicle limits or regulations): they are never combined in one tour and no straight line is drawn`);
    else if (straightPairs) warnings.push(`${straightPairs} stop pairs have no street route for ${vehicle.name} (one-way streets or an HGV ban): straight line x detour factor used for them`);
    const dist = (i, j) => cur.D[i * n + j];
    const tmin = (i, j) => cur.TM[i * n + j];
    // cost and emissions of a tour, with the same rates as the rest of the model (vehicle + driver per hour, km cost, life-cycle kg CO2 per km)
    const isBike = vehicle.name === (window.CSTModel && window.CSTModel.E_CARGO_BIKE);
    const wage = P.wage_factor ?? 1, staffH = P.staff_cost_chf_h || 0;
    const rateH = (isBike ? (P.ebike_own_cost_chf_h || 0) : Math.max(0, vehicle.fixed_chf_h - staffH)) + staffH * wage;
    const perKm = vehicle.variable_chf_km + (P._policy && window.CSTPolicy ? window.CSTPolicy.perKm(vehicle,P._policy,P._future,P._policySide || "cst") : 0);
    let co2km = null;
    try { co2km = window.CSTModel.vehicleCo2KgKm(P, vehicle.name); } catch (e) { co2km = null; }
    // stop time: fixed + unloading per EUP; the optimiser sets its own unloading per EUP from the stop's load carriers (svcPerEup)
    const service = nodes.map((x) => (x.hub ? 0 : (x.svcFixed ?? P.stop_service_fixed_min) + x.eup * (x.svcPerEup ?? P.stop_service_min_per_eup)));
    const win = nodes.map((x) => [x.ws * 60, x.we * 60]);

    let startH = vehicle.hgv && !P._policy ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h;
    const fullLoadMin = P.loading_fixed_min + capUnits * step * P.loading_per_eup_min;
    let departEarliest = startH * 60 + fullLoadMin;
    // regulations: the earliest legal minute limits DRIVING, so it bounds the departure from the hub (loading at the hub may happen before it)
    if (startMin !== undefined && startMin !== null && startMin > departEarliest) {
      departEarliest = startMin;
      startH = (departEarliest - fullLoadMin) / 60;
    }
    const work = work0;
    const trunk = P._directTrunkMin || 0;
    // no night work: nobody drives before 06:00. With hub_preload the hub (or warehouse) crew has loaded the vehicle before, so the
    // first tour leaves at 06:00 sharp; without it the driver loads after 06:00.
    const preload = P.hub_preload === 1;
    if (work && !work.night) departEarliest = Math.max(departEarliest, 360 + (preload ? 0 : fullLoadMin));
    departEarliest += trunk;
    // premium early tours (night work): from the premium start, heavy vehicles not before the end of the HGV night ban, never before
    // the earliest legal minute of the regulation layer (estart); the vehicle is preloaded like the 06:00 tours
    let departEarly = null;
    if (prem && nodes.some((x) => x.early)) {
      let e = (vehicle.hgv ? Math.max(prem.start, P.hgv_night_ban_end_h ?? 5) : prem.start) * 60 + (preload ? 0 : fullLoadMin);
      for (const x of nodes) if (x.early && x.estart > e) e = x.estart;
      departEarly = e + trunk;
    }
    /** Earliest departure of a tour: early when it serves a premium early stop, else the normal start. */
    const depLo = (seq) => (departEarly !== null && seq.some((i) => nodes[i].early) ? departEarly : departEarliest);
    /** First tour of a shift leaves loaded: the driver's shift starts at the departure, not before the loading. */
    const preloaded = (seq) => preload && ((work && !work.night) || (departEarly !== null && seq.some((i) => nodes[i].early)));
    const driverRules = !!(work && vehicle.hgv);
    const maxShiftMin = P.max_shift_h * 60;
    const tourMax = Math.min(maxShiftMin,work ? 360 : Infinity) - fullLoadMin - 2 * trunk;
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
      const ret = t + tmin(prev, 0);
      if (work && (!work.sunday && (P._regCtx.day === 6 || P._regCtx.holiday) || (!work.night && ret + trunk > 1380) ||
          ret + trunk > 1440 || (driverRules && drive + 2*trunk > 270 + EPS) || !window.CSTRegs.nationalDrivingAllowed(vehicle,P._regCtx,depart-trunk,ret+trunk))) return null;
      return { arr, ret, wait, drive, km };
    }
    // same walk as simulate(), but each leg uses the street table that is legal during that leg (road.matFor); tables are shared per 10-minute slot
    const tdCache = new Map();
    function tableAt(t0, t1) {
      const key = Math.floor(t0 / 10) + "-" + Math.floor(t1 / 10);
      let hit = tdCache.get(key);
      if (!hit) {
        const m = road.matFor(t0, t1);
        hit = m && m !== road.mat ? { m, dt: dtCache.get(m) || (dtCache.set(m, buildDT(m)), dtCache.get(m)) } : { m: road.mat, dt: base };
        tdCache.set(key, hit);
      }
      return hit;
    }
    function simulateTD(seq, depart) {
      let t = depart, prev = 0, wait = 0, drive = 0, km = 0;
      const arr = [], mats = [], legMin = [];
      const leg = (a, b) => {
        const est = base.TM[a * n + b] * 1.1 + 2; // the conservative table is the slowest, so this bounds the leg
        const h = tableAt(t, t + est);
        let tm = h.dt.TM[a * n + b], d = h.dt.D[a * n + b], m = h.m;
        if (tm >= 1e5) { tm = base.TM[a * n + b]; d = base.D[a * n + b]; m = road.mat; }
        mats.push(m); legMin.push(tm); drive += tm; km += d;
        return tm;
      };
      for (const node of seq) {
        t += leg(prev, node);
        if (t > win[node][1] + 1e-6) return null;
        if (t < win[node][0]) { wait += win[node][0] - t; t = win[node][0]; }
        arr.push(t);
        t += service[node];
        prev = node;
      }
      const back = leg(prev, 0);
      const ret = t + back;
      if (work && ((!work.night && ret + trunk > 1380) || ret + trunk > 1440 || (driverRules && drive + 2*trunk > 270 + EPS) || !window.CSTRegs.nationalDrivingAllowed(vehicle,P._regCtx,depart-trunk,ret+trunk))) return null;
      return { arr, ret, wait, drive, km, mats, legMin };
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
      const dep = latestDeparture(seq, depLo(seq), 24 * 60);
      if (dep === null) return false;
      const sim = simulate(seq, dep);
      return !!sim && sim.ret - dep <= tourMax + 1e-6;
    }

    // ---- construction: per window group, angular sweep, fill while feasible
    const groups = new Map();
    const unserved = [];
    for (let i = 1; i < n; i++) {
      const node = nodes[i];
      if (!simulate([i], depLo([i]))) {
        // a premium stop that cannot be reached early is served in its normal window (no surcharge)
        if (node.early) { Object.assign(node, { ws: node.nws, we: node.nwe, early: false }); win[i] = [node.ws * 60, node.we * 60]; }
        if (node.early || !simulate([i], departEarliest)) { unserved.push(i); continue; }
      }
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

    // ---- baseline "one vehicle journey per customer" (same legal windows, start and streets) for the consolidation comparison
    if (mode.single) {
      toursRaw.length = 0;
      for (let i = 1; i < n; i++) if (!unserved.includes(i)) toursRaw.push([i]);
    }
    // ---- consolidation: merge two tours into one when the shared vehicle still fits (capacity, legal windows, shift) and needs less vehicle time
    if (strict && !mode.single && mode.consolidate !== false && toursRaw.length > 1) {
      const unitsOf = (seq) => seq.reduce((acc, i) => acc + nodes[i].units, 0);
      const loadOf = (seq) => P.loading_fixed_min + unitsOf(seq) * step * P.loading_per_eup_min;
      // vehicle time of a tour = loading + driving + WAITING at windows (leaving as late as the windows allow); service time is the same either way
      const timeOf = (seq) => {
        const dep = latestDeparture(seq, depLo(seq), 24 * 60);
        const sm = dep === null ? null : simulate(seq, dep);
        return sm ? sm.ret - dep + loadOf(seq) : Infinity;
      };
      const nearest = (A, B) => { let m = Infinity; for (const a of A) for (const b of B) m = Math.min(m, dist(a, b), dist(b, a)); return m; };
      for (let pass = 0, again = true; again && pass < 6; pass++) {
        again = false;
        for (let i = 0; i < toursRaw.length; i++) {
          const A = toursRaw[i];
          if (!A) continue;
          const near = [];
          for (let j = 0; j < toursRaw.length; j++) if (j !== i && toursRaw[j] && unitsOf(A) + unitsOf(toursRaw[j]) <= capUnits) near.push([nearest(A, toursRaw[j]), j]);
          near.sort((x, y) => x[0] - y[0]);
          for (const [, j] of near.slice(0, 6)) {
            const seq = orderTour(A.concat(toursRaw[j]));
            if (!feasible(seq)) continue;
            if (timeOf(seq) < timeOf(A) + timeOf(toursRaw[j]) - 1e-6) { toursRaw[i] = seq; toursRaw[j] = null; again = true; break; }
          }
        }
        for (let k = toursRaw.length - 1; k >= 0; k--) if (!toursRaw[k]) toursRaw.splice(k, 1);
      }
    }

    // ---- consolidation: move single stops between tours, and swap stops, while total vehicle time falls (hard limits unchanged)
    if (strict && !mode.single && mode.consolidate !== false && toursRaw.length > 1) {
      const unitsOf2 = (seq) => seq.reduce((acc, i) => acc + nodes[i].units, 0);
      const loadOf2 = (seq) => P.loading_fixed_min + unitsOf2(seq) * step * P.loading_per_eup_min;
      const tOf = (seq) => {
        if (!seq.length) return 0;
        const dep = latestDeparture(seq, depLo(seq), 24 * 60);
        const sm = dep === null ? null : simulate(seq, dep);
        return sm ? sm.ret - dep + loadOf2(seq) : Infinity;
      };
      const tc = toursRaw.map(tOf);
      const cen = (seq) => { let a = 0, b = 0; for (const i of seq) { a += pos[i][0]; b += pos[i][1]; } return [a / seq.length, b / seq.length]; };
      for (let pass = 0, again = true; again && pass < 4; pass++) {
        again = false;
        for (let a = 0; a < toursRaw.length; a++) {
          if (!toursRaw[a]) continue;
          for (const x of toursRaw[a].slice()) {
            if (!toursRaw[a] || !toursRaw[a].includes(x)) continue;
            const rest = toursRaw[a].filter((q) => q !== x);
            const restSeq = rest.length ? orderTour(rest) : [];
            const restT = rest.length ? tOf(restSeq) : 0;
            if (rest.length && !isFinite(restT)) continue;
            // candidate target tours: the 5 whose centroid is nearest the stop
            const cand = [];
            for (let b = 0; b < toursRaw.length; b++) {
              if (b === a || !toursRaw[b]) continue;
              if (unitsOf2(toursRaw[b]) + nodes[x].units > capUnits) continue;
              const c = cen(toursRaw[b]);
              cand.push([Math.abs(c[0] - pos[x][0]) + Math.abs(c[1] - pos[x][1]), b]);
            }
            cand.sort((u, v) => u[0] - v[0]);
            for (const [, b] of cand.slice(0, 5)) {
              const nb = orderTour(toursRaw[b].concat([x]));
              if (!feasible(nb)) continue;
              const nbT = tOf(nb);
              if (nbT + restT < tc[a] + tc[b] - 1e-6) {
                toursRaw[b] = nb; tc[b] = nbT;
                if (rest.length) { toursRaw[a] = restSeq; tc[a] = restT; } else { toursRaw[a] = null; tc[a] = 0; }
                again = true; break;
              }
            }
          }
        }
        for (let k = toursRaw.length - 1; k >= 0; k--) if (!toursRaw[k]) { toursRaw.splice(k, 1); tc.splice(k, 1); }
      }
    }

    // ---- timing and shifts (port of schedule_shifts)
    const tours = toursRaw.map((seq) => {
      const units = seq.reduce((s, i) => s + nodes[i].units, 0);
      return { seq, units, loadMin: P.loading_fixed_min + units * step * P.loading_per_eup_min };
    });
    const info = tours.map((t, i) => {
      let latest = latestDeparture(t.seq, depLo(t.seq), 24 * 60);
      if (latest === null) latest = depLo(t.seq);
      const first = t.seq[0];
      const noWait = Math.max(depLo(t.seq), Math.min(latest, win[first][0] - tmin(0, first)));
      return [latest, noWait, i];
    }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const shifts = [];
    for (const [latest, noWait, i] of info) {
      const t = tours[i];
      let best = null, bestDep = null;
      for (const s of shifts) {
        const dep = Math.max(s.end + t.loadMin + trunk + (work ? 45 : 0), noWait);
        if (dep > latest + 1e-6) continue;
        const sim = simulate(t.seq, dep);
        if (!sim || sim.ret + trunk - s.start > maxShiftMin + 1e-6 || (driverRules && (s.drive || 0) + sim.drive + 2*trunk > 540)) continue;
        if (!best || s.end > best.end) { best = s; bestDep = dep; }
      }
      let dep = best ? bestDep : noWait;
      let sim = simulate(t.seq, dep) || simulate(t.seq, depLo(t.seq));
      // sequence: every order of up to 6 stops is simulated on the real street times. The order with the best weighted score of time, cost and CO2
      // wins (weights: mode.weights, default time only); ties go to the order that delivers more pallets earlier. Windows and the shift stay hard limits.
      if (strict && sim && t.seq.length > 1) {
        const W = mode.weights || { time: 1, cost: 0, co2: 0 };
        const evalSeq = (q) => {
          const sm = simulate(q, dep);
          if (!sm || sm.ret - dep > tourMax + 1e-6 || (best && (sm.ret + trunk - best.start > maxShiftMin + 1e-6 || (driverRules && (best.drive || 0)+sm.drive+2*trunk > 540)))) return null;
          const hrs = (sm.ret - dep + t.loadMin) / 60;
          return { q, sm, time: sm.ret - dep, km: sm.km, cost: sm.km * perKm + hrs * rateH, co2: co2km === null ? null : sm.km * co2km,
            early: q.reduce((acc, node, k) => acc + nodes[node].eup * sm.arr[k], 0) };
        };
        const perms = (arr) => arr.length <= 1 ? [arr] : arr.flatMap((x, i) => perms(arr.slice(0, i).concat(arr.slice(i + 1))).map((r) => [x].concat(r)));
        // up to 6 stops: every order. More stops: 2-opt reversals of the current order (the full search would explode)
        const reversals = (q) => { const out = []; for (let i = 0; i < q.length; i++) for (let k = i + 1; k < q.length; k++) out.push(q.slice(0, i).concat(q.slice(i, k + 1).reverse(), q.slice(k + 1))); return out; };
        const cands = (t.seq.length <= 6 ? perms(t.seq) : reversals(t.seq).concat([t.seq])).map(evalSeq).filter(Boolean);
        const now = cands.find((c) => c.q.every((x, i) => x === t.seq[i])) || evalSeq(t.seq);
        if (now && cands.length > 1) {
          const nt = now.time || 1, nc = now.cost || 1, ng = now.co2 || 1;
          const score = (c) => W.time * c.time / nt + W.cost * c.cost / nc + (co2km === null ? 0 : W.co2 * c.co2 / ng);
          const pick = cands.slice().sort((x, y) => (Math.abs(score(x) - score(y)) <= 1e-6 ? x.early - y.early : score(x) - score(y)))[0];
          const keep = (c) => ({ seq: c.q.slice(), time: c.time, km: c.km, cost: c.cost, co2: c.co2 });
          const by = (f) => keep(cands.slice().sort((x, y) => (f(x) - f(y)) || x.time - y.time)[0]);
          t.alts = { count: cands.length, byTime: by((c) => c.time), byKm: by((c) => c.km), byCost: by((c) => c.cost), byCo2: co2km === null ? null : by((c) => c.co2), chosen: keep(pick) };
          if (score(pick) < score(now) - 1e-6 || (Math.abs(score(pick) - score(now)) <= 1e-6 && pick.early < now.early - 1e-6)) { t.seq = pick.q; sim = pick.sm; }
          if (t.seq.length > 6) { // repeat the reversal search while it still improves (bounded)
            for (let g2 = 0; g2 < 5; g2++) {
              const cur2 = evalSeq(t.seq), pool = reversals(t.seq).map(evalSeq).filter(Boolean);
              if (!cur2 || !pool.length) break;
              const sc2 = (c) => W.time * c.time / nt + W.cost * c.cost / nc + (co2km === null ? 0 : W.co2 * c.co2 / ng);
              const p2 = pool.sort((x, y) => (Math.abs(sc2(x) - sc2(y)) <= 1e-6 ? x.early - y.early : sc2(x) - sc2(y)))[0];
              if (sc2(p2) < sc2(cur2) - 1e-6 || (Math.abs(sc2(p2) - sc2(cur2)) <= 1e-6 && p2.early < cur2.early - 1e-6)) { t.seq = p2.q; sim = p2.sm; } else break;
            }
          }
        }
      }
      let legMats = null, legMinTD = null;
      // time-aware route choice. The conservative table keeps every street closed that is illegal at ANY hour. Here each leg is driven
      // on the streets that are legal during THAT leg (its own start and end minute), so a street that is open early or opens later is
      // used when it makes the leg faster. For a tour that starts a new shift also test waiting for a street that opens soon. The option
      // with the earliest deliveries wins; every candidate is a legal drive (the audit re-checks every arc at its arrival minute).
      if (strict && road && road.matFor && sim) {
        const score = (sm) => t.seq.reduce((acc, node, k) => acc + nodes[node].eup * sm.arr[k], 0);
        let bestScore = score(sim), bestPick = null;
        const starts = [dep];
        if (!best) for (const f of road.flips || []) if (f > dep + 1e-6 && f <= latest + 1e-6 && f < dep + 180) starts.push(f);
        for (const d of starts) {
          const s2 = simulateTD(t.seq, d);
          if (!s2 || s2.km > 1e4) continue;
          if (best && (s2.ret + trunk - best.start > maxShiftMin + 1e-6 || (driverRules && (best.drive || 0)+s2.drive+2*trunk > 540))) continue;
          const sc2 = score(s2);
          if (sc2 < bestScore - 1e-6) { bestScore = sc2; bestPick = { d, s2 }; }
        }
        if (bestPick) { dep = bestPick.d; sim = bestPick.s2; legMats = bestPick.s2.mats; legMinTD = bestPick.s2.legMin; }
      }
      if (!sim || sim.ret - dep > tourMax + 1e-6) { unserved.push(...t.seq); continue; }
      Object.assign(t, { depart: dep, arr: sim.arr, ret: sim.ret, wait: sim.wait, drive: sim.drive, km: sim.km, legMats });
      t.svc = t.seq.map((i2) => service[i2]);
      // drive minutes of every leg: hub -> stop 1 -> ... -> last stop -> hub (the simulation moves vehicles by these)
      t.legMin = legMinTD || [tmin(0, t.seq[0])];
      if (!legMinTD) {
        for (let k = 1; k < t.seq.length; k++) t.legMin.push(tmin(t.seq[k - 1], t.seq[k]));
        t.legMin.push(tmin(t.seq[t.seq.length - 1], 0));
      }
      t.serviceMin = t.svc.reduce((s, x) => s + x, 0);
      if (best) { best.tours.push(i); best.end = t.ret + trunk; best.drive = (best.drive || 0) + t.drive + 2*trunk; t.shift = shifts.indexOf(best); }
      else { shifts.push({ tours: [i], start: dep - (preloaded(t.seq) ? 0 : t.loadMin) - trunk, end: t.ret + trunk, drive: t.drive + 2*trunk }); t.shift = shifts.length - 1; }
    }

    const keptIdx = new Map();
    for (let i=0,j=0;i<tours.length;i++) if (tours[i].arr) keptIdx.set(i,j++);
    for (const sh of shifts) sh.tours = sh.tours.filter(i=>keptIdx.has(i)).map(i=>keptIdx.get(i));
    for (let i=tours.length-1;i>=0;i--) if (!tours[i].arr) tours.splice(i,1);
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
    for (const t of tours) {
      const hrs = (t.ret - t.depart + t.loadMin) / 60;
      let rem = t.units;
      t.metrics = {
        km: t.km, drive_min: t.drive, service_min: t.serviceMin, load_min: t.loadMin, duration_min: t.ret - (t.depart - t.loadMin), wait_min: t.wait,
        cost: t.km * perKm + hrs * rateH, co2: co2km === null ? null : t.km * co2km,
        load_start: t.units / capUnits, remaining: t.seq.map((node) => { rem -= nodes[node].units; return Math.max(0, rem) / capUnits; }),
      };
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
        P._policy ? 23 : P.night_start_h ?? 23, P._policy ? 6 : P.night_end_h ?? 6), 0),
      unserved_stops: unserved.length, unserved_eup: unserved.reduce((s, i) => s + nodes[i].eup, 0),
      split_stops: nSplit, cost_proxy: sum((t) => t.metrics.cost), co2_kg: sum((t) => t.metrics.co2 || 0), co2_known: co2km !== null,
      premium_eup: 0, premium_stops: 0, premium_wanted_eup: 0,
    };
    if (prem) { // pallets that pay the premium: delivered on an early stop before the premium deadline
      for (let i = 1; i < n; i++) if (nodes[i].premium) totals.premium_wanted_eup += nodes[i].eup;
      for (const t of tours) t.seq.forEach((node, k) => {
        if (nodes[node].early && t.arr[k] <= prem.deadline * 60 + 1e-6) { totals.premium_eup += nodes[node].eup; totals.premium_stops++; }
      });
    }
    return { totals, tours, shifts, nodes, warnings, departEarliest, departEarly, startH };
  }

  function fmtClock(h) {
    const m = Math.round(h * 60);
    return String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
  }

  // ---------------------------------------------------------------- regulation layer (js/routing/regulations.js)
  /**
   * Hard legal filter on the stops of one vehicle.
   * regs: { ctx: {day, holiday, permits}, dest(cust) -> {kreis, edges, lat, lon}, kreis: [districts] }
   * Returns { stops (legal, windows narrowed to the legal interval), flagged, excluded, startMin, adjustments, info }.
   */
  function applyRegulations(P, vehicle, stops, regs) {
    const RG = window.CSTRegs, ST = RG.STATUS;
    const baseStart = (vehicle.hgv && !P._policy ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h) * 60;
    const st = RG.earliestStart(vehicle, regs.ctx, regs.kreis, P._policy && !window.CSTPolicy.settings(P._policy,P._policySide||"cst").night ? Math.max(360,baseStart) : baseStart);
    const out = { stops: [], flagged: [], excluded: [], startMin: st.minute, wantedStartMin: baseStart, adjustments: [], noLegalTime: st.none, info: new Map() };
    if (st.adjusted) out.adjustments.push({ what: "start", from: baseStart, to: st.minute, reasons: st.reasons.map((r) => r.why) });
    if (st.none) out.adjustments.push({ what: "no legal start", reasons: st.reasons.map((r) => r.why) });
    const prem = premiumCfg(P);
    const stE = prem && stops.some((s) => s.premium)
      ? RG.earliestStart(vehicle, regs.ctx, regs.kreis, (vehicle.hgv ? Math.max(prem.start, P.hgv_night_ban_end_h ?? 5) : prem.start) * 60) : null;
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
      // premium early delivery: the legal part of [premium start, premium deadline] for this vehicle (routeFleet uses it when the
      // stop is served early); estart = earliest legal departure of an early tour
      if (stE && !stE.none && stop.premium) {
        const wE = RG.legalWindow(vehicle, dest, regs.ctx, Math.max(prem.start * 60, stE.minute), Math.min(stop.we, prem.deadline) * 60);
        if (!wE.none && wE.b > wE.a) Object.assign(legal, { ews: wE.a / 60, ewe: wE.b / 60, estart: stE.minute });
      }
      out.stops.push(legal);
      if (w.status !== ST.OK) out.flagged.push(rec);
    }
    return out;
  }

  /** Cheapest legal alternative per excluded stop. candidates: vehicle objects; proxy(v): CHF per capacity-hour (lower is better). */
  function assignAlternatives(P, excluded, main, regs, hubIdx, step, avgW) {
    const RG = window.CSTRegs, ST = RG.STATUS;
    const groups = new Map(), unassigned = [];
    for (const ex of excluded) {
      const opts = [];
      for (const v of regs.candidates) {
        if (v.name === main.name) continue;
        const startMin = Math.max((v.hgv && !P._policy ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h) * 60, RG.earliestStart(v, regs.ctx, regs.kreis, P.lm_start_h * 60).minute);
        const w = RG.legalWindow(v, regs.dest(ex.stop.cust), regs.ctx, Math.max(ex.stop.ws * 60, startMin), ex.stop.we * 60);
        const early = RG.earliestStart(v, regs.ctx, regs.kreis, startMin);
        if (w.usable && !early.none && w.b > w.a && capacityUnits(v, step, avgW) >= 1) {
          const mat = regs.roadFor && regs.roadFor(v);
          if (mat && noRoute({mat, hubIdx}, ex.stop)) continue;
          if (mat && startMin + mat.T[hubIdx*mat.n+2+ex.stop.cust] / 60 / (P.urban_speed_factor || 1) > w.b) continue;
          opts.push({ v, w, cost: regs.proxy(v) });
        }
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

  // a stop the vehicle cannot legally reach from the hub and leave again on the street network is never priced (it would be a
  // placeholder distance): it goes to a legal alternative vehicle or is reported as infeasible
  const noRoute = (rd, s) => {
    if (!rd || !rd.mat) return false;
    const n = rd.mat.n, a = rd.hubIdx, b = 2 + s.cust;
    return !isFinite(rd.mat.T[a * n + b]) || !isFinite(rd.mat.T[b * n + a]);
  };
  const noRouteRec = (s, v) => ({ stop: s, cust: s.cust, name: s.name, status: window.CSTRegs.STATUS.INF, usable: false, vehicle: v.name,
    reasons: [{ status: window.CSTRegs.STATUS.INF, why: `no legal street route to this address for ${v.name} (the access street is closed or restricted at the arrival time)`, cite: null }] });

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
  function planMixed(P, mix, stops, hub, step, avgW, reg) {
    const warnings = [];
    const rateOf = (v) => (v.fixed_chf_h > 0 ? v.fixed_chf_h : (P.staff_cost_chf_h || 0) + (P.ebike_own_cost_chf_h || 0));
    const minShift = (P.min_driver_shift_h || 0) * 60;
    const cands = [];
    for (const v of mix.vehicles) {
      const cap = capacityUnits(v, step, avgW);
      if (cap < 1) { warnings.push(`${v.name} cannot carry one ${step}-EUP unit and is left out of the mixed fleet`); continue; }
      const mat = mix.roadFor ? mix.roadFor(v) : null;
      const c = { v, cap, road: mat ? { mat, hubIdx: mix.hubIdx, urban: mix.urban } : null };
      if (reg) {
        // regulation layer: every type has its own legal start, legal windows and street table (stops it may not serve legally are not its customers)
        if (c.road && reg.regs.matFor) { c.road.matFor = (a, b) => reg.regs.matFor(v, a, b); c.road.flips = reg.regs.flipsFor ? reg.regs.flipsFor(v) : []; }
        const ap = applyRegulations(P, v, stops, reg.regs);
        c.start = ap.startMin;
        c.byCust = new Map(ap.stops.filter((x) => !(c.road && noRoute(c.road, x))).map((x) => [x.cust, x]));
      }
      cands.push(c);
    }
    if (cands.length < 2) return null;
    const run = (c, list) => (reg
      ? routeFleet(P, c.v, list.map((x) => c.byCust.get(x.cust)).filter(Boolean), hub, c.cap, step, c.road, c.start, !!c.road, reg.mode)
      : routeFleet(P, c.v, list, hub, c.cap, step, c.road));
    const kmRate = v => v.variable_chf_km + (P._policy && window.CSTPolicy ? window.CSTPolicy.perKm(v,P._policy,P._future) : 0);
    const proxy = (c, f) => f.tours.reduce((s, t) => s + t.km * kmRate(c.v), 0)
      + f.shifts.reduce((s, sh) => s + Math.max(sh.end - sh.start, minShift) / 60 * rateOf(c.v), 0);

    // customers on narrow streets (living street, service road) are not served by heavy vehicles (ASSUMPTION switch); a store with
    // a big daily drop has its own truck bay and stays open to trucks: the same ASSUMPTION parameter as the route optimiser
    const narrow = new Set();
    const ref = cands.find((c) => c.road && c.road.mat.g);
    const bayFrom = window.CSTOptimizer ? window.CSTOptimizer.params(P).opt_street_rule_exempt_eup : Infinity;
    if (mix.streetRule && ref) {
      const g = ref.road.mat.g;
      for (const s of stops) {
        const pt = ref.road.mat.pts[2 + s.cust];
        const nm = pt ? g.classes[g.ecls[pt.e]] : "";
        if ((nm === "living_street" || nm === "service") && !(s.eup >= bayFrom - EPS)) narrow.add(s.cust);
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
          m.set(cu, (m.get(cu) || 0) + (t.legMin[k] + t.svc[k] + over) / 60 * rate + t.km / n * kmRate(c.v));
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
      if (best < 0) best = reg ? cands.findIndex((c) => c.byCust.has(s.cust) && !(c.v.hgv && narrow.has(s.cust))) : Math.max(0, cands.findIndex((c) => !(c.v.hgv && narrow.has(s.cust))));
      if (best < 0) { reg.regulatory.unassigned = (reg.regulatory.unassigned || []).concat([noRouteRec(s, reg.main)]); continue; } // no type of the mix may legally serve it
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
    if (!parts.length || (bestSingle >= 0 && singles[bestSingle].chf_per_pallet <= mixedPer + 1e-9)) {
      const i = bestSingle >= 0 ? bestSingle : full.reduce((best,f,i) => f.totals.pallets > full[best].totals.pallets ? i : best, 0);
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
    let [avgW, chilled] = demandMix(customers, categories);
    if (!(avgW > 0)) return { ok: false, errors: ["no customer has demand > 0"] };
    if (P._ambientOnly === 1 && P.weight_kg_groceries_ambient > 0) { avgW = P.weight_kg_groceries_ambient; chilled = 0; } // goods lever off: ambient groceries only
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
    const rmode = { weights: opts.weights }; // sequence weights for time / cost / CO2 (default: time only); see routeFleet
    if (regs && road && regs.matFor) { road.matFor = (a, b) => regs.matFor(vehicle, a, b); road.flips = regs.flipsFor ? regs.flipsFor(vehicle) : []; }
    if (regs && strict) {
      const keep = [];
      for (const s of stops) {
        if (noRoute(road, s)) { const rec = noRouteRec(s, vehicle); regulatory.excluded.push(rec); regulatory.info.set(s.cust, rec); } else keep.push(s);
      }
      stops = keep;
    }
    let volume = 0;
    for (const cu of customers) {
      const c = categories[cu[2]];
      if (c && (!opts.enabled || opts.enabled[cu[2]] !== false)) volume += c.eup_per_day * custFactor(cu);
    }
    volume *= P.demand_factor;
    const ends = new Map();
    for (const s of allStops) ends.set(s.we, (ends.get(s.we) || 0) + 1);
    const windowMix = [...ends.entries()].sort((a, b) => a[0] - b[0]).map(([e, c]) => [e, c / allStops.length]);

    const nShip = P.shippers_bundled;
    const bundled = P.lm_bundling === 1 || nShip === 1;
    // route optimiser (js/routing/optimizer.js): decides vehicle type and load carriers per delivery over ALL deliveries, so it also
    // covers the deliveries the scenario vehicle may not serve (no separate alternative fleets then)
    const hubIdx = opts.hub === "edge" ? 1 : 0, urbanF = P.urban_speed_factor > 0 ? P.urban_speed_factor : 1;
    let optimised = null;
    if (opts.optimise && opts.optimise.vehicles && opts.optimise.vehicles.length && bundled && !opts.hubLatLon && window.CSTOptimizer) {
      if (regs) regulatory.unassigned = [];
      optimised = window.CSTOptimizer.plan(P, Object.assign({ hubIdx, urban: urbanF, main: vehicle, mode: rmode, cats: categories }, opts.optimise),
        allStops, hub, avgW, regs ? { regs, regulatory, mode: rmode } : null);
    }

    // stops the chosen vehicle may not serve legally: cheapest legal alternative vehicle (own tours, own street matrix)
    let altFleets = [];
    if (optimised) { /* the optimiser already placed them */ }
    else if (regs && regulatory.excluded.length) {
      const alt = assignAlternatives(P, regulatory.excluded, vehicle, regs, opts.hub === "edge" ? 1 : 0, step, avgW);
      regulatory.unassigned = alt.unassigned;
      altFleets = alt.groups.map((g) => {
        const rd = regs.roadFor ? regs.roadFor(g.vehicle) : null;
        const roadAlt = rd && !opts.hubLatLon ? { mat: rd, hubIdx: opts.hub === "edge" ? 1 : 0, urban: P.urban_speed_factor > 0 ? P.urban_speed_factor : 1 } : null;
        if (roadAlt && regs.matFor) { roadAlt.matFor = (a, b) => regs.matFor(g.vehicle, a, b); roadAlt.flips = regs.flipsFor ? regs.flipsFor(g.vehicle) : []; }
        const startMin = window.CSTRegs.earliestStart(g.vehicle, regs.ctx, regs.kreis, (g.vehicle.hgv && !P._policy ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h) * 60).minute;
        const capA = capacityUnits(g.vehicle, step, avgW);
        if (capA < 1) return null;
        const reach = g.stops.filter((x) => !noRoute(roadAlt, x));
        g.stops.filter((x) => noRoute(roadAlt, x)).forEach((x) => regulatory.unassigned.push(noRouteRec(x, g.vehicle)));
        if (!reach.length) return null;
        const fleet = routeFleet(P, g.vehicle, reach, hub, capA, step, roadAlt, startMin, !!roadAlt, rmode);
        return { vehicle: g.vehicle, fleet, stops: reach, road: roadAlt };
      }).filter(Boolean);
    } else if (regs) regulatory.unassigned = [];

    const even = P.bundling_even_split === 1;
    const sm = regulatory && regulatory.startMin;
    let fleets = [], mixed = optimised;
    if (!mixed && opts.mixed && opts.mixed.vehicles && opts.mixed.vehicles.length > 1 && bundled && !opts.hubLatLon) {
      mixed = planMixed(P, Object.assign({ hubIdx: opts.hub === "edge" ? 1 : 0, urban: P.urban_speed_factor > 0 ? P.urban_speed_factor : 1 }, opts.mixed), stops, hub, step, avgW, regs ? { regs, regulatory, main: vehicle, mode: rmode } : null);
    }
    if (mixed) {
      fleets = [mixed.fleet];
    } else if (stops.length) {
      if (bundled) {
        fleets = [routeFleet(P, vehicle, stops, hub, cap, step, road, sm, strict, rmode)];
      } else if (P._goodShares && P._goodShares.length === nShip) {
        // one wholesaler per good: each fleet carries its good's share of every customer's demand
        fleets = P._goodShares.map((sh) => routeFleet(P, vehicle, stops.map((s) => Object.assign({}, s, { eup: s.eup * sh })), hub, cap, step, road, sm, strict, rmode));
      } else if (even) {
        const one = routeFleet(P, vehicle, stops.map((s) => Object.assign({}, s, { eup: s.eup / nShip })), hub, cap, step, road, sm, strict, rmode);
        for (const f of ADDITIVE) one.totals[f] *= nShip;
        one.scaled = nShip;
        fleets = [one];
      } else {
        fleets = assignShippers(stops, nShip, P.address_overlap_share).filter((l) => l.length)
          .map((l) => routeFleet(P, vehicle, l, hub, cap, step, road, sm, strict, rmode));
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
    if (mixed) Object.assign(totals, { byVehicle: mixed.byVehicle, mix: mixed.summary });
    const warnings = [...new Set(fleets.flatMap((f) => f.warnings).concat(altFleets.flatMap((a) => a.fleet.warnings.map((w) => `[${a.vehicle.name}] ${w}`))))];
    if (opts.mixed && opts.mixed.vehicles && opts.mixed.vehicles.length > 1 && !mixed) {
      warnings.push(bundled ? "Mixed fleet: fewer than two of the chosen vehicle types can carry a pallet, single vehicle used"
        : "Mixed fleet needs the bundled last mile (one CST fleet for all shippers): single vehicle used");
    }
    if (regs && !road) warnings.push("Regulations: the street network is switched off, so street-level rules (weights, heights, widths, time-dependent streets) cannot be checked on the routes: results are NEEDS_VERIFICATION.");
    if (regulatory) { regulatory.altFleets = altFleets; regulatory.road = !!road; }
    // consolidation report: the same legal day with one vehicle journey per customer, for the before / after comparison
    let consolidation = null;
    if (!opts.skipConsolidation && strict && bundled && !mixed && fleets.length === 1 && stops.length) {
      const before = routeFleet(P, vehicle, stops, hub, cap, step, road, sm, strict, { single: true, weights: opts.weights });
      consolidation = { before: before.totals, after: fleets[0].totals, vehicle: vehicle.name, capacity_eup: fleets[0].totals.capacity_eup };
    }
    return { ok: true, totals, fleets, altFleets, regulatory, consolidation, fleetCount: bundled ? 1 : nShip, hub, warnings, vehicle, road,
      opt: optimised ? optimised.report : null };
  }

  /**
   * Fastest-route matrix hubs + customers on the OSM street graph for one vehicle (null = street routing off or unavailable).
   * ctx: regulation context {day, holiday, permits} or null; blocked: Set of arcs closed because they were illegal at their arrival time.
   */
  const edgeTables = new Map(); // vehicle + rule context -> regulation street table (see streetMatrix)
  function streetMatrix(P, vehicle, customers, ctx, blocked) {
    if (P.routing_use_roads !== 1 || !vehicle || !window.CSTRoads || !window.CSTRoads.available()) return null;
    let reg = null;
    if (ctx && window.CSTRegs && window.CSTRegs.ready()) {
      const g = window.CSTRoads.build();
      // the street table of a vehicle under one rule context never changes: build it once (a plan asks for it hundreds of times)
      const tk = JSON.stringify([vehicle, ctx, g.E]);
      let te = edgeTables.get(tk);
      if (!te) {
        const tab = window.CSTRegs.edgeTable(vehicle, ctx, g.E);
        let n = 0;
        for (let e = 0; e < g.E; e++) if (tab.closed[e]) n++;
        te = { t: tab, nClosed: n };
        edgeTables.set(tk, te);
        if (edgeTables.size > 64) edgeTables.delete(edgeTables.keys().next().value);
      }
      const t = te.t, nClosed = te.nClosed;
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
    const SL = R && R.SLOT_MIN ? R.SLOT_MIN : 10;
    // Streets found illegal (or unverified) for a vehicle: arc -> 144 ten-minute slots of the day (1 = not usable). Kept between plans for
    // the same vehicle and rule context, so later plans start with them closed (fewer passes, never less legal).
    const memKey = (v) => v.name + "|" + JSON.stringify(opts.regs && opts.regs.ctx);
    const mem = opts.memory || new Map();
    const vehicles = new Map([vehicle].concat(opts.regs && opts.regs.candidates || []).map((v) => [v.name, v]));
    const blocked = new Map(); // vehicle name -> Map(arc -> Uint8Array slots)
    if (opts.regs) for (const v of vehicles.values()) { const m = mem.get(memKey(v)); if (m) blocked.set(v.name, new Map(m)); }
    // arcs closed at any time inside [t0, t1] (minutes of the day); t1 > 1440 wraps around midnight
    const badIn = (name, t0, t1) => {
      const m = blocked.get(name), out = new Set();
      if (!m) return out;
      const s0 = Math.floor(t0 / SL), s1 = Math.floor(t1 / SL);
      for (const [arc, prof] of m) for (let k = s0; k <= s1; k++) if (prof[((k % 144) + 144) % 144]) { out.add(arc); break; }
      return out;
    };
    const roadFor = (v) => (opts.roadsFor ? opts.roadsFor(v, badIn(v.name, 0, 1439)) : null); // conservative: closed at any hour
    const matFor = (v, t0, t1) => (opts.roadsFor ? opts.roadsFor(v, badIn(v.name, t0, t1)) : null);
    const flipsFor = (v) => {
      const m = blocked.get(v.name), set = new Set();
      if (m) for (const prof of m.values()) for (let k = 1; k < 144; k++) if (prof[k] !== prof[k - 1]) set.add(k * SL);
      return [...set].sort((a, b) => a - b);
    };
    let plan = null, audit = null, passes = 0, firstOpt = null;
    for (; passes < 6; passes++) {
      const regs = opts.regs && R && R.ready() ? Object.assign({}, opts.regs, { roadFor, matFor, flipsFor }) : null;
      // optimiser: a later pass re-checks the same day with a few more streets closed, so it starts from the last plan (warm)
      const optimise = opts.optimise ? Object.assign({}, opts.optimise, regs && opts.roadsFor ? { roadFor } : {}, plan && plan.opt ? { warm: plan.opt.assignment } : {}) : null;
      plan = planDay(P, vehicle, customers, categories, Object.assign({}, opts, { regs, roads: opts.roadsFor ? roadFor(vehicle) : opts.roads,
        mixed: regs && opts.mixed && opts.roadsFor ? Object.assign({}, opts.mixed, { roadFor }) : opts.mixed, optimise }));
      if (plan.ok && plan.opt && !firstOpt) firstOpt = plan.opt;
      if (plan.ok && plan.opt && plan.opt !== firstOpt) plan.opt.learnedIn = firstOpt; // the learning curve of pass 1 stays visible
      if (!regs || !plan.ok) break;
      audit = auditPlan(plan, P, regs);
      let added = 0;
      const seen = new Set(); // the same street is usually flagged by many tours in one audit: handle it once per pass
      for (const v of audit.violations.concat(audit.verify.filter((x) => !(x.ev && x.ev.status === R.STATUS.COND && x.ev.permit && x.ev.permit.held.length)))) {
        const key = v.vehicle + "|" + v.arc;
        if (seen.has(key)) continue;
        seen.add(key);
        const veh = vehicles.get(v.vehicle);
        const m = blocked.get(v.vehicle) || new Map();
        let prof = m.get(v.arc);
        if (!prof) { prof = R.arcProfile(veh, regs.ctx, v.e, v.dir, false); m.set(v.arc, prof); added++; }
        else if (prof.some((x) => !x)) { prof.fill(1); added++; } // used although known to be closed then: close it for the whole day (guarantees progress)
        blocked.set(v.vehicle, m);
      }
      if (!added) break;
    }
    if (opts.regs) for (const [name, m] of blocked) mem.set(name + "|" + JSON.stringify(opts.regs.ctx), new Map(m));
    if (plan.ok && plan.regulatory) { plan.audit = audit; plan.passes = Math.min(6, passes + 1); plan.regulatory.audit = audit; plan.blockedArcs = [...blocked.values()].reduce((s, x) => s + x.size, 0); }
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
    const byVeh = new Map(); // a mixed fleet holds tours of several vehicle types: each is judged as its own vehicle
    for (const grp of each) {
      for (const f of grp.fleets) for (const t of f.tours) {
        const veh = t.vehicle || grp.vehicle, rd = t.road || grp.road;
        if (!rd || !rd.mat) continue;
        const mat = rd.mat, urban = rd.urban || 1, hubN = t.hubNode || 0;
        if (!byVeh.has(veh.name)) byVeh.set(veh.name, { vehicle: veh, arcs: [] });
        const arcs = byVeh.get(veh.name).arcs;
        const seq = [hubN].concat(t.seq, [hubN]);
        for (let k = 0; k + 1 < seq.length; k++) {
          const a = f.nodes[seq[k]], b = f.nodes[seq[k + 1]];
          const start = k === 0 ? t.depart : t.arr[k - 1] + t.svc[k - 1];
          const la = window.CSTRoads.legArcs((t.legMats && t.legMats[k]) || mat, a.pidx, b.pidx);
          if (!la) continue;
          for (const x of la) arcs.push({ e: x.e, dir: x.dir, t: start + x.s0 / urban / 60, endpoint: x.first || x.last });
        }
      }
    }
    for (const { vehicle, arcs } of byVeh.values()) {
      const r = window.CSTRegs.audit(vehicle, regs.ctx, arcs, 0);
      out.checked += r.checked;
      for (const v of r.violations) out.violations.push(Object.assign({ vehicle: vehicle.name, arc: 2 * v.e + v.dir }, v));
      for (const v of r.verify) out.verify.push(Object.assign({ vehicle: vehicle.name, arc: 2 * v.e + v.dir }, v));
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

  window.CSTRouting = { routeFleet, planDay, planLegal, streetMatrix, auditPlan, priceRouted, districtOverrides, districtAreaKm2, havKm, fmtClock,
    _int: { routeFleet, applyRegulations, capacityUnits, noRoute, ADDITIVE, premiumCfg } }; // building blocks for js/routing/optimizer.js
})();
