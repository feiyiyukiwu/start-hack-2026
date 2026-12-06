/* Consolidation card: how many customers share a vehicle, what that saves against one vehicle journey per customer,
 * the stop order of each tour (with the load left after every delivery) and the trade-off between time, cost and CO2.
 * All numbers come from the planner (js/routing/routing.js); nothing is estimated here. */
(function () {
  "use strict";
  const W = { time: 1, cost: 0, co2: 0 }; // sequence weights; default = shortest route time only (the earlier behaviour)
  let showAll = false;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const f = (x, d = 1) => (typeof x === "number" && isFinite(x) ? x.toLocaleString("en-CH", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/’/g, "'") : "–");
  const clock = (m) => { const r = Math.round(m); return String(Math.floor(r / 60) % 24).padStart(2, "0") + ":" + String(r % 60).padStart(2, "0"); }; // round first: 07:59.9 -> 08:00

  /** Weights as the planner receives them (all zero = time only). */
  function weights() {
    const s = W.time + W.cost + W.co2;
    return s > 0 ? { time: W.time, cost: W.cost, co2: W.co2 } : { time: 1, cost: 0, co2: 0 };
  }

  function summary(T, cap) {
    return { vehicles: T.vehicles, tours: T.tours, km: T.km, drive_h: T.drive_h, vehicle_h: T.vehicle_h, cost: T.cost_proxy, co2: T.co2_kg,
      util: T.tours > 0 && cap > 0 ? T.pallets / (T.tours * cap) : 0 };
  }

  function compareTable(cons) {
    const cap = cons.capacity_eup, b = summary(cons.before, cap), a = summary(cons.after, cap);
    const co2ok = cons.after.co2_known;
    const rows = [
      ["Vehicles (shifts)", b.vehicles, a.vehicles, 0, true],
      ["Vehicle journeys (tours)", b.tours, a.tours, 0, true],
      ["Distance, km", b.km, a.km, 1, true],
      ["Driving time, h", b.drive_h, a.drive_h, 1, true],
      ["Vehicle time incl. loading and stops, h", b.vehicle_h, a.vehicle_h, 1, true],
      ["Tour cost, CHF *", b.cost, a.cost, 0, true],
      ["CO₂, kg", co2ok ? b.co2 : NaN, co2ok ? a.co2 : NaN, 1, true],
      ["Average vehicle utilisation", b.util * 100, a.util * 100, 0, false, "%"],
    ];
    const body = rows.map(([label, x, y, d, lowerBetter, unit]) => {
      const gain = lowerBetter ? x - y : y - x;
      const cell = !isFinite(gain) ? "–" : gain > 1e-9 ? `<b class="consol-gain">${lowerBetter ? "−" : "+"}${f(Math.abs(gain), d)}${unit || ""}</b>` : '<span class="dim">no saving</span>';
      return `<tr><td>${esc(label)}</td><td class="num">${f(x, d)}${unit || ""}</td><td class="num">${f(y, d)}${unit || ""}</td><td class="num">${cell}</td></tr>`;
    }).join("");
    return `<div class="table-scroll"><table class="mini"><thead><tr><th></th><th class="num">One vehicle journey per customer</th><th class="num">Consolidated tours</th><th class="num">Change</th></tr></thead><tbody>${body}</tbody></table></div>
      <p class="fine">Both columns use the same customers, legal delivery windows, legal start time and streets. * Vehicle km and paid vehicle and driver hours of the tours only (planner estimate), not the full chain price. A saving is only shown when the calculated difference is positive.</p>`;
  }

  function tourRows(plan) {
    const rows = [];
    plan.fleets.forEach((fl) => fl.tours.forEach((t, ti) => {
      if (!t.metrics) return;
      rows.push({ fl, t, ti, vehicle: (t.vehicle || plan.vehicle).name });
    }));
    return rows;
  }

  function tourTable(plan) {
    const all = tourRows(plan);
    if (!all.length) return "";
    const multi = all.filter((r) => r.t.seq.length > 1).sort((x, y) => y.t.seq.length - x.t.seq.length || y.t.units - x.t.units);
    const shared = multi.length, single = all.length - shared;
    const list = (showAll ? all.slice().sort((x, y) => y.t.seq.length - x.t.seq.length) : multi.slice(0, 12));
    const body = list.map(({ fl, t, vehicle }) => {
      const m = t.metrics, names = t.seq.map((n, k) => `${k + 1}. ${esc(fl.nodes[n].name || "(no name)")} <small class="dim">(${f(fl.nodes[n].eup, 2)} pallets)</small>`).join(" → ");
      const pal = t.seq.reduce((a, n) => a + fl.nodes[n].eup, 0);
      const rem = m.remaining.map((x) => Math.round(x * 100) + "%").join(" → ");
      return `<tr><td>${esc(vehicle)}<br><small class="dim">leaves ${clock(t.depart)}</small></td><td>Hub → ${names} → Hub</td>
        <td class="num">${Math.round(m.load_start * 100)}%<br><small class="dim">${rem}</small></td><td class="num">${f(m.km, 1)}</td><td class="num">${f(m.drive_min, 0)}</td>
        <td class="num">${f(m.service_min + m.load_min, 0)}</td><td class="num">${f(m.cost, 0)}<br><small class="dim">${pal > 0 ? f(m.cost / pal, 1) : "–"} /pallet</small></td><td class="num">${m.co2 === null ? "–" : f(m.co2, 1)}<br><small class="dim">${m.co2 === null || !(pal > 0) ? "" : f(m.co2 / pal, 2) + " /pallet"}</small></td></tr>`;
    }).join("");
    return `<div class="hub-sec">${shared} tours serve several customers, ${single} serve one</div>
      <div class="table-scroll"><table class="mini consol-tours"><thead><tr><th>Vehicle</th><th>Route (road route on the map)</th><th class="num">Load at start<br><small>left after each stop</small></th><th class="num">km</th><th class="num">Drive min</th><th class="num">Load + stop min</th><th class="num">CHF *</th><th class="num">kg CO₂</th></tr></thead><tbody>${body}</tbody></table></div>
      <p class="fine"><button type="button" class="pg-tool" id="consol-all">${showAll ? "Show only the biggest shared tours" : "Show all " + all.length + " tours"}</button> Each stop shows its own pallets (every store has its own demand from the workbook; loads differ). Load = share of the vehicle's capacity. Capacity is not freed again after a delivery.</p>`;
  }

  /** Trade-off between the best stop orders of the biggest tour that has alternatives. */
  function tradeoff(plan) {
    let pick = null;
    for (const r of tourRows(plan)) if (r.t.alts && r.t.alts.count > 1 && (!pick || r.t.seq.length > pick.t.seq.length)) pick = r;
    if (!pick) return `<p class="fine">No tour has more than one legal stop order to compare.</p>`;
    const { fl, t } = pick, a = t.alts;
    const nm = (seq) => seq.map((n) => esc(fl.nodes[n].name || "(no name)")).join(" → ");
    const same = (x, y) => x && y && x.seq.join() === y.seq.join();
    const rows = [["Fastest", a.byTime], ["Cheapest", a.byCost], ["Lowest CO₂", a.byCo2], ["Chosen with the weights above", a.chosen]].filter((r) => r[1]);
    const body = rows.map(([label, x]) => `<tr><td>${label}</td><td>${nm(x.seq)}</td><td class="num">${f(x.time, 0)}</td><td class="num">${f(x.km, 1)}</td><td class="num">${f(x.cost, 0)}</td><td class="num">${x.co2 === null ? "–" : f(x.co2, 1)}</td></tr>`).join("");
    const one = same(a.byTime, a.byCost) && (!a.byCo2 || same(a.byTime, a.byCo2));
    return `<div class="hub-sec">Stop order trade-off on the tour with the most stops (${t.seq.length} stops, ${a.count} legal orders tested)</div>
      <div class="table-scroll"><table class="mini"><thead><tr><th></th><th>Order</th><th class="num">Route min</th><th class="num">km</th><th class="num">CHF *</th><th class="num">kg CO₂</th></tr></thead><tbody>${body}</tbody></table></div>
      <p class="fine">${one ? "One order is the best on time, cost and CO₂ here, so the weights do not change this tour." : "The orders differ: time, cost and CO₂ pull in different directions on this tour, so the weights decide."}</p>`;
  }

  function render(c) {
    const el = document.getElementById("consol-card");
    if (!el) return;
    const plan = c && c.plan;
    if (!plan || !plan.ok) { el.hidden = true; return; }
    el.hidden = false;
    const cons = plan.consolidation, T = plan.totals;
    const notes = [];
    if (T.co2_known === false) notes.push("CO₂ is not shown: emission inputs for this vehicle are missing.");
    if (T.unserved_stops > 0) notes.push(`${Math.round(T.unserved_stops)} stops could not be reached inside their legal window and are not in these tours.`);
    const un = plan.regulatory && plan.regulatory.unassigned ? plan.regulatory.unassigned.length : 0;
    if (un) notes.push(`${un} deliveries have no legal route for any vehicle and are flagged in the Regulations section; they are not in any tour.`);
    const head = cons
      ? `${Math.round(T.customer_stops)} customer deliveries share <b>${Math.round(cons.after.tours)}</b> vehicle journeys instead of ${Math.round(cons.before.tours)} separate ones (${Math.round(cons.after.vehicles)} vehicles instead of ${Math.round(cons.before.vehicles)}).`
      : "The before / after comparison is shown for the regulated, bundled plan with one vehicle type. With a mixed fleet or per-shipper tours, only the tours below are listed.";
    el.innerHTML = `<div class="card-eyebrow">Consolidation · several customers in one vehicle</div>
      <p class="fine" style="margin-top:0">${head} A customer joins a tour only if the same vehicle can legally reach it, the load fits, its delivery window still works and the tour needs less vehicle time than two separate trips.</p>
      ${notes.map((n) => `<p class="fine consol-note">${esc(n)}</p>`).join("")}
      ${cons ? compareTable(cons) : ""}
      <div class="hub-sec">Stop order weights</div>
      <div class="regctl">
        <label>Time <input type="number" min="0" step="0.1" id="cw-time" value="${W.time}" class="pg-name" style="width:70px"></label>
        <label>Cost <input type="number" min="0" step="0.1" id="cw-cost" value="${W.cost}" class="pg-name" style="width:70px"></label>
        <label>CO₂ <input type="number" min="0" step="0.1" id="cw-co2" value="${W.co2}" class="pg-name" style="width:70px"></label>
      </div>
      <p class="fine">Score of a stop order = time × normalised route time + cost × normalised cost + CO₂ × normalised CO₂ (each relative to the order the planner starts from). No weights are approved yet, so the default is route time only. Legal access, capacity and delivery windows are hard limits, never weighted.</p>
      ${tradeoff(plan)}
      ${tourTable(plan)}`;
    const upd = (id, key) => {
      const i = document.getElementById(id);
      if (i) i.addEventListener("change", () => { const v = parseFloat(i.value); W[key] = isFinite(v) && v >= 0 ? v : 0; if (c.onChange) c.onChange(); });
    };
    upd("cw-time", "time"); upd("cw-cost", "cost"); upd("cw-co2", "co2");
    const all = document.getElementById("consol-all");
    if (all) all.addEventListener("click", () => { showAll = !showAll; render(c); });
  }

  window.CSTConsol = { render, weights };
})();
