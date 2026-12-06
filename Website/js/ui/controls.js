/* Variable panel: scenario choices, presets, and one slider + number field per parameter. */
(function () {
  "use strict";
  const D = () => window.CST_DATA;
  let api = {}, varEls = {};

  const fmtNum = (v) => {
    if (!isFinite(v)) return String(v);
    const a = Math.abs(v);
    return a >= 1000 ? String(Math.round(v * 100) / 100) : String(+v.toPrecision(6));
  };
  const human = (n) => n.replace(/_/g, " ");

  function tipHtml(name, extra) {
    const p = D().params[name];
    if (!p) return "";
    return `<b>${name}</b> · <span class="badge ${p.origin === "CST" ? "cst" : "asm"}">${p.origin}</span><br>` +
      `Base value: <b>${fmtNum(p.value)}</b> ${p.unit || ""}<br>Source: ${esc(p.source)}` + (p.note ? `<br>Note: ${esc(p.note)}` : "") + (extra || "");
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

  function bindTip(el, htmlFn) {
    const tip = document.getElementById("tooltip");
    el.addEventListener("mouseenter", () => { tip.innerHTML = htmlFn(); tip.hidden = false; });
    el.addEventListener("mousemove", (e) => {
      const x = Math.min(e.clientX + 14, window.innerWidth - 380), y = Math.min(e.clientY + 16, window.innerHeight - tip.offsetHeight - 10);
      tip.style.left = x + "px"; tip.style.top = y + "px";
    });
    el.addEventListener("mouseleave", () => { tip.hidden = true; });
  }

  function init(state, handlers) {
    api = handlers;
    buildScenario(state);
    buildPresets();
    buildGroups(state);
    document.getElementById("var-search").addEventListener("input", (e) => filter(e.target.value));
    document.getElementById("reset-all").addEventListener("click", () => api.onResetAll());
  }

  function buildScenario(state) {
    const row = document.getElementById("scenario-row");
    const vehicles = Object.values(D().vehicles);
    const opt = (v, sel) => `<option value="${esc(v.name)}"${v.name === sel ? " selected" : ""}>${esc(v.name)}${v.rate_origin === "ASSUMPTION" ? " (assumed rates)" : ""}</option>`;
    row.innerHTML = `
      <div class="scn"><label>Last-mile model</label>
        <div class="seg" id="mode-switch"><button data-mode="routed">Routed on the map</button><button data-mode="formula">Sheet formula</button></div>
        <div class="hint" id="mode-hint"></div></div>
      <div class="scn"><label>Last-mile vehicle <span class="badge cst" id="lmv-badge">CST</span></label>
        <select id="lm-vehicle">${vehicles.filter((v) => !v.name.startsWith("Semi")).map((v) => opt(v, state.sc.lm_vehicle)).join("")}</select>
        <div class="hint" id="lmv-hint"></div></div>
      <div class="scn"><label>Direct truck (benchmark) <span class="badge cst">CST</span></label>
        <select id="road-vehicle">${vehicles.filter((v) => v.name !== "E-cargo bike").map((v) => opt(v, state.sc.road_vehicle)).join("")}</select>
        <div class="hint" id="rv-hint"></div></div>
      <div class="scn"><label>Urban hub site <span class="badge asm">ASSUMPTION</span></label>
        <div class="seg" id="hub-switch-2"><button data-hub="Inner city">Inner city</button><button data-hub="City edge">City edge</button></div>
        <div class="hint">Rent and hub distance switch with the site</div></div>`;
    row.querySelectorAll("#mode-switch button").forEach((b) => b.addEventListener("click", () => api.onMode(b.dataset.mode)));
    row.querySelectorAll("#hub-switch-2 button").forEach((b) => b.addEventListener("click", () => api.onScenario("hub_location", b.dataset.hub)));
    document.querySelectorAll("#hub-switch button").forEach((b) => b.addEventListener("click", () => api.onScenario("hub_location", b.dataset.hub)));
    row.querySelector("#lm-vehicle").addEventListener("change", (e) => api.onScenario("lm_vehicle", e.target.value));
    row.querySelector("#road-vehicle").addEventListener("change", (e) => api.onScenario("road_vehicle", e.target.value));
  }

  function buildPresets() {
    const box = document.getElementById("presets");
    box.innerHTML = window.CST_CONTENT.PRESETS.map((p) => `<button class="preset" data-id="${p.id}" title="${esc(p.desc)}">${esc(p.label)}</button>`).join("");
    box.querySelectorAll(".preset").forEach((b) => b.addEventListener("click", () => api.onPreset(b.dataset.id)));
  }

  // Levers are grouped by where the number comes from, not by topic: what CST gave us, what we assumed.
  // The topic (Demand, Costs, ...) stays as a small tag on every lever and as a filter.
  const ORIGIN_GROUPS = [
    { id: "origin-cst", origin: "CST", title: "Given by CST", badge: "CST", cls: "cst",
      sub: "Values from the CST data pack and handbook. Treat them as facts; move them only to test how sensitive the result is." },
    { id: "origin-asm", origin: "ASSUMPTION", title: "Our assumptions", badge: "ASSUMPTION", cls: "asm",
      sub: "Our own estimates. Every one carries its reason or public source (hover the name)." },
  ];
  let topic = "All", query = "", expanded = { "origin-cst": true };

  function buildGroups(state) {
    const wrap = document.getElementById("groups");
    wrap.innerHTML = "";
    varEls = {};
    const all = [];
    for (const g of window.CST_CONTENT.GROUPS) {
      for (const it of g.items) if (D().params[it.n]) all.push(Object.assign({}, it, { tag: it.tag || g.tag || g.title }));
    }
    buildTopicBar(all);
    for (const og of ORIGIN_GROUPS) {
      const items = all.filter((it) => D().params[it.n].origin === og.origin)
        .sort((a, b) => (b.key ? 1 : 0) - (a.key ? 1 : 0));
      const nKey = items.filter((it) => it.key).length;
      const leverNames = new Set(all.map((x) => x.n));
      const noSlider = Object.entries(D().params).filter(([k, p]) => p.origin === og.origin && !leverNames.has(k)).length;
      const det = document.createElement("details");
      det.className = "group origin " + og.cls; det.open = true; det.dataset.id = og.id;
      det.innerHTML = `<summary><span class="badge ${og.cls}">${og.badge}</span><h3>${og.title}</h3>
        <span class="meta">${items.length} variables · ${nKey} key</span><span class="chev">›</span></summary>
        <p class="origin-sub">${og.sub}</p><div class="group-body"></div>
        <div class="more-bar"><button class="btn ghost small" data-more="${og.id}"></button>${noSlider ? `<span class="fine">+ ${noSlider} more inputs without a slider (solver settings, coordinates, per-vehicle emission factors) are listed in the table “All inputs” at the end of the page.</span>` : ""}</div>`;
      const body = det.querySelector(".group-body");
      for (const it of items) {
        const el = buildVar(it, state);
        el.classList.toggle("key", !!it.key);
        if (!it.key) el.classList.add("more");
        el.dataset.tag = it.tag;
        body.appendChild(el);
      }
      det.querySelector("[data-more]").addEventListener("click", () => { expanded[og.id] = !expanded[og.id]; applyFilter(); });
      wrap.appendChild(det);
      if (og.origin === "ASSUMPTION") wrap.appendChild(buildCategories(state));
    }
    const pubRoot = document.getElementById("public-data-root");
    if (pubRoot) { pubRoot.innerHTML = ""; pubRoot.appendChild(buildDataCard()); } else wrap.appendChild(buildDataCard());
    applyFilter();
  }

  function buildTopicBar(all) {
    const bar = document.getElementById("topic-bar");
    if (!bar) return;
    const tags = ["All", "Key", ...Array.from(new Set(all.map((it) => it.tag))).filter((t) => t !== "Key")];
    bar.innerHTML = `<span class="topic-label">Show topic</span>` + tags.map((t) =>
      `<button class="chip${t === topic ? " on" : ""}" data-t="${esc(t)}">${t === "Key" ? "★ Key levers" : esc(t)}</button>`).join("");
    bar.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      topic = b.dataset.t;
      bar.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      applyFilter();
    }));
  }

  /** Our own data from public sources: shown for transparency, not adjustable as a slider. */
  function buildDataCard() {
    const d = D(), det = document.createElement("details");
    det.className = "group origin pub"; det.open = true; det.dataset.id = "origin-pub";
    const cats = {};
    d.customers.forEach((c) => { cats[c[2]] = (cats[c[2]] || 0) + 1; });
    const area = window.CSTRouting ? window.CSTRouting.districtAreaKm2(d.district) : 0;
    const rs = window.CSTRoads && window.CSTRoads.stats();
    const items = [
      ["Customers", `${d.customers.length} points`, `Shops, restaurants and cafés in Zurich Kreis 4 and 5 from OpenStreetMap (${Object.keys(cats).length} categories). Switch categories on and off with the chips under the map. Pallets per day and delivery windows are our assumptions (table above).`],
      ["Street network", rs ? `${rs.edges.toLocaleString("en-US")} street pieces · ${Math.round(rs.km)} km` : "not loaded", rs ? `Drivable OpenStreetMap roads around Kreis 4 and 5, with one-way streets, speed limits (maxspeed) and HGV bans where mapped. Where OSM has no speed limit, our class defaults apply (Streets & driving speed).` : "js/data/roads.js is missing: run Website/tools/build-roads.ps1."],
      ["District", `Kreis 4 + 5 · ${area.toFixed(1)} km²`, "Administrative boundaries from OpenStreetMap; the area feeds the sheet formulas."],
      ["Urban hubs", "2 sites", "Pfingstweidstrasse 31 (inner city) and Zurich Altstetten station (city edge): addresses geocoded with OSM Nominatim. Choosing these sites is our assumption."],
    ];
    det.innerHTML = `<summary><span class="badge pub">PUBLIC DATA</span><h3>Our data</h3><span class="meta">${items.length} data sets · OpenStreetMap, ODbL</span><span class="chev">›</span></summary>
      <p class="origin-sub">Public data we collected ourselves. Not sliders: they define the map the model runs on. © OpenStreetMap contributors.</p>
      <div class="data-grid">${items.map(([h, v, t]) => `<div class="data-item"><div class="data-h">${h}</div><b>${v}</b><p>${t}</p></div>`).join("")}</div>`;
    return det;
  }

  function applyFilter() {
    const q = query;
    const searching = !!q || topic !== "All";
    document.querySelectorAll(".group.origin:not(.pub)").forEach((g) => {
      const open = !!expanded[g.dataset.id];
      let shown = 0, hidden = 0;
      g.classList.toggle("expanded", open || searching);
      g.querySelectorAll(".var").forEach((v) => {
        const topicHit = topic === "All" || (topic === "Key" ? v.classList.contains("key") : v.dataset.tag === topic);
        const hit = topicHit && (!q || v.dataset.search.includes(q));
        const collapsed = !hit || (!searching && !open && v.classList.contains("more"));
        v.classList.toggle("hidden", collapsed);
        if (hit) shown++;
        if (hit && collapsed) hidden++;
      });
      const btn = g.querySelector("[data-more]");
      const total = g.querySelectorAll(".var").length;
      btn.parentElement.style.display = searching ? "none" : "";
      btn.textContent = open ? "Show key levers only" : `Show all ${total} variables`;
      g.style.display = searching && !shown ? "none" : "";
      if (searching && shown) g.open = true;
    });
    const cats = document.querySelector('.group[data-id="cats"]');
    if (cats) {
      const hit = (topic === "All" || topic === "Demand") && (!q || "customer demand window category pallets".includes(q));
      cats.style.display = hit ? "" : "none";
    }
    const pub = document.querySelector(".group.pub");
    if (pub) pub.style.display = (topic === "All" && !q) ? "" : "none";
  }

  function filter(text) { query = text.trim().toLowerCase(); applyFilter(); }

  function buildVar(it, state) {
    const p = D().params[it.n];
    const div = document.createElement("div");
    div.className = "var" + (it.sub ? " sub" : ""); div.dataset.name = it.n; div.dataset.search = (it.label + " " + it.n + " " + p.origin + " " + (it.tag || "")).toLowerCase();
    const badge = `<span class="badge ${p.origin === "CST" ? "cst" : "asm"}">${p.origin === "CST" ? "CST" : "ASSUMPTION"}</span>`;
    const modeBadge = it.mode ? `<span class="badge mode">${it.mode === "routed" ? "MAP ROUTING" : "SHEET FORMULA"}</span>` : "";
    const unit = it.clock ? "clock h" : p.unit || "";
    if (it.kind === "switch") {
      div.innerHTML = `<div class="var-top"><span class="var-name">${esc(it.label)}</span>${it.tag ? `<span class="var-tag">${esc(it.tag)}</span>` : ""}${modeBadge}${badge}
        <button class="reset" title="Reset to base value">↺</button>
        <label class="switch"><input type="checkbox"><span></span></label></div><div class="hint"></div>`;
      const cb = div.querySelector("input");
      cb.addEventListener("change", () => api.onParam(it.n, cb.checked ? 1 : 0));
    } else {
      const v = state.P[it.n];
      const lo = Math.min(it.min ?? 0, v), hi = Math.max(it.max ?? Math.max(1, v * 3), v);
      div.innerHTML = `<div class="var-top"><span class="var-name">${esc(it.label)}</span>${it.tag ? `<span class="var-tag">${esc(it.tag)}</span>` : ""}${modeBadge}${badge}
        <button class="reset" title="Reset to base value">↺</button></div>
        <div class="var-row"><input type="range" min="${lo}" max="${hi}" step="${it.step ?? "any"}" aria-label="${esc(it.label)}">
        <input type="number" step="any" aria-label="${esc(it.label)} value"><span class="var-unit">${esc(unit)}</span></div><div class="hint"></div>`;
      const range = div.querySelector("input[type=range]"), num = div.querySelector("input[type=number]");
      range.addEventListener("input", () => { num.value = fmtNum(+range.value); num.classList.remove("bad"); api.onParam(it.n, +range.value); });
      num.addEventListener("input", () => {
        const raw = num.value.trim().replace(",", ".");
        const x = raw === "" ? NaN : Number(raw);
        if (!isFinite(x)) { num.classList.add("bad"); return; }
        num.classList.remove("bad");
        range.value = x;
        api.onParam(it.n, x);
      });
    }
    div.querySelector(".reset").addEventListener("click", () => api.onParam(it.n, D().params[it.n].value, true));
    bindTip(div.querySelector(".var-name"), () => tipHtml(it.n));
    varEls[it.n] = { div, it };
    return div;
  }

  function buildCategories(state) {
    const det = document.createElement("details");
    det.className = "group"; det.dataset.id = "cats";
    const cats = state.cats;
    const rows = Object.entries(cats).map(([n, c]) => {
      const count = D().customers.filter((cu) => cu[2] === n).length;
      if (!count) return "";
      return `<tr data-cat="${n}"><td><span class="dot" style="background:${window.CSTMap.catColor(n, cats)}"></span> ${n.replace("_", " ")} <small style="color:var(--dim)">(${count} customers)</small></td>
        <td>${c.group}</td>
        <td class="num"><input type="number" step="any" data-f="eup_per_day" value="${c.eup_per_day}"></td>
        <td class="num"><input type="number" step="any" data-f="window_start_h" value="${c.window_start_h}"></td>
        <td class="num"><input type="number" step="any" data-f="window_end_h" value="${c.window_end_h}"></td>
        <td class="num"><input type="number" step="any" data-f="weight_kg" value="${c.weight_kg}"></td>
        <td class="num"><input type="number" step="any" data-f="chilled_share" value="${c.chilled_share}"></td></tr>`;
    }).join("");
    det.innerHTML = `<summary><h3>Customer demand & delivery windows</h3><span class="meta">${Object.keys(cats).filter((n) => D().customers.some((cu) => cu[2] === n)).length} categories · ASSUMPTION · map routing</span><span class="chev">›</span></summary>
      <div style="padding:4px 20px 20px"><p class="fine" style="margin-top:0">Mean pallets per customer and day, and the delivery window, per customer category (from the project workbook; ASSUMPTION estimates). Each restaurant and branch keeps its own demand around this mean, so changing EUP/day scales the whole category. Used by the routed last mile.</p>
      <div class="table-scroll"><table class="cat-table"><thead><tr><th>Category</th><th>Group</th><th class="num">EUP/day</th><th class="num">Window from</th><th class="num">Window to</th><th class="num">kg/EUP</th><th class="num">Chilled</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
    det.querySelectorAll("input").forEach((inp) => inp.addEventListener("input", () => {
      const x = Number(inp.value.replace(",", "."));
      if (inp.value.trim() === "" || !isFinite(x) || x < 0 || (inp.dataset.f === "window_end_h" && x > 24)) { inp.classList.add("bad"); return; }
      inp.classList.remove("bad");
      api.onCategory(inp.closest("tr").dataset.cat, inp.dataset.f, x);
    }));
    det.querySelectorAll("tr[data-cat] td:first-child").forEach((td) => bindTip(td, () => {
      const c = D().categories[td.parentElement.dataset.cat];
      return `<span class="badge asm">ASSUMPTION</span><br>Source: ${esc(c.source)}${c.note ? "<br>Note: " + esc(c.note) : ""}`;
    }));
    return det;
  }

  /** Bring every control in line with the state. */
  function sync(state) {
    const base = D().params;
    for (const [n, { div, it }] of Object.entries(varEls)) {
      const v = state.P[n];
      const mod = Math.abs(v - base[n].value) > 1e-12;
      div.classList.toggle("mod", mod);
      const inactive = it.mode && it.mode !== state.mode;
      div.classList.toggle("inactive", !!inactive);
      div.querySelector(".hint").textContent = inactive
        ? (it.mode === "routed" ? "Only used when the last mile is routed on the map" : "Routed mode: set by the map district instead")
        : n === "lm_bundling" && state.P.multi_goods !== 1 ? "One good (ambient groceries), one wholesaler: nothing to bundle"
        : n === "road_bundle_shippers" && state.P.lm_bundling !== 1 ? "Bundling is off: direct trucks deliver each good separately too"
        : n === "road_bundle_shippers" ? (state.P.road_bundle_shippers === 1 ? "On = fair benchmark: the direct truck also carries all goods together from the consolidation hub" : "Off = status quo: each wholesaler's own truck per good (the bundling gain belongs to the consolidation hub, not to CST)")
        : "";
      if (it.kind === "switch") {
        div.querySelector("input").checked = v === 1;
      } else {
        const range = div.querySelector("input[type=range]"), num = div.querySelector("input[type=number]");
        if (document.activeElement !== num) { num.value = fmtNum(v); num.classList.remove("bad"); }
        if (document.activeElement !== range) range.value = v;
      }
    }
    document.querySelectorAll("#mode-switch button").forEach((b) => b.classList.toggle("on", b.dataset.mode === state.mode));
    document.querySelectorAll("#hub-switch button, #hub-switch-2 button").forEach((b) => b.classList.toggle("on", b.dataset.hub === state.sc.hub_location));
    document.getElementById("lm-vehicle").value = state.sc.lm_vehicle;
    document.getElementById("road-vehicle").value = state.sc.road_vehicle;
    const lv = D().vehicles[state.sc.lm_vehicle], rv = D().vehicles[state.sc.road_vehicle];
    const lb = document.getElementById("lmv-badge");
    lb.textContent = lv.rate_origin === "CST" ? "CST" : "ASSUMPTION"; lb.className = "badge " + (lv.rate_origin === "CST" ? "cst" : "asm");
    const vh = (v) => `${v.floor_eup} EUP floor · ${v.payload_t} t · ${v.variable_chf_km} CHF/km · ${v.fixed_chf_h ? v.fixed_chf_h + " CHF/h" : "staff + bike cost"}${v.hgv ? " · night ban" : ""}`;
    document.getElementById("lmv-hint").textContent = vh(lv);
    document.getElementById("rv-hint").textContent = vh(rv);
    document.getElementById("mode-hint").textContent = state.mode === "routed"
      ? `Tours on the ${D().customers.length} real customers (in-browser heuristic)` : "Team sheet density formula (golden-tested)";
    document.querySelectorAll(".preset").forEach((b) => b.classList.toggle("on", b.dataset.id === state.preset));
  }

  function syncCategories(state) {
    document.querySelectorAll(".cat-table tr[data-cat]").forEach((tr) => {
      const c = state.cats[tr.dataset.cat];
      tr.querySelectorAll("input").forEach((inp) => { inp.value = c[inp.dataset.f]; inp.classList.remove("bad"); });
    });
  }

  window.CSTControls = { init, sync, syncCategories, bindTip, fmtNum, esc };
})();
