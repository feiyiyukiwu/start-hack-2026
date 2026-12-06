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

  let initialBounds = null, map, canvas, svgR, layers = {}, hubMarkers = {}, custMarkers = [], vehLayer, handlers = {};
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
    canvas = L.canvas({ padding: 0.3, tolerance: 4 });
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
    initialBounds = bounds;
    map.fitBounds(bounds, { paddingTopLeft: [30, 30], paddingBottomRight: [window.innerWidth > 860 ? 300 : 30, 90] });

    layers.tours = L.layerGroup().addTo(map);
    layers.customers = L.layerGroup().addTo(map);
    map.on("zoomend", () => styleCustomers());
    custMarkers = D.customers.map((c, i) => {
      const m = L.circleMarker([c[0], c[1]], {
        renderer: canvas, radius: 3.2, weight: 1, color: catColor(c[2], D.categories), fillColor: catColor(c[2], D.categories), fillOpacity: 0.85,
      });
      m.bindTooltip(() => (window.CSTCustDemand && window.CSTCustDemand.tooltip
        ? window.CSTCustDemand.tooltip(i)
        : `<b>${escapeHtml(c[3] || "(no name)")}</b><br>${c[2].replace("_", " ")}`), { direction: "top", sticky: true });
      m.on("click", () => handlers.onCustomerSelect && handlers.onCustomerSelect(i));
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

  // ---------------------------------------------------------------- tours on the streets + moving vehicles
  let sim = null, tourLines = [], vehMarkers = [], selected = null, lastStatus = [];

  function joinLegs(T) {
    const pts = [];
    T.legs.forEach((leg, k) => leg.pts.forEach((p, i) => { if (k === 0 || i > 0) pts.push(p); }));
    return pts;
  }

  function vehicleIcon(id) {
    return L.divIcon({ className: "", iconSize: [24, 24], iconAnchor: [12, 12], html: `<div class="veh">${id}</div>` });
  }

  // single customers: radius grows with the zoom so one point can be picked; off = hollow grey, selected = white ring
  let custOffNow = {}, custSelNow = null, enabledNow = {}, hideOffNow = false, shownSig = "";
  const baseRadius = () => (map && map.getZoom() >= 16 ? 8 : map && map.getZoom() >= 15 ? 6 : map && map.getZoom() >= 14 ? 4.5 : 3.2);
  function styleCustomers(enabled) {
    if (enabled) enabledNow = enabled;
    const D = window.CST_DATA;
    D.customers.forEach((c, i) => {
      const catOn = enabledNow[c[2]] !== false, off = !!custOffNow[i], sel = custSelNow === i;
      // pages that keep only a few customers (Pilot) do not draw the switched-off ones at all
      const hide = off && hideOffNow;
      if (hide) { if (layers.customers.hasLayer(custMarkers[i])) layers.customers.removeLayer(custMarkers[i]); return; }
      if (!layers.customers.hasLayer(custMarkers[i])) layers.customers.addLayer(custMarkers[i]);
      custMarkers[i].setStyle(off
        ? { radius: baseRadius(), color: sel ? "#ffffff" : "#8a97a8", fillColor: "#8a97a8", weight: sel ? 3 : 1, opacity: catOn ? 0.9 : 0.2, fillOpacity: 0.12 }
        : { radius: baseRadius(), color: sel ? "#ffffff" : catColor(c[2], D.categories), fillColor: catColor(c[2], D.categories), weight: sel ? 3 : 1, opacity: catOn ? 0.9 : 0.15, fillOpacity: catOn ? 0.85 : 0.08 });
      if (sel) custMarkers[i].bringToFront();
    });
  }
  /** Zoom to the customers that are drawn (hub included) when the set of shown customers changes. */
  function fitShown(hub) {
    const D = window.CST_DATA, pts = [];
    D.customers.forEach((c, i) => { if (!(hideOffNow && custOffNow[i])) pts.push([c[0], c[1]]); });
    if (hub) pts.push(hub);
    if (pts.length && pts.length < D.customers.length) map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [40, 40], paddingBottomRight: [window.innerWidth > 860 ? 300 : 40, 100], maxZoom: 16 });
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

    // customers: switched-off categories and switched-off single customers fade out; the selected one gets a ring
    custOffNow = state.custOff || {}; custSelNow = state.selectedCustomer === undefined ? null : state.selectedCustomer; hideOffNow = state.hideOff === true;
    styleCustomers(state.enabled);
    const sig = hideOffNow ? Object.keys(custOffNow).join(",") : "";
    if (sig !== shownSig) { shownSig = sig; if (hideOffNow) fitShown(hubLL); else map.fitBounds(initialBounds, { paddingTopLeft: [30, 30], paddingBottomRight: [window.innerWidth > 860 ? 300 : 30, 90] }); }

    // tours of the first fleet, drawn along the streets
    layers.tours.clearLayers();
    vehLayer.clearLayers();
    tourLines = []; vehMarkers = []; lastStatus = [];
    current = { plan: state.plan, deliveredAt: new Float64Array(D.customers.length).fill(Infinity), totalPallets: 0, fleet: null };
    sim = window.CSTSim.build(state.plan);
    if (selected !== null && (!sim || selected > sim.vehicles.length)) selected = null;
    if (!sim) return;
    current.fleet = state.plan.fleets[0];
    for (const T of sim.tours) {
      const line = L.polyline(joinLegs(T), { renderer: canvas, color: C().windowColor(T.window), weight: 2.2, opacity: 0.6, interactive: false });
      line.addTo(layers.tours);
      tourLines.push(line);
      T.stops.forEach((s, k) => {
        const cu = current.fleet.nodes[s.node].cust;
        if (cu !== undefined && T.arr[k] < current.deliveredAt[cu]) current.deliveredAt[cu] = T.arr[k];
        current.totalPallets += s.eup;
      });
    }
    for (const v of sim.vehicles) {
      const m = L.marker(sim.hub, { icon: vehicleIcon(v.id), zIndexOffset: 500, riseOnHover: true, keyboard: false });
      m.on("click", () => { if (handlers.onVehicleSelect) handlers.onVehicleSelect(v.id); });
      m.addTo(vehLayer);
      vehMarkers.push(m);
    }
    styleSelection();
  }

  function styleSelection() {
    sim && sim.tours.forEach((T, i) => {
      const mine = selected !== null && T.shift === selected - 1;
      tourLines[i].setStyle(selected === null ? { weight: 2.2, opacity: 0.6 } : mine ? { weight: 4.5, opacity: 1 } : { weight: 1.5, opacity: 0.1 });
      if (mine) tourLines[i].bringToFront();
    });
    vehMarkers.forEach((m, i) => {
      const el = m.getElement && m.getElement();
      if (el) el.classList.toggle("sel", selected === i + 1);
      m.setZIndexOffset(selected === i + 1 ? 2000 : 500);
    });
  }

  function select(id) {
    selected = id === selected ? null : id;
    styleSelection();
    if (selected !== null && sim && map) {
      const v = sim.vehicles[selected - 1];
      const pts = [].concat(...v.tours.map(joinLegs));
      if (pts.length) map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [40, 40], paddingBottomRight: [window.innerWidth > 860 ? 300 : 40, 100], maxZoom: 16 });
    }
    return selected;
  }

  /** Vehicle positions and stats at clock minute t (first fleet). */
  function setClock(tMin, follow) {
    if (!map || !sim) return { onRoad: 0, delivered: 0, total: 0, states: [] };
    const f = current.fleet;
    const st = window.CSTSim.states(sim, tMin);
    let onRoad = 0, delivered = 0, loading = 0;
    for (const T of sim.tours) {
      T.stops.forEach((s, k) => { if (T.arr[k] <= tMin) delivered += s.eup; });
      if (tMin >= T.t0 && tMin < T.depart) loading++;
    }
    st.forEach((s, i) => {
      const m = vehMarkers[i], el = m.getElement && m.getElement();
      const moving = s.status !== "waiting" && s.status !== "idle" && s.status !== "done" && s.status !== "loading";
      if (moving) { onRoad++; m.setLatLng(s.pos); }
      if (!el) return;
      el.style.display = moving ? "" : "none";
      if (lastStatus[i] !== s.status) {
        const inner = el.firstChild;
        inner.className = "veh st-" + s.status + (selected === i + 1 ? " sel" : "");
        lastStatus[i] = s.status;
      }
      el.firstChild.style.setProperty("--c", C().windowColor(s.color));
    });
    if (follow && selected !== null && st[selected - 1] && st[selected - 1].status !== "done" && st[selected - 1].status !== "waiting") {
      const p = st[selected - 1].pos;
      if (!map.getBounds().pad(-0.25).contains(p)) map.panTo(p, { animate: true, duration: 0.4 });
    }
    // customers turn white once served
    const D = window.CST_DATA;
    D.customers.forEach((c, i) => {
      const at = current.deliveredAt[i];
      if (at === Infinity) return;
      const done = at <= tMin;
      custMarkers[i].setStyle({ radius: done ? baseRadius() + 0.8 : baseRadius(), fillColor: done ? "#ffffff" : catColor(c[2], D.categories) });
    });
    return { onRoad, loading, delivered, total: current.totalPallets, scaled: f.scaled, states: st, sim };
  }

  function invalidate() { if (map) map.invalidateSize(); }

  window.CSTMap = { init, update, styleCustomers, setCustomerView: (off, sel) => { custOffNow = off || {}; custSelNow = sel === undefined ? null : sel; styleCustomers(); }, setClock, select, invalidate, catColor, CAT_COLORS, getSelected: () => selected };
})();
