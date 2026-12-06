/* App state and wiring: every change goes through schedule() -> compute() -> render. */
(function () {
  "use strict";
  const D = window.CST_DATA, CONTENT = window.CST_CONTENT;
  const BASE = Object.fromEntries(Object.entries(D.params).map(([k, p]) => [k, p.value]));
  const BASE_SC = { road_vehicle: "Truck 18 t, diesel", lm_vehicle: "Delivery van 3.5 t, electric", hub_location: "Inner city" };
  const AREA = window.CSTRouting.districtAreaKm2(D.district);
  const ROUTE_PARAMS = ["drop_scale", "demand_factor", "shippers_bundled", "address_overlap_share", "lm_bundling", "bundling_even_split",
    "_goodShares", "_ambientOnly", "weight_kg_groceries_ambient",
    "capacity_rounding_step_eup", "stop_service_fixed_min", "stop_service_min_per_eup", "loading_fixed_min", "loading_per_eup_min",
    "max_shift_h", "lm_start_h", "hgv_night_ban_end_h", "routing_detour_factor", "min_driver_shift_h", "offhours_deadline_h",
    "night_start_h", "night_end_h", "hub_lat", "hub_lon", "hub_edge_lat", "hub_edge_lon",
    "routing_use_roads", "urban_speed_factor", "premium_delivery", "premium_start_h", "premium_deadline_h", "premium_surcharge_chf_per_pallet", "hub_preload",
    ...Object.keys(D.params).filter((k) => k.startsWith("speed_kmh_"))];
  /** Plan cache key part of the routing inputs. The premium inputs count only while premium delivery is on (and never for the
   *  direct truck, which has premium_delivery 0): a new key starts from the street memory of that moment, so an input that
   *  changes nothing must not create one. */
  const PREMIUM_INPUTS = new Set(["premium_start_h", "premium_deadline_h", "premium_surcharge_chf_per_pallet"]);
  const routeKey = (P) => ROUTE_PARAMS.map((n) => (P.premium_delivery !== 1 && PREMIUM_INPUTS.has(n) ? null : P[n]));

  const WB = D.workbook || null;
  /** Rank-1 hub of each group is the default (project workbook); rank 2 can be picked on the map or in the hub card. */
  const defaultHubSel = () => {
    const o = {};
    if (WB) WB.hubs.forEach((h) => { if (h.rank === 1) o[h.category] = h.id; });
    return o;
  };
  const deepCats = () => JSON.parse(JSON.stringify(D.categories));
  /** Mixed fleet (pages other than the Test page): which vehicle types may serve the customers. */
  function defaultMix() {
    return { on: false, streetRule: true, vehicles: ["Delivery van 3.5 t, electric", "E-truck 7.5 t, electric", "Truck 18 t, electric"] };
  }
  /** Route planner (js/routing/optimizer.js). The QUICK PLAN is the default (switch off): one learning step, about as good as the
   *  full optimiser and faster. Switch on = the full optimiser loop. `vehicles`: which vehicle types both may use. The parameters
   *  are the opt_* rows of Website/data/assumptions.csv and live in state.P like every other input. `v`: settings version (pages
   *  saved before v2 had the optimiser on by default; they start with it off). */
  const OPT_PARAMS = Object.keys(D.params).filter((k) => k.startsWith("opt_"));
  function defaultOpt() {
    return { on: false, v: 2, vehicles: ["E-cargo bike", "Delivery van 3.5 t, electric", "E-truck 7.5 t, electric", "Truck 18 t, electric"] };
  }
  function cleanOpt(o) {
    const d = defaultOpt(), x = Object.assign(d, clone(o || {}));
    x.on = x.v >= 2 ? x.on === true : false;
    x.v = 2;
    x.vehicles = (Array.isArray(x.vehicles) ? x.vehicles : d.vehicles).filter((n) => D.vehicles[n] && !n.startsWith("Semi"));
    delete x.params; // older pages kept the optimiser parameters here: they are moved into P (legacyOptParams)
    return x;
  }
  /** Optimiser parameter changes saved by older page versions under opt.params, as P entries. */
  function legacyOptParams(o) {
    const out = {};
    if (o && o.params && typeof o.params === "object") for (const k of OPT_PARAMS) if (typeof o.params[k] === "number" && isFinite(o.params[k])) out[k] = o.params[k];
    return out;
  }
  const state = {
    P: Object.assign({}, BASE), sc: Object.assign({}, BASE_SC), mode: "routed", preset: "base", hubSel: defaultHubSel(), dropLever: false, mix: defaultMix(), opt: defaultOpt(), custOff: {}, custKg: {}, hideOff: false,
    enabled: Object.fromEntries(Object.keys(D.categories).map((c) => [c, true])), cats: deepCats(),
    // regulation layer: planning day (0 = Monday), public holiday flag and the permits recorded as valid (workbook permit IDs)
    reg: { enabled: true, day: 1, holiday: false, permits: [], pick: null }, policy: window.CSTPolicy.defaults(),
  };
  const wtp = JSON.parse(JSON.stringify(CONTENT.WTP));
  wtp.offered = wtp.services.map(() => true);
  let lastGood = null, clockMin = 240, playing = null, inputsFilter = { q: "", o: "" }, extraNotes = [];

  // ---------------------------------------------------------------- regulation layer
  const RG = () => (window.CSTRegs && window.CSTRegs.ready() ? window.CSTRegs : null);
  const regOn = () => !!(RG() && state.reg.enabled);
  const regCtx = (side = "cst", future) => window.CSTPolicy.ctxFor(state.reg,state.policy,side,future);
  const activeKreis = () => (WB && WB.active_kreis) || [4, 5];
  const destCache = new Map();
  /** Delivery address as the engine needs it: district, nearest street piece of the network (within a few tens of metres). */
  function destOf(i) {
    if (destCache.has(i)) return destCache.get(i);
    const c = D.customers[i], det = WB && WB.detail && WB.detail[i] && WB.detail[i].name === c[3] ? WB.detail[i] : null;
    const near = window.CSTRoads && window.CSTRoads.available() ? window.CSTRoads.nearest(c[0], c[1]) : null;
    const maxM = RG() ? RG().DELIVERY_DIST_M : 60;
    const d = { lat: c[0], lon: c[1], kreis: det ? det.kreis : null, address: det ? det.address : c[3], name: c[3],
      edges: near && near.d <= maxM ? [near.e] : [], edgeDist: near ? near.d : null };
    destCache.set(i, d);
    return d;
  }
  // ---------------------------------------------------------------- scenario pages
  /* Each page is a full copy of the settings: parameters, vehicles, hub, mode, categories on/off, demand and
   * windows per category, revenue assumptions. `state` and `wtp` keep their identity and are refilled on a page
   * switch, so every control, chart and map reads the page that is on screen. "Test page" is the reference page
   * and always starts from the base data; the other pages are kept in localStorage (when the browser allows it). */
  const PAGES_KEY = "cst-pages-v1", MAX_PAGES = 8;
  let shippedSeen = []; // names of shipped pages already offered to this browser
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const pages = [{ id: 1, name: "Test page", snap: null }];
  let curPage = 0, nextPageId = 2, confirmDelete = null, renaming = false, saveTimer = null;

  function snapshot() {
    return clone({ P: state.P, sc: state.sc, mode: state.mode, preset: state.preset, hubSel: state.hubSel, dropLever: state.dropLever, mix: state.mix, opt: state.opt, enabled: state.enabled, custOff: state.custOff, custKg: state.custKg, hideOff: state.hideOff,
      cats: state.cats, reg: state.reg, policy: state.policy, wtp: { offered: wtp.offered, payers: wtp.payers, streams: wtp.streams }, notes: extraNotes });
  }
  function syncChips() {
    document.querySelectorAll("#cat-chips .chip").forEach((ch) => {
      const on = state.enabled[ch.dataset.cat] !== false;
      ch.classList.toggle("on", on); ch.classList.toggle("off", !on);
    });
  }
  /** The revenue table builds its inputs once; push the page's numbers into them. */
  function syncWtpInputs() {
    const box = document.getElementById("wtp");
    if (!box || !box.dataset.built) return;
    box.querySelectorAll("input").forEach((i) => i.classList.remove("bad"));
    box.querySelectorAll("input[data-svc]").forEach((i) => { i.checked = !!wtp.offered[+i.dataset.svc]; });
    box.querySelectorAll("input[data-p][data-s]").forEach((i) => { i.value = wtp.payers[+i.dataset.p].values[+i.dataset.s]; });
    box.querySelectorAll("input[data-p][data-u]").forEach((i) => { i.value = wtp.payers[+i.dataset.p].uptake; });
    box.querySelectorAll("input[data-k]").forEach((i) => { i.value = wtp.streams[+i.dataset.k].chf_per_pallet; });
  }
  function loadSnapshot(s) {
    state.P = Object.assign({}, BASE, legacyOptParams(s.opt), clone(s.P));
    state.sc = Object.assign({}, BASE_SC, clone(s.sc));
    state.mode = s.mode === "formula" ? "formula" : "routed";
    state.preset = s.preset === undefined ? null : s.preset;
    state.hubSel = Object.assign(defaultHubSel(), clone(s.hubSel || {}));
    state.dropLever = s.dropLever === true;
    state.mix = Object.assign(defaultMix(), clone(s.mix || {}));
    if (!Array.isArray(state.mix.vehicles)) state.mix.vehicles = defaultMix().vehicles;
    state.mix.vehicles = state.mix.vehicles.filter((n) => D.vehicles[n]);
    state.opt = cleanOpt(s.opt);
    state.enabled = Object.assign(Object.fromEntries(Object.keys(D.categories).map((c) => [c, true])), clone(s.enabled || {}));
    state.cats = Object.assign(deepCats(), clone(s.cats || {}));
    state.custOff = clone(s.custOff || {}); state.custKg = clone(s.custKg || {}); state.hideOff = s.hideOff === true;
    state.reg = Object.assign({enabled:true, day:1, holiday:false, permits:[], pick:null}, clone(s.reg || {}));
    state.policy = Object.assign(window.CSTPolicy.defaults(), clone(s.policy || {}));
    for(const side of ["direct","cst"]) state.policy[side]=window.CSTPolicy.settings(state.policy,side);
    wtp.offered = clone(s.wtp.offered); wtp.payers = clone(s.wtp.payers); wtp.streams = clone(s.wtp.streams);
    extraNotes = clone(s.notes || []);
    lastGood = null;
    clearTimeout(slowTimer);
    syncChips();
    window.CSTControls.syncCategories(state);
    syncWtpInputs();
    const sel = window.CSTMap.getSelected();
    if (sel !== null) window.CSTMap.select(sel); // the vehicle numbers differ between pages: drop the selection
  }
  function validSnap(s) {
    return !!(s && typeof s === "object" && s.P && typeof s.P === "object" && s.sc && s.wtp && Array.isArray(s.wtp.payers) &&
      Array.isArray(s.wtp.streams) && Array.isArray(s.wtp.offered) && s.wtp.payers.length === wtp.payers.length);
  }
  function savePages() {
    try {
      pages[curPage].snap = snapshot();
      const extra = pages.slice(1).map((p) => ({ id: p.id, name: p.name, snap: p.snap }));
      localStorage.setItem(PAGES_KEY, JSON.stringify({ next: nextPageId, pages: extra, shipped: shippedSeen.length ? shippedSeen : (D.pages || []).map((o) => o.name) }));
    } catch (e) { /* private window or storage blocked: pages just last until reload */ }
  }
  function savePagesSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(savePages, 400); }
  /** Pilot-style pages list the workbook IDs of the customers they keep; every other customer is switched off. */
  function offExcept(ids) {
    const keep = new Set(ids), off = {};
    D.customers.forEach((c, i) => { const d = D.workbook && D.workbook.detail && D.workbook.detail[i]; if (!d || !keep.has(d.id)) off[i] = true; });
    return off;
  }
  /** Full snapshot from a stored page of js/data/pages.js: base data plus the stored differences. */
  function seedSnap(o) {
    const w = clone(CONTENT.WTP);
    return {
      P: Object.assign({}, BASE, legacyOptParams(o.opt), o.P || {}), sc: Object.assign({}, BASE_SC, o.sc || {}), mode: o.mode === "formula" ? "formula" : "routed",
      preset: o.preset === undefined ? null : o.preset, hubSel: Object.assign(defaultHubSel(), o.hubSel || {}), dropLever: o.dropLever === true,
      mix: Object.assign(defaultMix(), o.mix || {}), opt: cleanOpt(o.opt),
      enabled: Object.assign(Object.fromEntries(Object.keys(D.categories).map((c) => [c, true])), o.enabled || {}),
      cats: Object.assign(deepCats(), o.cats || {}), custOff: o.onlyCustomers ? offExcept(o.onlyCustomers) : (o.custOff || {}), custKg: o.custKg || {}, hideOff: o.hideOff === true, reg: o.reg, policy: o.policy,
      wtp: o.wtp || { offered: w.services.map(() => true), payers: w.payers, streams: w.streams }, notes: o.notes || [],
    };
  }
  /** Console helper: prints the text for js/data/pages.js from the pages on screen (differences from the base data only). */
  function exportPages() {
    pages[curPage].snap = snapshot();
    const diff = (a, b) => Object.fromEntries(Object.entries(a).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(b[k])));
    const w = clone(CONTENT.WTP), wtp0 = { offered: w.services.map(() => true), payers: w.payers, streams: w.streams };
    const out = pages.slice(1).filter((p) => p.snap).map((p) => {
      const s = p.snap, o = { name: p.name, P: diff(s.P, BASE), sc: s.sc, mode: s.mode, preset: s.preset, hubSel: s.hubSel, dropLever: s.dropLever, mix: s.mix, opt: s.opt, enabled: s.enabled, reg:s.reg,policy:s.policy, notes: s.notes };
      if (s.custOff && Object.keys(s.custOff).length) o.custOff = s.custOff;
      if (s.hideOff) o.hideOff = true;
      if (s.custKg && Object.keys(s.custKg).length) o.custKg = s.custKg;
      const c = diff(s.cats, D.categories);
      if (Object.keys(c).length) o.cats = c;
      if (JSON.stringify(s.wtp) !== JSON.stringify(wtp0)) o.wtp = s.wtp;
      return o;
    });
    const text = "window.CST_DATA = window.CST_DATA || {};\nwindow.CST_DATA.pages = " + JSON.stringify(out, null, 2) + ";\n";
    console.log(text);
    return text;
  }
  window.CSTExportPages = exportPages;
  function restorePages() {
    try {
      const raw = localStorage.getItem(PAGES_KEY);
      if (!raw) { seedPages(); return; }
      const data = JSON.parse(raw);
      for (const p of (data.pages || []).slice(0, MAX_PAGES - 1)) {
        if (p && typeof p.name === "string" && validSnap(p.snap)) pages.push({ id: +p.id || nextPageId, name: p.name.slice(0, 30), snap: p.snap });
      }
      nextPageId = Math.max(nextPageId, +data.next || 0, ...pages.map((p) => p.id + 1));
      addNewShippedPages(data.shipped);
    } catch (e) { /* ignore a damaged save */ }
  }
  /** A browser with saved pages still gets a page that was added to js/data/pages.js later, once (a page the user deleted stays deleted). */
  function addNewShippedPages(offered) {
    const seen = Array.isArray(offered) ? offered.slice() : ["Page 2"]; // saves from before this list was kept: only Page 2 had shipped
    for (const o of (D.pages || []).slice(0, MAX_PAGES - 1)) {
      if (!o || typeof o.name !== "string" || seen.includes(o.name)) continue;
      seen.push(o.name);
      try {
        const snap = seedSnap(o);
        if (pages.length < MAX_PAGES && validSnap(snap) && !pages.some((p) => p.name === o.name)) pages.push({ id: nextPageId++, name: o.name.slice(0, 30), snap });
      } catch (e) { /* skip a damaged entry */ }
    }
    shippedSeen = seen;
  }
  /** First visit in this browser: start with the pages that ship in js/data/pages.js. */
  function seedPages() {
    shippedSeen = (D.pages || []).map((o) => o.name);
    for (const o of (D.pages || []).slice(0, MAX_PAGES - 1)) {
      try {
        const snap = seedSnap(o);
        if (o && typeof o.name === "string" && validSnap(snap)) pages.push({ id: nextPageId++, name: o.name.slice(0, 30), snap });
      } catch (e) { /* skip a damaged entry */ }
    }
  }
  function switchPage(i) {
    if (i === curPage || !pages[i]) return;
    pages[curPage].snap = snapshot();
    curPage = i; confirmDelete = null; renaming = false;
    loadSnapshot(pages[i].snap);
    renderPageBar();
    compute();
    savePages();
  }
  /** A new page starts as an exact copy of the page on screen; changing it never touches the original. */
  function newPage() {
    if (pages.length >= MAX_PAGES) return;
    pages[curPage].snap = snapshot();
    pages.push({ id: nextPageId, name: "Page " + nextPageId, snap: clone(pages[curPage].snap) });
    nextPageId++;
    switchPage(pages.length - 1);
  }
  function deletePage() {
    if (curPage === 0) return;
    pages.splice(curPage, 1);
    curPage = Math.min(curPage - 1, pages.length - 1);
    confirmDelete = null;
    loadSnapshot(pages[curPage].snap);
    renderPageBar();
    compute();
    savePages();
  }
  /** Mixed-fleet controls of a page: on/off, which vehicle types may be used, street rule. */
  function mixBarHtml(esc) {
    const mx = state.mix;
    const chips = Object.keys(D.vehicles).map((n) => {
      const on = mx.vehicles.includes(n);
      return `<button class="chip${on ? " on" : " off"}" data-mixveh="${esc(n)}" title="${esc(n)}: ${D.vehicles[n].floor_eup} EUP floor, ${D.vehicles[n].payload_t} t payload, ${D.vehicles[n].fixed_chf_h || "bike"} CHF/h">${esc(n.replace(/ (3\.5|7\.5|18|40) t,?/, " $1 t").replace("Delivery van", "Van").replace("Semi-trailer", "Semi"))}</button>`;
    }).join("");
    if (planActive()) return `<div class="pg-mix"><span class="dim">Mixed fleet: the route planner (section 01, quick plan or full optimiser) chooses the vehicle type per delivery.</span></div>`;
    return `<div class="pg-mix"><label class="pg-mixon"><input type="checkbox" data-mix="on" ${mx.on ? "checked" : ""}> <b>Mixed fleet</b></label>
      <span class="pg-mixveh${mx.on ? "" : " dim"}">${chips}</span>
      <label class="pg-street${mx.on ? "" : " dim"}" title="ASSUMPTION: heavy vehicles (above 3.5 t) do not stop on living streets or service roads, except at stores with a big daily drop (own truck bay, parameter opt_street_rule_exempt_eup in the route optimiser card)"><input type="checkbox" data-mix="street" ${mx.streetRule ? "checked" : ""}> heavy vehicles skip living streets and service roads</label></div>`;
  }
  const ROLL_PER_EUP = 2; /* CST: 1 EUP = 2 roll containers (handbook sec. 2, data pack tab 5_System) */
  function carrierOptions(step) {
    const k = step === 0.5 ? "roll" : step === 1 ? "eup" : "custom";
    return `<option value="roll"${k === "roll" ? " selected" : ""}>Roll container (0.5 EUP)</option><option value="eup"${k === "eup" ? " selected" : ""}>Euro-pallet (1 EUP)</option>` + (k === "custom" ? `<option value="custom" selected>Custom step ${step} EUP</option>` : "");
  }
  function renderPageBar() {
    const bar = document.getElementById("pagebar");
    if (!bar) return;
    const esc = window.CSTControls.esc;
    bar.innerHTML = `<span class="pg-label">Pages</span>` + pages.map((p, i) => i === curPage && renaming
      ? `<input type="text" class="pg-name" maxlength="30" value="${esc(p.name)}" aria-label="Page name">`
      : `<button class="pg${i === curPage ? " on" : ""}" data-i="${i}">${esc(p.name)}</button>`).join("") +
      (pages.length < MAX_PAGES ? `<button class="pg add" data-act="new" title="New page: starts as a copy of the page on screen">+ New page</button>` : "") +
      `<span class="pg-tools"><button class="pg-tool" data-act="rename">Rename</button>` +
      (curPage > 0 ? `<button class="pg-tool${confirmDelete === curPage ? " danger" : ""}" data-act="delete">${confirmDelete === curPage ? "Really delete?" : "Delete"}</button>` : "") + `</span>` +
      (planActive()
        ? `<label class="pg-drop" title="The route planner picks the load carriers per delivery: euro-pallets for big drops, roll containers for small ones (CST units, 1 EUP = 2 roll containers). Switch the cost model to the sheet formula to set one carrier for all."><span>Load carrier</span> <select id="carrier" disabled><option>Per delivery (route planner)</option></select></label>`
        : `<label class="pg-drop" title="Load carrier for the last mile. Both are CST units: 1 EUP = 2 roll containers. The model still calculates everything in EUP; the carrier sets the smallest unit a vehicle can load (capacity step: roll container 0.5 EUP, pallet 1 EUP)."><span>Load carrier</span> <select id="carrier">${carrierOptions(state.P.capacity_rounding_step_eup)}</select></label>`) +
      `<span class="pg-note">${curPage === 0 ? "Reference page: starts from the base data on every load." : "Own settings, customers and demand. The other pages stay as they are."}</span>` +
      (curPage > 0 ? mixBarHtml(esc) : "");
    const inp = bar.querySelector(".pg-name");
    if (inp) {
      inp.focus(); inp.select();
      const done = (save) => {
        if (save && inp.value.trim()) pages[curPage].name = inp.value.trim().slice(0, 30);
        renaming = false; renderPageBar(); savePages();
      };
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") done(true); else if (e.key === "Escape") done(false); });
      inp.addEventListener("blur", () => { if (renaming) done(true); });
    }
  }
  function initPages() {
    restorePages();
    const bar = document.getElementById("pagebar");
    if (!bar) return;
    bar.addEventListener("change", (e) => {
      if (e.target.id === "carrier") {
        if (e.target.value === "roll") setParam("capacity_rounding_step_eup", 0.5);
        else if (e.target.value === "eup") setParam("capacity_rounding_step_eup", 1);
        window.CSTControls.sync(state); renderPageBar();
        return;
      }
      const m = e.target.dataset && e.target.dataset.mix;
      if (!m || curPage === 0) return;
      if (m === "on") state.mix.on = e.target.checked;
      if (m === "street") state.mix.streetRule = e.target.checked;
      state.preset = null; renderPageBar(); schedule();
    });
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.mixveh !== undefined && curPage > 0) {
        const n = b.dataset.mixveh, v = state.mix.vehicles;
        state.mix.vehicles = v.includes(n) ? v.filter((x) => x !== n) : v.concat([n]);
        state.preset = null; renderPageBar(); schedule();
        return;
      }
      if (b.dataset.i !== undefined) return switchPage(+b.dataset.i);
      if (b.dataset.act === "new") return newPage();
      if (b.dataset.act === "rename") { renaming = true; return renderPageBar(); }
      if (b.dataset.act === "delete") {
        if (confirmDelete === curPage) return deletePage();
        confirmDelete = curPage; renderPageBar();
        setTimeout(() => { if (confirmDelete === curPage) { confirmDelete = null; renderPageBar(); } }, 3000);
      }
    });
    renderPageBar();
  }

  // ---------------------------------------------------------------- street network
  /** Fastest-route matrix between both hubs and all customers on the OSM road graph (null = roads switched off). */
  function roadMatrix(P, vehicle, blocked) {
    return window.CSTRouting.streetMatrix(P, vehicle, D.customers, regOn() ? (P._regCtx || regCtx()) : null, blocked);
  }

  // ---------------------------------------------------------------- routing with a small cache
  const planCache = new Map();
  /* Streets the legal audit closed (see CSTRouting.planLegal): vehicle|rule context -> arc -> 144 ten-minute slots (1 = closed).
   * sharedMemory collects what every plan found, so new plans start with the known closures (few audit passes, fast).
   * startMemory keeps, per input (plan cache key), a small copy of the memory that input was FIRST planned with; a later
   * recalculation of the same input (e.g. after it left the plan cache) starts from that copy, so the same inputs always give
   * the same plan in a session (without it one input gave 24.90 or 25.22 CHF/pallet depending on what was calculated before). */
  const sharedMemory = new Map(), startMemory = new Map();
  const copyMemory = (src) => { const m = new Map(); for (const [k, arcs] of src) m.set(k, new Map([...arcs].map(([a, p]) => [a, p.slice()]))); return m; };
  function memoryFor(key) {
    if (!startMemory.has(key)) {
      startMemory.set(key, copyMemory(sharedMemory));
      if (startMemory.size > 200) startMemory.delete(startMemory.keys().next().value);
    }
    return copyMemory(startMemory.get(key));
  }
  /** Add what a plan found to the shared memory (union of closed slots). */
  function rememberClosures(mem) {
    for (const [k, arcs] of mem) {
      const into = sharedMemory.get(k) || new Map();
      for (const [a, p] of arcs) { const q = into.get(a); if (!q) into.set(a, p.slice()); else for (let i = 0; i < q.length; i++) if (p[i]) q[i] = 1; }
      sharedMemory.set(k, into);
    }
  }
  const lmCandidates = () => Object.values(D.vehicles).filter((v) => !v.name.startsWith("Semi"));
  const proxyCost = (P) => (v) => {
    const hourly = v.name === window.CSTModel.E_CARGO_BIKE ? (P.staff_cost_chf_h || 0) + (P.ebike_own_cost_chf_h || 0) : v.fixed_chf_h;
    return (hourly + (v.variable_chf_km + window.CSTPolicy.perKm(v,state.policy,P._future,P._policySide || "cst")) * v.city_kmh) / Math.max(0.5, v.floor_eup);
  };
  function regsOpts(P) {
    if (!regOn()) return null;
    return { ctx: P._regCtx || regCtx(), kreis: activeKreis(), dest: destOf, candidates: lmCandidates(), proxy: proxyCost(P) };
  }
  /** Customers and categories the router sees. The pallets-per-stop lever scales every store's OWN workbook demand by one
   *  common factor so the average drop equals the lever value; stores keep different amounts (never one flat number). */
  function planInputs(P) {
    // each customer's own basket (kg per product) and its on/off switch come first; untouched customers keep the workbook demand
    const custs = window.CSTCustDemand ? window.CSTCustDemand.apply(D.customers, state.cats, state) : D.customers;
    const u = state.dropLever && P && P.drop_size_eup > 0 ? P.drop_size_eup : 0;
    if (!(u > 0)) return { customers: custs, cats: state.cats };
    let tot = 0, cnt = 0;
    for (const cu of custs) {
      const c = state.cats[cu[2]];
      if (!c || !(c.eup_per_day > 0)) continue;
      if (state.enabled && state.enabled[cu[2]] === false) continue;
      tot += c.eup_per_day * (typeof cu[4] === "number" && cu[4] >= 0 ? cu[4] : 1); cnt++;
    }
    const k = tot > 0 ? u * cnt / tot : 1; // average drop per delivered customer = u
    const cats = {};
    for (const key of Object.keys(state.cats)) cats[key] = Object.assign({}, state.cats[key], { eup_per_day: state.cats[key].eup_per_day * k });
    return { customers: custs, cats };
  }
  /** The mixed fleet is only on for pages other than the Test page. */
  /** The route planner (quick plan by default, the full optimiser when switched on) replaces the single-vehicle plan and the
   *  older mixed fleet (routed mode only). */
  const planActive = () => !!(state.mode === "routed" && window.CSTOptimizer);
  const optActive = () => planActive() && !!(state.opt && state.opt.on);
  const mixActive = () => !planActive() && curPage > 0 && state.mix.on && state.mode === "routed";
  /** Vehicle types the optimiser may use: the page's choice plus the scenario's last-mile vehicle (today's reference plan). */
  const optVehicles = (lmVehicle) => { // fixed order (the data's), so the same choice always gives the same plan
    const want = new Set(state.opt.vehicles.concat([lmVehicle]));
    return Object.values(D.vehicles).filter((v) => want.has(v.name) && !v.name.startsWith("Semi"));
  };
  function getPlan(P, lmVehicle, hubLocation, noMix) {
    const useMix = mixActive() && !noMix, useOpt = planActive() && !noMix, fast = !optActive();
    const key = JSON.stringify([lmVehicle, hubLocation, routeKey(P), state.enabled, state.cats, state.custOff, state.custKg, state.dropLever ? P.drop_size_eup : 0,
      useMix ? [state.mix.vehicles, state.mix.streetRule, P.opt_street_rule_exempt_eup] : 0, useOpt ? [fast, optVehicles(lmVehicle).map((v) => v.name), OPT_PARAMS.map((n) => P[n]), state.mix.streetRule] : 0,
      regOn() ? [P._regCtx || regCtx(),state.policy,P._future] : 0, window.CSTConsol ? window.CSTConsol.weights() : 0]);
    if (planCache.has(key)) return planCache.get(key);
    const vehicle = D.vehicles[lmVehicle];
    const inp = planInputs(P);
    const mixed = useMix ? { vehicles: state.mix.vehicles.map((n) => D.vehicles[n]).filter(Boolean), streetRule: state.mix.streetRule, roadFor: (v) => roadMatrix(P, v) } : null;
    const optimise = useOpt ? { vehicles: optVehicles(lmVehicle), streetRule: state.mix.streetRule, roadFor: (v) => roadMatrix(P, v), fast } : null;
    const memory = memoryFor("plan|" + key);
    const plan = window.CSTRouting.planLegal(P, vehicle, inp.customers, inp.cats,
      { hub: hubLocation === "City edge" ? "edge" : "inner", enabled: state.enabled, mixed, optimise, regs: regsOpts(P), weights: window.CSTConsol ? window.CSTConsol.weights() : undefined, memory, roadsFor: (v, blocked) => roadMatrix(P, v, blocked) });
    rememberClosures(memory);
    planCache.set(key, plan);
    if (planCache.size > 40) planCache.delete(planCache.keys().next().value);
    return plan;
  }

  const directCache=new Map();
  function getDirectPlan(P,sc) {
    if (!regOn() || P.routing_use_roads!==1) return null;
    const v=D.vehicles[sc.road_vehicle], inp=planInputs(P), ctx=regCtx("direct",P._future);
    const DP=Object.assign({},P,{lm_start_h:P.road_tour_start_h, lm_bundling:P.road_bundle_shippers, _policySide:"direct",_regCtx:ctx, premium_delivery:0, // premium early delivery is a CST offer
      _directTrunkMin:P.road_main_distance_km/P.road_access_speed_kmh*60});
    const key=JSON.stringify([v.name,routeKey(DP),DP.road_bundle_shippers,DP._directTrunkMin,DP.road_main_distance_km,ctx,state.policy,state.enabled,state.cats,state.custOff,state.custKg,state.dropLever?P.drop_size_eup:0]);
    if(directCache.has(key))return directCache.get(key);
    const memory=memoryFor("direct|"+key);
    const out=window.CSTRouting.planLegal(DP,v,inp.customers,inp.cats,{hub:"edge",enabled:state.enabled,regs:{ctx,kreis:activeKreis(),dest:destOf,candidates:[],proxy:proxyCost(DP)},
      roadsFor:(v,b)=>roadMatrix(DP,v,b),memory,skipConsolidation:true});
    rememberClosures(memory);
    directCache.set(key,out);if(directCache.size>12)directCache.delete(directCache.keys().next().value);
    return out;
  }
  function directCheck(P, sc, future) {
    const R = RG(), ctx = regCtx("direct",future), v = D.vehicles[sc.road_vehicle], n = {ok:0,bad:0,ver:0};
    planInputs(P).customers.forEach((cu,i) => { // switched-off customers / empty baskets come back with an unknown category and are skipped
      if (state.enabled[cu[2]]===false || !(state.cats[cu[2]]?.eup_per_day>0)) return;
      if (!R) { n.ver++; return; }
      const cat=state.cats[cu[2]], w=R.legalWindow(v,destOf(i),ctx,Math.max(P.road_tour_start_h,cat.window_start_h)*60,cat.window_end_h*60);
      if (w.usable) n.ok++; else if (w.flagged) n.ver++; else n.bad++;
    });
    return n;
  }
  function priced(P, sc, mode, noMix) {
    const future=P._future;
    P=window.CSTModel.applyLevers(P, mode); // goods + bundling levers -> model / router params
    P=Object.assign({},P, {_policy:state.policy,_regCtx:regCtx("cst",future),night_premium_share:0,night_start_h:23,night_end_h:6});
    if (future) P.hgv_night_ban_end_h=future.nightEnd;
    else P.hgv_night_ban_end_h=5;
    const checked=directCheck(P,sc,future);
    const finish=(r,plan)=>{
      if(!r.ok)return r;
      let direct=null;
      if(mode==="routed") { try {direct=getDirectPlan(P,sc);} catch(e) {direct={ok:false,errors:[e.message]};} }
      return window.CSTPolicy.apply(r,P,sc,plan,state.reg,state.policy,future,checked,direct);
    };
    let plan = getPlanSafe(P, sc, noMix);
    let replaced = null;
    // the chosen last-mile vehicle may not legally serve any delivery: use the cheapest legal alternative instead (and say so)
    if (!plan.ok && plan.needsVehicle && plan.needsVehicle !== sc.lm_vehicle) {
      replaced = sc.lm_vehicle;
      sc = Object.assign({}, sc, { lm_vehicle: plan.needsVehicle });
      plan = getPlanSafe(P, sc, noMix);
      if (plan.ok) plan.replaced = replaced;
    }
    const out = { sc, replaced };
    if (mode === "formula") return Object.assign(out, { result: finish(window.CSTModel.evaluate(P, D.vehicles, sc, {}),plan), plan });
    if (!plan.ok) return Object.assign(out, { result: { ok: false, errors: plan.errors }, plan });
    return Object.assign(out, { result: finish(window.CSTRouting.priceRouted(P, D.vehicles, sc, {}, plan, AREA),plan), plan });
  }
  function getPlanSafe(P, sc, noMix) {
    try { return getPlan(P, sc.lm_vehicle, sc.hub_location, noMix); } catch (e) { return { ok: false, errors: ["routing error: " + e.message] }; }
  }

  // ---------------------------------------------------------------- legal operating times
  let PEcur = null;
  const PE = () => PEcur || state.P;
  /**
   * Start times of the road truck and the last-mile vehicle are pushed to the earliest legal minute (national night / Sunday ban,
   * local night-ban zones). The user's own value stays in the control; the legal one is what the model uses and is reported.
   */
  function legalParams(P, future) {
    const adj = [], P2 = Object.assign({}, P);
    const R = RG();
    if (!R || !state.reg.enabled) return { P2, adj };
    const ctx = regCtx("direct",future);
    P2.hgv_night_ban_end_h = future ? future.nightEnd : 5;
    // last mile: the legal minute is the DEPARTURE from the hub, so the shift (loading) starts earlier by the fixed loading time
    const one = (label, param, vehicleName) => {
      const v = D.vehicles[vehicleName];
      if (!v) return;
      const want = P[param] * 60;
      const e = R.earliestStart(v, param === "lm_start_h" ? regCtx("cst",future) : ctx, param === "lm_start_h" ? activeKreis() : [], want);
      if (e.none) adj.push({ label, param, vehicle: vehicleName, status: R.STATUS.INF, wanted: want, legal: null, reasons: e.reasons.map((x) => x.why), cites: e.reasons.map((x) => x.cite) });
      else if (e.adjusted) { if (param !== "lm_start_h") P2[param] = e.minute / 60; adj.push({ label, param, vehicle: vehicleName, status: R.STATUS.OK, wanted: want, legal: e.minute, reasons: e.reasons.map((x) => x.why), cites: e.reasons.map((x) => x.cite) }); }
    };
    one("Last-mile start", "lm_start_h", state.sc.lm_vehicle);
    one("Road truck start", "road_tour_start_h", state.sc.road_vehicle);
    if (!state.policy.direct.night) P2.road_tour_start_h=Math.max(6,P2.road_tour_start_h);
    P2._future=future;
    return { P2, adj };
  }

  // ---------------------------------------------------------------- break-even sweeps (sheet formula)
  function sweep(param, xs) {
    return xs.map((x) => {
      const r = window.CSTModel.evaluate(window.CSTModel.applyLevers(Object.assign({}, PE(), { [param]: x }), "formula"), D.vehicles, state.sc, {});
      return r.ok ? r.m_max : NaN;
    });
  }
  const range = (lo, hi, n) => Array.from({ length: n }, (_, i) => lo + (hi - lo) * i / (n - 1));
  function sweeps() {
    const P = PE(), PL = window.CSTModel.applyLevers(P, "formula");
    const one = (param, title, xs, unit, xFmt) => {
      const ys = sweep(param, xs);
      const x0 = P[param];
      const r0 = window.CSTModel.evaluate(PL, D.vehicles, state.sc, {});
      return { title, xs, ys, x0, y0: r0.ok ? r0.m_max : NaN, unit, xFmt };
    };
    const stopKm = (() => { const r = window.CSTModel.evaluate(PL, D.vehicles, state.sc, {}); return r.ok ? r.detail.dstop_cst : 0.5; })();
    const sd = one("stop_distance_override_km", "vs. distance between stops (km)", range(0.1, 4, 40), "km between stops");
    sd.x0 = P.stop_distance_override_km > 0 ? P.stop_distance_override_km : stopKm;
    return [
      one("drop_size_eup", "vs. pallets per stop", range(0.25, 12, 48), "pallets per stop"),
      one("daily_volume_per_shipper", "vs. daily volume per shipper", range(20, 1200, 60), "pallets/day per shipper"),
      one("shippers_bundled", "vs. reference shippers N (total demand)", range(1, 12, 12), "reference shippers"),
      sd,
    ];
  }

  // ---------------------------------------------------------------- comparisons
  function compareHub() {
    const out = {};
    for (const loc of ["Inner city", "City edge"]) out[loc] = priced(PE(), Object.assign({}, state.sc, { hub_location: loc }), state.mode).result;
    return out;
  }
  function compareBundle(cur) {
    const N = window.CSTModel.applyLevers(PE(), state.mode).shippers_bundled; // number of goods = number of wholesalers
    if (!(N > 1)) return null;
    const on = PE().lm_bundling === 1;
    const alt = priced(Object.assign({}, PE(), { lm_bundling: on ? 0 : 1 }), state.sc, state.mode).result;
    const a = on ? cur : alt, b = on ? alt : cur;
    const diff = a.ok && b.ok && (!a.policy || a.policy.comparable) && (!b.policy || b.policy.comparable) ? a.cst_cost - b.cst_cost : NaN;
    return {
      aTitle: `Bundled: one CST fleet for ${N} goods`, a, bTitle: `Unbundled: ${N} wholesaler fleets`, b, aOn: on,
      note: isFinite(diff) ? `Bundling ${diff <= 0 ? "saves" : "costs"} <b>${window.CSTResults.chf(Math.abs(diff))} CHF per pallet</b> in the CST chain: fewer, fuller tours to the same customers.` : "",
    };
  }

  // ---------------------------------------------------------------- compute + render
  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; compute(); });
  }

  function compute() {
    window.CSTControls.sync(state);
    savePagesSoon();
    let out;
    const lp = legalParams(state.P);
    PEcur = lp.P2;
    try { out = priced(PEcur, state.sc, state.mode); } catch (e) { out = { result: { ok: false, errors: ["unexpected error: " + e.message] }, plan: null, sc: state.sc }; }
    const r = out.result;
    const effState = out.sc && out.sc !== state.sc ? Object.assign({}, state, { sc: out.sc }) : state;
    if (window.CSTPolicyUI) window.CSTPolicyUI.render({state, result:r, plan:out.plan, onChange:schedule,
      run:future=>priced(legalParams(state.P,future).P2,state.sc,state.mode).result});
    if (window.CSTRegUI) window.CSTRegUI.render({ state, effState, plan: out.plan, result: r, adj: lp.adj, replaced: out.replaced, destOf, regCtx, directCheck:directCheck(PEcur,state.sc), lmCandidates: lmCandidates(), P: PEcur, onChange: schedule });
    const errBox = document.getElementById("errors");
    window.CSTResults.live(r, state.P.main_haul_price_chf_eup);
    const busy = document.getElementById("road-busy");
    if (busy) busy.hidden = true;
    if (out.plan) window.CSTMap.update({ plan: out.plan, hub_location: state.sc.hub_location, hubSel: state.hubSel, enabled: state.enabled, custOff: state.custOff, hideOff: state.hideOff, selectedCustomer: window.CSTCustDemand ? window.CSTCustDemand.selected() : null, P: PEcur });
    if (window.CSTWorkbook) window.CSTWorkbook.render(state, selectHub);
    updateMapCard(out.plan, r, effState);
    renderMixCard(out.plan, r);
    if (window.CSTOptUI) window.CSTOptUI.render({ state, plan: out.plan, result: r, active: planActive(), vehicles: lmCandidates().map((v) => v.name),
      lmVehicle: effState.sc.lm_vehicle, onChange: () => { state.preset = null; renderPageBar(); schedule(); },
      select: (i) => { if (window.CSTCustDemand) window.CSTCustDemand.select(i, false); window.CSTMap.setCustomerView(state.custOff, i); } });
    if (window.CSTConsol) window.CSTConsol.render({ plan: out.plan, onChange: schedule });
    if (window.CSTPremiumUI) window.CSTPremiumUI.render({ state, plan: out.plan, result: r, routed: state.mode === "routed", onChange: () => { state.preset = null; renderPageBar(); schedule(); } });
    if (window.CSTCustDemand) {
      const lv = D.vehicles[effState.sc.lm_vehicle];
      window.CSTCustDemand.render({ state, cats: state.cats, plan: out.plan, vehicle: lv, step: PEcur.capacity_rounding_step_eup || 0.5,
        chainPerPallet: r && r.ok ? r.cst_cost : NaN, roadPerPallet: r && r.ok ? r.road_cost : NaN, onChange: schedule,
        onSelect: (i) => { window.CSTMap.setCustomerView(state.custOff, i); if (window.CSTRegUI) window.CSTRegUI.selectCustomer(i, true); } });
    }
    tick();
    if (!r.ok) {
      lastGood = null;
      errBox.hidden = false;
      errBox.innerHTML = "<b>These inputs cannot be calculated:</b> " + r.errors.map((e) => window.CSTControls.esc(e)).join(" · ") + (lastGood ? "<br>The results below still show the last valid calculation." : "");
      document.getElementById("results").style.opacity = 0.55; document.getElementById("results").querySelectorAll(".kpis,.card").forEach(e=>e.hidden=true);
      return;
    }
    errBox.hidden = true;
    document.getElementById("results").style.opacity = 1; document.getElementById("results").querySelectorAll(".kpis,.card").forEach(e=>e.hidden=false);
    lastGood = r;
    // the other hub site needs a whole second plan: show the current one at once and fill the other in right after the page has drawn
    const curHub = state.sc.hub_location, otherHub = curHub === "City edge" ? "Inner city" : "City edge";
    const quickHub = { [curHub]: priced(PE(), Object.assign({}, state.sc, { hub_location: curHub }), state.mode).result, [otherHub]: { ok: false, errors: ["calculating…"] } };
    const ctx = {
      state: effState, result: r, plan: out.plan, sweeps: sweeps(), cmpHub: quickHub, cmpBundle: compareBundle(r),
      wtp, onWtp: () => window.CSTResults.render(Object.assign(ctx, {})), inputsFilter, extraNotes, clockMin,
    };
    window.CSTResults.render(ctx);
    lastCtx = ctx;
    const token = ++hubToken;
    setTimeout(() => {
      if (token !== hubToken || lastCtx !== ctx) return;
      try { ctx.cmpHub = compareHub(); } catch (e) { ctx.cmpHub = Object.assign({}, quickHub, { [otherHub]: { ok: false, errors: ["routing error: " + e.message] } }); }
      if (token === hubToken && lastCtx === ctx) window.CSTResults.render(ctx);
    }, 60);
  }
  let hubToken = 0;
  let lastCtx = null;

  function updateMapCard(plan, r, st) {
    const card = document.getElementById("map-card");
    const lv = (st || state).sc.lm_vehicle;
    if (!plan || !plan.ok) {
      card.innerHTML = `<h4>Routing</h4><div class="row">${window.CSTControls.esc((plan && plan.errors || ["not available"]).join("; "))}</div>`;
      return;
    }
    const T = Object.assign({},plan.totals);
    for (const a of plan.altFleets || []) {
      const x=a.fleet.totals;
      for(const k of ["pallets","stops","tours","vehicles","km","drive_h"]) T[k]+=x[k];
      T.last_delivery_h=Math.max(T.last_delivery_h,x.last_delivery_h);
    }
    const fmt = window.CSTResults.chf;
    card.innerHTML = `<h4>${state.mode === "routed" ? "Routed last mile" : "Map tours (illustration)"}</h4>
      <div class="row">Vehicle<b>${T.mix ? (T.mix.usedSingle ? window.CSTControls.esc(T.mix.usedSingle) + " (best alone)" : "Mixed: " + T.mix.rows.length + " types") : window.CSTControls.esc(lv)}</b></div>
      <div class="row">Scheduled / demand EUP<b>${fmt(T.pallets, 1)} / ${fmt(T.volume_eup,1)}</b></div>
      <div class="row">Stops · tours<b>${Math.round(T.stops)} · ${Math.round(T.tours)}</b></div>
      <div class="row">Vehicles (shifts)<b>${Math.round(T.vehicles)}</b></div>
      <div class="row">Km per pallet<b>${fmt(T.km / T.pallets)}</b></div>
      <div class="row">Routing<b>${plan.road ? "OSM streets" : "Straight line × detour"}</b></div>
      <div class="row">Avg. driving speed<b>${T.drive_h > 0 ? fmt(T.km / T.drive_h, 1) : "–"} km/h</b></div>
      <div class="row">Last delivery<b>${window.CSTResults.clock(T.last_delivery_h)}</b></div>
      ${r && r.ok ? `<div class="row">CST estimate CHF / pallet<b style="color:var(--mint)">${fmt(r.cst_cost)}</b></div>` : ""}
      ${plan.fleetCount > 1 ? `<div class="row" style="color:var(--amber)">Showing shipper 1 of ${plan.fleetCount} fleets</div>` : ""}
      <div class="legend">${Object.entries(window.CSTCharts.WINDOW_COLORS).map(([e, c]) => `<div><span class="swatch" style="background:${c}"></span>tour for window until ${String(e).padStart(2, "0")}:00</div>`).join("")}
        <div><span class="dot" style="background:#fff"></span>customer served by now</div></div>`;
    document.getElementById("map-note").innerHTML = state.mode === "routed"
      ? (plan.opt ? (plan.opt.fast ? "Tours: quick plan (route planner card below)." : "Tours: route optimiser (card below).") + " It picks the load carriers and the vehicle type for every delivery, routes each type on its own legal streets (windows, legal street at the arrival minute, nearest neighbour + 2-opt, merge and relocate, shifts), then learns from the tours and moves deliveries that are cheaper elsewhere." : "") + (plan.opt ? "" : plan.road
        ? "Tours: in-browser heuristic (sweep per delivery window, nearest neighbour + 2-opt on drive time, shifts ≤ max shift). Every leg is the fastest route on the OpenStreetMap street network: one-way streets, speed limits (or our class defaults where OSM has none), the vehicle's top speed and an urban traffic factor. Numbers on the vehicles are driver shifts."
        : "Tours: in-browser heuristic. Street routing is switched off, so distances are straight lines × detour factor and the lines on the map are not street routes.")
      : "The cost now uses the sheet formula; the tours on the map are the routed plan for the same settings, shown for illustration.";
  }

  // ---------------------------------------------------------------- mixed fleet card
  let mixToken = 0;
  function renderMixCard(plan, r) {
    const card = document.getElementById("mix-card");
    if (!card) return;
    if (!mixActive()) { card.hidden = true; return; }
    card.hidden = false;
    const esc = window.CSTControls.esc, f1 = (x) => (isFinite(x) ? window.CSTResults.chf(x) : "–");
    const mx = plan && plan.ok && plan.totals.mix;
    if (!mx) {
      card.innerHTML = `<div class="card-eyebrow">Mixed fleet · which vehicle serves which customers</div>
        <p class="fine">${plan && plan.ok ? "No mix: pick at least two vehicle types that can carry a pallet, with the bundled last mile (one CST fleet for all shippers)." : "Not available: " + esc(((plan && plan.errors) || ["no plan"]).join("; "))}</p>`;
      return;
    }
    const rows = mx.rows.map((x) => `<tr><td>${esc(x.name)}${x.hgv ? ' <small class="dim">heavy</small>' : ""}</td><td class="num">${Math.round(x.stops)}</td><td class="num">${f1(x.pallets)}</td>
      <td class="num">${Math.round(x.tours)}</td><td class="num">${Math.round(x.vehicles)}</td><td class="num">${f1(x.pallets_per_tour)} / ${f1(x.capacity)}</td><td class="num">${f1(x.stops_per_tour)}</td><td class="num">${f1(x.chf_per_pallet)}</td></tr>`).join("");
    const headline = mx.usedSingle
      ? `Mixing did not pay here: <b>${esc(mx.usedSingle)}</b> alone is the cheapest way to serve these customers, so the plan uses it.`
      : `Each customer goes to the vehicle type that serves it cheapest. Bigger vehicles take the big drops (more pallets and stops per tour), vans the small ones.`;
    card.innerHTML = `<div class="card-eyebrow">Mixed fleet · which vehicle serves which customers</div>
      <p class="fine" style="margin-top:0">${headline}${mx.streetRule ? ` ${mx.narrowStops} customers on living streets or service roads are served by light vehicles only (ASSUMPTION); stores there with at least ${f1(window.CSTOptimizer ? window.CSTOptimizer.params(state.P).opt_street_rule_exempt_eup : 0)} EUP a day count as having a truck loading bay (same ASSUMPTION parameter as the route optimiser).` : ""}</p>
      <div class="table-scroll"><table class="mini"><thead><tr><th>Vehicle type</th><th class="num">Stops</th><th class="num">Pallets</th><th class="num">Tours</th><th class="num">Shifts</th><th class="num">Pallets per tour / capacity</th><th class="num">Stops per tour</th><th class="num">Tour cost, CHF/pallet*</th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="hub-sec">Whole chain, CHF per pallet, if one type did everything</div>
      <div id="mix-singles" class="fine">calculating…</div>
      <p class="fine">* vehicle km and paid hours of the tours only (planner estimate), not the full chain price.</p>`;
    const token = ++mixToken;
    setTimeout(() => {
      if (token !== mixToken) return;
      const el = document.getElementById("mix-singles");
      if (!el) return;
      const items = mx.singles.map((s) => {
        let o = null;
        try { o = priced(state.P, Object.assign({}, state.sc, { lm_vehicle: s.name }), "routed", true).result; } catch (e) { o = null; }
        return [s.name, o && o.ok ? o.cst_cost : null];
      });
      const mixedCost = r && r.ok ? r.cst_cost : null;
      const blocked = (n) => mx.streetRule && mx.narrowStops > 0 && (mx.singles.find((s) => s.name === n) || {}).hgv;
      el.innerHTML = `<div class="mix-cmp">` + items.map(([n, c]) => `<div><span>${esc(n)}${blocked(n) ? " <small>(would enter the narrow streets)</small>" : ""}</span><b>${c === null ? "–" : f1(c)}</b></div>`).join("")
        + `<div class="best"><span>${mx.usedSingle ? "This plan (single type)" : "Mixed fleet"}</span><b>${mixedCost === null ? "–" : f1(mixedCost)}</b></div></div>`;
    }, 30);
  }

  // ---------------------------------------------------------------- clock / animation
  let simSpeed = 40; // simulated minutes per real second
  function tick() {
    const s = window.CSTMap.setClock(clockMin, playing !== null);
    document.getElementById("clock-label").textContent = window.CSTResults.clock(clockMin / 60);
    document.getElementById("clock").value = clockMin;
    const pct = s.total ? s.delivered / s.total * 100 : 0;
    document.getElementById("clock-stats").innerHTML = s.total
      ? `<b>${s.onRoad}</b> on the road · <b>${s.loading}</b> loading at the hub · <b>${s.delivered.toFixed(1)}</b> / ${s.total.toFixed(1)} pallets delivered (${pct.toFixed(0)} %)${s.scaled ? ` · per shipper` : ""}`
      : "";
    if (window.CSTFleet) window.CSTFleet.render(s.states || [], s.sim, clockMin);
    const g = document.getElementById("gantt");
    if (g) window.CSTCharts.moveGanttClock(g, clockMin);
  }
  function togglePlay() {
    const btn = document.getElementById("play");
    if (playing) { clearInterval(playing); playing = null; btn.textContent = "▶"; return; }
    if (clockMin >= 700) clockMin = 180;
    btn.textContent = "❚❚";
    playing = setInterval(() => {
      clockMin += simSpeed * 0.04;
      if (clockMin >= 720) { clockMin = 720; togglePlay(); }
      tick();
    }, 40);
  }

  // ---------------------------------------------------------------- handlers
  // Changing a road-class speed means a new search over the whole street network (about a second), so wait
  // until the slider rests. Everything else, including urban_speed_factor, recalculates immediately.
  let slowTimer = null;
  /** Use one of the workbook's hub candidates: moves the hub of its group and switches to that group. */
  function selectHub(category, id) {
    const h = WB && id ? WB.hubs.find((x) => x.id === id && x.category === category) : null;
    if (h) {
      state.hubSel[category] = h.id;
      if (category === "Inner city") { state.P.hub_lat = h.lat; state.P.hub_lon = h.lon; }
      else { state.P.hub_edge_lat = h.lat; state.P.hub_edge_lon = h.lon; }
    }
    state.sc.hub_location = category;
    state.preset = null;
    schedule();
  }

  function setParam(n, v) {
    state.P[n] = v;
    if (n === "drop_size_eup") state.dropLever = true;
    state.preset = null;
    if (n.startsWith("speed_kmh_")) {
      clearTimeout(slowTimer);
      const el = document.getElementById("road-busy");
      if (el) el.hidden = false;
      slowTimer = setTimeout(() => { schedule(); }, 350);
    } else schedule();
  }
  function applyPreset(id) {
    const pr = CONTENT.PRESETS.find((p) => p.id === id);
    state.P = Object.assign({}, BASE);
    state.dropLever = false;
    state.sc = Object.assign({}, BASE_SC);
    state.hubSel = defaultHubSel();
    extraNotes = [];
    if (pr.p) Object.assign(state.P, pr.p);
    if (pr.scale) for (const [k, f] of Object.entries(pr.scale)) state.P[k] = BASE[k] * f;
    if (pr.sc) Object.assign(state.sc, pr.sc);
    if (pr.fromParam) for (const [k, src] of Object.entries(pr.fromParam)) state.P[k] = BASE[src];
    if (pr.special === "breakdown") {
      const shuttle = roadShuttleCost(state.P);
      state.P.main_haul_price_chf_eup = +shuttle.toFixed(2);
      const shuttleCo2 = roadShuttleCo2(state.P);
      if (state.P.co2_electricity_kg_kwh > 0 && state.P.funicular_distance_km > 0) {
        state.P.funicular_kwh_per_eup_km = shuttleCo2 / (state.P.funicular_distance_km * state.P.co2_electricity_kg_kwh);
        extraNotes.push(`Funicular breakdown: main-haul emissions = the truck shuttle's ${shuttleCo2.toFixed(2)} kg CO2-eq/pallet ("funicular energy per pallet-km" set to the equivalent).`);
      }
      state.P.funicular_speed_kmh = state.P.road_access_speed_kmh;
      extraNotes.push(`Funicular breakdown (team ASSUMPTION): M replaced by a full 18 t truck shuttle from the consolidation hub to the urban hub = ${shuttle.toFixed(2)} CHF/pallet (CST truck rates, ${state.P.funicular_distance_km} km each way); "funicular speed" set to the road speed.`);
    }
    state.preset = id;
    schedule();
  }
  /** Pallets per full 18 t diesel shuttle truck (payload or floor space). */
  function shuttleLoad(P) {
    const v = D.vehicles["Truck 18 t, diesel"];
    const w = window.CSTModel.averageWeightKg(P) || 300;
    const step = P.capacity_rounding_step_eup;
    return Math.max(step, Math.min(v.floor_eup, Math.floor(v.payload_t * 1000 / w / step + 1e-9) * step));
  }
  /** kg CO2-eq per pallet of that shuttle, there and back. */
  function roadShuttleCo2(P) {
    return 2 * P.funicular_distance_km * window.CSTModel.vehicleCo2KgKm(P, "Truck 18 t, diesel") / shuttleLoad(P);
  }
  /** Fallback main haul when the funicular is down: full 18 t diesel truck there and back, per pallet (CST rates). */
  function roadShuttleCost(P) {
    const v = D.vehicles["Truck 18 t, diesel"];
    const w = window.CSTModel.averageWeightKg(P) || 300;
    const step = P.capacity_rounding_step_eup;
    const q = Math.max(step, Math.min(v.floor_eup, Math.floor(v.payload_t * 1000 / w / step + 1e-9) * step));
    const km = 2 * P.funicular_distance_km;
    const h = km / P.road_access_speed_kmh + (P.loading_fixed_min + q * P.loading_per_eup_min) / 60 + q * w / 1000 * P.unload_min_per_1000kg / 60;
    const pct = P.congestion_surcharge * P.switch_congestion + P.fuel_surcharge_diesel * P.switch_fuel;
    return (km * v.variable_chf_km + h * v.fixed_chf_h) * (1 + pct) / q;
  }

  function buildChips() {
    const box = document.getElementById("cat-chips");
    const counts = {};
    D.customers.forEach((c) => { counts[c[2]] = (counts[c[2]] || 0) + 1; });
    box.innerHTML = Object.keys(D.categories).filter((c) => counts[c]).map((c) =>
      `<span class="chip on" data-cat="${c}"><span class="dot" style="background:${window.CSTMap.catColor(c, D.categories)}"></span>${c.replace("_", " ")} <small>${counts[c]}</small></span>`).join("") +
      '<span class="fine" style="align-self:center;margin:0 0 0 6px">Click a category to drop it from today\'s deliveries.</span>';
    box.querySelectorAll(".chip").forEach((ch) => ch.addEventListener("click", () => {
      const c = ch.dataset.cat;
      state.enabled[c] = state.enabled[c] === false;
      ch.classList.toggle("on", state.enabled[c]); ch.classList.toggle("off", !state.enabled[c]);
      state.preset = null;
      schedule();
    }));
  }

  function initInputsTable() {
    document.getElementById("inputs-search").addEventListener("input", (e) => { inputsFilter.q = e.target.value.trim().toLowerCase(); if (lastCtx) window.CSTResults.render(lastCtx); });
    document.querySelectorAll("#inputs-origin button").forEach((b) => b.addEventListener("click", () => {
      document.querySelectorAll("#inputs-origin button").forEach((x) => x.classList.toggle("on", x === b));
      inputsFilter.o = b.dataset.o;
      if (lastCtx) window.CSTResults.render(lastCtx);
    }));
  }

  function start() {
    const selectVehicle = (id) => { window.CSTMap.select(id); if (window.CSTFleet) window.CSTFleet.refresh(); tick(); };
    window.CSTMap.init({ onHubSelect: selectHub, onVehicleSelect: selectVehicle, onCustomerSelect: (i) => window.CSTCustDemand ? window.CSTCustDemand.select(i, true) : (window.CSTRegUI && window.CSTRegUI.selectCustomer(i)) });
    if (window.CSTFleet) window.CSTFleet.init({ onSelect: selectVehicle });
    document.querySelectorAll("#sim-speed button").forEach((b) => b.addEventListener("click", () => {
      simSpeed = +b.dataset.s;
      document.querySelectorAll("#sim-speed button").forEach((x) => x.classList.toggle("on", x === b));
    }));
    window.CSTControls.init(state, {
      onParam: (n, v, isReset) => { setParam(n, v); if (isReset) window.CSTControls.sync(state); },
      onScenario: (k, v) => { state.sc[k] = v; state.preset = null; schedule(); },
      onMode: (m) => { state.mode = m; schedule(); },
      onPreset: applyPreset,
      onResetAll: () => {
        state.policy = window.CSTPolicy.defaults(); state.reg = {enabled:true,day:1,holiday:false,permits:[],pick:null};
        state.cats = deepCats(); state.custOff = {}; state.custKg = {};
        Object.keys(state.enabled).forEach((c) => { state.enabled[c] = true; });
        document.querySelectorAll("#cat-chips .chip").forEach((ch) => { ch.classList.add("on"); ch.classList.remove("off"); });
        window.CSTControls.syncCategories(state);
        applyPreset("base");
      },
      onCategory: (cat, f, v) => { state.cats[cat][f] = v; state.preset = null; schedule(); },
    });
    buildChips();
    initInputsTable();
    initPages();
    document.getElementById("play").addEventListener("click", togglePlay);
    document.getElementById("clock").addEventListener("input", (e) => { clockMin = +e.target.value; tick(); });
    compute();
  }

  window.CSTApp = { state, compute, applyPreset };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
