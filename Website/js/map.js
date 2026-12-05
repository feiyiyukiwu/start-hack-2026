/* Leaflet map: district, customers, hubs, funicular, routed tours and a moving morning clock. */
(function () {
  "use strict";
  const C = () => window.CSTCharts;

  const GROUP_COLORS = { gastronomy: "#f2a541", retail: "#5aa9ff" };
  const CAT_COLORS = {
    restaurant: "#f2a541", cafe: "#f7c873", bar: "#ff8a65", pub: "#ff7043", fast_food: "#ffb74d", bakery: "#ffd180",
    supermarket: "#5aa9ff", convenience: "#82c4ff", kiosk: "#9fb8ff", butcher: "#ff6b8a", greengrocer: "#7ee0a1",
    deli: "#c9a3ff", beverages: "#64d8e8",
  };
  const catColor = (cat, cats) => CAT_COLORS[cat] || GROUP_COLORS[(cats[cat] || {}).group] || "#93a3bd";

  let map, canvas, svgR, layers = {}, hubMarkers = {}, custMarkers = [], vehLayer, handlers = {};
  let current = { plan: null, deliveredAt: null, totalPallets: 0 };

  function hubIcon(cls, label) {
    return L.divIcon({
      className: "", iconSize: [22, 22], iconAnchor: [11, 11],
      html: `<div style="position:relative"><div class="hub-icon ${cls}"></div><div class="hub-label" style="position:absolute;left:30px;top:3px">${label}</div></div>`,
    });
  }

  const shortName = (n) => String(n).replace(/\s*\(.*$/, "");
  const hubLabel = (h) => `${h.category === "Inner city" ? "Inner" : "Edge"} #${h.rank} · ${escapeHtml(shortName(h.name))}`;

  function init(opts) {
    handlers = opts || {};
    const D = window.CST_DATA;
    const el = document.getElementById("map");
    if (!window.L) {
      el.innerHTML = '<div style="padding:40px;color:#93a3bd">The map needs an internet connection (Leaflet and map tiles load from a CDN). The cost model below works offline.</div>';
      return false;
    }
    map = L.map(el, { zoomControl: true, scrollWheelZoom: false, preferCanvas: true }).setView([47.381, 8.515], 14);
    map.on("click", () => map.scrollWheelZoom.enable());
    map.on("mouseout", () => map.scrollWheelZoom.disable());
    canvas = L.canvas({ padding: 0.3 });
    svgR = L.svg();
    // OpenStreetMap standard tiles, darkened with a CSS filter (.dark-tiles) to match the CST look
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, className: "dark-tiles",
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);

    layers.district = L.geoJSON(D.district, {
      style: { color: "#3dd6a0", weight: 1.5, opacity: 0.7, fillColor: "#3dd6a0", fillOpacity: 0.04, dashArray: "4 4" },
      interactive: false,
    }).addTo(map);
    const P0 = D.params;
    const WB = D.workbook || null;
    const hubList = WB ? WB.hubs : [];
    let bounds = layers.district.getBounds().extend([P0.hub_edge_lat.value, P0.hub_edge_lon.value]);
    hubList.forEach((h) => { bounds = bounds.extend([h.lat, h.lon]); });
    map.fitBounds(bounds, { paddingTopLeft: [30, 30], paddingBottomRight: [window.innerWidth > 860 ? 300 : 30, 90] });

    layers.tours = L.layerGroup().addTo(map);
    layers.customers = L.layerGroup().addTo(map);
    custMarkers = D.customers.map((c, i) => {
      const m = L.circleMarker([c[0], c[1]], {
        renderer: canvas, radius: 3.2, weight: 1, color: catColor(c[2], D.categories), fillColor: catColor(c[2], D.categories), fillOpacity: 0.85,
      });
      const d = WB && WB.detail[i];
      m.bindTooltip(d
        ? `<b>${escapeHtml(d.name)}</b><br>${escapeHtml(d.type || d.kind)} · Kreis ${d.kreis}<br>${escapeHtml(d.address)}<br>${d.eup_day} pallets/day · window ${escapeHtml(d.window || "")}`
        : `<b>${escapeHtml(c[3] || "(no name)")}</b><br>${c[2].replace("_", " ")}`, { direction: "top" });
      m.addTo(layers.customers);
      return m;
    });

    // consolidation hub + funicular (symbolic straight line)
    const P = D.params;
    const cons = [P.consolidation_hub_lat.value, P.consolidation_hub_lon.value];
    layers.funicular = L.layerGroup().addTo(map);
    L.marker(cons, { icon: hubIcon("cons", "CST consolidation hub"), keyboard: false }).addTo(layers.funicular);
    layers.funicularLine = L.polyline([cons, [P.hub_lat.value, P.hub_lon.value]], {
      renderer: svgR, color: "#5aa9ff", weight: 4, opacity: 0.9, className: "funicular-line", interactive: false,
    }).addTo(layers.funicular);
    layers.funicularGlow = L.polyline([cons, [P.hub_lat.value, P.hub_lon.value]], {
      renderer: svgR, color: "#5aa9ff", weight: 10, opacity: 0.12, interactive: false,
    }).addTo(layers.funicular);

    if (hubList.length) {
      hubList.forEach((h) => {
        hubMarkers[h.id] = L.marker([h.lat, h.lon], { icon: hubIcon("idle", hubLabel(h)), zIndexOffset: 1000 - h.rank * 10 })
          .on("click", () => handlers.onHubSelect && handlers.onHubSelect(h.category, h.id)).addTo(map);
        hubMarkers[h.id].bindTooltip(`<b>${escapeHtml(h.name)}</b><br>${escapeHtml(h.address)}<br>#${h.rank} ${h.category.toLowerCase()} hub in the project workbook. Click to use this hub.`, { direction: "bottom", offset: [0, 14] });
      });
    } else {
      hubMarkers["Inner city"] = L.marker([P.hub_lat.value, P.hub_lon.value], { icon: hubIcon("", "Urban hub · inner city"), zIndexOffset: 1000 })
        .on("click", () => handlers.onHubSelect && handlers.onHubSelect("Inner city")).addTo(map);
      hubMarkers["City edge"] = L.marker([P.hub_edge_lat.value, P.hub_edge_lon.value], { icon: hubIcon("idle", "Urban hub · city edge"), zIndexOffset: 1000 })
        .on("click", () => handlers.onHubSelect && handlers.onHubSelect("City edge")).addTo(map);
    }

    vehLayer = L.layerGroup().addTo(map);
    return true;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function update(state) {
    if (!map) return;
    const D = window.CST_DATA;
    const P = D.params;
    // hubs
    const active = state.hub_location;
    if (D.workbook) {
      D.workbook.hubs.forEach((h) => {
        const on = h.category === active && (state.hubSel || {})[h.category] === h.id;
        hubMarkers[h.id].setIcon(hubIcon(on ? "" : "idle", hubLabel(h)));
        hubMarkers[h.id].setZIndexOffset(on ? 2000 : 1000 - h.rank * 10);
      });
    } else {
      hubMarkers["Inner city"].setIcon(hubIcon(active === "Inner city" ? "" : "idle", "Urban hub · inner city"));
      hubMarkers["City edge"].setIcon(hubIcon(active === "City edge" ? "" : "idle", "Urban hub · city edge"));
    }
    const hubLL = active === "City edge" ? [state.P.hub_edge_lat, state.P.hub_edge_lon] : [state.P.hub_lat, state.P.hub_lon];
    const cons = [P.consolidation_hub_lat.value, P.consolidation_hub_lon.value];
    layers.funicularLine.setLatLngs([cons, hubLL]);
    layers.funicularGlow.setLatLngs([cons, hubLL]);
    layers.funicularLine.bindTooltip(`CST freight funicular · ${state.P.funicular_distance_km} km at ${state.P.funicular_speed_kmh} km/h (CST data; line drawn straight, symbolic)`, { sticky: true });

    // customers: switched-off categories fade out
    D.customers.forEach((c, i) => {
      const on = state.enabled[c[2]] !== false;
      custMarkers[i].setStyle({ opacity: on ? 0.9 : 0.15, fillOpacity: on ? 0.85 : 0.08 });
    });

    // tours of the first fleet
    layers.tours.clearLayers();
    current = { plan: state.plan, deliveredAt: new Float64Array(D.customers.length).fill(Infinity), totalPallets: 0, fleet: null };
    const plan = state.plan;
    if (plan && plan.ok) {
      const f = plan.fleets[0];
      current.fleet = f;
      for (const t of f.tours) {
        const stopsLL = t.seq.map((i) => [f.nodes[i].lat, f.nodes[i].lon]);
        const col = C().windowColor(f.nodes[t.seq[0]].we);
        // faint legs to and from the hub, stronger line between the stops of the tour
        L.polyline([plan.hub, stopsLL[0]], { renderer: canvas, color: col, weight: 1, opacity: 0.12, interactive: false }).addTo(layers.tours);
        L.polyline([stopsLL[stopsLL.length - 1], plan.hub], { renderer: canvas, color: col, weight: 1, opacity: 0.12, interactive: false }).addTo(layers.tours);
        if (stopsLL.length > 1) L.polyline(stopsLL, { renderer: canvas, color: col, weight: 2, opacity: 0.75, interactive: false }).addTo(layers.tours);
        t.seq.forEach((node, k) => {
          const cu = f.nodes[node].cust;
          if (cu !== undefined && t.arr[k] < current.deliveredAt[cu]) current.deliveredAt[cu] = t.arr[k];
          current.totalPallets += f.nodes[node].eup;
        });
      }
    }
  }

  /** Vehicle positions and stats at clock minute t (first fleet). */
  function setClock(tMin) {
    if (!map || !current.fleet) return { onRoad: 0, delivered: 0, total: 0 };
    const f = current.fleet, hub = current.plan.hub;
    vehLayer.clearLayers();
    let onRoad = 0, delivered = 0, loading = 0;
    const nodePos = (i) => [f.nodes[i].lat, f.nodes[i].lon];
    for (const t of f.tours) {
      t.seq.forEach((node, k) => { if (t.arr[k] <= tMin) delivered += f.nodes[node].eup; });
      if (tMin >= t.depart - t.loadMin && tMin < t.depart) loading++;
      if (tMin < t.depart || tMin > t.ret) continue;
      onRoad++;
      // legs: hub -> s0 -> ... -> hub, leaving each stop after its service time
      let pos = null, prevPos = hub, prevLeave = t.depart;
      for (let k = 0; k < t.seq.length && !pos; k++) {
        const p = nodePos(t.seq[k]), a = t.arr[k], leave = a + t.svc[k];
        if (tMin <= a) pos = lerp(prevPos, p, (tMin - prevLeave) / Math.max(1e-6, a - prevLeave));
        else if (tMin <= leave) pos = p;
        prevPos = p; prevLeave = leave;
      }
      if (!pos) pos = lerp(prevPos, hub, (tMin - prevLeave) / Math.max(1e-6, t.ret - prevLeave));
      L.circleMarker(pos, { renderer: canvas, radius: 5, color: "#ffffff", weight: 2, fillColor: C().windowColor(f.nodes[t.seq[0]].we), fillOpacity: 1, interactive: false }).addTo(vehLayer);
    }
    // customers turn white once served
    const D = window.CST_DATA;
    D.customers.forEach((c, i) => {
      const at = current.deliveredAt[i];
      if (at === Infinity) return;
      const done = at <= tMin;
      custMarkers[i].setStyle({ radius: done ? 4 : 3.2, fillColor: done ? "#ffffff" : catColor(c[2], D.categories) });
    });
    return { onRoad, loading, delivered, total: current.totalPallets, scaled: f.scaled };
  }

  function lerp(a, b, s) {
    s = Math.max(0, Math.min(1, s));
    return [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];
  }

  function invalidate() { if (map) map.invalidateSize(); }

  window.CSTMap = { init, update, setClock, invalidate, catColor, CAT_COLORS };
})();
