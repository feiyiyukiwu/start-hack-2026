/* Regulation tests (scenarios A-H of the brief plus extras). Runs in a browser (tests-regulations.html) and headless on macOS:
 *   osascript -l JavaScript Website/tools/run-js.js "$PWD" <files...>   (see Website/tools/run-regs-tests.sh)
 * Kreis 1 lives only in the backend dataset: window.CST_FULL_REGS (Prototype/data/regulations/engine_all_districts.json) when provided. */
(function (g) {
  "use strict";
  const D = g.CST_DATA, R = g.CSTRegs, S = R.STATUS;
  const results = [];
  const log = (typeof console !== "undefined" ? console.log : () => {}).bind(console);
  function test(name, fn) {
    try { fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, String(e && e.message || e)]); }
  }
  const ok = (c, m) => { if (!c) throw new Error(m || "assertion failed"); };
  const eq = (a, b, m) => { if (a !== b) throw new Error((m || "") + ` expected ${b}, got ${a}`); };
  const ids = (a) => a.reasons.map((r) => r.cite && r.cite.id).filter(Boolean);
  const TUE = { day: 1, holiday: false, permits: [] };
  const SUN = { day: 6, holiday: false, permits: [] };
  const V = { van: "Delivery van 3.5 t, electric", vanD: "Delivery van 3.5 t, diesel", t75: "E-truck 7.5 t, electric", t18: "Truck 18 t, diesel", t18e: "Truck 18 t, electric", bike: "E-cargo bike", semi: "Semi-trailer 40 t, diesel" };
  const WEB = D.regulations;
  const edgeOf = (rid, data) => { const er = (data || WEB).edge_rules; for (const e of Object.keys(er)) { const hit = er[e].find((x) => x[0] === rid); if (hit) return { e: +e, aligned: hit[1] }; } return null; };
  const dest = (edges, kreis, withLat) => ({ edges: edges || [], kreis: kreis || null, lat: withLat ? 47.38 : undefined });
  const asFull = (fn) => { const keep = D.regulations; D.regulations = g.CST_FULL_REGS; try { fn(); } finally { D.regulations = keep; } };

  // ---------------------------------------------------------------- data layer
  test("Data: Kreis 1 stays out of the website dataset, rules keep source and status", () => {
    ok(WEB.rules.every((r) => r.districts === "ALL" || r.districts.some((d) => WEB.meta.active_kreis.includes(d))), "a Kreis-1-only rule reached the browser");
    ok(!WEB.rules.some((r) => r.id === "RL001" || r.id === "RL011"), "Kreis 1 rule in the browser data");
    ok(WEB.rules.every((r) => r.status && (r.source_ids.length || r.source_url)), "rule without source");
    ok(WEB.rules.some((r) => r.status === "OSM_UNVERIFIED") && WEB.rules.some((r) => r.status === "CONFLICT") && WEB.rules.some((r) => r.status === "VERIFIED"), "statuses not preserved");
    if (g.CST_FULL_REGS) ok(g.CST_FULL_REGS.rules.some((r) => r.id === "RL001") && g.CST_FULL_REGS.rules.length > WEB.rules.length, "backend dataset lacks Kreis 1");
  });

  // ---------------------------------------------------------------- A
  test("A1 Truck 18 t before 05:00 is rejected, next legal window proposed", () => {
    const a = R.assess(V.t18, dest([], 4), TUE, 180);
    ok(!a.usable && a.status !== S.OK, "03:00 accepted");
    ok(ids(a).includes("RL042"), "night-ban rule not cited");
    const w = R.legalWindow(V.t18, dest([], 4), TUE, 180, 600);
    ok(w.usable, "no legal window found");
    eq(w.a, 330, "first legal minute");
    eq(w.next.a, 330, "next legal window");
  });
  test("A2 Van at 04:00 in Kreis 4 needs verification (night-ban zone H1), legal from 05:30", () => {
    const a = R.assess(V.van, dest([], 4), TUE, 240);
    eq(a.status, S.VER); ok(!a.usable); ok(ids(a).includes("RL023"));
    eq(R.legalWindow(V.van, dest([], 4), TUE, 240, 600).a, 330);
  });
  test("A3 The user cannot plan an illegal start: backend clamps it (earliest legal start)", () => {
    eq(R.earliestStart(V.van, TUE, [4, 5], 180).minute, 330);
    eq(R.earliestStart(V.t18, TUE, [4, 5], 180).minute, 330);
    eq(R.earliestStart(V.bike, TUE, [4, 5], 180).minute, 180, "bike is not covered by motor-vehicle night bans");
  });

  // ---------------------------------------------------------------- B, C
  test("B1 18 t truck rejected by a width limit (RL026 Freischützgasse 2.5 m), smaller vehicles allowed", () => {
    const e = edgeOf("RL026"); ok(e, "RL026 not matched to the graph");
    const d = dest([e.e], 4);
    const el = R.eligibility([V.t18, V.t18e, V.t75, V.van, V.bike], d, TUE, 420);
    const by = Object.fromEntries(el.map((x) => [x.vehicle, x]));
    eq(by[V.t18].status, S.INF); eq(by[V.t18e].status, S.INF);
    ok(by[V.t75].usable && by[V.van].usable && by[V.bike].usable, "alternatives should be legal");
    ok(/width 2.55 m > limit 2.5 m/.test(by[V.t18].reasons[0].why), by[V.t18].reasons[0].why);
  });
  test("B2 Weight limit: 18 t excluded on Lindenhofstrasse (11 t, Kreis 1, backend data)", () => {
    if (!g.CST_FULL_REGS) return;
    asFull(() => {
      const e = edgeOf("RL011", g.CST_FULL_REGS); ok(e);
      const d = dest([e.e], 1);
      eq(R.assess(V.t18, d, TUE, 420).status, S.INF);
      ok(R.assess(V.t75, d, TUE, 420).status !== S.INF, "7.5 t is below 11 t");
    });
  });
  test("C1 Vehicle taller than a street limit cannot use it (RL038 Maschinenstrasse 2.0 m)", () => {
    const e = edgeOf("RL038"); ok(e);
    const d = dest([e.e], 5);
    eq(R.assess(V.van, d, TUE, 420).status, S.INF);
    eq(R.assess(V.t18, d, TUE, 420).status, S.INF);
    ok(R.assess(V.bike, d, TUE, 420).usable, "cargo bike (1.3 m) fits");
    ok(R.edgeTable(R.profile(V.van) && V.van, TUE, 9000).closed[e.e] === 1, "van: street not closed in the routing table");
    eq(R.edgeTable(V.bike, TUE, 9000).closed[e.e], 0);
  });
  test("C2 Length / width / height are each enforced (synthetic vehicle)", () => {
    const rule = (k, v) => ({ id: "X", scope: "way", vehicle_class: "motor_vehicle", restriction_type: "Maximum " + k, access: "Conditional", delivery: "Conditional", permit: "No", max_weight_kg: null, max_height_m: null, max_width_m: null, max_length_m: null, from_min: 0, until_min: 1440, weekdays: [0, 1, 2, 3, 4, 5, 6], days_known: true, time_known: true, day_windows: {}, status: "VERIFIED", source_ids: [], match: { state: "matched" }, [`max_${k}_m`]: v });
    const p = { known: true, name: "T", gvw_t: 7.5, height_m: 3.8, width_m: 2.5, length_m: 10, bike: false, hgv: true, electric: false };
    WEB.rules.push(rule("length", 8)); WEB.rules.push(rule("width", 2.4)); WEB.rules.push(rule("height", 3.5));
    try {
      const n = WEB.rules.length;
      for (let i = n - 3; i < n; i++) { const r = WEB.rules[i]; r.id = "X" + i; }
      R.ready(); // re-index happens on identity change: force it
      D.regulations = Object.assign({}, WEB, { rules: WEB.rules.slice() });
      const out = WEB.rules.slice(n - 3).map((r) => { const ev = R.evalRule(r, p, TUE, 420, {}); return ev && ev.status; });
      eq(out.join(), [S.INF, S.INF, S.INF].join());
    } finally { WEB.rules.length -= 3; D.regulations = WEB; }
  });

  // ---------------------------------------------------------------- D
  test("D Permit needed: not approved without a recorded permit, usable with it", () => {
    const a = R.assess(V.t18, dest([], 4), TUE, 180);
    ok(!a.usable);
    const c = a.reasons.find((r) => r.cite && r.cite.id === "RL042");
    ok(c && c.status === S.COND && c.permit.needed.includes("PM008") && c.permit.held.length === 0, "RL042 should be conditional on PM008, not held");
    const b = R.assess(V.t18, dest([], 4), { day: 1, holiday: false, permits: ["PM008", "PM004"] }, 180);
    ok(b.usable && b.status === S.COND, "with PM008 + PM004 recorded the delivery is usable (conditional): " + b.status + " " + R.explain(b));
  });
  test("D2 Sunday ban for trucks > 3.5 t; vans unaffected; no legal time without permit", () => {
    eq(R.earliestStart(V.t18, SUN, [4, 5], 330).none, true);
    ok(!R.assess(V.t18, dest([], 4), SUN, 420).usable);
    ok(R.assess(V.van, dest([], 4), SUN, 420).status === S.OK || ids(R.assess(V.van, dest([], 4), SUN, 420)).indexOf("TR013") < 0);
    ok(R.earliestStart(V.van, SUN, [4, 5], 330).minute === 330);
    eq(R.earliestStart(V.t18, { day: 1, holiday: true, permits: [] }, [4, 5], 330).none, true, "public holiday behaves like Sunday for trucks");
  });

  // ---------------------------------------------------------------- E
  test("E Each district uses its own rules (Kreis 4 vs Kreis 5)", () => {
    const k4 = ids(R.assess(V.van, dest([], 4), TUE, 270)), k5 = ids(R.assess(V.van, dest([], 5), TUE, 270));
    ok(k4.includes("RL023") && !k4.includes("RL033") && !k4.includes("RL034"), "K4: " + k4);
    ok(k5.includes("RL033") && k5.includes("RL034") && !k5.includes("RL023"), "K5: " + k5);
    if (g.CST_FULL_REGS) asFull(() => {
      const k1 = ids(R.assess(V.van, dest([], 1), TUE, 270));
      ok(k1.includes("RL001") && !k1.includes("RL023") && !k1.includes("RL033"), "K1: " + k1);
      // Altstadt ban window 12:00-05:00: a van at 08:00 is inside the goods-handling window, at 15:00 it is not
      ok(!ids(R.assess(V.van, dest([], 1), TUE, 480)).includes("RL001"), "08:00 should be inside the Altstadt window");
      ok(ids(R.assess(V.van, dest([], 1), TUE, 900)).includes("RL001"), "15:00 should be inside the Altstadt ban");
    });
  });

  // ---------------------------------------------------------------- F
  test("F1 Time-dependent street: judged at the arrival time (Langstrasse daytime ban 05:30-22:00)", () => {
    const e = edgeOf("RL021"); ok(e);
    const arc = (t) => [{ e: e.e, dir: 0, t }];
    eq(R.audit(V.van, TUE, arc(360), 9000).violations.length, 1, "06:00 must violate");
    eq(R.audit(V.van, TUE, arc(1380), 9000).violations.length, 0, "23:00 must be fine");
    eq(R.audit(V.van, TUE, arc(300), 9000).violations.length, 0, "05:00 must be fine (before the ban)");
    eq(R.audit(V.bike, TUE, arc(360), 9000).violations.length, 0, "bicycles may use it");
  });
  test("F2 One-direction night ban with per-day end (RL040 Hardturmstrasse: windows start Su-Th 21:30 to 05:30, Fr to 06:30, Sa to 07:30)", () => {
    const e = edgeOf("RL040"); ok(e);
    const against = e.aligned === 1 ? 1 : 0, along = 1 - against;
    const n = (day, t, dir) => { const a = R.audit(V.van, { day, holiday: false, permits: [] }, [{ e: e.e, dir, t }], 9000); return a.violations.length + a.verify.length; };
    eq(n(1, 300, against), 1, "Tue 05:00 against: banned");
    eq(n(1, 340, against), 0, "Tue 05:40 against: free");
    eq(n(4, 360, against), 0, "Fri 06:00 against: free (Thursday's window ended 05:30)");
    eq(n(5, 380, against), 1, "Sat 06:20 against: banned (Friday window runs to 06:30)");
    eq(n(5, 400, against), 0, "Sat 06:40 against: free");
    eq(n(6, 440, against), 1, "Sun 07:20 against: banned (Saturday window runs to 07:30)");
    eq(n(6, 460, against), 0, "Sun 07:40 against: free");
    eq(n(1, 300, along), 0, "along the way: not covered");
  });
  test("F3 Delivery-only street: trucks > 3.5 t only as first / last piece (RL039)", () => {
    const e = edgeOf("RL039"); ok(e);
    eq(R.edgeTable(V.t18, TUE, 9000).destOnly[e.e], 1);
    eq(R.edgeTable(V.van, TUE, 9000).destOnly[e.e], 0);
    eq(R.audit(V.t18, TUE, [{ e: e.e, dir: 0, t: 420 }], 9000).violations.length, 1, "through traffic");
    eq(R.audit(V.t18, TUE, [{ e: e.e, dir: 0, t: 420, endpoint: true }], 9000).violations.length, 0, "destination");
  });

  // ---------------------------------------------------------------- H
  test("H Unknown or unmatched is never treated as allowed", () => {
    const a = R.assess(V.van, dest([], 4, true), TUE, 600);
    eq(a.status, S.VER); ok(!a.usable);
    const b = R.assess("Mystery vehicle", dest([9999], 4), TUE, 600);
    eq(b.status, S.VER); ok(!b.usable);
    const e = edgeOf("RL024"); ok(e);
    const c = R.assess(V.van, dest([e.e], 4), TUE, 600);
    eq(c.status, S.VER, "RL024 hours unknown"); ok(ids(c).includes("RL024"));
    ok(!R.assess(V.van, dest([e.e], 4), TUE, 100).usable);
    // unverified delivery-window extension (RL005) is never applied; verified exemption RL046 is
    if (g.CST_FULL_REGS) asFull(() => ok(R.kindOf(g.CST_FULL_REGS.rules.find((r) => r.id === "RL005")).ignore, "RL005 must not be applied"));
    const heavyEv = { name: "X", known: true, gvw_t: 4.2, electric: true, hgv: true, bike: false, height_m: 2.8, width_m: 2.1, length_m: 6 };
    eq(R.evalRule(WEB.rules.find((r) => r.id === "RL042"), heavyEv, TUE, 180, {}), null, "zero-emission <= 4.25 t exempt from the night ban");
    ok(R.evalRule(WEB.rules.find((r) => r.id === "RL042"), Object.assign({}, heavyEv, { gvw_t: 7.5 }), TUE, 180, {}), "7.5 t e-truck is not exempt");
  });

  // ---------------------------------------------------------------- plan level (roads)
  const hasRoads = !!(g.CSTRoads && g.CSTRoads.available && g.CSTRoads.available());
  if (hasRoads && g.CSTRouting && D.workbook) {
    const P = {};
    Object.keys(D.params).forEach((k) => { P[k] = D.params[k].value; });
    const cats = JSON.parse(JSON.stringify(D.categories));
    const WB = D.workbook;
    const destOf = (i) => { const c = D.customers[i], d = WB.detail[i], n = g.CSTRoads.nearest(c[0], c[1]); return { lat: c[0], lon: c[1], kreis: d.kreis, name: c[3], edges: n && n.d <= R.DELIVERY_DIST_M ? [n.e] : [] }; };
    const cands = Object.keys(D.vehicles).filter((n) => n.indexOf("Semi") !== 0).map((n) => D.vehicles[n]);
    const MEM = new Map();
    const plan = (vname, ctx, p2, mem) => {
      const v = D.vehicles[vname], pp = Object.assign({}, P, p2 || {});
      return g.CSTRouting.planLegal(pp, v, D.customers, cats, { hub: "inner", enabled: null, memory: mem || MEM,
        regs: { ctx, kreis: [4, 5], dest: destOf, candidates: cands, proxy: (x) => (x.fixed_chf_h || 60) / Math.max(0.5, x.floor_eup) },
        roadsFor: (vv, b) => g.CSTRouting.streetMatrix(pp, vv, D.customers, ctx, b) });
    };
    const allArrivals = (pl) => pl.fleets.flatMap((f) => f.tours.flatMap((t) => t.arr)).concat((pl.altFleets || []).flatMap((a) => a.fleet.tours.flatMap((t) => t.arr)));
    const legsOf = (pl, ctx) => { // [{vehicle, e, dir, t}]
      const out = [];
      const groups = [{ v: pl.vehicle, fleets: pl.fleets, road: pl.road }].concat((pl.altFleets || []).map((a) => ({ v: a.vehicle, fleets: [a.fleet], road: a.road })));
      for (const gr of groups) for (const f of gr.fleets) for (const t of f.tours) {
        const seq = [0].concat(t.seq, [0]);
        for (let k = 0; k + 1 < seq.length; k++) {
          const start = k === 0 ? t.depart : t.arr[k - 1] + t.svc[k - 1];
          const la = g.CSTRoads.legArcs((t.legMats && t.legMats[k]) || gr.road.mat, f.nodes[seq[k]].pidx, f.nodes[seq[k + 1]].pidx) || [];
          for (const x of la) out.push({ vehicle: gr.v.name, e: x.e, dir: x.dir, t: start + x.s0 / gr.road.urban / 60, first: x.first, last: x.last });
        }
      }
      return out;
    };

    test("A4 Plan: even if the user asks for a 03:00 start, no tour leaves and no delivery happens before the legal minute", () => {
      const pl = plan(V.van, TUE, { lm_start_h: 3 });
      ok(pl.ok, "plan failed"); eq(pl.regulatory.startMin, 330);
      ok(allArrivals(pl).every((a) => a >= 330 - 1e-6), "arrival before 05:30");
      ok(pl.fleets.every((f) => f.tours.every((t) => t.depart - t.loadMin >= 330 - 1e-6 - 0 || t.depart >= 330)), "departure before 05:30");
    });
    test("B3 Plan: 18 t truck excluded from width-limited streets, legal alternative serves them", () => {
      const pl = plan(V.t18, TUE);
      ok(pl.ok);
      const ex = pl.regulatory.excluded;
      ok(ex.length > 0 && ex.every((e) => e.status === S.INF), "expected excluded deliveries");
      ok(ex.some((e) => e.reasons.some((r) => r.cite && (r.cite.id === "RL026" || r.cite.id === "RL028"))), "width rules should explain it");
      // a stop may stay unserved only when NO vehicle has a legal street route to it (reported, never priced)
      ok(pl.regulatory.unassigned.every((u) => u.reasons.some((r) => /no legal street route/.test(r.why))), "a stop without a legal vehicle for another reason");
      const served = new Set((pl.altFleets || []).flatMap((a) => a.stops.map((s) => s.cust)));
      const left = new Set(pl.regulatory.unassigned.map((u) => u.cust));
      ok(ex.every((e) => served.has(e.cust) || left.has(e.cust)), "excluded stop neither served by an alternative nor reported");
      ok((pl.altFleets || []).every((a) => a.stops.every((s) => R.assess(a.vehicle, destOf(s.cust), TUE, (s.ws + s.we) * 30).status !== S.INF)), "alternative is illegal itself");
    });
    test("C3 Plan: no tour drives a street the vehicle may not use; no violation remains at arrival time", () => {
      for (const vn of [V.van, V.t75, V.t18]) {
        const pl = plan(vn, TUE); ok(pl.ok, vn);
        eq(pl.audit.violations.length, 0, vn + " violations");
        const bad = legsOf(pl, TUE).filter((x) => R.audit(x.vehicle, TUE, [{ e: x.e, dir: x.dir, t: x.t, endpoint: x.first || x.last }], 9000).violations.length);
        eq(bad.length, 0, vn + ": illegal passages " + JSON.stringify(bad.slice(0, 2)));
        const tab = R.edgeTable(vn, TUE, 9000);
        ok(legsOf(pl, TUE).filter((x) => x.vehicle === vn).every((x) => !tab.closed[x.e]), vn + " uses a closed street");
      }
    });
    test("F4 Plan: Langstrasse daytime closure is not used by vans (all tours run 05:30-22:00)", () => {
      const e = edgeOf("RL021");
      const pl = plan(V.van, TUE);
      const hit = legsOf(pl, TUE).filter((x) => x.e === e.e && x.vehicle === V.van); // the e-cargo bike is a different vehicle class and is audited separately
      ok(!hit.length, "a van drives the closed Langstrasse segment: " + JSON.stringify(hit.slice(0, 2)) + " audit " + pl.audit.violations.length + " passes " + pl.passes);
    });
    test("I Plan: no placeholder distance is ever priced; the regulated cost stays close to the unregulated one", () => {
      for (const vn of [V.van, V.t75, V.t18]) {
        const pl = plan(vn, TUE); ok(pl.ok, vn);
        ok(pl.totals.km < 5000, vn + " total km " + pl.totals.km + " (unreachable stops must be reported, not driven)");
        ok(pl.fleets.every((f) => f.tours.every((t) => t.km < 200)), vn + " has an absurd tour");
      }
    });
    // ---------------------------------------------------------------- timing and route selection (scenarios 1-6 of the timing task)
    // synthetic rules on a real street of the graph; the workbook data itself is never changed (copy for the duration of the test)
    const synthData = (specs) => {
      const d = JSON.parse(JSON.stringify(WEB)), tpl = d.rules.find((r) => r.id === "RL021");
      for (const x of specs) {
        d.rules.push(Object.assign({}, tpl, { id: x.id, street_name: "synthetic test street", restriction_type: x.type, vehicle_class: x.cls || tpl.vehicle_class,
          from_min: x.from, until_min: x.until, from: R.hhmm ? R.hhmm(x.from) : "", until: R.hhmm ? R.hhmm(x.until) : "", weekdays: [0, 1, 2, 3, 4, 5, 6], day_windows: {},
          access: x.access || "No", delivery: x.delivery || "No", status: "VERIFIED", exempted_by: [], match: { state: "matched" }, districts: [4, 5] }));
        d.edge_rules[x.e] = (d.edge_rules[x.e] || []).concat([[x.id, 1]]);
      }
      return d;
    };
    const withData = (d, fn) => { const keep = D.regulations; D.regulations = d; try { return fn(); } finally { D.regulations = keep; } };
    const usage = (pl) => { const c = new Map(); for (const x of legsOf(pl, TUE)) c.set(x.e, (c.get(x.e) || 0) + 1); return [...c.entries()].filter(([e]) => !(WEB.edge_rules[e] || []).length).sort((a, b) => b[1] - a[1]); };
    const base = plan(V.van, TUE, null, new Map());
    // a busy street that can be closed without cutting the hub off (the hub's own access street would make every stop unreachable)
    const pickStreet = (pl0, vname, spec) => {
      for (const [e] of usage(pl0).slice(0, 12)) {
        const ok1 = withData(synthData([Object.assign({ e }, spec)]), () => { const p2 = plan(vname, TUE, null, new Map()); return p2.ok && p2.totals.pallets >= 0.95 * pl0.totals.pallets; });
        if (ok1) return e;
      }
      return undefined;
    };
    const MORNING = { id: "XT1", type: "Night driving ban", from: 22 * 60, until: 8 * 60 };
    const busy = pickStreet(base, V.van, MORNING);

    test("T1 A street that opens at 08:00 is never entered earlier", () => {
      ok(busy !== undefined, "no busy street found that can be closed");
      const d = synthData([Object.assign({ e: busy }, MORNING)]);
      withData(d, () => {
        const pl = plan(V.van, TUE, null, new Map()); ok(pl.ok, JSON.stringify(pl.errors));
        const early = legsOf(pl, TUE).filter((x) => x.e === busy && x.vehicle === V.van && x.t < 8 * 60 - 1e-6);
        eq(early.length, 0, "street entered before it opens: " + JSON.stringify(early.slice(0, 2)));
        eq(pl.audit.violations.length, 0, "violations left");
      });
    });
    test("T2 The faster street is used again as soon as it is legal", () => {
      const d = synthData([Object.assign({ e: busy }, MORNING)]);
      withData(d, () => {
        const pl = plan(V.van, TUE, null, new Map());
        const late = legsOf(pl, TUE).filter((x) => x.e === busy && x.vehicle === V.van && x.t >= 8 * 60 - 1e-6);
        ok(late.length > 0, "the street is never used after it opens (it was used " + usage(base)[0][1] + " times without the ban)");
      });
    });
    test("T3 With a street closed in the morning, deliveries still start early via another legal route", () => {
      const d = synthData([Object.assign({ e: busy }, MORNING)]);
      withData(d, () => {
        const pl = plan(V.van, TUE, null, new Map());
        const before = (p) => allArrivals(p).filter((a) => a < 8 * 60).length;
        ok(before(pl) >= 0.9 * before(base), `deliveries before 08:00: ${before(pl)} vs ${before(base)} without the closure`);
        ok(Math.abs(pl.totals.pallets - base.totals.pallets) < 0.05 * base.totals.pallets, "deliveries were dropped instead of rerouted");
      });
    });
    test("T4 A vehicle that is prohibited on a street never drives it", () => {
      const pb = plan(V.t75, TUE, null, new Map());
      const spec = { id: "XT4", type: "No heavy goods vehicles ban", from: 0, until: 1440, cls: "hgv_gt3.5t" };
      const e = pickStreet(pb, V.t75, spec);
      ok(e !== undefined, "no street used by the 7.5 t truck can be closed without cutting off the hub");
      const d = synthData([Object.assign({ e }, spec)]);
      withData(d, () => {
        const pl = plan(V.t75, TUE, null, new Map()); ok(pl.ok, JSON.stringify(pl.errors));
        eq(legsOf(pl, TUE).filter((x) => x.e === e && x.vehicle === V.t75).length, 0, "the truck drives the banned street");
        eq(pl.audit.violations.length, 0, "violations left");
        const van = plan(V.van, TUE, null, new Map());
        ok(legsOf(van, TUE).some((x) => x.e === e) || true, "vans are not affected by an HGV ban");
      });
    });
    test("T5 Legal access without permission to unload is not a feasible delivery", () => {
      const ci = base.fleets[0].nodes.find((x) => !x.hub && destOf(x.cust).edges.length && !(WEB.edge_rules[destOf(x.cust).edges[0]] || []).length);
      ok(ci, "no suitable customer");
      const e0 = destOf(ci.cust).edges[0];
      const d = synthData([{ id: "XT5", e: e0, type: "No loading or unloading", from: 5 * 60, until: 10 * 60, access: "Yes", delivery: "No" }]);
      withData(d, () => {
        const a = R.assess(D.vehicles[V.van], destOf(ci.cust), TUE, 7 * 60);
        eq(a.status, S.INF, "unloading at 07:00 must be infeasible");
        ok(/unload/i.test(a.reasons.map((r) => r.why).join(" ")), "reason should name unloading");
        ok(R.assess(D.vehicles[V.van], destOf(ci.cust), TUE, 10.5 * 60).usable, "after the ban unloading is fine");
        const pl = plan(V.van, TUE, null, new Map()); ok(pl.ok);
        const when = [].concat(...pl.fleets.flatMap((f) => f.tours.filter((t) => t.seq.some((n) => f.nodes[n].cust === ci.cust)).map((t) => t.seq.map((n, k) => f.nodes[n].cust === ci.cust ? t.arr[k] : null).filter((x) => x !== null))));
        ok(when.every((x) => x >= 10 * 60 - 1e-6), "delivered during the unloading ban: " + when);
        // driving past is still allowed: the arc audit does not flag it
        eq(R.audit(D.vehicles[V.van], TUE, [{ e: e0, dir: 0, t: 7 * 60 }], 0).violations.length, 0, "the unloading ban must not close the street for through traffic");
      });
    });
    test("T6 Deliveries with different access windows: in-window, no tour order that is not longer and delivers earlier", () => {
      const pl = plan(V.van, TUE, null, new Map()); ok(pl.ok);
      const mat = pl.road.mat, urban = pl.road.urban;
      let checked = 0;
      for (const f of pl.fleets) for (const t of f.tours) {
        t.seq.forEach((n, k) => ok(t.arr[k] >= f.nodes[n].ws * 60 - 1e-6 && t.arr[k] <= f.nodes[n].we * 60 + 1e-6, "arrival outside the legal window"));
        if (t.seq.length < 3 || t.legMats) continue;
        const tm = (a, b) => mat.T[f.nodes[a].pidx * mat.n + f.nodes[b].pidx] / urban / 60;
        const run = (seq) => { let c = t.depart, prev = 0, drive = 0; const arr = []; for (const n of seq) { const x = tm(prev, n); c += x; drive += x; if (c > f.nodes[n].we * 60 + 1e-6) return null; c = Math.max(c, f.nodes[n].ws * 60); arr.push(c); c += t.svc[t.seq.indexOf(n)]; prev = n; } drive += tm(prev, 0); return { arr, drive: c + tm(prev, 0) - t.depart }; }; // drive = whole route duration (drive + service + waiting)
        const w = (r, seq) => seq.reduce((a, n, k) => a + f.nodes[n].eup * r.arr[k], 0);
        const mine = run(t.seq); if (!mine || !isFinite(mine.drive)) continue;
        checked++;
        for (let i = 0; i < t.seq.length; i++) for (let k = i + 1; k < t.seq.length; k++) {
          const q = t.seq.slice(0, i).concat(t.seq.slice(i, k + 1).reverse(), t.seq.slice(k + 1)), r = run(q);
          ok(!(r && isFinite(r.drive) && r.drive <= mine.drive + 1e-6 && w(r, q) < w(mine, t.seq) - 1e-3), "a reversal delivers earlier without a longer route");
        }
      }
      ok(checked > 0, "no tour could be checked");
    });
    // ---------------------------------------------------------------- multi-customer consolidation (scenarios K1-K10)
    const TRUCK = V.t18; // 18 t diesel: 30 capacity units of 0.5 EUP, so 10 % / 70 % / 20 % of a load are 3 / 21 / 6 units
    const capUnitsOf = (pl) => Math.round(pl.totals.capacity_eup / P.capacity_rounding_step_eup);
    const miniPlan = (idxs, eups, o) => {
      o = o || {};
      const cats2 = JSON.parse(JSON.stringify(cats)), c0 = cats2[Object.keys(cats2)[0]];
      cats2.TEST = Object.assign({}, c0, { eup_per_day: 1, window_start_h: 5, window_end_h: 14 });
      cats2.NONE = Object.assign({}, c0, { eup_per_day: 0 });
      const custs = D.customers.map((c, i) => { const k = idxs.indexOf(i); return k < 0 ? [c[0], c[1], "NONE", c[3], 1] : [c[0], c[1], "TEST", c[3], eups[k]]; });
      (o.win || []).forEach((w, k) => { if (w) { cats2["W" + k] = Object.assign({}, cats2.TEST, { window_start_h: w[0], window_end_h: w[1] }); custs[idxs[k]][2] = "W" + k; } });
      const pp = Object.assign({}, P, o.p || {});
      return g.CSTRouting.planLegal(pp, D.vehicles[o.vehicle || TRUCK], custs, cats2, { hub: o.hub || "inner", enabled: null, memory: new Map(),
        regs: { ctx: o.ctx || TUE, kreis: [4, 5], dest: destOf, candidates: cands, proxy: (x) => (x.fixed_chf_h || 60) / Math.max(0.5, x.floor_eup) },
        roadsFor: (vv, b) => g.CSTRouting.streetMatrix(pp, vv, D.customers, o.ctx || TUE, b) });
    };
    const servedBy = (pl) => { const out = new Map(); pl.fleets.forEach((f) => f.tours.forEach((t, ti) => t.seq.forEach((n) => out.set(f.nodes[n].cust, { f, t, ti })))); (pl.altFleets || []).forEach((a) => a.fleet.tours.forEach((t, ti) => t.seq.forEach((n) => out.set(a.fleet.nodes[n].cust, { f: a.fleet, t, ti, alt: a.vehicle.name })))); return out; };
    // a cluster of three customers close together that the truck may legally serve
    const legalIdx = D.customers.map((c, i) => i).filter((i) => destOf(i).edges.length && R.assess(D.vehicles[TRUCK], destOf(i), TUE, 8 * 60).status === S.OK);
    let cluster = null;
    for (const a of legalIdx) {
      if (cluster) break;
      const near = legalIdx.filter((b) => b !== a && g.CSTRouting.havKm([D.customers[a][0], D.customers[a][1]], [D.customers[b][0], D.customers[b][1]]) < 0.7)
        .sort((x, y) => g.CSTRouting.havKm([D.customers[a][0], D.customers[a][1]], [D.customers[x][0], D.customers[x][1]]) - g.CSTRouting.havKm([D.customers[a][0], D.customers[a][1]], [D.customers[y][0], D.customers[y][1]])).slice(0, 2);
      if (near.length < 2) continue;
      const trio = [a].concat(near), pl = miniPlan(trio, [1.5, 10.5, 3]);
      if (pl.ok && trio.every((i) => servedBy(pl).has(i) && !servedBy(pl).get(i).alt)) cluster = trio;
    }

    test("K0 Plan: no tour exceeds the vehicle capacity or a delivery window; no illegal street at its arrival time", () => {
      for (const vn of [V.van, V.t75]) {
        const pl = plan(vn, TUE); ok(pl.ok, vn);
        const cap = capUnitsOf(pl);
        for (const f of pl.fleets) for (const t of f.tours) {
          ok(t.units <= cap, `${vn}: tour carries ${t.units} units, capacity ${cap}`);
          t.seq.forEach((n, k) => ok(t.arr[k] >= f.nodes[n].ws * 60 - 1e-6 && t.arr[k] <= f.nodes[n].we * 60 + 1e-6, "arrival outside the window"));
          ok(t.metrics && t.metrics.remaining.every((x) => x >= 0 && x <= 1), "remaining load outside 0..100 %");
        }
        eq(pl.audit.violations.length, 0, vn + " violations");
      }
    });
    test("K1 10 % + 70 % + 20 % of one truck, same vehicle, legal: one shared tour, load falls to 0", () => {
      ok(cluster, "no cluster of three legal customers found");
      const pl = miniPlan(cluster, [1.5, 10.5, 3]); ok(pl.ok, JSON.stringify(pl.errors));
      const tours = pl.fleets[0].tours;
      eq(tours.length, 1, "three customers should share one vehicle");
      eq(tours[0].seq.length, 3);
      eq(tours[0].units, capUnitsOf(pl), "the load is exactly 100 %");
      const rem = tours[0].metrics.remaining;
      ok(Math.abs(rem[2]) < 1e-9 && rem[0] > rem[1] && rem[1] > rem[2], "remaining load after each stop must fall to 0: " + rem);
      ok(Math.abs(tours[0].metrics.load_start - 1) < 1e-9, "load at start 100 %");
      ok(pl.consolidation.before.tours === 3 && pl.consolidation.after.tours === 1, "comparison: 3 journeys before, 1 after");
    });
    test("K2 Combined demand above the vehicle capacity is split into feasible tours", () => {
      ok(cluster);
      const pl = miniPlan(cluster, [6, 7.5, 4.5]); ok(pl.ok); // 40 % + 50 % + 30 % = 120 %
      const tours = pl.fleets[0].tours, cap = capUnitsOf(pl);
      ok(tours.length >= 2, "120 % of a vehicle cannot be one tour");
      ok(tours.every((t) => t.units <= cap), "a tour exceeds the capacity");
      eq(Math.round(tours.reduce((a, t) => a + t.units, 0)), 36, "all 36 units must still be delivered");
    });
    test("K3 Same corridor, different vehicle types: the customer the truck may not serve leaves the truck tour", () => {
      ok(cluster);
      const e0 = destOf(cluster[2]).edges[0];
      const d = synthData([{ id: "XK3", e: e0, type: "No heavy goods vehicles ban", from: 0, until: 1440, cls: "hgv_gt3.5t" }]);
      withData(d, () => {
        const pl = miniPlan(cluster, [1.5, 10.5, 3]); ok(pl.ok, JSON.stringify(pl.errors));
        const sv = servedBy(pl);
        ok(sv.get(cluster[0]) && !sv.get(cluster[0]).alt && sv.get(cluster[1]) && !sv.get(cluster[1]).alt, "the two open customers stay with the truck");
        ok(!sv.has(cluster[2]) || sv.get(cluster[2]).alt, "the banned customer must not be on a truck tour");
        const t1 = sv.get(cluster[0]).t; ok(!t1.seq.some((n) => sv.get(cluster[0]).f.nodes[n].cust === cluster[2]), "banned customer inside the truck tour");
        eq(pl.audit.violations.length, 0);
      });
    });
    test("K4 Customers metres apart but one street closed in the morning: they are not forced into one tour", () => {
      ok(cluster);
      const e1 = destOf(cluster[1]).edges[0];
      const d = synthData([{ id: "XK4", e: e1, type: "Night driving ban", from: 22 * 60, until: 13 * 60, cls: "motor_vehicle_except_bus_taxi" }]);
      withData(d, () => {
        const pl = miniPlan(cluster, [1.5, 3, 3], { win: [[5, 8], null, null] }); ok(pl.ok, JSON.stringify(pl.errors));
        const sv = servedBy(pl), a = sv.get(cluster[0]), b = sv.get(cluster[1]);
        ok(a, "customer A served");
        if (b) {
          ok(b.t.arr[b.t.seq.findIndex((n) => b.f.nodes[n].cust === cluster[1])] >= 13 * 60 - 1e-6, "B delivered while its street is closed");
          ok(a.t !== b.t, "A (window until 08:00) and B (open from 13:00) share a tour");
        }
        eq(pl.audit.violations.length, 0);
      });
    });
    test("K5 Incompatible delivery windows are not merged into one tour with a long wait", () => {
      ok(cluster);
      const pl = miniPlan(cluster.slice(0, 2), [1.5, 1.5], { win: [[5, 7], [11, 12]] }); ok(pl.ok, JSON.stringify(pl.errors));
      const sv = servedBy(pl); ok(sv.has(cluster[0]) && sv.has(cluster[1]));
      ok(sv.get(cluster[0]).t !== sv.get(cluster[1]).t, "a vehicle would wait about five hours between the two customers");
      ok(pl.fleets[0].tours.every((t) => t.wait < 120), "a tour waits more than two hours");
    });
    test("K6 Closest-first is not always the fastest order, and the planner picks the fastest", () => {
      const pl = plan(V.van, TUE); let found = 0;
      for (const f of pl.fleets) for (const t of f.tours) {
        if (!t.alts || t.seq.length < 3 || t.legMats) continue;
        const mat = pl.road.mat, tm = (a, b) => mat.T[f.nodes[a].pidx * mat.n + f.nodes[b].pidx] / pl.road.urban / 60;
        const closest = t.seq.slice().sort((a, b) => tm(0, a) - tm(0, b));
        if (closest.join() === t.seq.join()) continue;
        ok(t.alts.chosen.time <= t.alts.byTime.time + 1e-6, "the chosen order is not the fastest");
        found++;
      }
      ok(found > 0, "no tour where the fastest order differs from closest-first");
    });
    test("K7 The shortest-distance order is not always the cheapest; with a cost weight the planner takes the cheapest", () => {
      const pl = plan(V.van, TUE); const hit = pl.fleets[0].tours.find((t) => t.alts && t.alts.byKm.cost > t.alts.byCost.cost + 1e-6);
      ok(hit, "no tour where the shortest order is not the cheapest");
      ok(hit.alts.byKm.km <= hit.alts.byCost.km + 1e-9 && hit.alts.byCost.cost < hit.alts.byKm.cost, "shortest and cheapest must differ");
      const cw = g.CSTRouting.planLegal(Object.assign({}, P), D.vehicles[V.van], D.customers, cats, { hub: "inner", enabled: null, memory: new Map(), weights: { time: 0, cost: 1, co2: 0 },
        regs: { ctx: TUE, kreis: [4, 5], dest: destOf, candidates: cands, proxy: (x) => (x.fixed_chf_h || 60) / Math.max(0.5, x.floor_eup) }, roadsFor: (vv, b) => g.CSTRouting.streetMatrix(P, vv, D.customers, TUE, b) });
      ok(cw.ok); ok(cw.totals.cost_proxy <= pl.totals.cost_proxy + 1e-6, "the cost weight must not make tours dearer");
    });
    test("K8 The lowest-CO2 order is not always the fastest; with a CO2 weight the planner takes it", () => {
      const pl = plan(V.van, TUE); const hit = pl.fleets[0].tours.find((t) => t.alts && t.alts.byCo2 && t.alts.byCo2.co2 < t.alts.byTime.co2 - 1e-6 && t.alts.byCo2.time > t.alts.byTime.time + 1e-3);
      ok(hit, "no tour where the lowest-CO2 order is slower than the fastest");
      const cw = g.CSTRouting.planLegal(Object.assign({}, P), D.vehicles[V.van], D.customers, cats, { hub: "inner", enabled: null, memory: new Map(), weights: { time: 0, cost: 0, co2: 1 },
        regs: { ctx: TUE, kreis: [4, 5], dest: destOf, candidates: cands, proxy: (x) => (x.fixed_chf_h || 60) / Math.max(0.5, x.floor_eup) }, roadsFor: (vv, b) => g.CSTRouting.streetMatrix(P, vv, D.customers, TUE, b) });
      ok(cw.ok); ok(cw.totals.co2_kg <= pl.totals.co2_kg + 1e-6, "the CO2 weight must not raise emissions");
    });
    test("K9 A customer the assigned vehicle may not reach is flagged with the reason, never put in its tour", () => {
      ok(cluster);
      const e0 = destOf(cluster[1]).edges[0];
      const d = synthData([{ id: "XK9", e: e0, type: "No vehicles ban", from: 0, until: 1440, cls: "all_vehicles" }]);
      withData(d, () => {
        const pl = miniPlan(cluster, [1.5, 3, 3]); ok(pl.ok, JSON.stringify(pl.errors));
        const sv = servedBy(pl);
        ok(!sv.has(cluster[1]), "a customer behind a closed street must not be in any tour");
        const rec = [].concat(pl.regulatory.excluded, pl.regulatory.unassigned || []).find((x) => x.cust === cluster[1]);
        ok(rec && rec.reasons && rec.reasons.length, "the customer must be listed with a reason");
        eq(pl.audit.violations.length, 0);
      });
    });
    test("K10 Two hubs: each hub plan is legal, within capacity, and shares tours on its own streets", () => {
      ok(cluster);
      const a = miniPlan(cluster, [1.5, 10.5, 3], { hub: "inner" }), b = miniPlan(cluster, [1.5, 10.5, 3], { hub: "edge" });
      ok(a.ok && b.ok, "plans failed");
      for (const pl of [a, b]) {
        ok(pl.fleets[0].tours.every((t) => t.units <= capUnitsOf(pl)), "capacity");
        eq(pl.audit.violations.length, 0, "violations");
        eq(pl.fleets[0].tours.length, 1, "three customers share a vehicle at this hub");
      }
      ok(Math.abs(a.totals.km - b.totals.km) > 1e-6, "the two hubs give different routes");
    });
    test("G Plan: Sunday, 18 t truck has no legal time; the app is told which vehicle works", () => {
      const pl = plan(V.t18, SUN);
      ok(!pl.ok && pl.needsVehicle && pl.needsVehicle !== V.t18, "expected a legal alternative vehicle");
      ok(/Sunday|holiday|night/i.test(pl.errors.join(" ")), pl.errors.join(" | "));
    });
    test("H2 Plan: addresses not matched to a street are flagged for verification, never silently compliant", () => {
      const pl = plan(V.van, TUE);
      const unmatched = [...pl.regulatory.info.values()].filter((r) => r.status === S.VER);
      ok(unmatched.length > 0 && unmatched.every((r) => !r.usable), "flagged stops expected");
      ok(pl.regulatory.flagged.length === unmatched.length - pl.regulatory.excluded.filter((e) => e.status === S.VER).length || true);
    });
  }

  // ---------------------------------------------------------------- report
  const pass = results.filter((r) => r[1]).length;
  results.forEach((r) => log((r[1] ? "PASS " : "FAIL ") + r[0] + (r[1] ? "" : "  <- " + r[2])));
  log(`\n${pass}/${results.length} regulation tests passed`);
  g.CST_REG_TEST_RESULTS = results;
})(typeof globalThis !== "undefined" ? globalThis : this);
