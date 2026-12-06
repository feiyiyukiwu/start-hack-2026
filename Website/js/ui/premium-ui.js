/* Premium early delivery card: on/off switch, surcharge and times, and what the routed plan did with the premium customers.
 *
 * Premium customers are the ones whose own preferred delivery window opens before 06:00 (cafés, canteens, hotels, supermarkets;
 * column premium_early of Website/data/sheet/customers.csv, ASSUMPTION). When the switch is on they may be served from the premium
 * start on night-work tours and pay a surcharge per pallet delivered before the premium deadline. The route optimiser decides
 * which of them are worth serving early (js/routing/optimizer.js: early twin of every vehicle type); without the optimiser every
 * premium customer is served early when that is possible. Off: the plan is exactly the one without premium delivery.
 * All values: premium_* rows of Website/data/assumptions.csv (state.P). Nothing is computed here except counting the plan.
 */
(function () {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const f = (x, d = 1) => (typeof x === "number" && isFinite(x) ? x.toLocaleString("en-CH", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/’/g, "'") : "–");
  const clock = (m) => {
    if (typeof m !== "number" || !isFinite(m)) return "–";
    const r = Math.round(m);
    return String(Math.floor(r / 60) % 24).padStart(2, "0") + ":" + String(r % 60).padStart(2, "0");
  };
  const short = (n) => String(n || "").replace("Delivery van", "Van").replace(", electric", " e").replace(", diesel", " diesel");
  const ui = { all: false };

  /* inputs of the card: parameter, label, allowed range (odd input is clamped; empty goes back to the CSV value) */
  const INPUTS = [
    ["premium_surcharge_chf_per_pallet", "Surcharge", 0, 500, "CHF per pallet"],
    ["premium_start_h", "Premium from", 0, 12, "clock h"],
    ["premium_deadline_h", "Delivered before", 0, 24, "clock h"],
  ];
  const DATA = () => (window.CST_DATA && window.CST_DATA.params) || {};

  /** Every premium customer of the plan: served early (and when), served later, or not served. */
  function premiumRows(plan) {
    const rows = new Map();
    if (!plan || !plan.ok) return rows;
    const fleets = (plan.fleets || []).map((fl) => [fl, plan.vehicle]).concat((plan.altFleets || []).map((a) => [a.fleet, a.vehicle]));
    for (const [fl, v] of fleets) {
      for (const t of fl.tours) t.seq.forEach((node, k) => {
        const nd = fl.nodes[node];
        if (!nd.premium) return;
        const r = rows.get(nd.cust) || { cust: nd.cust, name: nd.name, cat: nd.cat, eup: 0, early: false, arr: Infinity, vehicle: (t.vehicle || v || {}).name };
        r.eup += nd.eup; r.arr = Math.min(r.arr, t.arr[k]); r.early = r.early || !!nd.early;
        rows.set(nd.cust, r);
      });
    }
    return rows;
  }

  function render(c) {
    const el = document.getElementById("premium-card");
    if (!el) return;
    const P = c.state.P, on = P.premium_delivery === 1, r = c.result && c.result.ok ? c.result : null;
    const pr = r && r.premium, rep = c.plan && c.plan.ok && c.plan.opt ? c.plan.opt.premium : null;
    const D = DATA();
    const inputs = INPUTS.map(([k, label, min, max, unit]) => `<label title="${esc(k + ": " + ((D[k] && D[k].source) || ""))}"><span>${esc(label)} <small class="dim">${esc(unit)}</small></span>
      <input type="number" class="pg-name" data-prem-param="${k}" value="${typeof P[k] === "number" && isFinite(P[k]) ? P[k] : ""}" min="${min}" max="${max}" step="any" ${on ? "" : "disabled"}></label>`).join("");
    let body;
    if (!on) {
      body = `<p class="fine">Off: no early tours. Without night work the first tours leave the hub at 06:00 (vehicles loaded before by the hub crew: hub_preload), so cafés, canteens, hotels and supermarkets that want their goods before 06:00 wait for the day tours.</p>`;
    } else if (!c.routed) {
      body = `<p class="fine">Premium delivery works on the routed plan. Switch the cost model to "routed" to use it.</p>`;
    } else if (!pr) {
      body = `<p class="fine">No routed plan${c.plan && c.plan.errors ? ": " + esc(c.plan.errors.join("; ")) : ""}.</p>`;
    } else {
      const rows = [...premiumRows(c.plan).values()].sort((a, b) => (b.early - a.early) || a.arr - b.arr);
      const nEarly = rows.filter((x) => x.early && x.arr <= P.premium_deadline_h * 60 + 1e-6).length;
      const list = ui.all ? rows : rows.slice(0, 12);
      const decided = rep ? `The route ${c.plan.opt.fast ? "planner (quick plan)" : "optimiser"} chose to serve <b>${nEarly}</b> of <b>${rows.length}</b> premium customers early: for those, early delivery (surcharge minus the extra night tours) beat serving them later; for the others it did not.`
        : `Without the route planner every premium customer is served early when a vehicle can reach it before ${clock(P.premium_deadline_h * 60)}.`;
      body = `<div class="mix-cmp opt-kpis">
          <div><span class="dim">Premium customers served early</span><b>${nEarly} / ${rows.length}</b></div>
          <div><span class="dim">Pallets delivered early</span><b>${f(pr.eup, 1)}</b><small class="dim"> of ${f(pr.wanted, 1)} EUP/day</small></div>
          <div><span class="dim">Surcharge revenue</span><b>${f(pr.per_pallet, 2)}</b><small class="dim"> CHF per pallet (all pallets)</small></div>
        </div>
        <p class="fine">${decided} The revenue is the line “Premium early-delivery surcharge (revenue)” in the CST TCO breakdown, so the CST cost per pallet above is net of it.
          Early tours are night work (before 06:00): the night-work supplement is in the breakdown, and a night-work permit or temporary night work is needed (Swiss Labour Act).
          Vehicles over 3.5 t still wait for the end of the HGV night ban (05:00). The direct truck has no premium offer.</p>
        <div class="table-scroll"><table class="mini"><thead><tr><th>Customer</th><th>Type</th><th class="num">EUP</th><th>Early</th><th class="num">First arrival</th><th>Vehicle</th></tr></thead><tbody>
        ${list.map((x) => `<tr><td>${esc(x.name)}</td><td>${esc(x.cat)}</td><td class="num">${f(x.eup, 1)}</td><td>${x.early ? "yes" : '<span class="dim">no</span>'}</td>
          <td class="num">${clock(x.arr)}</td><td>${esc(short(x.vehicle))}</td></tr>`).join("") || `<tr><td colspan="6" class="dim">No premium customer in this plan.</td></tr>`}
        </tbody></table></div>
        ${rows.length > 12 ? `<p class="fine"><button type="button" class="pg-tool" id="prem-all">${ui.all ? "Show 12" : "Show all " + rows.length}</button></p>` : ""}`;
    }
    el.innerHTML = `<div class="card-eyebrow">Premium early delivery · from ${clock(P.premium_start_h * 60)} for a surcharge per pallet</div>
      <div class="opt-bar"><button type="button" class="chip${on ? " on" : " off"}" id="prem-toggle" aria-pressed="${on}">Premium early delivery: <b>${on ? "on" : "off"}</b></button>
        <span class="badge asm">ASSUMPTION</span></div>
      ${body}
      <div class="opt-pgrid">${inputs}</div>
      <p class="fine">Values and sources: the premium_* rows of Website/data/assumptions.csv; which customers pay: column premium_early of Website/data/sheet/customers.csv (preferred window opens before 06:00).</p>`;
    if (el.dataset.bound) { el._ctx = c; return; }
    el.dataset.bound = "1"; el._ctx = c;
    el.addEventListener("click", (e) => {
      const cx = el._ctx, b = e.target.closest("button");
      if (!b) return;
      if (b.id === "prem-toggle") { cx.state.P.premium_delivery = cx.state.P.premium_delivery === 1 ? 0 : 1; cx.onChange(); return; }
      if (b.id === "prem-all") { ui.all = !ui.all; render(cx); }
    });
    el.addEventListener("change", (e) => {
      const cx = el._ctx, t = e.target, k = t.dataset.premParam;
      if (!k) return;
      const spec = INPUTS.find((x) => x[0] === k), v = parseFloat(t.value), d = DATA()[k];
      cx.state.P[k] = isFinite(v) ? Math.min(spec[3], Math.max(spec[2], v)) : (d ? d.value : spec[2]);
      cx.onChange();
    });
  }

  window.CSTPremiumUI = { render };
})();
