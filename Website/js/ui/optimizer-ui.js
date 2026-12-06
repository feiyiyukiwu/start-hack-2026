/* Route optimiser card: switch, fleet, parameters, how the algorithm works (with the live numbers), the learning curve,
 * one row per vehicle type and one row per delivery (load carriers, vehicle, window, arrival, effort, why).
 * Every number comes from js/routing/optimizer.js; nothing is estimated here. */
(function () {
  "use strict";
  const ui = { filter: "all", all: false, sort: "per" };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const f = (x, d = 1) => (typeof x === "number" && isFinite(x) ? x.toLocaleString("en-CH", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/’/g, "'") : "–");
  const clock = (m) => { // round to the minute first, so 07:59.9 reads 08:00 (not 07:00)
    if (typeof m !== "number" || !isFinite(m)) return "–";
    const r = Math.round(m);
    return String(Math.floor(r / 60) % 24).padStart(2, "0") + ":" + String(r % 60).padStart(2, "0");
  };
  const hh = (h) => clock(h * 60);
  const short = (n) => String(n || "").replace("Delivery van", "Van").replace(", electric", " e").replace(", diesel", " diesel");
  const carrierText = (d) => [d.pallets ? `${d.pallets} euro-pallet${d.pallets > 1 ? "s" : ""}` : "", d.rolls ? `${d.rolls} roll container${d.rolls > 1 ? "s" : ""}` : ""].filter(Boolean).join(" + ") || "–";

  /** Rounds of the learning pass plus, when the legal audit closed streets and the day was planned again, the rounds of that re-check. */
  function rounds(rep) {
    if (!rep.learnedIn) return rep.history;
    const a = rep.learnedIn.history.map((h) => Object.assign({}, h, { final: false, best: false, label: h.final ? h.label + " (before the legal check of every street)" : h.label }));
    return a.concat(rep.history.map((h) => Object.assign({}, h, { round: a.length + h.round, label: "Legal re-check: " + h.label })));
  }
  /** Learned numbers come from the learning pass (a re-check keeps the plan and does not learn again). */
  const learnedVehicles = (rep) => (rep.learnedIn ? rep.learnedIn.vehicles : rep.vehicles);

  function curve(hist) {
    const pts = hist.filter((h) => isFinite(h.per));
    if (pts.length < 2) return "";
    const W = 560, H = 150, L = 48, B = 26, T = 10, Rt = 12;
    const ys = pts.map((h) => h.per), lo = Math.min(...ys), hi = Math.max(...ys), pad = (hi - lo) * 0.15 || hi * 0.05 || 1;
    const y0 = lo - pad, y1 = hi + pad, n = hist.length - 1 || 1;
    const X = (r) => L + (W - L - Rt) * r / n, Y = (v) => T + (H - T - B) * (1 - (v - y0) / (y1 - y0));
    let bestSoFar = Infinity;
    const run = pts.filter((h) => !h.final).map((h) => { if (h.unserved <= 1e-6) bestSoFar = Math.min(bestSoFar, h.per); return [h.round, bestSoFar]; }).filter((p) => isFinite(p[1]));
    const line = pts.map((h) => `${X(h.round).toFixed(1)},${Y(h.per).toFixed(1)}`).join(" ");
    const bestLine = run.map(([r, v]) => `${X(r).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
    const ticks = [y0 + pad, (y0 + y1) / 2, y1 - pad].map((v) => `<text x="${L - 6}" y="${Y(v) + 3}" text-anchor="end">${f(v, 1)}</text><line x1="${L}" x2="${W - Rt}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/>`).join("");
    const dots = pts.map((h) => `<circle cx="${X(h.round)}" cy="${Y(h.per)}" r="${h.best || h.final ? 5 : 3.5}" class="${h.unserved > 1e-6 ? "bad" : h.final ? "final" : h.best ? "best" : "pt"}"><title>${h.final ? "Final plan, routed in full" : "Round " + h.round}: ${f(h.per, 2)} CHF/pallet${h.unserved > 1e-6 ? ", " + f(h.unserved, 1) + " pallets not served" : ""}</title></circle>`).join("");
    const xt = hist.map((h) => `<text x="${X(h.round)}" y="${H - 8}" text-anchor="middle">${h.round}</text>`).join("");
    return `<svg class="opt-curve" viewBox="0 0 ${W} ${H}" role="img" aria-label="Learning curve: tour cost per pallet by round">${ticks}
      <polyline points="${bestLine}" class="bestline"/><polyline points="${line}" class="line"/>${dots}${xt}
      <text x="${W - Rt}" y="${T + 2}" text-anchor="end" class="lab">CHF / pallet (tour cost)</text></svg>`;
  }

  function steps(rep, plan) {
    const ds = rep.deliveries, pal = ds.filter((d) => d.pallets > 0).length, roll = ds.filter((d) => d.pallets === 0).length;
    const Q = rep.params, lv = learnedVehicles(rep), used = rep.vehicles.filter((v) => v.used).map((v) => lv.find((x) => x.name === v.name) || v);
    const all = rounds(rep), ms = rep.ms + (rep.learnedIn ? rep.learnedIn.ms : 0), groups = rep.routedGroups + (rep.learnedIn ? rep.learnedIn.routedGroups : 0);
    return `<ol class="opt-steps">
      <li><b>Profile every delivery.</b> ${ds.length} deliveries. Pallets decide the load carrier: from ${f(Q.opt_pallet_from_eup, 1)} EUP whole euro-pallets
        (a rest up to half a pallet goes in a roll container), below that roll containers (1 EUP = 2 roll containers, CST). Here: ${pal} deliveries with euro-pallets, ${roll} with roll containers only.
        The carriers set the floor space, the weight and the unloading time (${f(Q.opt_unload_min_per_pallet, 1)} min per euro-pallet, ${f(Q.opt_unload_min_per_roll, 1)} min per roll container, plus the fixed stop time).
        For every vehicle type: may it legally reach the address, in which time window, and how long is the drive from the hub on its own legal streets.</li>
      <li><b>Estimate the effort</b> of every delivery on every vehicle type, in CHF per pallet:
        <code>(hub round trip ÷ k + detour to the nearest neighbour × (1 − 1/k) + unloading + loading) × CHF/h + km × CHF/km</code>.
        k = how many deliveries share the tour: the smallest of the learned stops per tour, how many stops fit before its window closes, and how many such drops fit in the vehicle.
        Big drops make k small on a van (each drop needs its own trip), so they go on a truck; small drops are cheapest on a van or bike. A vehicle that cannot arrive before the window closes, may not enter the street,
        cannot take a euro-pallet (bike) or is too heavy for a living street is not an option.
        ${rep.street && rep.street.on ? `Street rule (ASSUMPTION): ${rep.street.lightOnly} addresses on living streets or service roads get light vehicles only; ${rep.street.bay} stores there with at least ${f(Q.opt_street_rule_exempt_eup, 1)} EUP a day are treated as having a truck loading bay and stay open to trucks.` : ""}</li>
      <li><b>Assign</b> each delivery to its cheapest vehicle type.</li>
      <li><b>Route</b> each vehicle type with the street router: tours per delivery window, nearest neighbour + 2-opt, merge and relocate while vehicle time falls,
        every leg on the streets that are legal at that minute (waiting for a street that opens soon when that helps), leaving as late as the windows allow, tours chained into driver shifts.</li>
      <li><b>Learn.</b> Measure what every delivery really costs in its tour (its own legs and stop, plus a share of loading and the way back; all francs of the plan are attributed).
        Move the learned numbers towards what the tours showed (learning rate ${f(Q.opt_learning_rate, 2)}): ${used.map((v) => `${esc(short(v.name))} ${f(v.start.stops, 1)} → ${f(v.learned.stops, 1)} stops per tour, detour ${f(v.start.detour, 2)} → ${f(v.learned.detour, 2)}, calibration ${f(v.start.calib, 2)} → ${f(v.learned.calib, 2)}`).join("; ")}.
        The calibration is real cost ÷ estimated cost of the type's deliveries: it catches what the formula leaves out (paid minimum shifts, waiting for windows, part-full tours).
        Then move the deliveries that would be at least ${f(Q.opt_switch_margin * 100, 0)} % cheaper on another vehicle type, biggest saving first, at most ${f(Q.opt_max_move_share * 100, 0)} % per round.</li>
      <li><b>Repeat and keep the best plan</b>: every delivery served first, then the lowest cost per pallet. A round that does not improve halves the number of moves of the next one (the learning rate decays); after ${f(Q.opt_patience, 0)} rounds in a row without a better plan the loop stops early, as when training a model.
        It starts from the best of several starting plans: today's rule, every vehicle type once as the backbone, and the effort estimate (a truck only pays with enough deliveries, which single moves cannot build up).
        Round 0 is today's rule. At the end the best learned plan and today's rule are both routed in full (tours merged, stops relocated) and the cheaper one is used, so the result is never worse than today. This run: ${all.length} rounds, ${groups} vehicle groups routed, ${f(ms, 0)} ms. Stopped: ${esc(rep.learnedIn ? rep.learnedIn.stopReason : rep.stopReason)}.
        ${rep.learnedIn ? "Then the legal audit checked every street at the minute the vehicle is on it, closed the streets that were not allowed then, and the learned plan was routed again on the streets that stay open." : ""}</li>
    </ol>`;
  }

  /** Quick plan: today's rule was only routed on the quick router, so the saving is measured on that router (same router on both
   *  sides); the plan's own figure is the final, fully routed one. */
  function quickKpis(rep) {
    const first = rep.learnedIn || rep, b = first.baseline, q = first.learnedQuick, a = rep.best;
    const sav = b && q && isFinite(b.per) && isFinite(q.per) ? b.per - q.per : NaN;
    const box = (label, val, sub, cls) => `<div class="${cls || ""}"><span>${label}</span><b>${val}</b><small>${sub}</small></div>`;
    return `<div class="mix-cmp opt-kpis">
      ${box("Quick plan", f(a.per, 2), `CHF/pallet · ${f(a.tours, 0)} tours · ${f(a.km, 0)} km${a.unserved > 1e-6 ? ` · ${f(a.unserved, 1)} pallets not served` : ""}`, "best")}
      ${b ? box("Today's rule (quick router)", f(b.per, 2), `CHF/pallet · ${f(b.tours, 0)} tours${b.unserved > 1e-6 ? ` · ${f(b.unserved, 1)} pallets not served` : ""}`) : ""}
      ${isFinite(sav) ? box("Saving (quick router)", (sav >= 0 ? "−" : "+") + f(Math.abs(sav), 2), `CHF/pallet (${b.per > 0 ? f(sav / b.per * 100, 0) : "–"} %) · ${f(sav * a.pallets, 0)} CHF/day`) : ""}
    </div><p class="fine">Tour cost = vehicle km × CHF/km + paid vehicle and driver hours (planner figure, CST rates). The quick plan is the default planner: it compares today's rule and its own plan on the quick router (same router on both sides, so the saving is fair) and routes only the chosen plan in full. The full chain price per pallet is in the header and in section 03.</p>`;
  }

  function quickSteps(rep) {
    const first = rep.learnedIn || rep, ms = rep.ms + (rep.learnedIn ? rep.learnedIn.ms : 0), groups = rep.routedGroups + (rep.learnedIn ? rep.learnedIn.routedGroups : 0);
    return `<p class="fine">Same building blocks as the full optimiser (switch above): every delivery gets its load carriers, every vehicle type its legal windows and streets,
      the effort of every delivery × vehicle type is estimated, and the starting plans are routed on the quick router: today's rule, every vehicle type once as the backbone, and every delivery to its cheapest type.
      Then <b>one learning step</b>: the estimate is calibrated on the routed tours of the best plan and every delivery that is clearly cheaper on another type moves at once. The best plan is routed in full (tours merged, stops relocated).
      This run: ${first.history.length} plans tried, ${groups} vehicle groups routed, ${f(ms, 0)} ms. ${esc(first.stopReason)}.
      Benchmarked on nine Kreis 4/5 days, it reached the same or a lower cost per pallet than the full learning loop, in less time; switch the optimiser on to run the full loop and see its learning curve.</p>`;
  }

  function kpis(rep) {
    const b = rep.baseline, a = rep.best;
    const sav = b && isFinite(b.per) && isFinite(a.per) ? b.per - a.per : NaN;
    const box = (label, val, sub, cls) => `<div class="${cls || ""}"><span>${label}</span><b>${val}</b><small>${sub}</small></div>`;
    return `<div class="mix-cmp opt-kpis">
      ${b ? box("Today's rule", f(b.per, 2), `CHF/pallet · ${f(b.tours, 0)} tours · ${f(b.km, 0)} km${b.unserved > 1e-6 ? ` · ${f(b.unserved, 1)} pallets not served` : ""}`) : ""}
      ${box("Optimised", f(a.per, 2), `CHF/pallet · ${f(a.tours, 0)} tours · ${f(a.km, 0)} km${a.unserved > 1e-6 ? ` · ${f(a.unserved, 1)} pallets not served` : ""}`, "best")}
      ${isFinite(sav) ? box("Saving", (sav >= 0 ? "−" : "+") + f(Math.abs(sav), 2), `CHF/pallet tour cost (${b.per > 0 ? f(sav / b.per * 100, 0) : "–"} %) · ${f(sav * a.pallets, 0)} CHF/day`) : ""}
    </div><p class="fine">Tour cost = vehicle km × CHF/km + paid vehicle and driver hours (planner figure, CST rates). The full chain price per pallet is in the header and in section 03.</p>`;
  }

  function historyTable(rep) {
    const rows = rounds(rep).map((h) => `<tr class="${h.best ? "opt-best" : ""}"><td class="num">${h.round}</td><td>${esc(h.label)}</td>
      <td>${h.mix.map((m) => `${esc(short(m.name))} ${m.n}`).join(" · ")}</td><td class="num">${f(h.tours, 0)}</td><td class="num">${f(h.km, 0)}</td>
      <td class="num">${f(h.per, 2)}</td><td class="num">${h.unserved > 1e-6 ? f(h.unserved, 1) : "0"}</td><td>${h.final ? "<b>used</b>" : h.best ? "best while learning" : ""}</td></tr>`).join("");
    return `<p class="fine">Learning rounds use the quick router (no merging of tours), which is about 7 times faster and ranks plans the same way; their cost is a little higher than the final, fully routed plan.</p>
      <div class="table-scroll"><table class="mini"><thead><tr><th class="num">Round</th><th>What happened</th><th>Deliveries per vehicle type</th><th class="num">Tours</th><th class="num">km</th><th class="num">CHF/pallet</th><th class="num">Pallets not served</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function vehicleTable(rep) {
    const lv = learnedVehicles(rep);
    const rows = rep.vehicles.map((v) => Object.assign({}, v, { learned: (lv.find((x) => x.name === v.name) || v).learned })).map((v) => `<tr class="${v.used ? "" : "dimrow"}"><td>${esc(v.name)}</td><td class="num">${f(v.capacity, 1)}</td><td class="num">${hh(v.departFrom / 60)}</td>
      <td class="num">${v.feasible} / ${rep.deliveries.length}</td><td class="num">${v.deliveries}</td><td class="num">${f(v.pallets, 1)}</td><td class="num">${f(v.avgDrop, 2)}</td>
      <td class="num">${f(v.tours, 0)} · ${f(v.shifts, 0)}</td><td class="num">${v.used ? f(v.stopsPerTour, 1) : "–"}</td><td class="num">${f(v.learned.stops, 1)} · ${f(v.learned.detour, 2)} · ${f(v.learned.calib, 2)}</td><td class="num">${v.used ? f(v.perPallet, 2) : "–"}</td></tr>`).join("");
    return `<div class="table-scroll"><table class="mini"><thead><tr><th>Vehicle type</th><th class="num">Capacity EUP</th><th class="num">Leaves hub from</th><th class="num">May serve</th>
      <th class="num">Deliveries</th><th class="num">Pallets</th><th class="num">Avg. drop EUP</th><th class="num">Tours · shifts</th><th class="num">Stops per tour</th><th class="num">Learned: stops · detour · calibration</th><th class="num">CHF/pallet</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="fine">"Leaves hub from": legal start (heavy vehicles not before the end of the night ban, local rules) plus loading a full vehicle. "May serve": deliveries this type can legally and physically reach in time.</p>`;
  }

  function deliveryTable(rep) {
    let ds = rep.deliveries.slice();
    if (ui.filter === "costly") ds = ds.filter((d) => d.costly);
    else if (ui.filter === "unserved") ds = ds.filter((d) => !d.served);
    else if (ui.filter !== "all") ds = ds.filter((d) => d.vehicle === ui.filter);
    const key = { per: (d) => -(d.per ?? 1e9), eup: (d) => -d.eup, arrive: (d) => d.arrive ?? 1e9, name: null }[ui.sort];
    ds.sort(key ? (a, b) => key(a) - key(b) : (a, b) => String(a.name).localeCompare(String(b.name)));
    const total = ds.length, list = ui.all ? ds : ds.slice(0, 40);
    const rows = list.map((d) => `<tr data-cust="${d.cust}" class="opt-row${d.costly ? " costly" : ""}${d.served ? "" : " unserved"}">
      <td>${esc(d.name || "(no name)")}<br><small class="dim">${esc(d.cat)}</small></td>
      <td class="num">${f(d.eup, 1)}<br><small class="dim">${f(d.kg, 0)} kg</small></td>
      <td>${carrierText(d)}<br><small class="dim">${f(d.slot, 1)} EUP floor</small></td>
      <td class="num">${hh(d.window[0])}–${hh(d.window[1])}${d.legal && (d.legal[0] !== d.window[0] || d.legal[1] !== d.window[1]) ? `<br><small class="dim">legal ${hh(d.legal[0])}–${hh(d.legal[1])}</small>` : ""}</td>
      <td>${d.vehicle ? esc(short(d.vehicle)) : '<b class="warn">none</b>'}${d.trips > 1 ? `<br><small class="dim">split over ${d.trips} vehicle loads (too big for one)</small>` : d.stopsInTour ? `<br><small class="dim">tour of ${d.stopsInTour} stop${d.stopsInTour > 1 ? "s" : ""}, leaves ${clock(d.depart)}</small>` : ""}</td>
      <td class="num">${d.served ? clock(d.arrive) : '<b class="warn">not served</b>'}</td>
      <td class="num">${f(d.unload, 1)}</td>
      <td class="num">${d.per === null ? "–" : `<b>${f(d.per, 1)}</b>`}${d.costly ? '<br><small class="warn">costly</small>' : ""}</td>
      <td class="why" title="${esc(d.notFor.join(" · "))}">${esc(d.why)}${d.notFor.length ? `<br><small class="dim">not by ${esc(d.notFor.map((x) => x.split(":")[0]).join(", "))} (hover)</small>` : ""}</td></tr>`).join("");
    const opts = [["all", "All deliveries"], ["costly", "Costly only"], ["unserved", "Not served"]].concat(rep.vehicles.filter((v) => v.used).map((v) => [v.name, short(v.name)]));
    const sorts = [["per", "Effort (CHF/pallet)"], ["eup", "Pallets"], ["arrive", "Arrival"], ["name", "Name"]];
    const costly = rep.deliveries.filter((d) => d.costly).length, kept = rep.deliveries.filter((d) => /^kept on/.test(d.why)).length;
    return `<div class="regctl"><label>Show <select id="opt-filter">${opts.map(([v, l]) => `<option value="${esc(v)}"${ui.filter === v ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
      <label>Sort by <select id="opt-sort">${sorts.map(([v, l]) => `<option value="${v}"${ui.sort === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>
      <span class="fine">${costly} costly deliveries (above ${f(rep.params.opt_costly_factor, 1)} × the median ${f(rep.median, 1)} CHF/pallet).${kept ? ` For ${kept} deliveries the final estimate prefers another type by more than the switch margin; moving them did not lower the whole plan's cost in the rounds tried (the estimate is per delivery, the tours are shared).` : ""} Click a row to show the customer on the map.</span></div>
      <div class="table-scroll opt-deliv"><table class="mini"><thead><tr><th>Customer</th><th class="num">Pallets</th><th>Load carriers</th><th class="num">Window</th><th>Vehicle · tour</th><th class="num">Arrives</th><th class="num">Unload min</th><th class="num">Effort CHF/pallet</th><th>Why this vehicle</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="fine">${total > list.length ? `<button type="button" class="pg-tool" id="opt-all">Show all ${total}</button> ` : ui.all && total > 40 ? `<button type="button" class="pg-tool" id="opt-all">Show 40</button> ` : ""}
      Effort = the real cost of the delivery in its tour, per pallet. A costly delivery is still served; options to make it pay: bundle it with another shipper's goods for the same address, deliver every second day with double the drop, or widen its delivery window.</p>`;
  }

  function paramInputs(st) {
    const D = window.CSTOptimizer.DEFAULTS, P = window.CSTOptimizer.params(st.P);
    return `<details class="opt-params"><summary>Optimiser parameters <span class="badge asm">ASSUMPTION</span></summary><div class="opt-pgrid">` +
      Object.entries(D).map(([k, d]) => {
        const own = Math.abs(P[k] - d.value) > 1e-12;
        return `<label title="${esc(k + ": " + d.source)}"><span>${esc(d.label)} <small class="dim">${esc(d.unit)}</small></span>
          <input type="number" class="pg-name${own ? " own" : ""}" data-opt-param="${k}" value="${P[k]}" min="${d.min}" max="${d.max}" step="any"></label>`;
      }).join("") + `</div><p class="fine">Values and sources: the opt_* rows of Website/data/assumptions.csv (also listed under “All inputs”). Hover a field for its source. Values outside the allowed range are clamped; an empty or invalid field goes back to the CSV value. <button type="button" class="pg-tool" id="opt-reset">Reset to the CSV values</button></p></details>`;
  }

  function bar(c) {
    const st = c.state;
    const chips = c.vehicles.map((n) => {
      const locked = n === c.lmVehicle, on = locked || st.opt.vehicles.includes(n);
      return `<button type="button" class="chip${on ? " on" : " off"}" data-optveh="${esc(n)}" ${locked ? 'title="The scenario\'s last-mile vehicle is always included: it gives today\'s reference plan (round 0)"' : ""}>${esc(short(n))}${locked ? " ★" : ""}</button>`;
    }).join("");
    return `<div class="opt-bar"><label class="pg-mixon" title="Off (default): the quick plan, one learning step. On: the full optimiser learning loop (slower, about the same result)."><input type="checkbox" data-opt="on" ${st.opt.on ? "checked" : ""}> <b>Route optimiser</b> <small class="dim">${st.opt.on ? "on: full learning loop" : "off: quick plan (default)"}</small></label>
      <span>may use: ${chips}</span></div>`;
  }

  function render(c) {
    const el = document.getElementById("opt-card");
    if (!el || !window.CSTOptimizer) return;
    const st = c.state, plan = c.plan, rep = plan && plan.ok ? plan.opt : null;
    let body;
    if (st.mode !== "routed") body = `<p class="fine">The route planner works on the routed plan. Switch the cost model to "routed" to use it.</p>`;
    else if (!rep) body = `<p class="fine">Not used for this plan${plan && plan.ok ? " (it needs the bundled last mile: one CST fleet for all shippers)" : plan ? ": " + esc((plan.errors || []).join("; ")) : ""}.</p>`;
    else if (rep.fast) body = `${quickKpis(rep)}
      <div class="hub-sec">How the quick plan decides (live numbers of this plan)</div>${quickSteps(rep)}
      <div class="hub-sec">Vehicle types</div>${vehicleTable(rep)}
      <div class="hub-sec">Every delivery</div>${deliveryTable(rep)}`;
    else body = `${kpis(rep)}
      <div class="hub-sec">How the algorithm decides (live numbers of this plan)</div>${steps(rep, plan)}
      <div class="hub-sec">Learning curve</div>${curve(rounds(rep))}
      <p class="fine">Each dot is one round of the loop (amber = some pallets not served); the green line is the best plan so far; the white dot is the final plan, routed in full.</p>
      ${historyTable(rep)}
      <div class="hub-sec">Vehicle types</div>${vehicleTable(rep)}
      <div class="hub-sec">Every delivery</div>${deliveryTable(rep)}`;
    el.innerHTML = `<div class="card-eyebrow">Route planner · vehicle, load carrier and time for every delivery</div>${bar(c)}${body}${paramInputs(st)}`;
    if (el.dataset.bound) { el._ctx = c; return; }
    el.dataset.bound = "1"; el._ctx = c;
    el.addEventListener("change", (e) => {
      const cx = el._ctx, t = e.target, so = cx.state.opt;
      if (t.dataset.opt === "on") { so.on = t.checked; cx.onChange(); return; }
      if (t.dataset.optParam) {
        const k = t.dataset.optParam, d = window.CSTOptimizer.DEFAULTS[k], v = parseFloat(t.value);
        if (d) cx.state.P[k] = isFinite(v) ? Math.min(d.max, Math.max(d.min, v)) : d.value; // clamped, so "All inputs" shows what is used
        cx.onChange(); return;
      }
      if (t.id === "opt-filter") { ui.filter = t.value; ui.all = false; render(cx); return; }
      if (t.id === "opt-sort") { ui.sort = t.value; render(cx); }
    });
    el.addEventListener("click", (e) => {
      const cx = el._ctx, so = cx.state.opt;
      const b = e.target.closest("button");
      if (b && b.dataset.optveh !== undefined) {
        const n = b.dataset.optveh;
        if (n === cx.lmVehicle) return;
        so.vehicles = so.vehicles.includes(n) ? so.vehicles.filter((x) => x !== n) : so.vehicles.concat([n]);
        cx.onChange(); return;
      }
      if (b && b.id === "opt-all") { ui.all = !ui.all; render(cx); return; }
      if (b && b.id === "opt-reset") { for (const [k, d] of Object.entries(window.CSTOptimizer.DEFAULTS)) cx.state.P[k] = d.value; cx.onChange(); return; }
      const row = e.target.closest("tr.opt-row");
      if (row && cx.select) cx.select(+row.dataset.cust);
    });
  }

  window.CSTOptUI = { render };
})();
