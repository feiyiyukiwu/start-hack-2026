/* Small SVG charts, no library: line chart for break-even sweeps and a Gantt for the routed day. */
(function () {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function niceTicks(lo, hi, n) {
    const span = hi - lo || 1;
    const step0 = span / n, mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) || mag * 10;
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
  }

  /**
   * Line chart of M_max over one lever.
   * opts: { xs, ys, x0 (current), ref (current M), xFmt, yFmt, color }
   */
  function lineChart(container, opts) {
    const W = 300, H = 190, m = { l: 38, r: 10, t: 10, b: 26 };
    container.innerHTML = "";
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" }, container);
    const pts = opts.xs.map((x, i) => [x, opts.ys[i]]).filter((p) => isFinite(p[1]));
    if (!pts.length) { el("text", { x: W / 2, y: H / 2, "text-anchor": "middle" }, svg).textContent = "no valid points"; return; }
    const xlo = Math.min(...opts.xs), xhi = Math.max(...opts.xs);
    let ylo = Math.min(...pts.map((p) => p[1]), opts.ref, 0), yhi = Math.max(...pts.map((p) => p[1]), opts.ref, 0);
    const pad = (yhi - ylo) * 0.08 || 1; ylo -= pad; yhi += pad;
    const X = (x) => m.l + (x - xlo) / (xhi - xlo || 1) * (W - m.l - m.r);
    const Y = (y) => H - m.b - (y - ylo) / (yhi - ylo || 1) * (H - m.t - m.b);
    // CST-wins zone: above the reference line M
    el("rect", { x: m.l, y: m.t, width: W - m.l - m.r, height: Math.max(0, Y(opts.ref) - m.t), fill: "rgba(61,214,160,.06)" }, svg);
    for (const t of niceTicks(ylo, yhi, 4)) {
      el("line", { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), stroke: "#24314b", "stroke-width": 1 }, svg);
      el("text", { x: m.l - 6, y: Y(t) + 3, "text-anchor": "end" }, svg).textContent = t;
    }
    for (const t of niceTicks(xlo, xhi, 5)) {
      el("text", { x: X(t), y: H - 8, "text-anchor": "middle" }, svg).textContent = opts.xFmt ? opts.xFmt(t) : t;
    }
    el("line", { x1: m.l, x2: W - m.r, y1: Y(opts.ref), y2: Y(opts.ref), stroke: "#f2a541", "stroke-width": 1.2, "stroke-dasharray": "4 4" }, svg);
    el("text", { x: W - m.r, y: Y(opts.ref) - 4, "text-anchor": "end", fill: "#f2a541" }, svg).textContent = "M = " + (+opts.ref.toFixed(2));
    const d = pts.map((p, i) => (i ? "L" : "M") + X(p[0]).toFixed(1) + "," + Y(p[1]).toFixed(1)).join("");
    el("path", { d, fill: "none", stroke: opts.color || "#3dd6a0", "stroke-width": 2.2, "stroke-linejoin": "round" }, svg);
    if (isFinite(opts.x0) && opts.x0 >= xlo && opts.x0 <= xhi && isFinite(opts.y0)) {
      el("line", { x1: X(opts.x0), x2: X(opts.x0), y1: m.t, y2: H - m.b, stroke: "#93a3bd", "stroke-width": 1, "stroke-dasharray": "2 3" }, svg);
      el("circle", { cx: X(opts.x0), cy: Y(opts.y0), r: 4.5, fill: "#0b1220", stroke: "#fff", "stroke-width": 2 }, svg);
    }
  }

  /** Break-even x values where ys crosses ref (linear interpolation). */
  function crossings(xs, ys, ref) {
    const out = [];
    for (let i = 1; i < xs.length; i++) {
      const a = ys[i - 1] - ref, b = ys[i] - ref;
      if (!isFinite(a) || !isFinite(b)) continue;
      if (a === 0) out.push([xs[i - 1], b > 0 ? "up" : "down"]);
      else if (a * b < 0) out.push([xs[i - 1] + (xs[i] - xs[i - 1]) * a / (a - b), b > 0 ? "up" : "down"]);
    }
    return out;
  }

  const WINDOW_COLORS = { 7: "#3dd6a0", 9: "#5aa9ff", 10: "#b18cff", 11: "#f2a541" };
  const windowColor = (end) => WINDOW_COLORS[end] || "#93a3bd";

  /** Gantt of vehicle shifts for one fleet. opts: { fleet, clockMin, lo, hi (h), marks: [{h, label, color}] } */
  function gantt(container, opts) {
    const f = opts.fleet;
    container.innerHTML = "";
    if (!f || !f.shifts.length) return;
    const lo = opts.lo * 60, hi = opts.hi * 60;
    const rows = f.shifts.length;
    const rowH = Math.max(1.5, Math.min(8, 260 / rows - 2));
    const W = 1000, m = { l: 34, r: 10, t: 18, b: 24 };
    const H = m.t + m.b + rows * (rowH + 2);
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Vehicle shifts over the morning" }, container);
    const X = (t) => m.l + (t - lo) / (hi - lo) * (W - m.l - m.r);
    for (let h = Math.ceil(opts.lo); h <= opts.hi; h++) {
      el("line", { x1: X(h * 60), x2: X(h * 60), y1: m.t - 4, y2: H - m.b, stroke: "#1d2940", "stroke-width": 1 }, svg);
      el("text", { x: X(h * 60), y: H - 8, "text-anchor": "middle" }, svg).textContent = String(h).padStart(2, "0") + ":00";
    }
    for (const mk of opts.marks || []) {
      el("line", { x1: X(mk.h * 60), x2: X(mk.h * 60), y1: m.t - 8, y2: H - m.b, stroke: mk.color, "stroke-width": 1.2, "stroke-dasharray": "3 3" }, svg);
      el("text", { x: X(mk.h * 60) + 3, y: m.t - 8, fill: mk.color }, svg).textContent = mk.label;
    }
    f.shifts.forEach((s, r) => {
      const y = m.t + r * (rowH + 2);
      for (const ti of s.tours) {
        const t = f.tours[ti];
        el("rect", { x: X(t.depart - t.loadMin), y, width: Math.max(0.5, X(t.depart) - X(t.depart - t.loadMin)), height: rowH, fill: "#3b4a68" }, svg);
        const end = f.nodes[t.seq[0]].we;
        el("rect", { x: X(t.depart), y, width: Math.max(0.8, X(t.ret) - X(t.depart)), height: rowH, rx: Math.min(2, rowH / 2), fill: windowColor(end) }, svg);
      }
    });
    el("text", { x: 2, y: m.t + 8 }, svg).textContent = rows + " veh.";
    if (isFinite(opts.clockMin)) {
      const cl = el("line", { x1: X(opts.clockMin), x2: X(opts.clockMin), y1: m.t - 4, y2: H - m.b, stroke: "#fff", "stroke-width": 1.5 }, svg);
      cl.setAttribute("id", "gantt-clock");
    }
    container._x = X;
  }

  function moveGanttClock(container, clockMin) {
    const line = container.querySelector("#gantt-clock");
    if (line && container._x) { const x = container._x(clockMin); line.setAttribute("x1", x); line.setAttribute("x2", x); }
  }

  window.CSTCharts = { lineChart, crossings, gantt, moveGanttClock, windowColor, WINDOW_COLORS };
})();
