/* Regulation panel: planning day, permits, compliance of the plan, vehicle check per delivery address, time test.
 * Pure display + input; every decision comes from CSTRegs (js/regulations.js) and the planner (js/routing.js). */
(function () {
  "use strict";
  const RG = () => window.CSTRegs;
  const esc = (s) => String(s === null || s === undefined ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const clock = (m) => RG().hhmm(m);
  const CLS = { COMPLIANT: "ok", CONDITIONAL: "cond", NEEDS_VERIFICATION: "ver", INFEASIBLE: "inf" };
  const badge = (st, label) => `<span class="regb ${CLS[st] || "ver"}">${esc(label || RG().LABEL[st] || st)}</span>`;
  const NOT_PERMIT = new Set(["PM007", "PM010", "PM011", "PM012"]); // not selectable: no usable cover / not in force / exemption by vehicle class

  let ctx = null, wired = false;
  const ui = { cust: null, vehicle: null, time: "04:00" };

  function cite(c) {
    if (!c) return "";
    const link = c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.id)}</a>` : esc(c.id);
    return `<span class="regcite">${link}${c.legal ? " · " + esc(c.legal) : ""} · <i>${esc(c.status_text || c.status)}</i></span>`;
  }
  const reasonList = (reasons) => (reasons || []).map((r) => `<li>${esc(r.why)}${r.cite ? "<br>" + cite(r.cite) : ""}</li>`).join("");
  const fmtWin = (w) => (w ? `${clock(w.a)}–${clock(w.b)}` : "–");

  function minutesOf(txt) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(txt || "");
    return m ? +m[1] * 60 + +m[2] : null;
  }

  // ------------------------------------------------------------------ compliance of the plan
  function planStatus(plan) {
    const R = RG(), S = R.STATUS;
    if (!plan || !plan.ok || !plan.regulatory) return { status: S.VER, parts: [], counts: {} };
    const reg = plan.regulatory;
    const counts = { total: reg.info.size, ok: 0, cond: 0, ver: 0, alt: 0, bad: 0 };
    reg.info.forEach((rec) => { if (rec.status === S.OK && rec.usable) counts.ok++; else if (rec.status === S.COND && rec.usable) counts.cond++; else if (rec.status === S.VER) counts.ver++; });
    // stops the chosen vehicle could not serve: moved to a legal alternative, or infeasible
    counts.alt = (plan.altFleets || []).reduce((s, a) => s + a.stops.length, 0);
    counts.bad = (reg.unassigned || []).length;
    // reg.info holds the statuses of the chosen vehicle; excluded ones are counted in alt / bad, not as ok / ver
    counts.ver = reg.flagged.length;
    counts.ok = reg.stops.filter((s) => s.reg.status === S.OK).length;
    counts.cond = reg.stops.filter((s) => s.reg.status === S.COND).length;
    const parts = [];
    let st = S.OK;
    if (counts.bad) { st = R.worse(st, S.INF); parts.push(`${counts.bad} deliveries cannot be served legally by any available vehicle`); }
    if (plan.audit && plan.audit.violations.length) { st = R.worse(st, S.INF); parts.push(`${plan.audit.violations.length} street passages still violate a rule at their arrival time`); }
    if (counts.ver) { st = R.worse(st, S.VER); parts.push(`${counts.ver} deliveries need verification (regulation data incomplete)`); }
    if (plan.audit && plan.audit.verify.length) { st = R.worse(st, S.VER); parts.push(`${plan.audit.verify.length} street passages cannot be shown to be open`); }
    if (!plan.road) { st = R.worse(st, S.VER); parts.push("street network switched off: routes are not checked against street-level rules"); }
    if (counts.cond) { st = R.worse(st, S.COND); parts.push(`${counts.cond} deliveries run under a permit recorded as valid`); }
    return { status: st, parts, counts };
  }

  function chain(c) {
    const R = RG(), S = R.STATUS, P = c.P, st = c.state;
    const rows = [];
    const roadV = c.state.sc.road_vehicle, lmV = c.effState.sc.lm_vehicle;
    const rct = c.regCtx();
    const eRoad = R.earliestStart(c.vehicles[roadV], rct, [], P.road_tour_start_h * 60);
    rows.push({ leg: `Feeder to the consolidation hub (${roadV})`, status: S.VER,
      text: `National rules are checked: ${eRoad.none ? "no legal driving time on this day (night / Sunday ban for vehicles > 3.5 t)" : "legal from " + clock(eRoad.minute)}. The hub's own street, its weight / height limits and access times are not in the workbook (workbook scenario 1: "Consolidation-hub location and its local access rules" missing), so this leg stays to be verified.` });
    rows.push({ leg: "Funicular main haul (CST)", status: null, text: "CST's own infrastructure, not a public road: not covered by the road-regulation workbook, so nothing is checked and nothing is claimed." });
    const hubName = st.sc.hub_location;
    const hub = hubName === "City edge" ? [P.hub_edge_lat, P.hub_edge_lon] : [P.hub_lat, P.hub_lon];
    const near = window.CSTRoads && window.CSTRoads.available() ? window.CSTRoads.nearest(hub[0], hub[1]) : null;
    const hubDest = { lat: hub[0], lon: hub[1], kreis: null, edges: near && near.d <= R.DELIVERY_DIST_M ? [near.e] : [] };
    const aHub = R.assess(c.vehicles[roadV], hubDest, rct, Math.max(P.road_tour_start_h * 60, eRoad.minute));
    rows.push({ leg: `Road truck to the ${hubName.toLowerCase()} hub (${roadV}, direct-truck baseline and hub supply)`, status: aHub.status, text: aHub.reasons.length ? R.explain(aHub) : "No recorded rule excludes this vehicle at the hub street." });
    return rows;
  }

  function baseline(c) {
    const R = RG(), S = R.STATUS, rct = c.regCtx(), D = window.CST_DATA, P = c.P;
    const v = c.vehicles[c.state.sc.road_vehicle];
    const n = { ok: 0, ver: 0, bad: 0 };
    D.customers.forEach((cu, i) => {
      if (c.state.enabled[cu[2]] === false) return;
      const cat = c.state.cats[cu[2]];
      if (!cat || !(cat.eup_per_day > 0)) return;
      const w = R.legalWindow(v, c.destOf(i), rct, cat.window_start_h * 60, cat.window_end_h * 60);
      if (w.usable) n.ok++; else if (w.flagged) n.ver++; else n.bad++;
    });
    return n;
  }

  // ------------------------------------------------------------------ vehicle check for one address
  function vehicleTable(c, i) {
    const R = RG(), S = R.STATUS, D = window.CST_DATA;
    const cu = D.customers[i], cat = c.state.cats[cu[2]] || { window_start_h: 5, window_end_h: 10 };
    const dest = c.destOf(i), rct = c.regCtx();
    const from = cat.window_start_h * 60, to = cat.window_end_h * 60;
    const plan = c.plan;
    let served = null;
    if (plan && plan.ok && plan.regulatory) {
      const info = plan.regulatory.info.get(i);
      if (info && !plan.regulatory.excluded.some((e) => e.cust === i)) served = plan.vehicle.name;
      (plan.altFleets || []).forEach((a) => { if (a.stops.some((s) => s.cust === i)) served = a.vehicle.name; });
    }
    const rows = c.lmCandidates.map((v) => {
      const w = R.legalWindow(v, dest, rct, from, to);
      const st = w.usable ? w.status : w.flagged ? S.VER : (w.status === S.COND ? S.COND : S.INF);
      const a = R.assess(v, dest, rct, w.usable ? (w.a + w.b) / 2 : (from + to) / 2);
      const why = w.usable ? (a.reasons.length ? R.explain(a) : "No recorded rule excludes it in this window.") : (w.reasons.length ? w.reasons.map((r) => r.why).join(" ") : "Not permitted in the delivery window.");
      return `<tr class="${v.name === served ? "served" : ""}"><td>${esc(v.name)}${v.name === served ? ' <span class="regpick">serves it in this plan</span>' : ""}</td>
        <td>${badge(st, w.usable && st === S.OK ? "Permitted" : undefined)}</td>
        <td class="num">${w.usable || w.flagged ? esc(fmtWin(w)) : "–"}${!w.usable && w.next ? `<br><small>next legal: ${esc(fmtWin(w.next))}</small>` : ""}</td>
        <td class="why">${esc(why)}${(w.reasons || []).slice(0, 2).map((r) => (r.cite ? "<br>" + cite(r.cite) : "")).join("")}</td></tr>`;
    });
    return `<table class="regtab"><thead><tr><th>Vehicle</th><th>Status</th><th class="num">Legal window</th><th>Why</th></tr></thead><tbody>${rows.join("")}</tbody></table>
      <p class="fine">Window asked by the customer: ${clock(from)}–${clock(to)} (${esc(cu[2].replace("_", " "))}). Street: ${dest.edges.length ? `matched to the network (${Math.round(dest.edgeDist)} m)` : "<b>not matched to a street piece</b>, so street-level rules could not be checked"}.</p>`;
  }

  function timeTest(c, i) {
    const R = RG(), D = window.CST_DATA, S = R.STATUS;
    const t = minutesOf(ui.time);
    const v = c.vehicles[ui.vehicle] || c.vehicles[c.effState.sc.lm_vehicle];
    if (t === null) return `<div class="regtest"><span class="regb inf">Enter a time as HH:MM</span></div>`;
    const dest = c.destOf(i), rct = c.regCtx();
    const a = R.assess(v, dest, rct, t);
    if (a.usable) {
      return `<div class="regtest">${badge(a.status)} <b>${esc(v.name)}</b> may deliver at ${clock(t)} on ${R.DAYNAMES[rct.day]}${rct.holiday ? " (public holiday)" : ""}.${a.reasons.length ? `<ul>${reasonList(a.reasons)}</ul>` : ""}</div>`;
    }
    const cu = D.customers[i], cat = c.state.cats[cu[2]];
    const w = R.legalWindow(v, dest, rct, 0, 1440);
    return `<div class="regtest">${badge(a.status)} <b>Not allowed:</b> ${esc(v.name)} at ${clock(t)} on ${R.DAYNAMES[rct.day]}${rct.holiday ? " (public holiday)" : ""}.
      <ul>${reasonList(a.reasons)}</ul>
      ${w.next ? `<div class="regnext">Next legal window: <b>${esc(fmtWin(w.next))}</b>${w.next.a > t ? "" : " (already running)"}.</div>` : `<div class="regnext">No legal window known on this day for this vehicle at this address.</div>`}</div>`;
  }

  // ------------------------------------------------------------------ render
  function render(context) {
    const R = RG();
    const root = document.getElementById("reg-root");
    if (!root) return;
    if (!R || !R.ready()) { root.innerHTML = '<div class="card"><b>No regulation data loaded.</b> Run Prototype/tools/import_regulations.py. Without it the plan cannot be shown to be legal.</div>'; return; }
    ctx = Object.assign({}, context, { vehicles: window.CST_DATA.vehicles });
    const c = ctx, S = R.STATUS, reg = c.state.reg, meta = R.data().meta;
    const ps = planStatus(c.plan);
    const D = window.CST_DATA;
    if (ui.cust === null || !D.customers[ui.cust]) {
      const fl = c.plan && c.plan.ok && c.plan.regulatory && (c.plan.regulatory.excluded[0] || c.plan.regulatory.flagged[0]);
      ui.cust = fl ? (fl.cust !== undefined ? fl.cust : (fl.stop && fl.stop.cust)) : 0;
      if (ui.cust === undefined || ui.cust === null) ui.cust = 0;
    }
    if (!ui.vehicle || !c.vehicles[ui.vehicle]) ui.vehicle = c.effState.sc.lm_vehicle;

    const permits = R.permits().filter((p) => !NOT_PERMIT.has(p.id) && (p.districts === "ALL" || p.districts.some((d) => c.state.reg && (window.CST_DATA.workbook.active_kreis || []).includes(d))));
    const adj = c.adj.map((a) => `<li>${badge(a.status === S.INF ? S.INF : S.OK, a.status === S.INF ? "No legal time" : "Moved")} <b>${esc(a.label)}</b> (${esc(a.vehicle)}): ${a.legal === null
      ? "there is no legal driving time on this day without a permit."
      : `wanted ${clock(a.wanted)}, legal from <b>${clock(a.legal)}</b>.`}<br><small>${esc([...new Set(a.reasons)].slice(0, 3).join(" "))}</small></li>`).join("");
    const bl = baseline(c);
    const ch = chain(c);
    const plan = c.plan;
    const flagged = plan && plan.ok && plan.regulatory ? plan.regulatory.flagged.slice(0, 25) : [];
    const excl = plan && plan.ok && plan.regulatory ? plan.regulatory.excluded : [];
    const unass = plan && plan.ok && plan.regulatory ? plan.regulatory.unassigned || [] : [];
    const au = plan && plan.audit;

    const gaps = R.data().rules.filter((r) => r.match && (r.match.state === "unmatched" || r.match.state === "not_in_graph" || r.match.partial) && r.scope !== "facility");

    const custOpts = D.customers.map((cu, i) => ({ i, name: cu[3] || "(no name)" })).sort((a, b) => a.name.localeCompare(b.name))
      .map((o) => `<option value="${o.i}" ${o.i === ui.cust ? "selected" : ""}>${esc(o.name)}</option>`).join("");
    const dayOpts = R.DAYNAMES.map((d, i) => `<option value="${i}" ${i === reg.day ? "selected" : ""}>${d}</option>`).join("");

    root.innerHTML = `
      <div class="card regtop">
        <div class="regstat">${badge(ps.status)} <span class="regsum">${c.plan && c.plan.ok ? "Plan for " + R.DAYNAMES[reg.day] + (reg.holiday ? " (public holiday)" : "") : esc(((c.plan && c.plan.errors) || ["no plan"]).join(" "))}</span></div>
        <ul class="regparts">${ps.parts.map((p) => `<li>${esc(p)}</li>`).join("") || "<li>Every recorded rule that can be matched is satisfied.</li>"}</ul>
        ${c.replaced ? `<div class="regnote">${badge(S.COND, "Vehicle replaced")} <b>${esc(c.replaced)}</b> may not legally serve any delivery in this plan, so <b>${esc(c.effState.sc.lm_vehicle)}</b> is used.</div>` : ""}
        <p class="fine">Rules come from the regulation workbook (${esc(meta.research_date)}), kept with their source and verification status. Not legal advice; confirm with the authorities before operating. Legal conditions are hard constraints, never cost penalties. An unknown value is never read as "allowed".</p>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-eyebrow">Planning day and permits</div>
          <div class="regctl"><label>Delivery day <select id="reg-day">${dayOpts}</select></label>
            <label><input type="checkbox" id="reg-hol" ${reg.holiday ? "checked" : ""}> public holiday</label></div>
          <div class="fine">Public-holiday dates are not in the workbook: set the flag yourself. Default day is a Tuesday (team ASSUMPTION).</div>
          <div class="card-eyebrow" style="margin-top:12px">Permits recorded as valid</div>
          ${permits.map((p) => `<label class="regperm"><input type="checkbox" data-permit="${esc(p.id)}" ${reg.permits.includes(p.id) ? "checked" : ""}> <b>${esc(p.id)}</b> ${esc(p.type)} <small>${esc(p.zone)}${(p.notes ? " · " + p.notes : "")}</small></label>`).join("")}
          <div class="fine">A permit is only used when ticked here. Whether an external logistics operator can obtain it is unknown in the workbook (PM001, PM004, PM008).</div>
        </div>
        <div class="card">
          <div class="card-eyebrow">Start times (legal minimum)</div>
          ${adj ? `<ul class="regadj">${adj}</ul>` : `<div class="fine">The chosen start times are legal on this day.</div>`}
          <div class="card-eyebrow" style="margin-top:12px">Direct-truck baseline (${esc(c.state.sc.road_vehicle)})</div>
          <div class="fine">${bl.ok} deliveries legal in their window · ${bl.ver} need verification · ${bl.bad} not permitted.</div>
        </div>
      </div>
      <div class="card">
        <div class="card-eyebrow">Transport legs, each checked on its own</div>
        <table class="regtab"><thead><tr><th>Leg</th><th>Status</th><th>Detail</th></tr></thead><tbody>
          ${ch.map((r) => `<tr><td>${esc(r.leg)}</td><td>${r.status ? badge(r.status) : '<span class="regb na">Not a road leg</span>'}</td><td class="why">${esc(r.text)}</td></tr>`).join("")}
          <tr><td>Urban hub → customers (${esc(c.effState.sc.lm_vehicle)}${(plan && plan.altFleets && plan.altFleets.length) ? " + alternatives" : ""})</td><td>${badge(ps.status)}</td>
            <td class="why">${plan && plan.ok ? `${ps.counts.ok} of ${ps.counts.total} deliveries compliant · ${ps.counts.cond} under a permit · ${ps.counts.ver} to verify · ${ps.counts.alt} by a legal alternative vehicle${plan.altFleets && plan.altFleets.length ? " (" + esc(plan.altFleets.map((a) => a.vehicle.name + " ×" + a.stops.length).join(", ")) + ")" : ""} · ${ps.counts.bad} infeasible` : "no plan"}</td></tr>
        </tbody></table>
        ${au ? `<p class="fine">Route audit: ${au.checked} street passages with a recorded rule checked at their arrival time; ${plan.passes} planning pass${plan.passes === 1 ? "" : "es"}. Rules the chosen routes avoid: ${plan.regulatory && plan.regulatory.audit ? "closed arcs re-routed" : ""}.</p>` : ""}
      </div>
      <div class="card">
        <div class="card-eyebrow">Check one delivery address</div>
        <div class="regctl"><label>Address <select id="reg-cust">${custOpts}</select></label></div>
        ${vehicleTable(c, ui.cust)}
        <div class="card-eyebrow" style="margin-top:14px">Test a delivery time</div>
        <div class="regctl"><label>Vehicle <select id="reg-veh">${c.lmCandidates.map((v) => `<option ${v.name === ui.vehicle ? "selected" : ""}>${esc(v.name)}</option>`).join("")}</select></label>
          <label>Arrival <input type="time" id="reg-time" value="${esc(ui.time)}"></label></div>
        ${timeTest(c, ui.cust)}
      </div>
      ${excl.length || flagged.length ? `<div class="card"><div class="card-eyebrow">Deliveries the plan could not treat as compliant</div>
        <table class="regtab"><thead><tr><th>Delivery</th><th>Status</th><th>Handled as</th><th>Why</th></tr></thead><tbody>
        ${excl.slice(0, 25).map((e) => {
          const alt = (plan.altFleets || []).find((a) => a.stops.some((s) => s.cust === e.cust));
          return `<tr><td>${esc(e.name)}</td><td>${badge(e.status)}</td><td>${alt ? "served by " + esc(alt.vehicle.name) : '<b>infeasible</b>'}</td><td class="why">${esc((e.reasons || []).filter((r) => r.status === e.status).slice(0, 2).map((r) => r.why).join(" "))}${e.next ? ` <small>next legal window: ${esc(fmtWin(e.next))}</small>` : ""}</td></tr>`;
        }).join("")}
        ${flagged.map((f) => `<tr><td>${esc(f.name)}</td><td>${badge(f.status)}</td><td>scheduled, flagged for review</td><td class="why">${esc((f.reasons || []).filter((r) => r.status === f.status).slice(0, 2).map((r) => r.why).join(" "))}</td></tr>`).join("")}
        </tbody></table>${excl.length > 25 ? `<p class="fine">${excl.length - 25} more not listed.</p>` : ""}</div>` : ""}
      <div class="card">
        <div class="card-eyebrow">Regulations not yet tied to a street (kept, flagged for matching)</div>
        <table class="regtab"><thead><tr><th>Rule</th><th>Where</th><th>What</th><th>Treatment now</th></tr></thead><tbody>
        ${gaps.map((r) => `<tr><td>${cite({ id: r.id, url: r.source_url, legal: null, status_text: r.status_text })}</td><td>${esc(r.street_name)}</td><td>${esc(r.restriction_type)} ${esc(r.from || "")}–${esc(r.until || "")}</td>
          <td class="why">${esc(r.match.note || "")}${r.match.state === "unmatched" ? " Applied by time of day: while its ban window is active, every motor-vehicle delivery or route in the district needs verification, so tours start after it ends." : ""}</td></tr>`).join("") || '<tr><td colspan="4">None.</td></tr>'}
        </tbody></table>
      </div>`;
    wire(root);
  }

  function wire(root) {
    if (wired) return;
    wired = true;
    root.addEventListener("change", (e) => {
      const t = e.target, reg = ctx.state.reg;
      if (t.id === "reg-day") { reg.day = +t.value; ctx.onChange(); }
      else if (t.id === "reg-hol") { reg.holiday = t.checked; ctx.onChange(); }
      else if (t.dataset && t.dataset.permit) {
        const id = t.dataset.permit;
        reg.permits = t.checked ? [...new Set(reg.permits.concat(id))] : reg.permits.filter((x) => x !== id);
        ctx.onChange();
      } else if (t.id === "reg-cust") { ui.cust = +t.value; render(ctx); }
      else if (t.id === "reg-veh") { ui.vehicle = t.value; render(ctx); }
      else if (t.id === "reg-time") { ui.time = t.value; render(ctx); }
    });
  }

  /** Called when a customer marker is clicked on the map. */
  function selectCustomer(i, quiet) {
    ui.cust = i;
    if (ctx) render(ctx);
    const el = document.getElementById("regulations");
    if (el && !quiet) el.scrollIntoView({ behavior: "smooth" });
  }

  window.CSTRegUI = { render, selectCustomer };
})();
