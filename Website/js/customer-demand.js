/* Customer demand: every customer (restaurant, supermarket, ...) has its own product basket in kg.
 * The basket is turned into pallets (EUP), roll containers, volume, purchase value and delivery cost, and feeds the router.
 * A customer can be switched off (no delivery). Everything here recalculates from the basket; nothing is typed in twice.
 *
 * Origin of the numbers (kept apart, as everywhere on this site):
 *  - CST / workbook: the customer, its address, its pallets per day and delivery rhythm (window.CST_DATA.workbook, js/data/geo.js).
 *  - ASSUMPTION (this file, PRODUCTS and MIX): kg per pallet, volume per kg, price per kg and the product mix of a typical basket.
 *    The workbook has no product list. The default basket is the workbook's pallets per day split with MIX, so an unchanged
 *    customer gives exactly the workbook demand. */
(function () {
  "use strict";
  const D = window.CST_DATA;
  const EUP_M3 = 1.5; // loaded Euro pallet volume (1.2 m x 0.8 m x about 1.5 m); only used to show the volume of a basket
  // ASSUMPTION: kg_per_eup = typical net weight of one loaded pallet of that product; m3_kg = bulk volume per kg; chf_kg = wholesale price.
  const PRODUCTS = [
    { id: "veg", name: "Vegetables & fruit", kg_per_eup: 500, m3_kg: 0.0030, chf_kg: 3.2, chilled: true },
    { id: "meat", name: "Meat & fish", kg_per_eup: 450, m3_kg: 0.0028, chf_kg: 19, chilled: true },
    { id: "dairy", name: "Dairy & eggs", kg_per_eup: 550, m3_kg: 0.0026, chf_kg: 6.5, chilled: true },
    { id: "bakery", name: "Bread & bakery goods", kg_per_eup: 300, m3_kg: 0.0050, chf_kg: 7, chilled: false },
    { id: "dry", name: "Dry goods & canned", kg_per_eup: 700, m3_kg: 0.0017, chf_kg: 2.8, chilled: false },
    { id: "drinks", name: "Drinks", kg_per_eup: 800, m3_kg: 0.0016, chf_kg: 1.7, chilled: false },
    { id: "frozen", name: "Frozen food", kg_per_eup: 500, m3_kg: 0.0030, chf_kg: 8, chilled: true },
  ];
  // ASSUMPTION: share of a customer's pallets (EUP) by product, per customer category. Sums to 1.
  const MIX = {
    restaurant: { veg: 0.22, meat: 0.18, dairy: 0.12, bakery: 0.05, dry: 0.13, drinks: 0.25, frozen: 0.05 },
    supermarket: { veg: 0.15, meat: 0.10, dairy: 0.14, bakery: 0.06, dry: 0.20, drinks: 0.28, frozen: 0.07 },
    _default: { veg: 0.18, meat: 0.12, dairy: 0.13, bakery: 0.06, dry: 0.17, drinks: 0.28, frozen: 0.06 },
  };
  const MAX_KG = 50000; // per product and day (about 100 pallets): keeps the router fast and the demo safe
  const OFF_CAT = "__off"; // a category the router does not know: customers in it get no delivery
  const BY_ID = Object.fromEntries(PRODUCTS.map((p) => [p.id, p]));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const f = (x, d = 1) => (typeof x === "number" && isFinite(x) ? x.toLocaleString("en-CH", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/’/g, "'") : "–");
  const cf = (cu) => (typeof cu[4] === "number" && cu[4] >= 0 ? cu[4] : 1);

  let sel = null, query = "", ctx = null;

  /** Workbook pallets per day of one customer with the category data the site currently uses. */
  function baseEup(i, cats) {
    const cu = D.customers[i], cat = cats[cu[2]];
    return cat ? cat.eup_per_day * cf(cu) : 0;
  }
  /** The default basket in kg: workbook pallets split with MIX. */
  function defaultKg(i, cats) {
    const mix = MIX[D.customers[i][2]] || MIX._default, e = baseEup(i, cats), out = {};
    PRODUCTS.forEach((p) => { out[p.id] = e * (mix[p.id] || 0) * p.kg_per_eup; });
    return out;
  }
  /** Basket of one customer: the edited one if there is one, else the default. */
  function basket(i, st, cats) {
    const k = st.custKg && st.custKg[i];
    return k ? Object.assign(Object.fromEntries(PRODUCTS.map((p) => [p.id, 0])), k) : defaultKg(i, cats);
  }
  /** Everything that follows from a basket. All values are per delivery day. */
  function derive(kg, step) {
    let kgT = 0, eup = 0, m3 = 0, chf = 0, chilledKg = 0;
    for (const p of PRODUCTS) {
      const q = Math.max(0, +kg[p.id] || 0);
      kgT += q; eup += q / p.kg_per_eup; m3 += q * p.m3_kg; chf += q * p.chf_kg; if (p.chilled) chilledKg += q;
    }
    const st = step > 0 ? step : 0.5;
    return { kg: kgT, eup, m3, chf, chilled: kgT > 0 ? chilledKg / kgT : 0, rolls: eup > 1e-9 ? Math.ceil(eup / st - 1e-9) : 0, step: st };
  }
  const isOff = (st, i) => !!(st.custOff && st.custOff[i]);
  /** Pallets per day the router uses for a customer: 0 when switched off. */
  function effectiveEup(i, st, cats) {
    if (isOff(st, i)) return 0;
    return derive(basket(i, st, cats), 0.5).eup;
  }

  /** Customers and categories for the router: edited baskets become each customer's demand factor, switched-off ones leave the plan.
   *  Customers without an edit are returned untouched, so the workbook demand stays exactly as it was. */
  function apply(customers, cats, st) {
    const any = (st.custOff && Object.keys(st.custOff).length) || (st.custKg && Object.keys(st.custKg).length);
    if (!any) return customers;
    return customers.map((cu, i) => {
      if (st.custOff && st.custOff[i]) return [cu[0], cu[1], OFF_CAT, cu[3], 0];
      const k = st.custKg && st.custKg[i];
      const cat = cats[cu[2]];
      if (!k || !cat || !(cat.eup_per_day > 0)) return cu;
      const e = derive(basket(i, st, cats), 0.5).eup;
      return e > 1e-9 ? [cu[0], cu[1], cu[2], cu[3], e / cat.eup_per_day] : [cu[0], cu[1], OFF_CAT, cu[3], 0]; // an empty basket means no delivery
    });
  }

  // ---------- UI ----------
  const detail = (i) => (D.workbook && D.workbook.detail ? D.workbook.detail[i] : null);
  const nameOf = (i) => { const d = detail(i); return (d && d.name) || D.customers[i][3] || "(no name)"; };
  const catLabel = (i) => { const d = detail(i); return d ? (d.type || d.kind) : D.customers[i][2].replace("_", " "); };

  function matches() {
    const q = query.trim().toLowerCase();
    const out = [];
    for (let i = 0; i < D.customers.length; i++) {
      const d = detail(i);
      const hay = (nameOf(i) + " " + catLabel(i) + " " + D.customers[i][2] + " " + (d ? d.address + " kreis " + d.kreis : "")).toLowerCase();
      if (!q || hay.indexOf(q) >= 0) out.push(i);
      if (out.length >= 400) break;
    }
    return out;
  }

  function listHtml() {
    const st = ctx.state, cats = ctx.cats;
    const m = matches();
    const shown = m.slice(0, 8);
    const rows = shown.map((i) => {
      const off = isOff(st, i);
      return `<button type="button" class="cd-item${i === sel ? " on" : ""}${off ? " off" : ""}" data-i="${i}"><b>${esc(nameOf(i))}</b>
        <span>${esc(catLabel(i))} · ${f(effectiveEup(i, st, cats), 2)} pallets/day${off ? " · no delivery" : ""}</span></button>`;
    }).join("");
    return `<div class="cd-count">${m.length >= 400 ? "400+" : m.length} customers match${m.length > 8 ? ", first 8 shown" : ""}</div>${rows || '<p class="fine">No customer matches.</p>'}`;
  }

  function servedBy(i) {
    const plan = ctx.plan;
    if (!plan || !plan.fleets) return null;
    for (const fl of plan.fleets) for (const t of fl.tours) for (const n of t.seq) {
      if (fl.nodes[n].cust === i) return { vehicle: (t.vehicle || plan.vehicle).name, stops: t.seq.length, load: t.metrics ? t.metrics.load_start : null, depart: t.depart };
    }
    return null;
  }

  function detailHtml() {
    if (sel === null) return '<p class="fine">Pick a customer above, or click a point on the map (zoom in to see single customers).</p>';
    const st = ctx.state, cats = ctx.cats, i = sel, cu = D.customers[i], d = detail(i);
    const kg = basket(i, st, cats), x = derive(kg, ctx.step), off = isOff(st, i);
    const edited = !!(st.custKg && st.custKg[i]);
    const base = derive(defaultKg(i, cats), ctx.step);
    const v = ctx.vehicle;
    const rows = PRODUCTS.map((p) => {
      const q = Math.max(0, +kg[p.id] || 0);
      return `<tr><td>${esc(p.name)}${p.chilled ? ' <small class="dim">chilled</small>' : ""}</td>
        <td class="num"><input type="number" min="0" step="1" class="cd-kg" data-p="${p.id}" value="${Math.round(q * 100) / 100}"></td>
        <td class="num">${f(q / p.kg_per_eup, 3)}</td><td class="num">${f(q * p.m3_kg, 2)}</td><td class="num">${f(q * p.chf_kg, 0)}</td></tr>`;
    }).join("");
    const util = v && v.floor_eup > 0 ? x.eup / v.floor_eup : null;
    const payUtil = v && v.payload_t > 0 ? x.kg / (v.payload_t * 1000) : null;
    const per = ctx.chainPerPallet, road = ctx.roadPerPallet;
    const delCost = isFinite(per) ? per * x.eup : null, roadCost = isFinite(road) ? road * x.eup : null;
    const sb = off ? null : servedBy(i);
    const wk = d ? (d.per_week_bundled || d.per_week_separate) : null;
    const tile = (l, val, sub) => `<div class="cd-tile"><div class="l">${l}</div><div class="v">${val}</div><div class="s">${sub || ""}</div></div>`;
    return `<div class="cd-head"><div><h4>${esc(nameOf(i))}</h4>
        <div class="fine" style="margin:0">${esc(catLabel(i))}${d ? " · " + esc(d.address) : ""}${d && d.window ? " · window " + esc(d.window) : ""}</div></div>
        <label class="cd-switch"><input type="checkbox" id="cd-on" ${off ? "" : "checked"}> <span>${off ? "Not delivered" : "Delivered"}</span></label></div>
      ${off ? '<p class="fine consol-note">This customer is switched off: it is not in any tour and not in the volume. Switch it on to deliver again.</p>' : ""}
      <div class="cd-tiles">
        ${tile("Product weight", f(x.kg, 0) + " kg", `${f(x.chilled * 100, 0)} % chilled`)}
        ${tile("Pallets (EUP)", f(x.eup, 2), `${edited ? "workbook: " + f(base.eup, 2) : "workbook demand"}`)}
        ${tile("Roll containers", String(x.rolls), `${f(x.step, 1)} pallet each, rounded up`)}
        ${tile("Product volume", f(x.m3, 2) + " m³", `${f(x.eup * EUP_M3, 1)} m³ of pallet space`)}
        ${tile("Vehicle use", util === null ? "–" : util > 1 ? f(util, 1) + " loads" : f(util * 100, 0) + " %", v ? `of ${esc(v.name)}${payUtil !== null ? ` · ${f(payUtil * 100, 0)} % of payload` : ""}` : "")}
        ${tile("Purchase value", "CHF " + f(x.chf, 0), x.eup > 0 ? `CHF ${f(x.chf / x.eup, 0)} per pallet` : "")}
        ${tile("Delivery cost", delCost === null ? "–" : "CHF " + f(delCost, 1), delCost === null ? "" : `CST chain${roadCost !== null ? ` · direct truck CHF ${f(roadCost, 1)}` : ""}${x.chf > 0 ? ` · ${f(delCost / x.chf * 100, 1)} % of value` : ""}`)}
        ${tile("Deliveries per week", wk ? f(+wk, 0) : "–", wk ? (d.per_week_bundled ? "bundled (workbook)" : "separate suppliers (workbook)") : "not in workbook")}
      </div>
      ${sb ? `<p class="fine">Today's plan: served by <b>${esc(sb.vehicle)}</b> in a tour of ${sb.stops} stop${sb.stops > 1 ? "s" : ""}${sb.load !== null ? `, vehicle ${f(sb.load * 100, 0)} % full at departure` : ""}.</p>`
        : off ? "" : '<p class="fine">Today\'s plan: this customer is not in a tour (see Regulations for the reason).</p>'}
      <div class="table-scroll"><table class="mini cd-table"><thead><tr><th>Product</th><th class="num">kg per day</th><th class="num">Pallets</th><th class="num">m³</th><th class="num">CHF</th></tr></thead><tbody>${rows}
        <tr class="cd-total"><td>Total</td><td class="num">${f(x.kg, 0)}</td><td class="num">${f(x.eup, 2)}</td><td class="num">${f(x.m3, 2)}</td><td class="num">${f(x.chf, 0)}</td></tr></tbody></table></div>
      <p class="fine"><button type="button" class="pg-tool" id="cd-reset"${edited ? "" : " disabled"}>Back to workbook demand</button>
      Change a quantity and everything above, the tours and the cost per pallet recalculate. <b>Source:</b> customer, address and pallets per day: workbook. Kg per pallet, volume per kg, prices and the default product mix: ASSUMPTION (typical values, no product list in the workbook).</p>`;
  }

  function render(c) {
    const root = document.getElementById("custdemand-root");
    if (!root) return;
    ctx = c;
    if (!root.dataset.built) {
      root.dataset.built = "1";
      root.innerHTML = `<div class="cd-search"><input type="search" id="cd-q" placeholder="Search customers: name, street, type (restaurant, Coop, Kreis 4)…" aria-label="Search customers" autocomplete="off"></div>
        <div class="cd-list" id="cd-list"></div><div id="cd-detail"></div>`;
      document.getElementById("cd-q").addEventListener("input", (e) => { query = e.target.value; document.getElementById("cd-list").innerHTML = listHtml(); });
      root.addEventListener("click", (e) => {
        const b = e.target.closest(".cd-item");
        if (b) { select(+b.dataset.i, false); return; }
        if (e.target.id === "cd-reset" && sel !== null) { delete ctx.state.custKg[sel]; ctx.onChange(); }
      });
      root.addEventListener("change", (e) => {
        if (sel === null) return;
        const st = ctx.state;
        if (e.target.id === "cd-on") {
          if (e.target.checked) delete st.custOff[sel]; else st.custOff[sel] = true;
          ctx.onChange();
        } else if (e.target.classList.contains("cd-kg")) {
          const k = Object.assign({}, basket(sel, st, ctx.cats));
          const v = parseFloat(e.target.value);
          k[e.target.dataset.p] = isFinite(v) && v >= 0 ? Math.min(v, MAX_KG) : 0; // an odd value never crashes: negative or text counts as 0, huge values are capped
          st.custKg[sel] = k;
          ctx.onChange();
        }
      });
    }
    document.getElementById("cd-list").innerHTML = listHtml();
    document.getElementById("cd-detail").innerHTML = detailHtml();
  }

  /** Select a customer (from the list or the map). scroll = bring the section into view. */
  function select(i, scroll) {
    sel = i;
    if (ctx) { render(ctx); if (ctx.onSelect) ctx.onSelect(i); }
    if (scroll) { const el = document.getElementById("custdemand"); if (el) el.scrollIntoView({ behavior: "smooth" }); }
  }

  /** Text for the hover tooltip on the map. */
  function tooltip(i) {
    const st = ctx ? ctx.state : { custOff: {}, custKg: {} }, cats = ctx ? ctx.cats : D.categories;
    const d = detail(i), off = isOff(st, i), x = derive(basket(i, st, cats), 0.5);
    return `<b>${esc(nameOf(i))}</b><br>${esc(catLabel(i))}${d ? " · Kreis " + d.kreis + "<br>" + esc(d.address) : ""}<br>${f(x.kg, 0)} kg · ${f(x.eup, 2)} pallets/day${d && d.window ? " · window " + esc(d.window) : ""}`
      + `<br>${off ? "<b>Not delivered</b> (off)" : "Delivered"} · click to change demand`;
  }

  window.CSTCustDemand = { render, select, apply, tooltip, effectiveEup, derive, basket, defaultKg, isOff, PRODUCTS, MIX, OFF_CAT, selected: () => sel };
})();
