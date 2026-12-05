/* Regulation engine: Zurich traffic and delivery rules as HARD constraints (no DOM, no UI).
 *
 * Source of truth: window.CST_DATA.regulations, generated from the regulation workbook by
 * Prototype/tools/import_regulations.py (rules keep their workbook ID, source URL, legal reference and verification status).
 * This file only evaluates those records; it adds no regulation of its own. The few interpretation choices it makes are
 * listed in Website/REGULATIONS.md and are conservative: a restriction is applied, an exemption only when the workbook
 * records it as an exemption, and anything unknown is NEEDS_VERIFICATION, never "allowed".
 *
 * Status of a delivery, a route or an interval (worst wins):
 *   INFEASIBLE          a recorded rule forbids it (and no recorded permit covers it)
 *   NEEDS_VERIFICATION  a rule may apply but the data cannot settle it (unknown time, unmatched zone, unknown vehicle size, ...)
 *   CONDITIONAL         allowed only with a permit (usable only when that permit is recorded as held)
 *   COMPLIANT           every relevant recorded rule is satisfied
 * `usable` is true only for COMPLIANT and for CONDITIONAL with the permit recorded as held.
 */
(function (root) {
  "use strict";

  const INF = "INFEASIBLE", VER = "NEEDS_VERIFICATION", COND = "CONDITIONAL", OK = "COMPLIANT";
  const RANK = { [OK]: 0, [COND]: 1, [VER]: 2, [INF]: 3 };
  const LABEL = { [OK]: "Compliant", [COND]: "Conditional / permit required", [VER]: "Needs verification", [INF]: "Infeasible" };
  const DAYNAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const DELIVERY_DIST_M = 60; // a customer is attached to the nearest graph edge within this distance

  let IDX = null, IDX_SRC = null;

  const data = () => (root.CST_DATA && root.CST_DATA.regulations) || null;
  const hhmm = (m) => {
    if (m === null || m === undefined || !isFinite(m)) return "?";
    const x = ((Math.round(m) % 1440) + 1440) % 1440;
    return String(Math.floor(x / 60)).padStart(2, "0") + ":" + String(x % 60).padStart(2, "0");
  };
  const worse = (a, b) => (RANK[a] >= RANK[b] ? a : b);

  // ------------------------------------------------------------------ index
  function index() {
    const R = data();
    if (!R) return null;
    if (IDX && IDX_SRC === R) return IDX;
    const rules = new Map(R.rules.map((r) => [r.id, r]));
    const mapping = new Map((R.vehicle_mapping || []).map((m) => [m.name, m]));
    const permits = new Map((R.permits || []).map((p) => [p.id, p]));
    const permitsFor = new Map();
    for (const p of R.permits || []) for (const id of p.covers || []) {
      if (!permitsFor.has(id)) permitsFor.set(id, []);
      permitsFor.get(id).push(p);
    }
    const sources = new Map((R.sources || []).map((s) => [s.Source_ID, s]));
    IDX_SRC = R;
    IDX = { R, rules, mapping, permits, permitsFor, sources, kinds: new Map(), network: [], zone: [] };
    for (const r of R.rules) {
      const k = kindOf(r);
      IDX.kinds.set(r.id, k);
      if (k.time || k.limit || k.destOnly) {
        if (r.scope === "network") IDX.network.push(r);
        else if ((r.scope === "zone" || r.scope === "segment") && r.match && r.match.state === "unmatched") IDX.zone.push(r);
      }
    }
    return IDX;
  }

  /** What a rule does, read from its workbook fields. */
  function kindOf(r) {
    const t = String(r.restriction_type || "");
    const hasDim = [r.max_weight_kg, r.max_height_m, r.max_width_m, r.max_length_m].some((v) => v !== null && v !== undefined);
    const k = { time: false, limit: false, destOnly: false, directional: false, ignore: false, legalMax: false, exemption: false };
    if (r.scope === "facility") { k.ignore = "garage (facility) rule, not a street rule: never applied to routes"; return k; }
    if (r.vehicle_class === "motor_vehicle_with_permit") { k.ignore = "permit grant (handled through the permit list)"; return k; }
    if (/^Exemption/i.test(t)) { k.exemption = true; return k; }
    if (/extended delivery window/i.test(t)) { k.ignore = "unverified extension of the delivery window: not applied (an unverified exemption is never used)"; return k; }
    if (/^Speed|^General speed/i.test(t)) { k.ignore = "speed rule (route speeds come from OSM maxspeed)"; return k; }
    if (/Open to all traffic/i.test(t)) { k.ignore = "positive rule: complement of the daytime ban"; return k; }
    if (r.id === "RL044" || r.id === "RL045") { k.legalMax = true; k.limit = true; return k; }
    if (/no (loading|unloading|stopping)|(loading|unloading) (and (un)?loading )?ban/i.test(t)) { k.noLoading = true; return k; } // driving is allowed, loading / unloading is not
    if (/destination traffic/i.test(t)) { k.destOnly = true; return k; }
    if (/one direction/i.test(t) || /backward/i.test(String(r.direction || ""))) { k.directional = true; k.time = true; return k; }
    k.limit = hasDim && /max(imum)?\b|height|weight|width|length/i.test(t);
    k.time = /ban|No motor vehicles|closure|Pedestrian zone/i.test(t);
    if (!k.limit && !k.time) k.time = r.access === "No";
    return k;
  }

  // ------------------------------------------------------------------ vehicles
  function articulated(name) { return /semi/i.test(name || ""); }

  /** Regulatory profile of a website vehicle (workbook class + dimensions from data/regulations/vehicle_mapping.csv). */
  function profile(vehicle) {
    const I = index();
    const name = typeof vehicle === "string" ? vehicle : vehicle && vehicle.name;
    const m = I && I.mapping.get(name);
    if (!m) return { name, known: false, bike: false, gvw_t: NaN, articulated: articulated(name) };
    return {
      name, known: true, workbook_vehicle: m.workbook_vehicle, gvw_t: m.gvw_t, height_m: m.height_m, width_m: m.width_m, length_m: m.length_m,
      electric: !!m.electric, bike: !!m.bike, articulated: articulated(name), hgv: m.gvw_t > 3.5 && !m.bike, dims_source: m.source,
    };
  }

  function classMatch(cls, p) {
    switch (cls) {
      case "all_vehicles": return true;
      case "motor_vehicle": case "motor_vehicle_except_bus_taxi": case "motor_vehicle_except_bus": return !p.bike;
      case "delivery_vehicle": return !p.bike;
      case "hgv_gt3.5t": return p.known ? p.hgv : !!p.hgv;
      case "ev_zero_emission_le4.25t": return p.known && p.electric && p.gvw_t > 3.5 && p.gvw_t <= 4.25;
      default: return null; // unknown class
    }
  }

  // ------------------------------------------------------------------ time
  /** Window [from, until] of the rule on weekday d, or null when the rule does not start a window that day. */
  function windowOn(r, d) {
    if (r.day_windows && r.day_windows[d]) return r.day_windows[d];
    const days = r.days_known ? r.weekdays : [0, 1, 2, 3, 4, 5, 6];
    if (!days.includes(d)) return null;
    let u = r.until_min;
    if (r.conservative_until_min !== null && r.conservative_until_min !== undefined) u = Math.max(u, r.conservative_until_min);
    return [r.from_min, u];
  }

  /** Is the rule's time window active on `day` (0 = Monday) at minute-of-day `t`? true / false / "unknown". */
  function windowActive(r, day, holiday, t) {
    if (holiday && r.applies_on_public_holidays) return true;
    if (!r.time_known) return "unknown";
    const w = windowOn(r, day);
    if (w) {
      if (w[0] === 0 && w[1] === 1440) return true;
      if (w[0] < w[1] ? t >= w[0] && t < w[1] : t >= w[0]) return true;
    }
    const pw = windowOn(r, (day + 6) % 7); // window that started yesterday and crosses midnight
    return !!(pw && pw[0] > pw[1] && t < pw[1]);
  }

  function permitHeld(ruleId, ctx) {
    const I = index();
    const held = new Set((ctx && ctx.permits) || []);
    return (I.permitsFor.get(ruleId) || []).filter((p) => held.has(p.id));
  }
  function permitsOffered(ruleId) { return (index().permitsFor.get(ruleId) || []); }

  // ------------------------------------------------------------------ single-rule evaluation
  function cite(r) {
    const I = index();
    const srcs = (r.source_ids || []).map((id) => I.sources.get(id)).filter(Boolean);
    return {
      id: r.id, street: r.street_name, type: r.restriction_type, status: r.status, status_text: r.status_text, url: r.source_url || (srcs[0] && srcs[0].URL) || null,
      legal: r.legal_reference || null, source_ids: r.source_ids || [], conf: r.confidence || null,
    };
  }

  function exceeded(r, p) {
    const out = [];
    const lim = (v, have, dim, unit, mult) => { if (v !== null && v !== undefined && have > v * (mult || 1) + 1e-9) out.push({ dim, limit: v, have, unit }); };
    if (r.max_weight_kg !== null) lim(r.max_weight_kg, p.gvw_t * 1000, "weight", "kg");
    if (r.max_height_m !== null) lim(r.max_height_m, p.height_m, "height", "m");
    if (r.max_width_m !== null) lim(r.max_width_m, p.width_m, "width", "m");
    if (r.max_length_m !== null) lim(r.max_length_m, p.length_m, "length", "m");
    return out;
  }

  /**
   * One rule against one vehicle at one time. Returns null (rule does not bind) or
   * { status, why, cite, permit?: {needed:[ids], held:[ids]}, exempt?:id }.
   * where: { zone: bool (rule reached through an unmatched zone / district, geometry unknown) }
   */
  function evalRule(r, p, ctx, t, where) {
    const I = index(), k = I.kinds.get(r.id);
    if (ctx && ctx.permitsByVehicle) ctx = Object.assign({}, ctx, { permits: ctx.permitsByVehicle[p.name] || [] });
    if (ctx?.hypothetical?.sunday && r.id === "TR013") return null;
    if (ctx?.hypothetical?.electricNight && p.electric && r.id === "RL042") return null;
    if (ctx && ctx.hypothetical && r.id === "RL042") {
      const h = ctx.hypothetical;
      r = Object.assign({}, r, { from_min: h.nightStart, until_min: h.nightEnd, conservative_until_min: null, day_windows: null });
    }
    if (!k || k.ignore || k.exemption) return null;
    const cm = classMatch(r.vehicle_class, p);
    if (cm === false) return null;
    const unknownClass = cm === null;
    const c = cite(r);
    const res = (status, why, extra) => Object.assign({ status, why, cite: c }, extra || {});
    const tail = r.status === "CONFLICT" ? " Sources conflict; the conservative reading is used." : r.status === "OSM_UNVERIFIED" ? " (OSM data, not officially verified)" : r.status === "UNVERIFIED" ? " (unverified)" : "";

    // loading / unloading ban: passing may be legal, handing over the goods is not (only judged for the delivery address, never for a drive-through)
    if (k.noLoading) {
      if (!(where && where.delivery) || unknownClass) return null;
      const act = windowActive(r, ctx.day, !!ctx.holiday, t);
      if (act === "unknown") return res(VER, `${r.id} ${r.street_name}: loading / unloading hours are not recorded; not assumed to be allowed.${tail}`);
      if (!act) return null;
      const held = permitHeld(r.id, ctx);
      const why = `${r.id} ${r.street_name}: ${r.restriction_type} ${hhmm(r.from_min)}–${hhmm(r.until_min)}: access may be legal, but loading / unloading is not permitted, so the delivery is not feasible then.${tail}`;
      return held.length ? res(COND, why + ` Permit ${held.map((x) => x.id).join(", ")} recorded as valid.`, { permit: { needed: held.map((x) => x.id), held: held.map((x) => x.id) } }) : res(INF, why);
    }

    // exemptions recorded in the workbook (RL046 for the national night / Sunday ban)
    for (const ex of r.exempted_by || []) {
      const er = I.rules.get(ex);
      if (er && classMatch(er.vehicle_class, p) === true && er.status === "VERIFIED") return null;
    }

    let best = null;
    const take = (x) => { if (x && (!best || RANK[x.status] > RANK[best.status])) best = x; };

    // --- physical limits (weight, height, width, length)
    if (k.limit) {
      if (!p.known) take(res(VER, `${r.id}: vehicle dimensions unknown, ${r.restriction_type} cannot be checked.`));
      else if (r.id === "RL045") {
        if (!p.bike && p.gvw_t > 18) take(res(VER, `RL045 legal maximum weights: ${p.name} is ${p.gvw_t} t; 18 t is the limit for two axles and more is allowed only with more axles (25/26 t, 32 t, 40 t combinations). The axle configuration is not recorded: verify.`));
      } else {
        let ex = exceeded(r, p);
        if (r.id === "RL044") ex = ex.filter((e) => !(e.dim === "length" && p.articulated && e.have <= 16.5));
        if (ex.length) {
          const d = ex.map((e) => `${e.dim} ${e.unit === "kg" ? e.have / 1000 + " t" : e.have + " m"} > limit ${e.unit === "kg" ? e.limit / 1000 + " t" : e.limit + " m"}`).join(", ");
          const held = permitHeld(r.id, ctx), offered = permitsOffered(r.id);
          if (held.length) take(res(COND, `${r.id} ${r.street_name}: ${d}; special permit recorded (${held.map((x) => x.id).join(", ")}).${tail}`, { permit: { needed: held.map((x) => x.id), held: held.map((x) => x.id) } }));
          else if (offered.length) take(res(COND, `${r.id} ${r.street_name}: ${d}; needs permit ${offered.map((x) => x.id).join("/")} (not recorded).${tail}`, { permit: { needed: offered.map((x) => x.id), held: [] } }));
          else take(res(INF, `${r.id} ${r.street_name}: ${r.restriction_type}: ${d}.${tail}`));
        }
      }
    }

    // --- destination-only (through traffic of heavy trucks forbidden)
    if (k.destOnly && where && where.through) {
      take(res(INF, `${r.id} ${r.street_name}: ${r.restriction_type}; through traffic of trucks > 3.5 t is not allowed, only deliveries to addresses on this street.${tail}`));
    }

    // --- time-dependent bans
    if (k.time) {
      if (unknownClass) take(res(VER, `${r.id}: vehicle class '${r.vehicle_class}' unknown.`));
      else if (!(k.directional && where && where.arcAgainst === false)) {
        const act = windowActive(r, ctx.day, !!ctx.holiday, t);
        if (act === "unknown") {
          take(res(VER, `${r.id} ${r.street_name}: ban hours or days are not recorded (${r.weekdays_text || "unknown"}, ${r.from || "?"}–${r.until || "?"}); not assumed to be open.${tail}`));
        } else if (act) {
          const u = Math.max(r.until_min, r.conservative_until_min || 0);
          const window = `${hhmm(r.from_min)}–${hhmm(u)}`;
          const held = permitHeld(r.id, ctx), offered = permitsOffered(r.id);
          const base = `${r.id} ${r.street_name}: ${r.restriction_type} ${window} (${r.weekdays_text || "all days"})`;
          if (where && where.zone && !held.length) {
            take(res(VER, `${base}. This zone's perimeter is not matched to the street network, so it cannot be shown that the address or route lies outside it.${tail}`));
          } else if (held.length) {
            take(res(COND, `${base}; permit ${held.map((x) => x.id).join(", ")} recorded as valid.${tail}`, { permit: { needed: held.map((x) => x.id), held: held.map((x) => x.id) } }));
          } else if (offered.length) {
            take(res(COND, `${base}; allowed only with ${offered.map((x) => x.id + " " + x.type).join(" / ")} (not recorded).${tail}`, { permit: { needed: offered.map((x) => x.id), held: [] } }));
          } else if (r.access === "Conditional" || r.access === "Unknown") {
            take(res(VER, `${base}; access is conditional and no matching permit is recorded.${tail}`));
          } else {
            take(res(INF, `${base}; deliveries are not exempt.${tail}`));
          }
        }
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ delivery assessment
  /** Rules that apply to a delivery address: network-wide, on the destination street edges, and zone rules of its district. */
  function destinationRules(dest) {
    const I = index();
    const out = [];
    const seen = new Set();
    const add = (r, where) => { if (!seen.has(r.id)) { seen.add(r.id); out.push({ r, where }); } };
    for (const r of I.network) add(r, { delivery: true });
    const edgeIds = (dest && dest.edges) || [];
    for (const e of edgeIds) for (const [rid] of (I.R.edge_rules[String(e)] || [])) { const r = I.rules.get(rid); if (r) add(r, { edge: e, delivery: true }); }
    const kreis = dest && dest.kreis;
    for (const r of I.zone) if (r.districts === "ALL" || (kreis && r.districts.includes(kreis)) || !kreis) add(r, { zone: true, delivery: true });
    return out;
  }

  function scenarioBlock(p,ctx,t) {
    const h=ctx?.hypothetical;
    if(!h||p.bike)return null;
    const why=h.zeroEmission&&!p.electric?"Hypothetical zero-emission zone":h.maxWeight!=null&&p.gvw_t>h.maxWeight?"Hypothetical urban weight limit":h.urbanStart!=null&&(t<h.urbanStart||t>=h.urbanEnd)?"Hypothetical urban driving window":null;
    return why?{status:INF,why}:null;
  }
  /** Assess one delivery (vehicle, address, day, minute of day). */
  function assess(vehicle, dest, ctx, t) {
    const I = index();
    if (!I) return { status: VER, usable: false, label: LABEL[VER], reasons: [{ status: VER, why: "No regulation data loaded; compliance cannot be established." }], notes: [] };
    ctx = Object.assign({ day: 1, holiday: false, permits: [] }, ctx || {});
    const p = profile(vehicle);
    let status = OK;
    const reasons = [];
    const notes = [];
    const blocked=scenarioBlock(p,ctx,t);if(blocked){status=INF;reasons.push(blocked);}
    if (!p.known) { status = VER; reasons.push({ status: VER, why: `${p.name}: no regulatory vehicle class recorded; legal access cannot be established.` }); }
    for (const { r, where } of destinationRules(dest)) {
      const ev = evalRule(r, p, ctx, t, where);
      if (ev) { reasons.push(ev); status = worse(status, ev.status); }
    }
    if (dest && !(dest.edges && dest.edges.length) && dest.lat !== undefined) {
      notes.push("The address is not matched to a street segment of the network: street-level rules (weight, height, width, destination-only) could not be checked for it.");
      status = worse(status, VER);
      reasons.push({ status: VER, why: "Delivery address not matched to a street segment; street-level restrictions unchecked." });
    }
    const usable = status === OK || (status === COND && reasons.filter((x) => x.status === COND).every((x) => x.permit && x.permit.held && x.permit.held.length));
    return { status, usable, label: LABEL[status], reasons, notes, vehicle: p.name, t };
  }

  function boundaries(dest, vehicle, ctx) {
    const cuts = new Set([0, 1440, ...(ctx?.hypothetical ? [ctx.hypothetical.nightStart, ctx.hypothetical.nightEnd,ctx.hypothetical.urbanStart,ctx.hypothetical.urbanEnd].filter(Number.isFinite) : [])]);
    const p = profile(vehicle);
    for (const { r } of destinationRules(dest)) {
      if (!IDX.kinds.get(r.id).time && !IDX.kinds.get(r.id).destOnly && !IDX.kinds.get(r.id).noLoading) continue;
      for (const x of [r.from_min, r.until_min, r.conservative_until_min]) if (x !== null && x !== undefined) cuts.add(x);
      for (const w of Object.values(r.day_windows || {})) for (const x of w) cuts.add(x);
    }
    return [...cuts].sort((a, b) => a - b);
  }

  /** Time line of the day: consecutive intervals with their status. */
  function intervals(vehicle, dest, ctx) {
    const I = index();
    if (!I) return [{ a: 0, b: 1440, status: VER, usable: false, reasons: [{ status: VER, why: "No regulation data loaded." }] }];
    const cuts = boundaries(dest, vehicle, ctx);
    const out = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i], b = cuts[i + 1];
      if (b <= a) continue;
      const res = assess(vehicle, dest, ctx, (a + b) / 2);
      const last = out[out.length - 1];
      if (last && last.status === res.status && last.usable === res.usable && last.key === keyOf(res)) last.b = b;
      else out.push({ a, b, status: res.status, usable: res.usable, reasons: res.reasons, notes: res.notes, key: keyOf(res) });
    }
    return out;
  }
  const keyOf = (res) => res.reasons.map((x) => (x.cite ? x.cite.id : "") + x.status).join("|");

  /**
   * Legal delivery window of a vehicle at an address inside the customer's wanted window [from, to] (minutes).
   * Returns { a, b, status, usable, reasons } for the first usable interval overlapping it, else the first
   * NEEDS_VERIFICATION one (flagged, not scheduled as compliant), else null. `next` = the earliest usable interval of the day.
   */
  function legalWindow(vehicle, dest, ctx, from, to) {
    const iv = intervals(vehicle, dest, ctx);
    const clip = (x) => ({ a: Math.max(x.a, from), b: Math.min(x.b, to), status: x.status, usable: x.usable, reasons: x.reasons });
    const overlap = iv.filter((x) => x.b > from && x.a < to);
    const use = overlap.find((x) => x.usable);
    const next = iv.find((x) => x.usable && x.b > from) || null;
    const res = { next: next && { a: next.a, b: next.b, status: next.status }, all: iv };
    if (use) return Object.assign(clip(use), res);
    const ver = overlap.find((x) => x.status === VER);
    if (ver) return Object.assign(clip(ver), res, { flagged: true });
    const worstIv = overlap.sort((x, y) => RANK[y.status] - RANK[x.status])[0];
    return Object.assign(worstIv ? clip(worstIv) : { a: from, b: to, status: INF, usable: false, reasons: [] }, res, { none: true });
  }

  // ------------------------------------------------------------------ operating start (vehicle may move)
  /**
   * Earliest minute-of-day from which `vehicle` may start driving in the given districts: after every active time ban that
   * binds the vehicle anywhere in the city (national bans, zone bans whose perimeter is unknown). `from` = wished start.
   * Returns { minute, reasons[], none: true if there is no usable time at all that day }.
   */
  function nationalDrivingAllowed(vehicle, ctx, from, to) {
    const p = profile(vehicle), I = index();
    if (!I || !p.known || from < 0 || to > 1440 || to < from) return false;
    const national = I.network.filter(r => I.kinds.get(r.id).time);
    const cuts = [from, Math.max(from, to - .00001), ...national.flatMap(r => [r.from_min, r.until_min, r.conservative_until_min]),
      ...(ctx?.hypothetical ? [ctx.hypothetical.nightStart,ctx.hypothetical.nightEnd,ctx.hypothetical.urbanStart,ctx.hypothetical.urbanEnd].filter(Number.isFinite) : [])].filter(t=>t>=from && t<to);
    return cuts.every(t => !scenarioBlock(p,ctx,t) && national.every(r => {
      const e = evalRule(r, p, ctx, t, {});
      return !e || e.status === OK || (e.status === COND && e.permit?.held.length);
    }));
  }
  function earliestStart(vehicle, ctx, kreis, from) {
    const I = index();
    if (!I) return { minute: from, reasons: [], none: false, adjusted: false };
    ctx = Object.assign({ day: 1, holiday: false, permits: [] }, ctx || {});
    const dest = { kreis: Array.isArray(kreis) ? null : kreis, lat: undefined, edges: [] };
    const p = profile(vehicle);
    const cuts = new Set([0, 1440, from, ...(ctx?.hypothetical ? [ctx.hypothetical.nightStart, ctx.hypothetical.nightEnd,ctx.hypothetical.urbanStart,ctx.hypothetical.urbanEnd].filter(Number.isFinite) : [])]);
    const rules = [];
    for (const r of I.R.rules) {
      const k = I.kinds.get(r.id);
      if (!k.time || k.directional) continue;
      if (r.scope === "network" || ((r.scope === "zone" || r.scope === "segment") && r.match && r.match.state === "unmatched")) {
        if (r.districts !== "ALL" && Array.isArray(kreis) && !r.districts.some((d) => kreis.includes(d))) continue;
        rules.push(r);
        for (const x of [r.from_min, r.until_min, r.conservative_until_min]) if (x !== null && x !== undefined) cuts.add(x);
      }
    }
    const ts = [...cuts].sort((a, b) => a - b);
    const blockedBy = (t) => {
      const out = [];
      const blocked=scenarioBlock(p,ctx,t);if(blocked)out.push(blocked);
      for (const r of rules) {
        const ev = evalRule(r, p, ctx, t, ["zone", "segment"].includes(r.scope) ? { zone: true } : {});
        if (ev && !(ev.status === OK || (ev.status === COND && ev.permit && ev.permit.held.length))) out.push(ev);
      }
      return out;
    };
    let t0 = from, reasons = blockedBy(from + 0.5);
    for (let i = 0; i < ts.length && reasons.length; i++) {
      const cand = ts[i];
      if (cand <= from) continue;
      const rs = blockedBy(cand + 0.5);
      if (!rs.length || i === ts.length - 1) { t0 = cand; if (rs.length) return { minute: from, reasons: rs, none: true, adjusted: false }; break; }
    }
    const adjusted = t0 > from;
    return { minute: t0, reasons: adjusted ? blockedBy(from + 0.5) : [], none: false, adjusted };
  }

  // ------------------------------------------------------------------ road graph integration
  /**
   * Arc restrictions of one vehicle for the road graph.
   *  closed:   Uint8Array(E)  1 = both arcs closed all day (a recorded limit the vehicle exceeds)
   *  destOnly: Uint8Array(E)  1 = trucks may enter only as the first/last piece of a leg
   *  timed:    Map(edge -> [{rule, aligned}]) rules that depend on time/direction; checked by audit() at the arrival time
   */
  function edgeTable(vehicle, ctx, E) {
    const I = index();
    const closed = new Uint8Array(E), destOnly = new Uint8Array(E), timed = new Map();
    if (!I) return { closed, destOnly, timed };
    const p = profile(vehicle);
    for (const [e, list] of Object.entries(I.R.edge_rules)) {
      const ei = +e;
      if (ei >= E) continue;
      for (const [rid, aligned] of list) {
        const r = I.rules.get(rid), k = I.kinds.get(rid);
        if (!r || !k || k.ignore || k.exemption) continue;
        if (k.destOnly) { if (classMatch(r.vehicle_class, p) === true) destOnly[ei] = 1; continue; }
        if (k.limit) {
          const ev = evalRule(r, p, ctx, 720, { edge: ei });
          if (ev && (ev.status === INF || (ev.status === COND && !ev.permit?.held.length))) closed[ei] = 1;
          else if (ev && ev.status === VER) { if (!timed.has(ei)) timed.set(ei, []); timed.get(ei).push({ rule: r, aligned }); }
          continue;
        }
        if (k.time) {
          if (!timed.has(ei)) timed.set(ei, []);
          timed.get(ei).push({ rule: r, aligned });
        }
      }
    }
    return { closed, destOnly, timed };
  }

  /**
   * Check the arcs a vehicle drives, each at its own arrival time.
   * arcs: [{ e, dir (0 = a->b, 1 = b->a), t (minute of day when the vehicle is on it) }]
   * Returns { violations: [{ e, dir, t, ev }], verify: [{...}] } (violations: INFEASIBLE, verify: NEEDS_VERIFICATION)
   */
  function audit(vehicle, ctx, arcs, E) {
    const I = index();
    const out = { violations: [], verify: [], checked: 0 };
    if (!I) return out;
    ctx = Object.assign({ day: 1, holiday: false, permits: [] }, ctx || {});
    const p = profile(vehicle);
    const edgeRules = I.R.edge_rules;
    for (const a of arcs) {
      const list = edgeRules[String(a.e)];
      if (!list) continue;
      out.checked++;
      for (const [rid, aligned] of list) {
        const r = I.rules.get(rid), k = I.kinds.get(rid);
        if (!r || !k || k.ignore || k.exemption) continue;
        const against = (a.dir === 0) !== (aligned === 1); // travelling against the way's direction
        const where = { edge: a.e, arcAgainst: against, through: !a.endpoint };
        if (k.directional && /backward/i.test(r.direction || "") && !against) continue;
        const ev = evalRule(r, p, ctx, a.t, where);
        if (!ev) continue;
        if (ev.status === INF) out.violations.push({ e: a.e, dir: a.dir, t: a.t, ev });
        else if (ev.status === VER || (ev.status === COND && !(ev.permit && ev.permit.held.length))) out.verify.push({ e: a.e, dir: a.dir, t: a.t, ev });
      }
    }
    return out;
  }

  /**
   * When may this vehicle drive one street arc? 144 ten-minute slots of the planning day, 1 = not legal (or not verified) in that
   * slot. A slot counts as bad when the rules say so at its first OR its last minute, so a drive inside the slot is never assumed legal.
   */
  const SLOT_MIN = 10, SLOTS = 144;
  function arcProfile(vehicle, ctx, e, dir, endpoint) {
    const bad = new Uint8Array(SLOTS);
    for (let s = 0; s < SLOTS; s++) {
      const a = [{ e, dir, t: s * SLOT_MIN, endpoint: !!endpoint }, { e, dir, t: s * SLOT_MIN + SLOT_MIN - 0.01, endpoint: !!endpoint }];
      const r = audit(vehicle, ctx, a, 0);
      if (r.violations.length || r.verify.length) bad[s] = 1;
    }
    return bad;
  }

  // ------------------------------------------------------------------ vehicle choice
  /** All candidate vehicles for one address at one time, with reason per vehicle. */
  function eligibility(vehicles, dest, ctx, t) {
    return vehicles.map((v) => {
      const a = assess(v, dest, ctx, t);
      return { vehicle: typeof v === "string" ? v : v.name, status: a.status, usable: a.usable, label: a.label, reasons: a.reasons };
    });
  }

  /** Plain-language one-liner of why a vehicle is rejected or conditional. */
  function explain(a) {
    const worst = a.reasons.filter((r) => r.status === a.status);
    return (worst.length ? worst : a.reasons).map((r) => r.why).join(" ");
  }

  root.CSTRegs = {
    STATUS: { OK, COND, VER, INF }, LABEL, RANK, DAYNAMES, DELIVERY_DIST_M,
    ready: () => !!index(), nationalDrivingAllowed, data, profile, kindOf, windowActive, evalRule, assess, intervals, legalWindow, earliestStart,
    edgeTable, audit, arcProfile, SLOT_MIN, SLOTS, eligibility, explain, hhmm, worse, destinationRules, permitsOffered,
    permits: () => (index() ? index().R.permits : []),
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
