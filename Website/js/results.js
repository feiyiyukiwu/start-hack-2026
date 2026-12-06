/* Renders everything below the variables: KPIs, breakdown, time, sweeps, comparisons, operations, checks, revenue, pilot, inputs. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const chf = (v, d = 2) => (isFinite(v) ? v.toLocaleString("de-CH", { minimumFractionDigits: d, maximumFractionDigits: d }) : "–");
  const n0 = (v) => (isFinite(v) ? Math.round(v).toLocaleString("de-CH") : "–");
  const n1 = (v) => (isFinite(v) ? v.toLocaleString("de-CH", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "–");
  const clock = (h) => (isFinite(h) ? window.CSTRouting.fmtClock(h) : "–");
  const sign = (v, d = 2) => (v > 0 ? "+" : v < 0 ? "−" : "") + chf(Math.abs(v), d);

  const COLORS = {
    "Consolidation hub handling": "#5aa9ff",
    "Consolidation hub space + cooling": "#3a6ea8",
    "Road transport (truck tour)": "#f2a541",
    "Road service surcharges": "#c98a2f",
    "Off-hours": "#ff8a65",
    "Main haul M": "#b18cff",
    "Unloading CST container": "#64d8e8",
    "Load last-mile vehicle": "#3aa9b8",
    "Distribution hub space": "#2a9d8f",
    "Distribution hub cooling": "#1d6f66",
    "Distribution hub fixed operations": "#7a8aa8",
    "Last-mile tour": "#3dd6a0",
    "Last-mile vehicle km": "#2bb585",
    "Last-mile vehicle time": "#3dd6a0",
    "Last-mile driver": "#8eeac6",
    "Last-mile surcharges": "#c4f5e2",
    "Charging infrastructure": "#e8fff6",
    // emissions
    "Road truck": "#f2a541",
    "Consolidation hub cooling": "#3a6ea8",
    "Funicular main haul": "#b18cff",
    "Last-mile vehicle": "#3dd6a0",
  };

  function render(ctx) {
    const r = ctx.result;
    hero(ctx); kpis(ctx); breakdown(r); emissions(r); chainTime(ctx); sweeps(ctx); compareHub(ctx); compareBundle(ctx);
    ops(ctx); checks(ctx); warnings(ctx); wtp(ctx); pilot(ctx); inputs(ctx);
    const note = (r.policy ? "<b>Model estimates under stated assumptions.</b> See Regulations for legal checks. " : "") + (ctx.state.mode === "routed"
      ? `Last mile <b>routed on the map</b>: ${n0(ctx.plan && ctx.plan.ok ? ctx.plan.totals.customer_stops : 0)} customer stops, OSM street routes where available, priced with the CST rates. Direct urban routes use the edge hub as an entry proxy when available; trunk and hub costs remain estimates.`
      : "Last mile by the <b>team-sheet density formula</b> (stops, area, route constant), checked against the sheet in tests.html.");
    $("mode-note").innerHTML = note + (r.policy?.coverageDiffers ? "<br><b>Different scheduled demand:</b> Direct "+n1(r.policy.roadDelivered)+" / "+n1(r.policy.demand)+" EUP; CST "+n1(r.policy.pal)+" / "+n1(r.policy.demand)+" EUP. Cost and annual saving estimates are not a like-for-like comparison." : "");
  }

  function hero(ctx) {
    const r = ctx.result;
    $("hero-kpis").innerHTML = [
      ["road", "Direct truck", chf(r.road_cost), r.policy ? "CHF per pallet · "+n1(100*r.policy.roadDelivered/r.policy.demand)+"% scheduled" : "CHF per pallet"],
      ["cst", "CST chain", chf(r.cst_cost), `CHF per pallet · incl. M = ${chf(ctx.state.P.main_haul_price_chf_eup)}${r.policy ? " · "+n1(100*r.policy.pal/r.policy.demand)+"% scheduled" : ""}`],
      ["", "Max main-haul price", chf(r.m_max), "Estimated CHF per pallet the funicular may charge"],
      ["", "Annual saving", n0(r.annual_saving), `Projected CHF/year at ${n0(r.total_eup_per_day)} pallets/day${r.policy?.coverageDiffers ? " · different coverage" : ""}`],
    ].map(([c, l, v, s]) => `<div class="hero-kpi ${c}"><div class="label">${l}</div><div class="value">${v}</div><div class="sub">${s}</div></div>`).join("");
  }

  function kpis(ctx) {
    const r = ctx.result, M = ctx.state.P.main_haul_price_chf_eup;
    const head = r.m_max - M;
    $("kpis").innerHTML = [
      ["road", "Direct truck", chf(r.road_cost), "CHF / pallet"],
      ["cst", "CST chain", chf(r.cst_cost), "CHF / pallet"],
      [r.saving >= 0 ? "good" : "bad", "Saving with CST", sign(r.saving), `${sign(r.saving_pct * 100, 1)} % · ${r.verdict}`],
      [head >= 0 ? "good" : "bad", "M_max (break-even)", chf(r.m_max), `${sign(head)+" vs. your M = "+chf(M)}`],
      ["", "Lead time", `${n0(r.road_lead_time_h * 60)} / ${n0(r.cst_lead_time_h * 60)}`, "min per pallet · truck / CST"],
      ["", "Last delivery", `${clock(r.road_last_drop_clock_h)} / ${clock(r.cst_last_drop_clock_h)}`, "truck / CST · deadline " + clock(ctx.state.P.offhours_deadline_h)],
    ].map(([c, l, v, s]) => `<div class="kpi ${c}"><div class="label">${l}</div><div class="kpi-value">${v}</div><div class="sub">${s}</div></div>`).join("");
  }

  function breakdown(r) {
    const max = Math.max(r.road_cost, r.cst_cost, 1e-9);
    const bar = (bd) => Object.entries(bd).filter(([, v]) => v > 0).map(([k, v]) =>
      `<div class="bd-seg${k === "Main haul M" ? " m" : ""}" style="width:${(v / max * 100).toFixed(3)}%;background:${COLORS[k] || "#93a3bd"}" title="${esc(k)}: ${chf(v)} CHF"></div>`).join("");
    const leg = (title, bd) => `<div class="grp">${title}</div>` + Object.entries(bd).map(([k, v]) =>
      `<div><span class="swatch" style="background:${COLORS[k] || "#93a3bd"}"></span>${esc(k)}<b>${chf(v)}</b></div>`).join("");
    $("breakdown").innerHTML = `
      <div class="bd-row"><span class="who" style="color:var(--amber)">Direct truck</span><div class="bd-bar">${bar(r.road_breakdown)}</div><span class="tot">${chf(r.road_cost)}</span></div>
      <div class="bd-row"><span class="who" style="color:var(--mint)">CST chain</span><div class="bd-bar">${bar(r.cst_breakdown)}</div><span class="tot">${chf(r.cst_cost)}</span></div>
      <div class="bd-legend">${leg("Direct truck", r.road_breakdown)}${leg("CST chain", r.cst_breakdown)}</div>`;
  }

  function emissions(r) {
    const kg = (v) => (isFinite(v) ? v.toLocaleString("de-CH", { minimumFractionDigits: 3, maximumFractionDigits: 3 }) : "–");
    const max = Math.max(r.road_co2_kg, r.cst_co2_kg, 1e-9);
    const bar = (bd) => Object.entries(bd).filter(([, v]) => v > 0).map(([k, v]) =>
      `<div class="bd-seg" style="width:${(v / max * 100).toFixed(3)}%;background:${COLORS[k] || "#93a3bd"}" title="${esc(k)}: ${kg(v)} kg"></div>`).join("");
    const leg = (title, bd) => `<div class="grp">${title}</div>` + Object.entries(bd).map(([k, v]) =>
      `<div><span class="swatch" style="background:${COLORS[k] || "#93a3bd"}"></span>${esc(k)}<b>${kg(v)}</b></div>`).join("");
    $("emissions").innerHTML = `
      <div class="bd-row"><span class="who" style="color:var(--amber)">Direct truck</span><div class="bd-bar">${bar(r.road_co2_breakdown)}</div><span class="tot">${kg(r.road_co2_kg)}</span></div>
      <div class="bd-row"><span class="who" style="color:var(--mint)">CST chain</span><div class="bd-bar">${bar(r.cst_co2_breakdown)}</div><span class="tot">${kg(r.cst_co2_kg)}</span></div>
      <p class="fine">${r.policy && !r.policy.comparable ? "Emission estimates on different or unverified delivery plans; no verified annual saving." : `CST emits <b>${chf(Math.abs(r.co2_saving_pct) * 100, 0)} %</b> ${r.co2_saving_pct >= 0 ? "less" : "more"} per pallet · ${n0(r.annual_co2_saving_t)} t CO<sub>2</sub>-eq saved per year`} · vehicle-km per pallet: truck ${chf(r.road_km_per_pallet)}, last mile ${chf(r.lm_km_per_pallet)}.
      Diesel van and Zurich electricity factors: <b>CST</b> data pack (mobitool, ewz). Other vehicles (energy per km × factor + production) and funicular energy: <b>ASSUMPTION</b>, to replace with mobitool v3.1.</p>
      <div class="bd-legend">${leg("Direct truck", r.road_co2_breakdown)}${leg("CST chain", r.cst_co2_breakdown)}</div>`;
  }

  function chainTime(ctx) {
    const r = ctx.result, P = ctx.state.P, d = r.detail;
    const rv = window.CST_DATA.vehicles[ctx.state.sc.road_vehicle];
    const loadMin = (e) => P.loading_fixed_min + e * P.loading_per_eup_min;
    const roadParts = [
      ["Loading", loadMin(d.eup_road), "#3a6ea8"],
      ["Motorway to city", P.road_main_distance_km / P.road_access_speed_kmh * 60, "#f2a541"],
      ["City access", P.road_edge_to_centre_km / rv.city_kmh * 60, "#c98a2f"],
      ["Half the delivery tour", r.road_lead_time_h * 60 - loadMin(d.eup_road) - d.road_transport_h * 60, "#ff8a65"],
    ];
    const cstParts = [
      ["Handling", P.handling_min_per_step, "#5aa9ff"],
      ["Induction", P.induction_min, "#3a6ea8"],
      ["Funicular", d.funicular_h * 60, "#b18cff"],
      ["Transfer", P.container_transfer_min, "#64d8e8"],
      ["Dwell at hub", P.dwell_min, "#2a9d8f"],
      ["Last mile (avg.)", r.cst_lead_time_h * 60 - d.cst_pre_h * 60, "#3dd6a0"],
    ];
    const total = Math.max(r.road_lead_time_h, r.cst_lead_time_h) * 60 || 1;
    const bar = (parts) => parts.filter((p) => p[1] > 0).map(([l, v, c]) => `<div class="bd-seg" style="width:${(v / total * 100).toFixed(3)}%;background:${c}" title="${l}: ${n0(v)} min"></div>`).join("");
    const leg = (parts) => parts.map(([l, v, c]) => `<div><span class="swatch" style="background:${c}"></span>${l}<b>${n0(v)} min</b></div>`).join("");
    $("chain-time").innerHTML = `
      <div class="bd-row"><span class="who" style="color:var(--amber)">Direct truck</span><div class="bd-bar">${bar(roadParts)}</div><span class="tot">${n0(r.road_lead_time_h * 60)} min</span></div>
      <div class="bd-row"><span class="who" style="color:var(--mint)">CST chain</span><div class="bd-bar">${bar(cstParts)}</div><span class="tot">${n0(r.cst_lead_time_h * 60)} min</span></div>
      <div class="bd-legend"><div class="grp">Direct truck</div>${leg(roadParts)}<div class="grp">CST chain</div>${leg(cstParts)}</div>
      <p class="fine">Lead time = from loading at the hub to the average delivery. Last-mile km per pallet: <b>${chf(r.lm_km_per_pallet)}</b> · vehicle minutes per pallet: <b>${n1(r.lm_vehicle_min_per_pallet)}</b>.
      The CST chain can start earlier because goods wait at the urban hub overnight: last CST delivery ${clock(r.cst_last_drop_clock_h)} vs. truck ${clock(r.road_last_drop_clock_h)}.</p>`;
  }

  function sweeps(ctx) {
    const box = $("sweeps");
    if (!box.children.length) {
      box.innerHTML = ctx.sweeps.map((s, i) => `<div class="chart"><h5>${esc(s.title)}</h5><div id="sw-${i}"></div><div class="be" id="sw-be-${i}"></div></div>`).join("");
    }
    const M = ctx.state.P.main_haul_price_chf_eup;
    ctx.sweeps.forEach((s, i) => {
      window.CSTCharts.lineChart($("sw-" + i), { xs: s.xs, ys: s.ys, x0: s.x0, y0: s.y0, ref: M, xFmt: s.xFmt });
      const cr = window.CSTCharts.crossings(s.xs, s.ys, M);
      let txt;
      if (!cr.length) txt = s.ys.every((y) => !(y < M)) ? "CST wins over the whole range" : "Truck wins over the whole range";
      else if (cr.length <= 2) txt = cr.map(([x, dir]) => `CST ${dir === "up" ? "wins from" : "loses from"} <b>${(+x.toPrecision(3)).toLocaleString("de-CH")}</b> ${s.unit}`).join(" · ");
      else {
        const wins = s.ys.filter((y) => y >= M).length;
        let best = 0;
        s.ys.forEach((y, k) => { if (y > s.ys[best]) best = k; });
        txt = `CST wins on <b>${Math.round(wins / s.ys.length * 100)} %</b> of this range; best at <b>${(+s.xs[best].toPrecision(3)).toLocaleString("de-CH")}</b> ${s.unit}. The saw-tooth comes from whole stops per tour.`;
      }
      $("sw-be-" + i).innerHTML = txt;
    });
  }

  function cmpCol(title, r, on, extra) {
    if (!r || !r.ok) return `<div class="cmp-col"><h4>${title}</h4><div class="row">${esc((r && r.errors || ["not available"]).join("; "))}</div></div>`;
    return `<div class="cmp-col${on ? " on" : ""}"><h4>${title}${on ? ' <span class="badge cst">CURRENT</span>' : ""}</h4>
      <div class="big${r.m_max < 0 ? " neg" : ""}">${chf(r.m_max)}</div><div class="row"><span>M<sub>max</sub>, CHF per pallet</span></div>
      <div class="row">CST chain<b>${chf(r.cst_cost)} CHF</b></div>
      <div class="row">Last mile km / pallet<b>${chf(r.lm_km_per_pallet)}</b></div>
      <div class="row">Vehicles · tours<b>${n0(r.lm_vehicles)} · ${n0(r.lm_tours_per_day)}</b></div>
      ${extra || ""}</div>`;
  }

  function compareHub(ctx) {
    const c = ctx.cmpHub, cur = ctx.state.sc.hub_location;
    const P = ctx.state.P;
    const rentRow = (loc) => `<div class="row">Rent<b>${loc === "City edge" ? P.rent_dist_hub_city_edge : P.rent_dist_hub_inner_city} CHF/m²·y</b></div>`;
    const a = c["Inner city"], b = c["City edge"];
    let note = "";
    if (a && b && a.ok && b.ok && (!a.policy || a.policy.comparable) && (!b.policy || b.policy.comparable)) {
      const better = a.m_max >= b.m_max ? "inner-city" : "city-edge";
      note = `<div class="cmp-note">The <b>${better}</b> hub leaves ${chf(Math.abs(a.m_max - b.m_max))} CHF/pallet more room for the main haul. ` +
        (better === "inner-city" ? "Cheaper rent at the edge does not make up for the longer last-mile tours." : "Cheaper rent at the edge outweighs the longer last-mile tours.") + "</div>";
    }
    const WB = window.CST_DATA.workbook, sel = ctx.state.hubSel || {};
    const hubName = (cat, fallback) => {
      const h = WB && WB.hubs.find((x) => x.id === sel[cat]);
      return h ? `${cat} · ${h.name.replace(/\s*\(.*$/, "")}` : fallback;
    };
    $("cmp-hub").innerHTML = `<div class="cmp">${cmpCol(hubName("Inner city", "Inner city"), a, cur === "Inner city", rentRow("Inner city"))}${cmpCol(hubName("City edge", "City edge"), b, cur === "City edge", rentRow("City edge"))}</div>${note}`;
  }

  function compareBundle(ctx) {
    const c = ctx.cmpBundle;
    if (!c) { $("cmp-bundle").innerHTML = '<p class="fine">Set more than one shipper (N &gt; 1) to compare bundling.</p>'; return; }
    $("cmp-bundle").innerHTML = `<div class="cmp">${cmpCol(c.aTitle, c.a, c.aOn)}${cmpCol(c.bTitle, c.b, !c.aOn)}</div>
      <div class="cmp-note">${c.note}</div>`;
  }

  function ops(ctx) {
    const r = ctx.result, P = ctx.state.P, d = r.detail, plan = ctx.plan;
    const routed = ctx.state.mode === "routed" && plan && plan.ok;
    const T = routed ? plan.totals : null;
    const rv = window.CST_DATA.vehicles[ctx.state.sc.road_vehicle], lv = window.CST_DATA.vehicles[ctx.state.sc.lm_vehicle];
    const staffShifts = r.hub_staff_hours_per_day / P.max_shift_h;
    const rows = [
      ["Vehicle", esc(rv.name), esc(lv.name)],
      ["Scheduled pallets / demand", r.policy ? n1(r.policy.roadDelivered)+" / "+n1(r.policy.demand) : n0(r.total_eup_per_day), r.policy ? n1(r.policy.pal)+" / "+n1(r.policy.demand) : n0(r.total_eup_per_day)],
      ["Stops per day", n0(r.total_eup_per_day / d.drop_road), n0(r.stops_per_day_cst)],
      ["Pallets per stop", chf(d.drop_road), chf(routed ? T.pallets / T.stops : d.drop_cst)],
      ["Roll containers per stop (1 EUP = 2, CST)", chf(d.drop_road * 2, 1), chf((routed ? T.pallets / T.stops : d.drop_cst) * 2, 1)],
      ["Tours per day", n0(r.road_tours_per_day), n0(r.lm_tours_per_day)],
      ["Vehicles (shifts ≤ " + P.max_shift_h + " h)", n0(r.road_vehicles), n0(r.lm_vehicles)],
      ["Load factor", n0(r.road_utilisation * 100) + " %", n0(r.lm_utilisation * 100) + " %"],
      ["Start of tours", clock(d.road_start_h), clock(d.lm_start)],
      ["Last delivery", clock(r.road_last_drop_clock_h), clock(r.cst_last_drop_clock_h)],
      ["Km per pallet", chf(r.road_km_per_pallet), chf(r.lm_km_per_pallet)],
      ["Driver hours per day", r.policy ? n1(r.policy.roadHours) : n1(r.road_tours_per_day * d.h_road), r.policy ? n1(r.policy.cstHours) : routed ? n1(T.driver_h) : n1(r.lm_tours_per_day * d.h_lm)],
      ["Hub staff (handling)", "–", `${n0(r.hub_staff_hours_per_day)} h/day ≈ ${n0(Math.ceil(staffShifts))} shifts`],
    ];
    const windowsTxt = routed ? Object.entries(windowShares(plan)).map(([e, s]) => `${n0(s * 100)} % by ${clock(+e)}`).join(" · ") : "";
    $("ops").innerHTML = `<div class="ops-grid"><div><table><thead><tr><th></th><th class="num" style="color:var(--amber)">Direct truck</th><th class="num" style="color:var(--mint)">CST last mile</th></tr></thead>
      <tbody>${rows.map(([l, a, b]) => `<tr><td>${l}</td><td class="num">${a}</td><td class="num">${b}</td></tr>`).join("")}</tbody></table></div>
      <div>${dayStory(ctx)}${routed ? `<p class="fine">Delivery windows of today's stops: ${windowsTxt}. ${plan.fleetCount > 1 ? `Unbundled: ${plan.fleetCount} separate fleets; the chart shows shipper 1.` : ""}</p>` : ""}</div></div>`;
    if (routed) {
      const marks = [{ h: P.hgv_night_ban_end_h, label: "HGV ban ends", color: "#93a3bd" }, { h: P.offhours_deadline_h, label: "07:00 gastro deadline", color: "#3dd6a0" }];
      window.CSTCharts.gantt($("gantt"), { fleet: plan.fleets[0], lo: 3, hi: 12, marks, clockMin: ctx.clockMin });
      $("gantt").insertAdjacentHTML("beforeend", `<div class="gantt-legend">${Object.entries(window.CSTCharts.WINDOW_COLORS).map(([e, c]) =>
        `<span><span class="swatch" style="background:${c}"></span>tour for window ending ${clock(+e)}</span>`).join("")}<span><span class="swatch" style="background:#3b4a68"></span>loading at the hub</span></div>`);
      $("gantt").className = "gantt";
    } else {
      $("gantt").innerHTML = '<p class="fine">Switch the last-mile model to "Routed on the map" to see every vehicle\'s shift.</p>';
    }
  }

  function windowShares(plan) {
    const out = {};
    for (const [e, s] of plan.totals.window_mix) out[e] = s;
    return out;
  }

  function dayStory(ctx) {
    const r = ctx.result, P = ctx.state.P, d = r.detail;
    const lmStart = d.lm_start;
    const fun = d.funicular_h;
    const arrive = lmStart - P.dwell_min / 60;
    const steps = [
      [clock(arrive - fun - (P.induction_min + P.handling_min_per_step) / 60), "Consolidation hub: pallets handled and inducted into CST containers"],
      [clock(arrive - fun), `Funicular departs: ${P.funicular_distance_km} km at ${P.funicular_speed_kmh} km/h (${n0(fun * 60)} min)`],
      [clock(arrive), "Containers arrive at the urban hub, transfer and buffer overnight"],
      [clock(lmStart), `Last-mile vehicles load and leave (${esc(ctx.state.sc.lm_vehicle)})`],
      [clock(P.offhours_deadline_h), "Gastronomy window closes; retail windows run until 09:00–11:00"],
      [clock(r.cst_last_drop_clock_h), "Last CST delivery of the day"],
      [clock(d.road_start_h), `For comparison: direct trucks leave the consolidation hub (${P.road_main_distance_km} km by road)`],
      [clock(r.road_last_drop_clock_h), "Last direct-truck delivery"],
    ].sort((a, b) => a[0].localeCompare(b[0]));
    return `<table><thead><tr><th>Clock</th><th>A typical morning</th></tr></thead><tbody>${steps.map(([t, s]) => `<tr><td class="num" style="font-family:var(--mono)">${t}</td><td>${s}</td></tr>`).join("")}</tbody></table>`;
  }

  function checks(ctx) {
    const r = ctx.result;
    const items = Object.entries(r.checks).map(([k, v]) => {
      const ok = v.startsWith("OK");
      return `<div class="check ${ok ? "ok" : "warn"}"><span class="ic">${ok ? "✓" : "!"}</span><div><b>${esc(k)}</b> <span class="why">· ${esc(v)}</span></div></div>`;
    });
    const w = r.road_windows;
    if (w) {
      const ok = w.missed < 0.5;
      items.push(`<div class="check ${ok ? "ok" : "warn"}"><span class="ic">${ok ? "✓" : "!"}</span><div><b>Direct trucks vs. customer windows</b> <span class="why">· ${n0(w.missed)} of ${n0(w.deliveries)} deliveries late with today's trucks; to meet every window: ${n0(w.trucks_needed)} trucks (${sign(w.extra_trucks, 0)}) at ${chf(w.cost_per_pallet)} CHF/pallet.
        ${w.impossible.length ? `Windows closing at ${w.impossible.map((x) => clock(x[0])).join(", ")} cannot be reached at all: the first truck arrives ${clock(w.impossible[0][2])} (night ban + main haul).` : ""}</span></div></div>`);
    }
    $("checks").innerHTML = `<div class="checks">${items.join("")}</div>`;
  }

  function warnings(ctx) {
    const list = [...ctx.result.warnings, ...(ctx.extraNotes || [])];
    $("warnings").innerHTML = list.length ? `<div class="warns">${list.map((w) => `<div>${esc(w)}</div>`).join("")}</div>` : '<p class="fine">No warnings.</p>';
  }

  function wtp(ctx) {
    const W = ctx.wtp, box = $("wtp");
    if (!box.dataset.built) {
      box.dataset.built = "1";
      box.innerHTML = `<p class="fine" style="margin-top:0"><span class="badge asm">ASSUMPTION</span> ${esc(window.CST_CONTENT.WTP_SOURCE)}. Every cell is editable. Tick the services the hub offers.</p>
        <div class="table-scroll" style="max-height:none"><table class="wtp-table"><thead><tr><th>Who pays</th>${W.services.map((s, j) => `<th class="num"><label><input type="checkbox" data-svc="${j}" ${W.offered[j] ? "checked" : ""}> ${esc(s.label)}</label></th>`).join("")}<th class="num">Uptake</th><th class="num">CHF / pallet</th></tr></thead>
        <tbody>${W.payers.map((p, i) => `<tr><td><span class="wtp-side">${p.side}</span><br>${esc(p.label)}</td>${p.values.map((v, j) => `<td class="num"><input type="number" step="0.1" data-p="${i}" data-s="${j}" value="${v}"></td>`).join("")}
          <td class="num"><input type="number" step="0.05" data-p="${i}" data-u="1" value="${p.uptake}"></td><td class="num" id="wtp-row-${i}"></td></tr>`).join("")}</tbody></table></div>
        <div class="streams" id="streams">${W.streams.map((s, k) => `<div class="s"><span>${esc(s.label)}</span><input type="number" step="0.1" data-k="${k}" value="${s.chf_per_pallet}" style="width:80px;text-align:right"> CHF / pallet</div>`).join("")}</div>
        <div class="wtp-summary" id="wtp-summary"></div>`;
      box.addEventListener("input", (e) => {
        const t = e.target, x = Number(String(t.value).replace(",", "."));
        if (t.dataset.svc !== undefined) { W.offered[+t.dataset.svc] = t.checked; ctx.onWtp(); return; }
        if (!isFinite(x) || t.value === "") { t.classList.add("bad"); return; }
        t.classList.remove("bad");
        if (t.dataset.u) W.payers[+t.dataset.p].uptake = Math.max(0, Math.min(1, x));
        else if (t.dataset.s !== undefined) W.payers[+t.dataset.p].values[+t.dataset.s] = x;
        else if (t.dataset.k !== undefined) W.streams[+t.dataset.k].chf_per_pallet = x;
        ctx.onWtp();
      });
      box.addEventListener("change", (e) => { if (e.target.dataset.svc !== undefined) { W.offered[+e.target.dataset.svc] = e.target.checked; ctx.onWtp(); } });
    }
    const rev = wtpRevenue(W);
    W.payers.forEach((p, i) => { $("wtp-row-" + i).innerHTML = `<b>${chf(rev.rows[i])}</b>`; });
    const r = ctx.result;
    const total = rev.shipper + rev.receiver + rev.streams;
    $("wtp-summary").innerHTML = [
      ["Service revenue", chf(rev.shipper + rev.receiver), `shippers ${chf(rev.shipper)} + receivers ${chf(rev.receiver)} CHF/pallet`],
      ["Extra revenue streams", chf(rev.streams), "CHF per pallet"],
      ["M_max incl. revenue", chf(r.m_max + total), `vs. ${chf(r.m_max)} on cost alone: room for the funicular price`],
    ].map(([l, v, s]) => `<div class="kpi ${l.startsWith("M_max") ? (r.m_max + total >= ctx.state.P.main_haul_price_chf_eup ? "good" : "bad") : ""}"><div class="label">${l}</div><div class="kpi-value">${v}</div><div class="sub">${s}</div></div>`).join("");
  }

  /** Revenue per pallet: per payer, uptake × sum of offered services; shippers and receivers averaged separately. */
  function wtpRevenue(W) {
    const rows = W.payers.map((p) => p.uptake * p.values.reduce((s, v, j) => s + (W.offered[j] ? v : 0), 0));
    const avg = (side) => { const xs = W.payers.map((p, i) => [p, rows[i]]).filter(([p]) => p.side === side).map((x) => x[1]); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; };
    return { rows, shipper: avg("Shipper"), receiver: avg("Receiver"), streams: W.streams.reduce((s, x) => s + x.chf_per_pallet, 0) };
  }

  function pilot(ctx) {
    const PI = window.CST_CONTENT.PILOT, r = ctx.result, P = ctx.state.P;
    const plan = ctx.plan;
    const volume = ctx.state.mode === "routed" && plan && plan.ok ? plan.totals.volume_eup : r.total_eup_per_day;
    const pallets = volume * PI.share;
    const days = P.operating_days_per_year / 12 * PI.months;
    const cstCost = r.cst_cost * pallets * days, roadCost = r.road_cost * pallets * days;
    const hubArea = Math.max(P.hub_min_area_m2, P.hub_m2_per_eup_day * pallets);
    const veh = Math.max(1, Math.ceil(r.lm_vehicles * PI.share));
    $("pilot").innerHTML = `<p class="fine" style="margin-top:0"><span class="badge asm">ASSUMPTION</span> ${esc(PI.source)}.</p><div class="pilot">
      <div><h4>Where, how long, how big</h4><p style="color:var(--muted);font-size:13.5px;margin:0 0 10px">${esc(PI.area)}</p>
        <div class="pfig">Duration<b>${PI.months} months (${n0(days)} operating days)</b></div>
        <div class="pfig">Share of district demand<b>${n0(PI.share * 100)} % · ${n1(pallets)} pallets/day</b></div>
        <div class="pfig">Last-mile vehicles<b>≈ ${veh} × ${esc(ctx.state.sc.lm_vehicle)}</b></div>
        <div class="pfig">Urban hub area<b>${n0(hubArea)} m²</b></div>
        <div class="pfig">Operating cost, CST chain<b>${n0(cstCost)} CHF</b></div>
        <div class="pfig">Same pallets by direct truck<b>${n0(roadCost)} CHF</b></div>
        <div class="pfig">Difference over the pilot<b style="color:${roadCost >= cstCost ? "var(--mint)" : "var(--amber)"}">${sign(roadCost - cstCost, 0)+" CHF (estimate)"}</b></div></div>
      <div><h4>Partners</h4><ul>${PI.partners.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>
      <div><h4>KPIs</h4><ul>${PI.kpis.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div></div>`;
  }

  function inputs(ctx) {
    const D = window.CST_DATA, st = ctx.inputsFilter || { q: "", o: "" };
    const rows = [];
    for (const [n, p] of Object.entries(D.params)) {
      const v = ctx.state.P[n], mod = Math.abs(v - p.value) > 1e-12;
      if (st.o === "mod" ? !mod : st.o && p.origin !== st.o) continue;
      if (st.q && !(n + " " + p.source + " " + p.note).toLowerCase().includes(st.q)) continue;
      rows.push(`<tr class="${mod ? "mod" : ""}"><td><code>${n}</code></td><td><span class="badge ${p.origin === "CST" ? "cst" : "asm"}">${p.origin}</span></td>
        <td class="num">${window.CSTControls.fmtNum(v)}</td><td class="num">${window.CSTControls.fmtNum(p.value)}</td><td>${esc(p.unit)}</td><td class="src">${esc(p.source)}${p.note ? "<br><i>" + esc(p.note) + "</i>" : ""}</td></tr>`);
    }
    if (st.o !== "mod") {
      for (const v of Object.values(D.vehicles)) {
        if (st.o && v.rate_origin !== st.o) continue;
        if (st.q && !(v.name + " vehicle").toLowerCase().includes(st.q)) continue;
        rows.push(`<tr><td><code>vehicle: ${esc(v.name)}</code></td><td><span class="badge ${v.rate_origin === "CST" ? "cst" : "asm"}">${v.rate_origin}</span></td>
          <td class="num" colspan="2">${v.payload_t} t · ${v.variable_chf_km} CHF/km · ${v.fixed_chf_h} CHF/h</td><td>rates</td><td class="src">${esc(v.rate_source)}<br><i>capacity, speed, flags: ${esc(v.source)}</i></td></tr>`);
      }
    }
    $("inputs-table").innerHTML = `<thead><tr><th>Name</th><th>Origin</th><th class="num">Value</th><th class="num">Base</th><th>Unit</th><th>Source · note</th></tr></thead><tbody>${rows.join("") || '<tr><td colspan="6" class="fine">Nothing matches.</td></tr>'}</tbody>`;
  }

  function live(r, M) {
    if (!r || !r.ok) {
      for(const id of ["live-road","live-cst","live-mmax"]) $(id).textContent="–";
      $("hero-kpis").innerHTML='<p class="fine">No priced current plan. See Regulations.</p>';
      $("live-verdict").textContent = "No priced plan"; $("live-verdict").className = "verdict err";
      return;
    }
    $("live-road").textContent = chf(r.road_cost);
    $("live-cst").textContent = chf(r.cst_cost);
    $("live-mmax").textContent = chf(r.m_max);
    const v = $("live-verdict");
    
    v.textContent = r.verdict === "CST cheaper" ? `CST cheaper by ${chf(r.saving)}` : r.verdict === "Road cheaper" ? `Truck cheaper by ${chf(-r.saving)}` : "Equal";
    if(r.policy) v.textContent += r.policy.coverageDiffers ? " (est. · different coverage)" : " (est.)";
    v.className = "verdict " + (r.saving > 0.005 ? "win" : r.saving < -0.005 ? "lose" : "");
  }

  window.CSTResults = { render, live, wtpRevenue, chf, clock };
})();
