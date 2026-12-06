/* Morning simulation: where is every vehicle at a given minute?
 *
 * Input is the routed plan (js/routing/routing.js): one vehicle = one driver shift, a shift chains several tours.
 * For every tour the timeline is exactly the one the planner priced:
 *   load at the hub -> [drive leg, wait for the delivery window if early, unload] per stop -> drive back
 * Drive legs follow the real street geometry (js/routing/roadnet.js) when roads are on, a straight line otherwise.
 * Time along a leg is spread by the speed of each road piece, so a vehicle is slower in a side street than
 * on a main road. Nothing here changes a cost; it only replays the plan.
 */
(function () {
  "use strict";

  function pointAt(leg, u) {
    const f = leg.frac, p = leg.pts;
    if (u <= 0) return p[0];
    if (u >= 1) return p[p.length - 1];
    let lo = 0, hi = f.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (f[mid] <= u) lo = mid; else hi = mid; }
    const s = f[hi] - f[lo] || 1e-9, w = (u - f[lo]) / s;
    return [p[lo][0] + (p[hi][0] - p[lo][0]) * w, p[lo][1] + (p[hi][1] - p[lo][1]) * w];
  }

  function makeLeg(road, nodes, i, j, mat) {
    const a = nodes[i], b = nodes[j];
    if (road && a.pidx >= 0 && b.pidx >= 0) {
      const lp = window.CSTRoads.legPath(mat || road.mat, a.pidx, b.pidx);
      if (lp && lp.pts.length > 1) {
        const total = lp.sec[lp.sec.length - 1] || 1;
        return { pts: lp.pts, frac: lp.sec.map((s) => s / total), onRoad: true };
      }
    }
    return { pts: [[a.lat, a.lon], [b.lat, b.lon]], frac: [0, 1], onRoad: false };
  }

  /** Build the replayable timeline of the first fleet of a plan. */
  function build(plan) {
    if (!plan || !plan.ok) return null;
    const f = plan.fleets[0], nodes = f.nodes;
    const tours = f.tours.map((t, ti) => {
      const legs = [];
      // a mixed fleet keeps one node list: each tour knows its own hub node, street matrix and vehicle type
      const hubN = t.hubNode || 0, road = t.road || plan.road;
      for (let k = 0; k <= t.seq.length; k++) legs.push(makeLeg(road, nodes, k === 0 ? hubN : t.seq[k - 1], k === t.seq.length ? hubN : t.seq[k], t.legMats && t.legMats[k]));
      const stops = t.seq.map((n) => ({ name: nodes[n].name || "(no name)", cat: nodes[n].cat, eup: nodes[n].eup, node: n, we: nodes[n].we, ws: nodes[n].ws }));
      return {
        ti, shift: t.shift, vname: t.vehicle ? t.vehicle.name : null, color: nodes[t.seq[0]].we, window: nodes[t.seq[0]].we, legs, stops,
        t0: t.depart - t.loadMin, depart: t.depart, ret: t.ret, loadMin: t.loadMin,
        arr: t.arr, svc: t.svc, legMin: t.legMin, eup: stops.reduce((s, x) => s + x.eup, 0), km: t.km,
      };
    });
    const vehicles = f.shifts.map((sh, vi) => ({
      id: vi + 1,
      tours: tours.filter((t) => t.shift === vi).sort((a, b) => a.depart - b.depart),
    }));
    vehicles.forEach((v) => {
      v.eup = v.tours.reduce((s, t) => s + t.eup, 0); v.km = v.tours.reduce((s, t) => s + t.km, 0);
      v.vname = v.tours.length ? v.tours[0].vname : null;
    });
    const stopCount = tours.reduce((s, t) => s + t.stops.length, 0);
    return { plan, hub: plan.hub, tours, vehicles, stopCount, scaled: f.scaled, fleetCount: plan.fleetCount, nodes };
  }

  const STATUS = {
    waiting: "Not started",   // at the hub before its first tour
    loading: "Loading",
    driving: "Driving to stop",
    window: "Waiting for window",
    unloading: "Unloading",
    returning: "Back to hub",
    idle: "At hub between tours",
    done: "Finished",
  };

  /** State of one vehicle at clock minute t. */
  function vehicleState(sim, v, t) {
    const hub = sim.hub;
    const res = { id: v.id, status: "waiting", pos: hub, tour: null, stop: null, stopIdx: -1, onboard: 0, doneTours: 0, nTours: v.tours.length, eta: null, color: v.tours.length ? v.tours[0].color : 7 };
    if (!v.tours.length) { res.status = "done"; return res; }
    for (let q = 0; q < v.tours.length; q++) {
      const T = v.tours[q];
      res.color = T.color;
      if (t < T.t0) { res.status = q === 0 ? "waiting" : "idle"; res.tour = T; res.eta = T.t0; return res; }
      if (t < T.depart) {
        res.status = "loading"; res.tour = T; res.onboard = T.eup * (t - T.t0) / Math.max(1e-6, T.loadMin); res.eta = T.depart;
        return res;
      }
      if (t <= T.ret + 1e-9) {
        res.tour = T;
        let cursor = T.depart, left = T.eup;
        const m = T.stops.length;
        for (let k = 0; k < m; k++) {
          const driveEnd = cursor + T.legMin[k];
          res.stop = T.stops[k]; res.stopIdx = k; res.onboard = left;
          if (t < driveEnd) {
            res.status = "driving"; res.eta = T.arr[k];
            res.pos = pointAt(T.legs[k], (t - cursor) / Math.max(1e-6, T.legMin[k]));
            return res;
          }
          const here = T.legs[k].pts[T.legs[k].pts.length - 1];
          if (t < T.arr[k]) { res.status = "window"; res.pos = here; res.eta = T.arr[k]; return res; }
          if (t < T.arr[k] + T.svc[k]) { res.status = "unloading"; res.pos = here; res.eta = T.arr[k] + T.svc[k]; return res; }
          left -= T.stops[k].eup;
          cursor = T.arr[k] + T.svc[k];
        }
        res.stop = null; res.stopIdx = m; res.onboard = 0;
        res.status = "returning"; res.eta = T.ret;
        res.pos = pointAt(T.legs[m], (t - cursor) / Math.max(1e-6, T.legMin[m]));
        return res;
      }
      res.doneTours = q + 1;
    }
    res.status = "done"; res.tour = null; res.pos = hub; res.onboard = 0;
    return res;
  }

  function states(sim, t) { return sim.vehicles.map((v) => vehicleState(sim, v, t)); }

  window.CSTSim = { build, states, vehicleState, STATUS, pointAt };
})();
