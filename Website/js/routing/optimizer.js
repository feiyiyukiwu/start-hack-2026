/* Route optimiser for the last mile.
 *
 * For every delivery it decides the load carrier and the vehicle type; the street router (js/routing/routing.js routeFleet) then
 * builds the tours, the stop order, the legal street at every minute and the driver shifts. The algorithm is a small
 * "learning loop" made of plain steps, so every decision can be explained on the page:
 *
 *   1. PROFILE   each delivery: pallets -> load carriers (euro-pallets, roll containers), floor space, weight,
 *                unloading minutes, legal delivery window and drive time from the hub for every vehicle type
 *   2. ESTIMATE  the effort of every delivery x vehicle type in CHF per pallet:
 *                  share of the hub round trip (shared by k deliveries per tour)
 *                + detour to its nearest neighbour (x learned detour factor)
 *                + unloading + loading at the hub
 *                k = min(learned stops per tour, how many stops fit in its window, how many such drops fit in the vehicle)
 *   3. ASSIGN    each delivery to its cheapest feasible vehicle type
 *   4. ROUTE     each vehicle type's deliveries with the street router
 *   5. LEARN     measure the real cost of every delivery in its tour (every franc of the plan is attributed), move the
 *                learned numbers (stops per tour, detour factor) towards what the tours showed, and move the deliveries
 *                that are clearly cheaper on another vehicle type (the biggest savings first, a limited number per round)
 *   6. REPEAT    keep the best plan: every delivery served first, then the lowest cost per pallet. A round that did not
 *                improve halves the number of moves of the next one (like a learning rate that decays).
 *
 * Round 0 is today's rule (the scenario's last-mile vehicle wherever it may go, the cheapest legal alternative
 * elsewhere), so the result is never worse than the plan without the optimiser.
 * Parameters: opt_* rows of Website/data/assumptions.csv (all ASSUMPTION, each with a source), changed on the page through
 * state.P like every other input (robust to odd input).
 */
