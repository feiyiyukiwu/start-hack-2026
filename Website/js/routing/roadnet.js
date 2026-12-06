/* Real road routing on the OSM graph (js/data/roads.js, built by tools/build-roads.ps1).
 *
 * What it does
 *  - fastest path by drive time: every road piece has a length, an OSM class, an optional maxspeed tag,
 *    a one-way flag and an HGV-ban flag
 *  - speed on a road = OSM maxspeed if tagged, else the class default (ASSUMPTION speed_kmh_<class>),
 *    capped at the vehicle's top speed (vehicle max_kmh), then multiplied by urban_speed_factor (traffic,
 *    lights, stops; ASSUMPTION). The factor is applied afterwards, so dragging it never needs a new search.
 *  - e-cargo bikes never use motorways or trunk roads; HGVs (> 3.5 t) never use roads tagged hgv=no
 *  - every point (hub, customer) is snapped to the nearest point on a road piece, so a delivery in the middle
 *    of a long street is reached from the right side of it and respects one-way streets
 *  - the result is a matrix (seconds at the speed limit, metres, path memory) and the street geometry of any leg
 */
(function () {
  "use strict";

  let G = null;
  const cache = new Map(); // matrix cache, newest last

  // ---------------------------------------------------------------- binary heap on typed arrays
  class Heap {
    constructor(cap) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); this.n = 0; this.pk = 0; }
    push(key, val) {
      const k = this.k, v = this.v;
      let i = this.n++;
      while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
      k[i] = key; v[i] = val;
    }
    pop() {
      const k = this.k, v = this.v, top = v[0];
      this.pk = k[0];
      const n = --this.n;
      if (n > 0) {
        const key = k[n], val = v[n];
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && k[c + 1] < k[c]) c++;
          if (k[c] >= key) break;
          k[i] = k[c]; v[i] = v[c]; i = c;
        }
        k[i] = key; v[i] = val;
      }
      return top;
    }
  }

  // ---------------------------------------------------------------- graph
  function build() {
    if (G) return G;
    const R = window.CST_DATA && window.CST_DATA.roads;
    if (!R || !R.edges || !R.edges.length) return null;
    const S = R.scale, N = R.nodes.length / 2, E = R.edges.length;
    const lat = new Float64Array(N), lon = new Float64Array(N);
    for (let i = 0; i < N; i++) { lat[i] = R.nodes[2 * i] / S; lon[i] = R.nodes[2 * i + 1] / S; }
    const ea = new Int32Array(E), eb = new Int32Array(E), ecls = new Uint8Array(E), ems = new Uint8Array(E);
    const eflags = new Uint8Array(E), elen = new Float32Array(E);
    const shape = new Array(E), cum = new Array(E), shapeLen = new Float64Array(E);
    const lat0 = lat.reduce((s, x) => s + x, 0) / N;
    const ky = 111194.9, kx = 111194.9 * Math.cos(lat0 * Math.PI / 180);
    let totalKm = 0;
    for (let e = 0; e < E; e++) {
      const r = R.edges[e];
      ea[e] = r[0]; eb[e] = r[1]; ecls[e] = r[2]; ems[e] = r[3]; eflags[e] = r[4]; elen[e] = r[5];
      const sh = r[6], m = sh.length / 2 + 2;
      const pts = new Float64Array(m * 2);
      pts[0] = lat[r[0]]; pts[1] = lon[r[0]];
      let pla = Math.round(lat[r[0]] * S), plo = Math.round(lon[r[0]] * S);
      for (let j = 0; j < sh.length; j += 2) {
        pla += sh[j]; plo += sh[j + 1];
        pts[2 + j] = pla / S; pts[3 + j] = plo / S;
      }
      pts[2 * m - 2] = lat[r[1]]; pts[2 * m - 1] = lon[r[1]];
      const c = new Float64Array(m);
      for (let j = 1; j < m; j++) {
        const dy = (pts[2 * j] - pts[2 * j - 2]) * ky, dx = (pts[2 * j + 1] - pts[2 * j - 1]) * kx;
        c[j] = c[j - 1] + Math.hypot(dx, dy);
      }
      shape[e] = pts; cum[e] = c; shapeLen[e] = c[m - 1] || 1e-6;
      totalKm += r[5] / 1000;
    }
    // arcs: id = 2e (a -> b) and 2e+1 (b -> a, only when not one-way)
    const A = 2 * E;
    const arcFrom = new Int32Array(A), arcTo = new Int32Array(A), arcOk = new Uint8Array(A);
    for (let e = 0; e < E; e++) {
      arcFrom[2 * e] = ea[e]; arcTo[2 * e] = eb[e]; arcOk[2 * e] = 1;
      arcFrom[2 * e + 1] = eb[e]; arcTo[2 * e + 1] = ea[e]; arcOk[2 * e + 1] = (eflags[e] & 1) ? 0 : 1;
    }
    const csr = (key) => {
      const head = new Int32Array(N + 1);
      for (let a = 0; a < A; a++) if (arcOk[a]) head[key[a] + 1]++;
      for (let i = 0; i < N; i++) head[i + 1] += head[i];
      const list = new Int32Array(head[N]), fill = head.slice(0, N);
      for (let a = 0; a < A; a++) if (arcOk[a]) list[fill[key[a]]++] = a;
      return { head, list };
    };
    const out = csr(arcFrom), inn = csr(arcTo);
    G = { N, E, A, lat, lon, ea, eb, ecls, ems, eflags, elen, shape, cum, shapeLen, arcFrom, arcTo, arcOk, out, inn,
      classes: R.classes, lat0, kx, ky, totalKm, core: null, edgeCore: null, grid: null };
    markCore(G);
    buildGrid(G);
    return G;
  }

  /** Keep only the part of the network that can reach the hub and be reached from it (no dead-end islands). */
  function markCore(g) {
    const P = window.CST_DATA.params;
    const seed = nearestNode(g, P.hub_lat.value, P.hub_lon.value);
    const reach = (adj, other) => {
      const seen = new Uint8Array(g.N), stack = [seed];
      seen[seed] = 1;
      while (stack.length) {
        const u = stack.pop();
        for (let p = adj.head[u]; p < adj.head[u + 1]; p++) {
          const a = adj.list[p], w = other[a];
          if (!seen[w]) { seen[w] = 1; stack.push(w); }
        }
      }
      return seen;
    };
    const f = reach(g.out, g.arcTo), b = reach(g.inn, g.arcFrom);
    g.core = new Uint8Array(g.N);
    for (let i = 0; i < g.N; i++) g.core[i] = f[i] && b[i] ? 1 : 0;
    g.edgeCore = new Uint8Array(g.E);
    for (let e = 0; e < g.E; e++) g.edgeCore[e] = g.core[g.ea[e]] && g.core[g.eb[e]] ? 1 : 0;
  }

  function nearestNode(g, la, lo) {
    let best = 0, bd = Infinity;
    for (let i = 0; i < g.N; i++) {
      const d = ((g.lat[i] - la) * g.ky) ** 2 + ((g.lon[i] - lo) * g.kx) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  // ---------------------------------------------------------------- snapping (grid of road segments)
  const CELL = 100; // metres
  function buildGrid(g) {
    const cells = new Map();
    let n = 0;
    const segE = [], segJ = [];
    for (let e = 0; e < g.E; e++) {
      if (!g.edgeCore[e]) continue;
      const s = g.shape[e], m = s.length / 2;
      for (let j = 0; j < m - 1; j++) {
        const x0 = (s[2 * j + 1] - g.lon[0]) * g.kx, y0 = (s[2 * j] - g.lat[0]) * g.ky;
        const x1 = (s[2 * j + 3] - g.lon[0]) * g.kx, y1 = (s[2 * j + 2] - g.lat[0]) * g.ky;
        const cx0 = Math.floor(Math.min(x0, x1) / CELL), cx1 = Math.floor(Math.max(x0, x1) / CELL);
        const cy0 = Math.floor(Math.min(y0, y1) / CELL), cy1 = Math.floor(Math.max(y0, y1) / CELL);
        for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
          const key = cx * 100003 + cy;
          let a = cells.get(key);
          if (!a) { a = []; cells.set(key, a); }
          a.push(n);
        }
        segE.push(e); segJ.push(j); n++;
      }
    }
    g.grid = { cells, segE: Int32Array.from(segE), segJ: Int32Array.from(segJ) };
  }

  /** Nearest point on a usable road piece: { e, f (0..1 along the piece), d (metres to the road) }. */
  function snap(g, la, lo, usable) {
    const x = (lo - g.lon[0]) * g.kx, y = (la - g.lat[0]) * g.ky;
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    let best = null, bd = Infinity;
    for (let r = 0; r < 80; r++) {
      if (best && bd <= (r - 1) * CELL) break;
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const arr = g.grid.cells.get((cx + dx) * 100003 + (cy + dy));
        if (!arr) continue;
        for (const sid of arr) {
          const e = g.grid.segE[sid];
          if (usable && !usable[e]) continue;
          const j = g.grid.segJ[sid], s = g.shape[e];
          const x0 = (s[2 * j + 1] - g.lon[0]) * g.kx, y0 = (s[2 * j] - g.lat[0]) * g.ky;
          const x1 = (s[2 * j + 3] - g.lon[0]) * g.kx, y1 = (s[2 * j + 2] - g.lat[0]) * g.ky;
          const vx = x1 - x0, vy = y1 - y0, L2 = vx * vx + vy * vy;
          let t = L2 > 0 ? ((x - x0) * vx + (y - y0) * vy) / L2 : 0;
          t = Math.max(0, Math.min(1, t));
          const d = Math.hypot(x - (x0 + t * vx), y - (y0 + t * vy));
          if (d < bd) {
            bd = d;
            const c = g.cum[e];
            best = { e, f: (c[j] + t * (c[j + 1] - c[j])) / g.shapeLen[e], d };
          }
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- speed profile
  const NAMES = ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "service"];
  const FALLBACK_KMH = { motorway: 80, trunk: 60, primary: 50, secondary: 50, tertiary: 40, unclassified: 40, residential: 30, living_street: 20, service: 20 };

  function classSpeeds(g, P) {
    return g.classes.map((c) => {
      const base = c.replace("_link", "");
      const v = P["speed_kmh_" + base];
      return v > 0 ? v : (FALLBACK_KMH[base] || 30);
    });
  }

  /** Seconds to drive each arc at the speed limit (before urban_speed_factor). Infinity = not allowed. */
  /** Cache key of a profile: everything profile() reads (cheap, so a cached matrix is found without building the arc arrays). */
  function profileSig(g, P, vehicle, reg) {
    const vmax = vehicle.max_kmh > 0 ? vehicle.max_kmh : 50;
    return [vehicle.name, vmax, vehicle.hgv ? 1 : 0, classSpeeds(g, P).join(","), reg ? reg.sig : ""].join("|");
  }
  function profile(g, P, vehicle, reg) {
    const sp = classSpeeds(g, P);
    const vmax = vehicle.max_kmh > 0 ? vehicle.max_kmh : 50;
    const sig = profileSig(g, P, vehicle, reg);
    const bike = vmax <= 30;
    const t = new Float32Array(g.A).fill(Infinity);
    const td = new Float32Array(g.A).fill(Infinity); // same, but also through destination-only streets (first / last piece of a leg)
    const usable = new Uint8Array(g.E);
    for (let e = 0; e < g.E; e++) {
      const cls = g.ecls[e], name = g.classes[cls];
      if (bike && (name.startsWith("motorway") || name.startsWith("trunk"))) continue;
      if (vehicle.hgv && (g.eflags[e] & 2)) continue;
      // regulation layer (js/routing/regulations.js): limits the vehicle exceeds close the street for good; arcs found illegal at their
      // arrival time in an earlier planning pass are closed too (reg.blocked)
      if (reg && reg.closed && reg.closed[e]) continue;
      let v = g.ems[e] > 0 ? g.ems[e] : sp[cls];
      v = Math.max(5, Math.min(v, vmax));
      const sec = g.elen[e] / (v / 3.6);
      const okF = !(reg && reg.blocked && reg.blocked.has(2 * e)), okB = !(reg && reg.blocked && reg.blocked.has(2 * e + 1));
      const destOnly = !!(reg && reg.destOnly && reg.destOnly[e]);
      if (okF) { td[2 * e] = sec; if (!destOnly) t[2 * e] = sec; }
      if (!(g.eflags[e] & 1) && okB) { td[2 * e + 1] = sec; if (!destOnly) t[2 * e + 1] = sec; }
      if (g.edgeCore[e]) usable[e] = 1;
    }
    return { sig, t, td, usable, vmax };
  }

  // ---------------------------------------------------------------- one-to-all search from a snapped point
  function search(g, prof, pt, dist, dm, prev, heap) {
    dist.fill(Infinity); prev.fill(-2);
    const e = pt.e, f = pt.f, t = prof.t, td = prof.td;
    heap.n = 0;
    const tF = td[2 * e], tB = td[2 * e + 1];
    if (tF !== Infinity) { const b = g.eb[e]; dist[b] = (1 - f) * tF; dm[b] = (1 - f) * g.elen[e]; prev[b] = -1; heap.push(dist[b], b); }
    if (tB !== Infinity) {
      const a = g.ea[e], c = f * tB;
      if (c < dist[a]) { dist[a] = c; dm[a] = f * g.elen[e]; prev[a] = -1; heap.push(c, a); }
    }
    const head = g.out.head, list = g.out.list, to = g.arcTo, len = g.elen;
    while (heap.n) {
      const u = heap.pop(), du = heap.pk;
      if (du > dist[u]) continue;
      for (let p = head[u], end = head[u + 1]; p < end; p++) {
        const a = list[p], ta = t[a];
        if (ta === Infinity) continue;
        const w = to[a], nd = du + ta;
        if (nd < dist[w]) { dist[w] = nd; dm[w] = dm[u] + len[a >> 1]; prev[w] = a; heap.push(nd, w); }
      }
    }
  }

  // ---------------------------------------------------------------- matrix between all points
  /**
   * points: [{lat, lon}]. Returns a matrix object; entry (i, j) is the fastest drive i -> j.
   * T: seconds at the speed limit (divide by urban_speed_factor for the real time), M: metres.
   */
  function matrix(P, vehicle, pointLL, key, reg) {
    const g = build();
    if (!g) return null;
    const ck = profileSig(g, P, vehicle, reg) + "#" + key;
    if (cache.has(ck)) { const m = cache.get(ck); cache.delete(ck); cache.set(ck, m); return m; }
    const prof = profile(g, P, vehicle, reg);
    const n = pointLL.length;
    const pts = pointLL.map((p) => {
      const s = snap(g, p[0], p[1], prof.usable);
      return s ? Object.assign({ lat: p[0], lon: p[1] }, s) : null;
    });
    const T = new Float32Array(n * n).fill(Infinity), M = new Float32Array(n * n), side = new Uint8Array(n * n);
    const prev = new Int32Array(n * g.N);
    const dist = new Float64Array(g.N), dm = new Float32Array(g.N), heap = new Heap(g.A + 16);
    const t = prof.t, td = prof.td;
    let unreachable = 0;
    for (let i = 0; i < n; i++) {
      const pi = pts[i];
      if (!pi) continue;
      const pr = prev.subarray(i * g.N, (i + 1) * g.N);
      search(g, prof, pi, dist, dm, pr, heap);
      for (let j = 0; j < n; j++) {
        const pj = pts[j];
        if (!pj) continue;
        const o = i * n + j;
        if (i === j) { T[o] = 0; M[o] = 0; continue; }
        const e = pj.e, f = pj.f;
        let bt = Infinity, bm = 0, bs = 0;
        const tF = td[2 * e], tB = td[2 * e + 1];
        if (tF !== Infinity) {
          const c = dist[g.ea[e]] + f * tF;
          if (c < bt) { bt = c; bm = dm[g.ea[e]] + f * g.elen[e]; bs = 0; }
        }
        if (tB !== Infinity) {
          const c = dist[g.eb[e]] + (1 - f) * tB;
          if (c < bt) { bt = c; bm = dm[g.eb[e]] + (1 - f) * g.elen[e]; bs = 1; }
        }
        if (pi.e === e) {
          if (f >= pi.f && tF !== Infinity) {
            const c = (f - pi.f) * tF;
            if (c <= bt) { bt = c; bm = (f - pi.f) * g.elen[e]; bs = 2; }
          } else if (f < pi.f && tB !== Infinity) {
            const c = (pi.f - f) * tB;
            if (c <= bt) { bt = c; bm = (pi.f - f) * g.elen[e]; bs = 3; }
          }
        }
        if (bt === Infinity) unreachable++;
        T[o] = bt; M[o] = bm; side[o] = bs;
      }
    }
    const mat = { g, prof, n, pts, T, M, side, prev, unreachable };
    cache.set(ck, mat);
    while (cache.size > 6) cache.delete(cache.keys().next().value);
    return mat;
  }

  // ---------------------------------------------------------------- street geometry of one leg
  /** Points of road piece e from fraction f0 to f1 (either direction) with cumulative metres. */
  function partial(g, e, f0, f1, outPts, outM) {
    const s = g.shape[e], c = g.cum[e], L = g.shapeLen[e], m = c.length;
    const k0 = f0 * L, k1 = f1 * L;
    const at = (k) => {
      let j = 1;
      while (j < m - 1 && c[j] < k) j++;
      const span = c[j] - c[j - 1] || 1e-9, u = Math.max(0, Math.min(1, (k - c[j - 1]) / span));
      return [s[2 * j - 2] + u * (s[2 * j] - s[2 * j - 2]), s[2 * j - 1] + u * (s[2 * j + 1] - s[2 * j - 1])];
    };
    const pts = [at(k0)];
    if (k1 >= k0) { for (let j = 0; j < m; j++) if (c[j] > k0 + 1e-6 && c[j] < k1 - 1e-6) pts.push([s[2 * j], s[2 * j + 1]]); }
    else { for (let j = m - 1; j >= 0; j--) if (c[j] < k0 - 1e-6 && c[j] > k1 + 1e-6) pts.push([s[2 * j], s[2 * j + 1]]); }
    pts.push(at(k1));
    const total = Math.abs(f1 - f0) * g.elen[e];
    // distribute the metres by true shape distance
    let sum = 0; const seg = [];
    for (let j = 1; j < pts.length; j++) { const d = Math.hypot((pts[j][0] - pts[j - 1][0]) * g.ky, (pts[j][1] - pts[j - 1][1]) * g.kx); seg.push(d); sum += d; }
    const base = outM.length ? outM[outM.length - 1] : 0;
    let acc = 0;
    for (let j = 0; j < pts.length; j++) {
      if (j > 0) acc += sum > 0 ? seg[j - 1] / sum * total : 0;
      if (j === 0 && outPts.length) continue; // joint with the previous piece
      outPts.push(pts[j]); outM.push(base + acc);
    }
  }

  /**
   * Street geometry of the fastest drive i -> j: { pts: [[lat, lon]], sec: cumulative seconds at the speed limit
   * for each point }. sec ends at mat.T[i*n+j].
   */
  /** Road pieces of the fastest drive i -> j: [[edge, f0, f1, dir]] (dir 0 = a->b, 1 = b->a), or null. */
  function piecesOf(mat, i, j) {
    const g = mat.g, n = mat.n, pi = mat.pts[i], pj = mat.pts[j], t = mat.prof.td;
    if (!pi || !pj || i === j) return null;
    const o = i * n + j;
    if (!isFinite(mat.T[o])) return null;
    const pieces = [];
    const side = mat.side[o];
    if (side >= 2) {
      pieces.push([pi.e, pi.f, pj.f, side === 2 ? 0 : 1]);
    } else {
      let node = side === 0 ? g.ea[pj.e] : g.eb[pj.e];
      const arcs = [], pr = mat.prev.subarray(i * g.N, (i + 1) * g.N);
      let guard = 0;
      while (pr[node] >= 0 && guard++ < g.N) { const a = pr[node]; arcs.push(a); node = g.arcFrom[a]; }
      // start piece: from the source point to the first junction
      if (node === g.eb[pi.e] && t[2 * pi.e] !== Infinity) pieces.push([pi.e, pi.f, 1, 0]);
      else pieces.push([pi.e, pi.f, 0, 1]);
      for (let k = arcs.length - 1; k >= 0; k--) { const a = arcs[k]; pieces.push([a >> 1, (a & 1) ? 1 : 0, (a & 1) ? 0 : 1, a & 1]); }
      // end piece: from the last junction to the target point
      if (side === 0) pieces.push([pj.e, 0, pj.f, 0]); else pieces.push([pj.e, 1, pj.f, 1]);
    }
    return pieces;
  }

  /**
   * Arcs of the fastest drive i -> j with the seconds (at the speed limit, before urban_speed_factor) at which each is entered:
   * [{ e, dir, s0, s1, first, last }]. Used to check time-dependent regulations at the real arrival time on every street.
   */
  function legArcs(mat, i, j) {
    const pieces = piecesOf(mat, i, j);
    if (!pieces) return null;
    const t = mat.prof.td, out = [];
    let clock = 0;
    pieces.forEach(([e, f0, f1, dir], k) => {
      const arcT = t[2 * e + dir], dur = arcT === Infinity ? 0 : arcT * Math.abs(f1 - f0);
      out.push({ e, dir, s0: clock, s1: clock + dur, first: k === 0, last: k === pieces.length - 1 });
      clock += dur;
    });
    const k = clock > 0 ? mat.T[i * mat.n + j] / clock : 1;
    for (const a of out) { a.s0 *= k; a.s1 *= k; }
    return out;
  }

  function legPath(mat, i, j) {
    const g = mat.g, n = mat.n, pi = mat.pts[i], pj = mat.pts[j], t = mat.prof.td;
    const pieces = piecesOf(mat, i, j);
    if (!pieces) return null;
    const o = i * n + j, total = mat.T[o];
    const pts = [], mm = [];
    const secs = [];
    let clock = 0;
    for (const [e, f0, f1, dir] of pieces) {
      const before = pts.length;
      partial(g, e, f0, f1, pts, mm);
      const arcT = t[2 * e + dir], span = Math.abs(f1 - f0);
      const piece0 = before === 0 ? 0 : before - 1; // index of the joint point
      const startM = mm[piece0];
      const dur = arcT === Infinity ? 0 : arcT * span;
      const pieceM = (mm[mm.length - 1] - startM) || 1e-9;
      for (let k = before === 0 ? 0 : before; k < pts.length; k++) secs.push(clock + dur * ((mm[k] - startM) / pieceM));
      clock += dur;
    }
    // scale so the last point lands exactly on the matrix time
    const last = secs[secs.length - 1] || 1;
    const k = total / last;
    return { pts, sec: secs.map((x) => x * k), meters: mat.M[o] };
  }

  /** Nearest road piece of the whole drivable network (also streets a vehicle may not use): { e, f, d metres } or null. */
  function nearest(lat, lon) {
    const g = build();
    return g ? snap(g, lat, lon, null) : null;
  }

  window.CSTRoads = {
    available: () => !!build(),
    matrix, legPath, legArcs, nearest, build,
    stats() { const g = build(); return g ? { nodes: g.N, edges: g.E, km: g.totalKm, core: g.core.reduce((s, x) => s + x, 0) } : null; },
    classNames: NAMES,
  };
})();
