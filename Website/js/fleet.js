/* Fleet panel under the map: one row per vehicle (driver shift) with its status, next stop, arrival and load. */
(function () {
  "use strict";
  const S = () => window.CSTSim.STATUS;
  const GROUPS = [
    ["loading", "Loading", ["loading"]],
    ["driving", "Driving", ["driving"]],
    ["unloading", "Unloading", ["unloading"]],
    ["window", "Waiting for window", ["window"]],
    ["returning", "Back to hub", ["returning"]],
    ["idle", "At hub", ["waiting", "idle"]],
    ["done", "Finished", ["done"]],
  ];
  const ACTIVE = new Set(["loading", "driving", "unloading", "window", "returning"]);
  let handlers = {}, filter = "active", lastRender = 0, last = null;

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const clock = (min) => window.CSTRouting.fmtClock(min / 60);
  const nf = (v) => (Math.round(v * 10) / 10).toFixed(1);

  function init(h) {
    handlers = h || {};
    const root = document.getElementById("fleet");
    if (!root) return;
    root.querySelectorAll("#fleet-filter button").forEach((b) => b.addEventListener("click", () => {
      filter = b.dataset.f;
      root.querySelectorAll("#fleet-filter button").forEach((x) => x.classList.toggle("on", x === b));
      if (last) draw(last.st, last.sim, last.t, true);
    }));
    root.querySelector("#fleet-table").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-v]");
      if (tr && handlers.onSelect) handlers.onSelect(+tr.dataset.v);
    });
  }

  function where(s) {
    if (s.status === "waiting") return `At hub, first tour leaves ${clock(s.tour.depart)}`;
    if (s.status === "idle") return `At hub, next tour leaves ${clock(s.tour.depart)}`;
    if (s.status === "done") return "Parked at hub";
    if (s.status === "loading") return `Loading ${nf(s.onboard)} of ${nf(s.tour.eup)} pallets`;
    if (s.status === "returning") return "Returning to hub";
    return `${esc(s.stop.name)} <small>${esc(s.stop.cat.replace("_", " "))} · ${s.stopIdx + 1}/${s.tour.stops.length}</small>`;
  }

  function draw(st, sim, t, force) {
    const root = document.getElementById("fleet");
    if (!root) return;
    const counts = {};
    for (const [id, , members] of GROUPS) counts[id] = st.filter((s) => members.includes(s.status)).length;
    root.querySelector("#fleet-summary").innerHTML = GROUPS.map(([id, label]) =>
      `<div class="fs fs-${id}"><span class="fs-dot"></span><b>${counts[id]}</b><span>${label}</span></div>`).join("");
    const sel = window.CSTMap.getSelected();
    let rows = st.filter((s) => filter === "all" || ACTIVE.has(s.status) || s.id === sel);
    rows = rows.sort((a, b) => (a.id === sel ? -1 : b.id === sel ? 1 : 0));
    const head = `<thead><tr><th>Vehicle</th><th>Status</th><th>Where · next stop</th><th class="num">Due</th><th class="num">On board</th><th class="num">Tour</th></tr></thead>`;
    const kinds = new Set(sim.vehicles.map((v) => v.vname)); // more than one type = mixed fleet
    const typeOf = (id) => (kinds.size > 1 && sim.vehicles[id - 1] && sim.vehicles[id - 1].vname ? ` <small>${esc(sim.vehicles[id - 1].vname.replace(/, (diesel|electric)/, " $1"))}</small>` : "");
    const body = rows.map((s) => `<tr data-v="${s.id}" class="${s.id === sel ? "sel" : ""}">
      <td><span class="vchip" style="--c:${window.CSTCharts.windowColor(s.color)}">${s.id}</span>${typeOf(s.id)}</td>
      <td><span class="st st-${s.status}">${S()[s.status]}</span></td>
      <td>${where(s)}</td>
      <td class="num">${s.eta !== null && ACTIVE.has(s.status) ? clock(s.eta) : "–"}</td>
      <td class="num">${ACTIVE.has(s.status) ? nf(s.onboard) : "–"}</td>
      <td class="num">${s.tour ? Math.min(s.doneTours + 1, s.nTours) + "/" + s.nTours : "–"}</td></tr>`).join("");
    root.querySelector("#fleet-table").innerHTML = head + `<tbody>${body || `<tr><td colspan="6" class="empty">No vehicle on the road at this time.</td></tr>`}</tbody>`;
    const info = root.querySelector("#fleet-sel");
    if (sel !== null && sim && sim.vehicles[sel - 1]) {
      const v = sim.vehicles[sel - 1];
      info.hidden = false;
      info.innerHTML = `<b>Vehicle ${sel}</b>${kinds.size > 1 && v.vname ? ` (${esc(v.vname)})` : ""} · ${v.tours.length} tour${v.tours.length === 1 ? "" : "s"} today · ${nf(v.eup)} pallets · ${nf(v.km)} km · first start ${clock(v.tours[0].t0)}, back ${clock(v.tours[v.tours.length - 1].ret)}
        <button class="btn ghost small" id="fleet-clear">Show all</button>`;
      info.querySelector("#fleet-clear").addEventListener("click", () => handlers.onSelect && handlers.onSelect(sel));
    } else info.hidden = true;
  }

  /** Called every clock tick; the table is redrawn at most about 5 times per second. */
  function render(st, sim, t) {
    last = { st, sim, t };
    const now = performance.now();
    if (now - lastRender < 200) return;
    lastRender = now;
    draw(st, sim, t);
  }
  function refresh() { if (last) draw(last.st, last.sim, last.t, true); }

  window.CSTFleet = { init, render, refresh };
})();