(function () {
  "use strict";
  const EPS = 1e-9;
  /* CST: 1 EUP = 2 roll containers (handbook sec. 2, data pack tab 5_System), so floor space is counted in half-EUP slots. */
  const STEP = 0.5;
  /* Quick plan settings (solver settings, not model inputs; the page's default planner, see plan()): learning steps after the
   * starting plans, whether every vehicle type is tried once as the backbone, and whether today's rule is NOT routed in full at
   * the end (it is then compared on the quick router only, which ranks plans the same way). Benchmarked on nine Kreis 4/5 days
   * (base, edge hub, demand x0.5 / x2, drops x3, 7.5 t / 18 t / bike scenario vehicle, premium): same or lower CHF/pallet
   * than the optimiser loop on every one, in less time. */
  const FAST = { rounds: 1, skipFullBase: true, backbones: true };

  /* The VALUES, units and sources of the optimiser parameters have one home: Website/data/assumptions.csv (origin ASSUMPTION,
   * built into window.CST_DATA.params by tools/build-data.ps1). Here only the input range the page accepts (odd input is
   * clamped, never crashes the demo) and the short label of the optimiser card. */
  const RANGES = {
    opt_pallet_from_eup: [0.5, 20, "Euro-pallet from"],
    opt_unload_min_per_pallet: [0, 30, "Unload per euro-pallet"],
    opt_unload_min_per_roll: [0, 30, "Unload per roll container"],
    opt_start_stops_per_tour: [1, 40, "Start value: stops per tour"],
    opt_start_detour: [1, 5, "Start value: detour factor"],
    opt_iterations: [0, 20, "Learning rounds (max.)"],
    opt_patience: [1, 20, "Stop after rounds without gain"],
    opt_learning_rate: [0.05, 1, "Learning rate"],
    opt_switch_margin: [0, 0.5, "Switch only if cheaper by"],
    opt_max_move_share: [0.01, 1, "Moves per round (max.)"],
    opt_costly_factor: [1, 20, "Flag as costly from"],
    opt_street_rule_exempt_eup: [0.5, 1000, "Street rule: truck bay from"],
    opt_time_budget_ms: [200, 20000, "Time budget"],
  };
  const DATA = (window.CST_DATA && window.CST_DATA.params) || {};
  const DEFAULTS = {};
  for (const [k, [min, max, label]] of Object.entries(RANGES)) {
    const p = DATA[k];
    if (!p && typeof console !== "undefined") console.warn(`route optimiser: ${k} is missing in Website/data/assumptions.csv; the lowest allowed value is used`);
    DEFAULTS[k] = { value: p && isFinite(p.value) ? p.value : min, min, max, label, unit: p ? p.unit : "", origin: p ? p.origin : "ASSUMPTION",
      source: p ? p.source : "missing in Website/data/assumptions.csv" };
  }

  /** Optimiser parameters from a parameter object (the page's state.P: CSV values plus the user's changes). Anything that is
   *  not a finite number falls back to the CSV value; everything is clamped to the allowed range. */
  function params(P) {
    const out = {};
    for (const [k, d] of Object.entries(DEFAULTS)) {
      const x = P && typeof P[k] === "number" && isFinite(P[k]) ? P[k] : d.value;
      out[k] = Math.min(d.max, Math.max(d.min, x));
    }
    return out;
  }

  /** Load carriers of one delivery: whole euro-pallets from opt_pallet_from_eup on, roll containers below it and for a small rest. */
  function carriers(eup, fromEup) {
    if (!(eup > EPS)) return { pallets: 0, rolls: 0, slot: 0 };
    if (eup < fromEup - EPS) {
      const rolls = Math.ceil(eup / STEP - EPS);
      return { pallets: 0, rolls, slot: rolls * STEP };
    }
    let pallets = Math.floor(eup + EPS), rolls = 0;
    const rest = eup - pallets;
    if (rest > STEP + EPS) pallets++;
    else if (rest > EPS) rolls = 1;
    return { pallets, rolls, slot: pallets + rolls * STEP };
  }

  const clock = (m) => { const r = Math.round(m); return String(Math.floor(r / 60) % 24).padStart(2, "0") + ":" + String(r % 60).padStart(2, "0"); };
  const shortName = (n) => n.replace("Delivery van", "Van").replace(", electric", " e").replace(", diesel", " diesel");
  const median = (xs) => { const s = xs.filter(isFinite).sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };

  /**
   * mix: { vehicles, main (scenario vehicle), roadFor(v), streetRule, hubIdx, urban, mode, cats } (parameters: opt_* in P)
   * stops: every delivery (category windows, not yet narrowed by the rules); reg: { regs, regulatory, mode } or null.
   * Returns the same shape as the mixed-fleet planner ({ fleet, byVehicle, summary, warnings }) plus `report`.
   */
  function plan(P, mix, stops, hub, avgW, reg) {
    const R = window.CSTRouting && window.CSTRouting._int;
    if (!R || !stops.length) return null;
    const Q = params(P);
    // QUICK PLAN (the page's default while the optimiser switch is off): the same profile, estimate, starting plans and street
    // router, but ONE learning step instead of the loop (calibrate on the routed tours, then move every delivery that is clearly
    // cheaper elsewhere at once), only the chosen plan routed in full, and on a legal re-check only the kept plan, in full.
    const fast = !!mix.fast;
    const t0 = (typeof performance !== "undefined" ? performance : Date).now();
    const now = () => (typeof performance !== "undefined" ? performance : Date).now() - t0;
    const warnings = [];
    const wage = P.wage_factor ?? 1, staff = P.staff_cost_chf_h || 0, minShift = (P.min_driver_shift_h || 0) * 60;
    const detourLine = P.routing_detour_factor > 0 ? P.routing_detour_factor : 1;
    const work = P._policy && window.CSTPolicy ? window.CSTPolicy.settings(P._policy, P._policySide || "cst") : null;
    const cats = mix.cats || {};

    // ---- 1. profile of every delivery
    const prof = stops.map((s, i) => {
      const c = carriers(s.eup, Q.opt_pallet_from_eup);
      const unloadVar = c.pallets * Q.opt_unload_min_per_pallet + c.rolls * Q.opt_unload_min_per_roll;
      const kgPer = cats[s.cat] && cats[s.cat].weight_kg > 0 ? cats[s.cat].weight_kg : avgW;
      return Object.assign({ i, s, cust: s.cust, eup: s.eup, kg: s.eup * kgPer, unload: P.stop_service_fixed_min + unloadVar,
        svcPerEup: s.eup > EPS ? unloadVar / s.eup : 0 }, c);
    });
    const byCust = new Map(prof.map((p) => [p.cust, p.i]));
    const posOf = new Map(stops.map((s) => [s.cust, [s.lat, s.lon]]));

    // ---- vehicle types: cost rates, legal start, legal windows, street table
    const cands = [];
    for (const v of mix.vehicles) {
      const cap = R.capacityUnits(v, STEP, avgW);
      if (cap < 1) { warnings.push(`${v.name} cannot carry one roll container at ${Math.round(avgW)} kg/EUP and is left out of the optimiser`); continue; }
      const mat = mix.roadFor ? mix.roadFor(v) : null;
      const c = { v, cap, road: mat ? { mat, hubIdx: mix.hubIdx, urban: mix.urban || 1 } : null, isBike: v.name === (window.CSTModel && window.CSTModel.E_CARGO_BIKE) };
      c.rate = (c.isBike ? (P.ebike_own_cost_chf_h || 0) : Math.max(0, v.fixed_chf_h - staff)) + staff * wage;
      c.kmRate = v.variable_chf_km + (P._policy && window.CSTPolicy ? window.CSTPolicy.perKm(v, P._policy, P._future, P._policySide || "cst") : 0);
      const baseStart = (v.hgv && !P._policy ? Math.max(P.lm_start_h, P.hgv_night_ban_end_h) : P.lm_start_h) * 60;
      const fullLoad = P.loading_fixed_min + cap * STEP * P.loading_per_eup_min;
      c.why = new Map();
      if (reg) {
        if (c.road && reg.regs.matFor) { c.road.matFor = (a, b) => reg.regs.matFor(v, a, b); c.road.flips = reg.regs.flipsFor ? reg.regs.flipsFor(v) : []; }
        const ap = R.applyRegulations(P, v, stops, reg.regs);
        c.start = ap.startMin;
        c.legal = new Map();
        for (const x of ap.stops) {
          if (c.road && R.noRoute(c.road, x)) c.why.set(x.cust, "no legal street route to the address");
          else c.legal.set(x.cust, x);
        }
        for (const ex of ap.excluded) c.why.set(ex.cust, (ex.reasons && ex.reasons[0] && ex.reasons[0].why) || "not legal for this vehicle");
      } else {
        c.start = null;
        c.legal = new Map(stops.map((x) => [x.cust, x]));
      }
      // earliest departure from the hub, exactly as the router computes it (full load at the hub, legal start, work rules)
      let dep = baseStart + fullLoad;
      if (c.start !== null && c.start !== undefined && c.start > dep) dep = c.start;
      if (work && !work.night) dep = Math.max(dep, 360 + (P.hub_preload === 1 ? 0 : fullLoad));
      c.depart0 = dep;
      c.key = v.name;
      cands.push(c);
    }
    if (!cands.length) return null;

    // ---- premium early delivery (switch premium_delivery, ASSUMPTION): every vehicle type gets an EARLY twin that serves premium
    // customers in [premium start, premium deadline] on a night-work tour. The twin is just another option per delivery, so the
    // same estimate / route / learn loop decides which premium customers are worth serving early: the receiver pays the surcharge
    // per pallet (counted against the cost), the driver's night hours cost the night supplement.
    const prem = R.premiumCfg ? R.premiumCfg(P) : null;
    const nBase = cands.length, twin = cands.map(() => -1);
    const nightShare = work && work.temporary ? 0.25 : 0.10; // same night-work supplement as js/core/operating-policy.js
    const nightRate = staff * wage * nightShare;
    if (prem && stops.some((s) => s.premium)) {
      for (let b = 0; b < nBase; b++) {
        const c = cands[b], v = c.v;
        const e = Object.assign({}, c, { early: true, base: b, key: v.name + " (early)", why: new Map(), legal: new Map(), rateEst: c.rate + nightRate });
        let estart = -Infinity;
        for (const p of prof) {
          if (!p.s.premium) continue;
          const x = c.legal.get(p.cust);
          if (!x) { e.why.set(p.cust, c.why.get(p.cust) || "not legal for this vehicle"); continue; }
          const ews = x.ews ?? (reg ? null : prem.start), ewe = x.ewe ?? (reg ? null : Math.min(x.we, prem.deadline));
          if (ews === null || !(ewe > ews + EPS)) { e.why.set(p.cust, `no legal time for this vehicle before ${clock(prem.deadline * 60)}`); continue; }
          e.legal.set(p.cust, Object.assign({}, x, { ws: ews, we: ewe, early: true }));
          if (x.estart > estart) estart = x.estart;
        }
        if (!e.legal.size) continue;
        const fullLoad = P.loading_fixed_min + c.cap * STEP * P.loading_per_eup_min;
        e.depart0 = Math.max((v.hgv ? Math.max(prem.start, P.hgv_night_ban_end_h ?? 5) : prem.start) * 60 + (P.hub_preload === 1 ? 0 : fullLoad), estart);
        twin[b] = cands.length;
        cands.push(e);
      }
    }
    const baseOf = (ci) => (cands[ci].early ? cands[ci].base : ci);

    // ---- street rule: living streets and service roads only for light vehicles (ASSUMPTION switch of the page)
    const narrow = new Set(), bayExempt = new Set();
    const ref = cands.find((c) => c.road && c.road.mat.g);
    if (mix.streetRule && ref) {
      const g = ref.road.mat.g;
      for (const s of stops) {
        const pt = ref.road.mat.pts[2 + s.cust];
        const nm = pt ? g.classes[g.ecls[pt.e]] : "";
        if (nm === "living_street" || nm === "service") {
          if (s.eup >= Q.opt_street_rule_exempt_eup - EPS) bayExempt.add(s.cust); // big store: own truck loading bay
          else narrow.add(s.cust);
        }
      }
    }

    // ---- drive minutes and km between hub (-1) and customers on a vehicle type's legal streets
    function leg(c, a, b) {
      if (c.road) {
        const m = c.road.mat, n = m.n, ia = a < 0 ? c.road.hubIdx : 2 + a, ib = b < 0 ? c.road.hubIdx : 2 + b;
        const sec = m.T[ia * n + ib];
        return isFinite(sec) ? [sec / c.road.urban / 60, m.M[ia * n + ib] / 1000] : [Infinity, Infinity];
      }
      const pa = a < 0 ? hub : posOf.get(a), pb = b < 0 ? hub : posOf.get(b);
      const km = window.CSTRouting.havKm(pa, pb) * detourLine;
      return [km / c.v.city_kmh * 60, km];
    }

    /** Why vehicle type c cannot serve delivery p (null = it can). */
    function block(c, p) {
      if (c.early && !p.s.premium) return "early delivery only for premium customers";
      if (!c.legal.has(p.cust)) return c.why.get(p.cust) || "not legal for this vehicle";
      if (c.v.hgv && narrow.has(p.cust)) return "living street or service road: light vehicles only (street rule)";
      if (p.pallets > 0 && c.v.floor_eup < 1) return `needs ${p.pallets} euro-pallet${p.pallets > 1 ? "s" : ""}, which do not fit`;
      return null;
    }

    // nearest neighbour of every delivery per vehicle type (same vehicle may serve it, delivery windows overlap)
    for (const c of cands) {
      c.near = new Map();
      const ok = prof.filter((p) => !block(c, p));
      for (const p of ok) {
        const wp = c.legal.get(p.cust);
        let bm = Infinity, bk = 0;
        for (const q of ok) {
          if (q === p) continue;
          const wq = c.legal.get(q.cust);
          if (Math.max(wp.ws, wq.ws) >= Math.min(wp.we, wq.we)) continue;
          const [m1, k1] = leg(c, p.cust, q.cust), [m2, k2] = leg(c, q.cust, p.cust);
          const m = (m1 + m2) / 2;
          if (m < bm) { bm = m; bk = (k1 + k2) / 2; }
        }
        c.near.set(p.cust, { min: bm, km: bk });
      }
      // typical drop on this type: the median (a few big supermarket drops must not make every tour look short)
      const midUnits = median(ok.map((p) => Math.ceil(p.slot / STEP - EPS))) || 1;
      // learned numbers: stops per tour, detour factor, and calibration (real cost / estimated cost of its deliveries: catches
      // what the formula leaves out, e.g. paid minimum shifts, waiting for windows, tours that are not full)
      c.L = { stops: Math.max(1, Math.min(Q.opt_start_stops_per_tour, c.cap / Math.max(1, midUnits))), detour: Q.opt_start_detour, calib: 1 };
      c.L0 = Object.assign({}, c.L);
    }

    // ---- 2. effort estimate of delivery p on vehicle type c (CHF and CHF per pallet, with its parts)
    function estimate(c, p) {
      const why = block(c, p);
      if (why) return { ok: false, why };
      const w = c.legal.get(p.cust);
      const [tOut, kOut] = leg(c, -1, p.cust), [tBack, kBack] = leg(c, p.cust, -1);
      if (!isFinite(tOut) || !isFinite(tBack)) return { ok: false, why: "no street route between the hub and the address" };
      const arrive = c.depart0 + tOut;
      if (arrive > w.we * 60 + EPS) return { ok: false, why: `can arrive at ${clock(arrive)} at the earliest, the window closes at ${clock(w.we * 60)}` };
      const units = Math.ceil(p.slot / STEP - EPS);
      const trips = Math.max(1, Math.ceil(units / c.cap));
      const nb = c.near.get(p.cust) || { min: Infinity, km: 0 };
      const loop = tOut + tBack, loopKm = kOut + kBack;
      const localMin = isFinite(nb.min) ? Math.min(c.L.detour * nb.min, loop) : loop;
      const localKm = isFinite(nb.min) ? Math.min(c.L.detour * nb.km, loopKm) : loopKm;
      const avail = w.we * 60 - Math.max(w.ws * 60, arrive);
      const kTime = 1 + Math.max(0, avail) / Math.max(1, p.unload + localMin);
      const kCap = trips > 1 ? 1 : c.cap / units;
      const k = Math.max(1, Math.min(c.L.stops, kTime, kCap));
      const stemMin = trips * (loop + P.loading_fixed_min) / k;
      const nearMin = (1 - 1 / k) * localMin;
      const handleMin = p.unload + p.slot * P.loading_per_eup_min;
      const km = trips * loopKm / k + (1 - 1 / k) * localKm;
      const raw = (stemMin + nearMin + handleMin) / 60 * (c.early ? c.rateEst : c.rate) + km * c.kmRate;
      const rev = c.early ? prem.surcharge * p.eup : 0; // premium surcharge paid for an early delivery
      const chf = raw * c.L.calib - rev;
      return { ok: true, raw, chf, rev, per: chf / Math.max(p.eup, EPS), k, stemMin, nearMin, handleMin, km, trips, arrive };
    }
    let est = [];
    const estimateAll = () => { est = cands.map((c) => prof.map((p) => estimate(c, p))); };
    const cheapest = (i, skip) => {
      let best = -1, bp = Infinity;
      cands.forEach((c, ci) => { const e = est[ci][i]; if (ci !== skip && e.ok && e.per < bp) { bp = e.per; best = ci; } });
      return best;
    };

    // ---- 4. route an assignment (each vehicle type's group once; unchanged groups come from the cache).
    // Learning rounds use the QUICK router (sweep, nearest neighbour + 2-opt, legal streets, shifts; no merge / relocate of
    // tours): about 7x faster and it ranks plans the same way. The final plan is routed in FULL.
    const cache = new Map();
    let routed = 0;
    // list: [delivery index, option index] of one vehicle type (an early twin rides in the same fleet as its base type, so a driver
    // can start with premium stops at night and go on with the day tours)
    function routeGroup(ci, list, full) {
      const c = cands[ci];
      const key = (full ? "F" : "Q") + ci + ":" + list.map(([i, k]) => prof[i].cust + (cands[k].early ? "e" : "")).sort().join(",");
      if (cache.has(key)) return cache.get(key);
      const st = list.map(([i, k]) => {
        const p = prof[i], o = cands[k];
        return Object.assign({}, o.legal.get(p.cust), { slot: p.slot, svcFixed: P.stop_service_fixed_min, svcPerEup: p.svcPerEup, early: !!o.early });
      });
      const mode = Object.assign({}, reg ? reg.mode : mix.mode, full ? {} : { consolidate: false });
      const f = reg
        ? R.routeFleet(P, c.v, st, hub, c.cap, STEP, c.road, c.start, !!c.road, mode)
        : R.routeFleet(P, c.v, st, hub, c.cap, STEP, c.road, undefined, false, mode);
      routed++;
      cache.set(key, f);
      return f;
    }
    function evaluate(assign, full) {
      const groups = cands.map(() => []);
      assign.forEach((ci, i) => { if (ci >= 0) groups[baseOf(ci)].push([i, ci]); });
      const parts = [];
      let cost = 0, rev = 0, pallets = 0, unserved = 0, tours = 0, km = 0, premEup = 0;
      groups.forEach((pairs, ci) => {
        if (!pairs.length) return;
        const c = cands[ci], f = routeGroup(ci, pairs, full);
        let pc = f.tours.reduce((s, t) => s + t.km * c.kmRate, 0) + f.shifts.reduce((s, sh) => s + Math.max(sh.end - sh.start, minShift) / 60 * c.rate, 0);
        // premium on: night supplement on the drivers' hours before 06:00, surcharge for every pallet delivered early
        if (prem) pc += f.shifts.reduce((s, sh) => s + window.CSTModel.nightOverlapH(sh.start / 60, Math.max(sh.end - sh.start, minShift) / 60, 23, 6), 0) * nightRate;
        const pr = prem ? prem.surcharge * (f.totals.premium_eup || 0) : 0;
        cost += pc; rev += pr; premEup += f.totals.premium_eup || 0;
        pallets += f.totals.pallets; unserved += f.totals.unserved_eup; tours += f.totals.tours; km += f.totals.km;
        parts.push({ ci, c, fleet: f, cost: pc, rev: pr, list: pairs.map(([i]) => i) });
      });
      assign.forEach((ci, i) => { if (ci < 0) unserved += prof[i].eup; });
      // per = what one pallet costs the CST last mile after the premium surcharge (equal to the tour cost when premium is off)
      return { assign: assign.slice(), parts, cost, rev, premEup, pallets, unserved, tours, km, per: pallets > 0 ? (cost - rev) / pallets : Infinity };
    }
    const better = (a, b) => !b || a.unserved < b.unserved - 1e-6 || (Math.abs(a.unserved - b.unserved) <= 1e-6 && a.per < b.per - 1e-9);

    /** Real cost of every delivery in its tour: own legs + stop + equal share of loading and return; scaled so that the
     *  deliveries of a vehicle type add up to its whole cost (shift minimum and gaps included). */
    function observed(ev) {
      const m = new Map();
      for (const part of ev.parts) {
        const f = part.fleet, c = part.c, mine = [];
        f.tours.forEach((t, ti) => {
          const n = t.seq.length, over = (t.loadMin + t.legMin[n]) / n;
          t.seq.forEach((node, k) => {
            const nd = f.nodes[node], pi = byCust.get(nd.cust);
            if (pi === undefined) return;
            const min = t.legMin[k] + t.svc[k] + over;
            const chf = min / 60 * c.rate + t.km / n * c.kmRate;
            let o = m.get(pi);
            if (!o) { o = { chf: 0, rev: 0, eup: 0, min: 0, arr: t.arr[k], depart: t.depart, tour: ti, ci: ev.assign[pi], stopsInTour: n, trips: 0, early: false }; m.set(pi, o); mine.push(o); }
            o.chf += chf; o.eup += nd.eup; o.min += min;
            if (prem && nd.early && t.arr[k] <= prem.deadline * 60 + 1e-6) { o.rev += prem.surcharge * nd.eup; o.early = true; }
            o.trips += 1; // a big drop the router split over several vehicle loads appears once per load
          });
        });
        const sum = mine.reduce((s, o) => s + o.chf, 0);
        if (sum > 0) for (const o of mine) o.chf *= part.cost / sum;
      }
      return m;
    }

    // ---- 5. learn from the routed tours: stops per tour and detour factor of every vehicle type
    function learn(ev) {
      const lr = Q.opt_learning_rate;
      for (const part of ev.parts) {
        const f = part.fleet, c = part.c;
        if (!f.tours.length) continue;
        let legSum = 0, nearSum = 0;
        for (const t of f.tours) for (let k = 1; k < t.seq.length; k++) {
          const nb = c.near.get(f.nodes[t.seq[k]].cust);
          if (nb && isFinite(nb.min) && nb.min > 0.05) { legSum += t.legMin[k]; nearSum += nb.min; }
        }
        // a vehicle type and its early twin share one fleet, so they learn the same numbers
        for (const L of [c.L].concat(twin[part.ci] >= 0 ? [cands[twin[part.ci]].L] : [])) {
          L.stops += lr * (f.totals.stops / f.totals.tours - L.stops);
          if (nearSum > 0) L.detour += lr * (Math.min(5, Math.max(1, legSum / nearSum)) - L.detour);
          // calibration: the whole real cost of this type against the sum of the raw estimates of its deliveries
          const rawSum = part.list.reduce((s, i) => { const e = est[ev.assign[i]][i]; return s + (e.ok ? e.raw : 0); }, 0);
          if (rawSum > 0) L.calib += lr * (Math.min(5, Math.max(0.3, part.cost / rawSum)) - L.calib);
        }
      }
    }
    /** Deliveries that are clearly cheaper on another vehicle type than they really cost now; biggest saving first. */
    function proposeMoves(ev, obs, limit, tried) {
      const moves = [];
      prof.forEach((p, i) => {
        const cur = ev.assign[i];
        if (cur < 0) return;
        const o = obs.get(i);
        const curPer = o && o.eup >= p.eup - 1e-6 ? (o.chf - o.rev) / p.eup : Infinity; // not (fully) served: any feasible type is better
        const to = cheapest(i, cur);
        if (to < 0) return;
        const per = est[to][i].per;
        if (per < curPer * (1 - Q.opt_switch_margin)) moves.push({ i, from: cur, to, save: isFinite(curPer) ? (curPer - per) * p.eup : 1e9 });
      });
      moves.sort((a, b) => b.save - a.save);
      const take = moves.slice(0, limit);
      const next = ev.assign.slice();
      for (const mv of take) next[mv.i] = mv.to;
      return { next, moves: take, open: moves.length, key: next.join(","), seen: tried.has(next.join(",")) };
    }

    // ---- 3 + 6. assign, route, learn, repeat
    estimateAll();
    const history = [];
    let best = null;
    const record = (label, ev, moves) => {
      const row = { round: history.length, label, per: ev.per, cost: ev.cost, pallets: ev.pallets, unserved: ev.unserved, tours: ev.tours, km: ev.km, moves,
        mix: ev.parts.map((p) => ({ name: p.c.v.name, n: p.list.length })), best: false };
      history.push(row);
      if (better(ev, best)) { best = ev; history.forEach((h) => { h.best = false; }); row.best = true; }
      return row;
    };
    const tried = new Set();
    const mainIdx = mix.main ? cands.findIndex((c) => c.v.name === mix.main.name) : -1;
    // a re-check of the same day (the legal audit closed some streets): start from the previous plan instead of learning again
    const warm = mix.warm && typeof mix.warm === "object" ? mix.warm : null;
    let baseline = null;
    // a vehicle type as the backbone: its early twin for the premium customers it can reach early, itself wherever it may go,
    // the cheapest option elsewhere (premium on, without the optimiser every premium customer is served early when possible)
    const backbone = (ci) => prof.map((p, i) => (twin[ci] >= 0 && est[twin[ci]][i].ok ? twin[ci] : est[ci][i].ok ? ci : cheapest(i, -1)));
    const a0 = mainIdx >= 0 ? backbone(mainIdx) : null;
    if (a0 && !warm) { // on a re-check today's rule is only routed once, in full, at the end
      baseline = evaluate(a0); tried.add(a0.join(","));
      record(`Today's rule: ${shortName(mix.main.name)} wherever it may go, the cheapest legal type elsewhere`, baseline, 0);
    }
    if (warm) {
      const idx = new Map(cands.map((c, ci) => [c.key, ci]));
      const aw = prof.map((p, i) => { const ci = idx.get(warm[p.cust]); return ci !== undefined && est[ci][i].ok ? ci : cheapest(i, -1); });
      if (!tried.has(aw.join(","))) { tried.add(aw.join(",")); record("Plan of the previous legal check, on the streets that are still open", evaluate(aw, fast), 0); }
    } else {
      // starting plans: every vehicle type once as the backbone (wherever it may go, the cheapest legal type elsewhere),
      // then every delivery to its cheapest type by the estimate. A truck only pays with enough deliveries, which single
      // moves cannot build up, so the loop starts from the best of these.
      cands.forEach((c, ci) => {
        if ((fast && !FAST.backbones) || ci === mainIdx || c.early) return;
        const a = backbone(ci);
        if (a.filter((x) => x >= 0 && baseOf(x) === ci).length < 0.25 * prof.length || tried.has(a.join(","))) return;
        tried.add(a.join(","));
        record(`Start: ${shortName(c.v.name)} as the backbone wherever it may go`, evaluate(a), 0);
      });
      if (prem && twin.some((t) => t >= 0)) { // premium on: also the plan that serves nobody early, so early delivery must pay for itself
        const cheapestNormal = (i) => { let b = -1, bp = Infinity; for (let ci = 0; ci < nBase; ci++) { const e = est[ci][i]; if (e.ok && e.per < bp) { bp = e.per; b = ci; } } return b; };
        const an = prof.map((p, i) => cheapestNormal(i));
        if (!tried.has(an.join(","))) { tried.add(an.join(",")); record("Start: no early delivery, every delivery to its cheapest type", evaluate(an), 0); }
      }
      const a1 = prof.map((p, i) => cheapest(i, -1));
      if (!tried.has(a1.join(","))) {
        tried.add(a1.join(","));
        const changed = baseline ? a1.filter((x, i) => x !== baseline.assign[i]).length : a1.length;
        record("Start: every delivery to its cheapest type by the effort estimate", evaluate(a1), changed);
      }
    }
    let limit = fast ? prof.length : Math.max(1, Math.ceil(Q.opt_max_move_share * prof.length));
    let last = best, stopReason = fast ? `quick plan: ${FAST.rounds} learning step${FAST.rounds > 1 ? "s" : ""}` : `${Q.opt_iterations} learning rounds done`;
    const rounds = warm ? 0 : fast ? FAST.rounds : Math.round(Q.opt_iterations);
    let idle = 0;
    if (warm) stopReason = "re-check of the same day: the previous plan was kept and routed again";
    for (let r = 0; r < rounds; r++) {
      if (now() > Q.opt_time_budget_ms) { stopReason = `time budget of ${Q.opt_time_budget_ms} ms used up after ${history.length} rounds`; warnings.push("Route optimiser: " + stopReason + "; the best plan so far is used"); break; }
      learn(last);
      estimateAll();
      const pm = proposeMoves(best, observed(best), limit, tried);
      if (!pm.moves.length) { stopReason = "converged: no delivery is clearly cheaper on another vehicle type"; break; }
      if (pm.seen) { // the same plan was already tried: take smaller steps
        if (fast) { stopReason = "quick plan: the learning step proposed a plan already tried"; break; }
        if (limit === 1) { stopReason = "converged: every remaining move was tried and did not pay"; break; }
        limit = Math.max(1, Math.floor(limit / 2)); r--; continue;
      }
      tried.add(pm.key);
      const ev = evaluate(pm.next);
      const row = record(`Learned, then moved ${pm.moves.length} of ${pm.open} candidate deliveries`, ev, pm.moves.length);
      last = ev;
      if (row.best) idle = 0;
      else {
        limit = Math.max(1, Math.floor(limit / 2));
        if (++idle >= Q.opt_patience) { stopReason = `early stop: ${idle} rounds in a row without a better plan`; break; }
      }
    }

    // ---- final: the best learned plan and today's rule, both routed in full (merge and relocate tours); the better one wins
    const learned = best;
    let final = evaluate(learned.assign, true), fullBase = null;
    if (a0 && !(fast && FAST.skipFullBase)) {
      fullBase = a0.join(",") === learned.assign.join(",") ? final : evaluate(a0, true);
      if (better(fullBase, final)) final = fullBase;
    }
    history.push({ round: history.length, label: final === fullBase && a0.join(",") !== learned.assign.join(",") ? "Final: both routed in full; today's rule stayed cheaper, so it is used"
      : "Final: the best plan routed in full (tours merged and stops relocated)", per: final.per, cost: final.cost, pallets: final.pallets, unserved: final.unserved,
      tours: final.tours, km: final.km, moves: 0, mix: final.parts.map((p) => ({ name: p.c.v.name, n: p.list.length })), best: false, final: true });
    best = final;
    baseline = fullBase || baseline;

    // ---- result: merged fleet (same shape as the mixed-fleet planner)
    const chosen = best.parts;
    if (!chosen.length) return null; // no vehicle type can serve any delivery: the normal planner reports why
    const nodes = [], tours = [], shifts = [];
    for (const { c, fleet } of chosen) {
      const no = nodes.length, to = tours.length, so = shifts.length;
      fleet.nodes.forEach((n) => nodes.push(n));
      fleet.tours.forEach((t) => tours.push(Object.assign({}, t, { seq: t.seq.map((i) => i + no), shift: t.shift + so, hubNode: no, vehicle: c.v, road: c.road })));
      fleet.shifts.forEach((s) => shifts.push(Object.assign({}, s, { tours: s.tours.map((i) => i + to), vehicle: c.v })));
      for (const w of fleet.warnings) if (!warnings.includes(w)) warnings.push(w);
    }
    const totals = Object.assign({}, chosen[0].fleet.totals);
    for (const f of R.ADDITIVE) totals[f] = chosen.reduce((s, p) => s + p.fleet.totals[f], 0);
    const pal = totals.pallets || 1;
    totals.mean_lead_h = chosen.reduce((s, p) => s + p.fleet.totals.mean_lead_h * p.fleet.totals.pallets, 0) / pal;
    totals.last_delivery_h = Math.max(...chosen.map((p) => p.fleet.totals.last_delivery_h));
    totals.capacity_eup = chosen.reduce((s, p) => s + p.fleet.totals.capacity_eup * p.fleet.totals.pallets, 0) / pal;
    totals.co2_known = chosen.every((p) => p.fleet.totals.co2_known !== false);
    const byVehicle = chosen.map((p) => ({ vehicle: p.c.v, totals: p.fleet.totals }));
    const perPallet = (p) => (p.fleet.totals.pallets > 0 ? p.cost / p.fleet.totals.pallets : Infinity);
    const summary = {
      rows: chosen.map((p) => {
        const T = p.fleet.totals;
        return { name: p.c.v.name, stops: T.stops, pallets: T.pallets, tours: T.tours, vehicles: T.vehicles, capacity: T.capacity_eup,
          pallets_per_tour: T.tours ? T.pallets / T.tours : 0, stops_per_tour: T.tours ? T.stops / T.tours : 0, chf_per_pallet: perPallet(p), hgv: !!p.c.v.hgv };
      }),
      singles: [], usedSingle: chosen.length === 1 ? chosen[0].c.v.name : null, mixedPerPallet: best.per, narrowStops: narrow.size, bayExempt: bayExempt.size, streetRule: !!mix.streetRule && !!ref, optimiser: true,
    };

    // ---- report: one line per delivery, one per vehicle type, the learning curve
    const obs = observed(best);
    const perOf = new Map([...obs].map(([i, o]) => [i, o.chf / prof[i].eup]));
    const med = median([...perOf.values()]);
    const deliveries = prof.map((p, i) => {
      const ci = best.assign[i], c = ci >= 0 ? cands[ci] : null, o = obs.get(i), w = c ? c.legal.get(p.cust) : null;
      const options = cands.map((c2, k) => ({ name: c2.key, ok: est[k][i].ok, per: est[k][i].ok ? est[k][i].per : null, why: est[k][i].why || null }));
      const served = !!o && o.eup >= p.eup - 1e-6;
      const per = o ? perOf.get(i) : null;
      const okAlts = options.filter((x) => x.ok && (!c || x.name !== c.key)).sort((a, b) => a.per - b.per);
      let why;
      if (!c) why = "no vehicle type of the fleet can serve it";
      else if (!okAlts.length) why = `only ${shortName(c.v.name)} can serve it`;
      else {
        const e = est[ci][i];
        if (e.ok && e.per <= okAlts[0].per) why = `cheapest: ${shortName(c.key)} ${e.per.toFixed(1)} vs ${shortName(okAlts[0].name)} ${okAlts[0].per.toFixed(1)} CHF/pallet (estimate${prem ? ", net of the premium surcharge" : ""})`;
        else if (e.ok && okAlts[0].per >= e.per * (1 - Q.opt_switch_margin)) why = `about as cheap as ${shortName(okAlts[0].name)}: ${e.per.toFixed(1)} vs ${okAlts[0].per.toFixed(1)} CHF/pallet (estimate, within the switch margin)`;
        else why = `kept on ${shortName(c.key)}: the estimate now prefers ${shortName(okAlts[0].name)} (${okAlts[0].per.toFixed(1)} vs ${e.ok ? e.per.toFixed(1) : "–"} CHF/pallet), but the moves the loop tried did not lower the whole plan's cost`;
        if (p.slot >= c.cap * STEP * 0.5) why += `; big drop: ${p.slot.toFixed(1)} EUP floor space`;
      }
      return { cust: p.cust, name: p.s.name, cat: p.s.cat, eup: p.eup, pallets: p.pallets, rolls: p.rolls, slot: p.slot, kg: p.kg, unload: p.unload,
        premium: !!p.s.premium, early: !!(c && c.early), earlyServed: !!(o && o.early), premiumRev: o ? o.rev : 0,
        window: [p.s.ws, p.s.we], legal: w ? [w.ws, w.we] : null, vehicle: c ? c.v.name : null, served, arrive: o ? o.arr : null, depart: o ? o.depart : null,
        stopsInTour: o ? o.stopsInTour : null, trips: o ? o.trips : 0, per, min: o ? o.min : null, costly: per !== null && isFinite(med) && per > Q.opt_costly_factor * med,
        options, why, notFor: options.filter((x) => !x.ok).map((x) => `${shortName(x.name)}: ${x.why}`) };
    });
    const vehicles = cands.map((c, ci) => {
      const mine = deliveries.filter((d) => d.vehicle === c.v.name && d.early === !!c.early);
      // an early twin shares its base type's fleet: its row counts only its own deliveries
      const part = c.early ? null : chosen.find((p) => p.ci === ci);
      const T = part ? part.fleet.totals : null;
      if (c.early) {
        return { name: c.key, early: true, used: mine.length > 0, deliveries: mine.length, pallets: mine.reduce((s, d) => s + d.eup, 0), tours: null, shifts: null,
          stopsPerTour: null, avgDrop: mine.length ? mine.reduce((s, d) => s + d.eup, 0) / mine.length : 0, perPallet: null, learned: Object.assign({}, c.L), start: c.L0,
          capacity: c.cap * STEP, feasible: est[ci].filter((e) => e.ok).length, departFrom: c.depart0, rate: c.rateEst, kmRate: c.kmRate };
      }
      return { name: c.v.name, used: !!part, deliveries: mine.length, pallets: T ? T.pallets : 0, tours: T ? T.tours : 0, shifts: T ? T.vehicles : 0,
        stopsPerTour: T && T.tours ? T.stops / T.tours : 0, avgDrop: mine.length ? mine.reduce((s, d) => s + d.eup, 0) / mine.length : 0,
        perPallet: part ? perPallet(part) : null, learned: Object.assign({}, c.L), start: c.L0, capacity: c.cap * STEP, feasible: est[ci].filter((e) => e.ok).length,
        departFrom: c.depart0, rate: c.rate, kmRate: c.kmRate };
    });
    if (reg && reg.regulatory) {
      const un = deliveries.filter((d) => !d.vehicle);
      reg.regulatory.unassigned = (reg.regulatory.unassigned || []).concat(un.map((d) => {
        const s = stops[byCust.get(d.cust)];
        return { stop: s, cust: d.cust, name: d.name, status: window.CSTRegs.STATUS.INF, usable: false, vehicle: mix.main ? mix.main.name : "",
          reasons: d.notFor.map((x) => ({ status: window.CSTRegs.STATUS.INF, why: x, cite: null })) };
      }));
    }
    const report = {
      fast, learnedQuick: { per: learned.per, unserved: learned.unserved },
      params: Q, history, stopReason, deliveries, vehicles, median: med, routedGroups: routed,
      street: { on: !!mix.streetRule && !!ref, lightOnly: narrow.size, bay: bayExempt.size }, ms: Math.round(now()), warm: !!warm,
      assignment: Object.fromEntries(prof.map((p, i) => [p.cust, best.assign[i] >= 0 ? cands[best.assign[i]].key : null])),
      premium: prem ? { surcharge: prem.surcharge, start: prem.start, deadline: prem.deadline, customers: deliveries.filter((d) => d.premium).length,
        early: deliveries.filter((d) => d.earlyServed).length, eupEarly: best.premEup, revenue: best.rev, nightRate } : null,
      baseline: baseline ? { per: baseline.per, cost: baseline.cost, pallets: baseline.pallets, unserved: baseline.unserved, tours: baseline.tours, km: baseline.km } : null,
      best: { per: best.per, cost: best.cost, rev: best.rev, pallets: best.pallets, unserved: best.unserved, tours: best.tours, km: best.km },
    };
    return { fleet: { totals, tours, shifts, nodes, warnings, departEarliest: Math.min(...chosen.map((p) => p.fleet.departEarliest)), startH: chosen[0].fleet.startH },
      byVehicle, summary, warnings, report };
  }

  window.CSTOptimizer = { plan, params, carriers, DEFAULTS, STEP, FAST };
})();
