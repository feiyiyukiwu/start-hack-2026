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

  function buildGroups(state) {
    const wrap = document.getElementById("groups");
    wrap.innerHTML = "";
    varEls = {};
    for (const g of window.CST_CONTENT.GROUPS) {
      const det = document.createElement("details");
      det.className = "group"; det.open = !!g.open; det.dataset.id = g.id;
      const items = g.items.filter((it) => D().params[it.n]);
      const nCst = items.filter((it) => D().params[it.n].origin === "CST").length;
      det.innerHTML = `<summary><h3>${esc(g.title)}</h3><span class="meta">${items.length} variables · ${nCst} CST · ${items.length - nCst} assumptions</span><span class="chev">›</span></summary><div class="group-body"></div>`;
      const body = det.querySelector(".group-body");
      for (const it of items) body.appendChild(buildVar(it, state));
      wrap.appendChild(det);
    }
    wrap.appendChild(buildCategories(state));
  }

  function buildVar(it, state) {
    const p = D().params[it.n];
    const div = document.createElement("div");
    div.className = "var"; div.dataset.name = it.n; div.dataset.search = (it.label + " " + it.n + " " + p.origin).toLowerCase();
    const badge = `<span class="badge ${p.origin === "CST" ? "cst" : "asm"}">${p.origin === "CST" ? "CST" : "ASSUMPTION"}</span>`;
    const modeBadge = it.mode ? `<span class="badge mode">${it.mode === "routed" ? "MAP ROUTING" : "SHEET FORMULA"}</span>` : "";
    const unit = it.clock ? "clock h" : p.unit || "";
    if (it.kind === "switch") {
      div.innerHTML = `<div class="var-top"><span class="var-name">${esc(it.label)}</span>${modeBadge}${badge}
        <button class="reset" title="Reset to base value">↺</button>
        <label class="switch"><input type="checkbox"><span></span></label></div><div class="hint"></div>`;
      const cb = div.querySelector("input");
      cb.addEventListener("change", () => api.onParam(it.n, cb.checked ? 1 : 0));
    } else {
      const v = state.P[it.n];
      const lo = Math.min(it.min ?? 0, v), hi = Math.max(it.max ?? Math.max(1, v * 3), v);
      div.innerHTML = `<div class="var-top"><span class="var-name">${esc(it.label)}</span>${modeBadge}${badge}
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

  function filter(q) {
    q = q.trim().toLowerCase();
    document.querySelectorAll(".group").forEach((g) => {
      let any = false;
      g.querySelectorAll(".var").forEach((v) => {
        const hit = !q || v.dataset.search.includes(q);
        v.classList.toggle("hidden", !hit);
        any = any || hit;
      });
      if (g.dataset.id === "cats") any = !q || "customer demand window category".includes(q);
      g.style.display = any ? "" : "none";
      if (q && any) g.open = true;
    });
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
        : (n === "lm_bundling" && state.P.shippers_bundled <= 1 ? "Only one shipper: nothing to bundle" : "");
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
