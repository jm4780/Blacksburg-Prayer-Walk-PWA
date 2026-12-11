// Walk planner, ported from api/routing/planner.py + missions.py (engine 3.0.0, D8).
// Pure logic, no DOM: runs in the page and under node for testing.
(function (root) {
'use strict';
const MI = 1609.344;
const AREA_MAX_NEEDED_M = 1.4 * MI;
const AREA_LINK_M = 120;
const MAX_AREAS_EVALUATED = 12;
const MAX_RESERVED_SHARE = 0.5;
const SWEEP_BELOW = 0.8;
const MAX_SWEEP_AREAS = 8;
// A dead end with homes that hangs off the route is walked out and back rather than
// left behind, if the whole branch is short and the walk stays near its budget.
const STUB_MAX_M = 400;
const STUB_SLACK = 1.1;
const KX = 88800, KY = 111320;

// ---------------------------------------------------------------- heap
class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
    while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, topV = v[0], topK = k[0];
    const lk = k.pop(), lv = v.pop(); const n = k.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    this.lastKey = topK; return topV;
  }
}

// ---------------------------------------------------------------- network
function Network(data) {
  const S = data.segs.map((r, idx) => ({
    id: r[0], idx, u: r[1], v: r[2], len: r[3], homes: r[4],
    name: r[5] >= 0 ? data.names[r[5]] : null,
    hood: r[6] >= 0 ? data.hoods[r[6]] : null,
    coords: r[7], derived: !!r[8],
  }));
  this.S = S; this.snapshot = data.snapshot;
  this.idxOf = new Map(S.map(s => [s.id, s.idx]));
  // nodes
  const nodeSet = new Set(); for (const s of S) { nodeSet.add(s.u); nodeSet.add(s.v); }
  const nodes = [...nodeSet].sort((a, b) => a - b);
  this.nodes = nodes; this.ix = new Map(nodes.map((n, k) => [n, k]));
  const N = nodes.length; this.N = N;
  // coords of nodes (lon,lat)
  this.coord = new Map();
  for (const s of S) {
    const c = s.coords; if (!c || c.length < 4) continue;
    if (!this.coord.has(s.u)) this.coord.set(s.u, [c[0], c[1]]);
    if (!this.coord.has(s.v)) this.coord.set(s.v, [c[c.length - 2], c[c.length - 1]]);
  }
  // adjacency (all segments, for start choice) and degree
  this.adj = new Map(); this.degree = new Map();
  for (const s of S) {
    if (!this.adj.has(s.u)) this.adj.set(s.u, []);
    if (!this.adj.has(s.v)) this.adj.set(s.v, []);
    this.adj.get(s.u).push([s.v, s.idx]);
    if (s.v !== s.u) this.adj.get(s.v).push([s.u, s.idx]);
    this.degree.set(s.u, (this.degree.get(s.u) || 0) + 1);
    if (s.v !== s.u) this.degree.set(s.v, (this.degree.get(s.v) || 0) + 1);
  }
  // shortest-path graph: best edge per node pair
  const best = new Map();
  for (const s of S) {
    if (s.u === s.v) continue;
    const a = Math.min(s.u, s.v), b = Math.max(s.u, s.v), key = a * 100000 + b;
    const cur = best.get(key);
    if (!cur || s.len < cur[0] || (s.len === cur[0] && s.idx < cur[1])) best.set(key, [s.len, s.idx]);
  }
  const gadj = Array.from({ length: N }, () => []);
  for (const [key, [len, idx]] of best) {
    const a = this.ix.get(Math.floor(key / 100000)), b = this.ix.get(key % 100000);
    const w = Math.max(len, 1e-6);
    gadj[a].push(b, w, idx); gadj[b].push(a, w, idx);
  }
  this.gadj = gadj;
  // components
  const comp = new Int32Array(N).fill(-1); const comps = [];
  for (let st = 0; st < N; st++) {
    if (comp[st] >= 0) continue;
    const list = [st]; comp[st] = comps.length;
    for (let q = 0; q < list.length; q++) {
      const g = gadj[list[q]];
      for (let j = 0; j < g.length; j += 3) if (comp[g[j]] < 0) { comp[g[j]] = comps.length; list.push(g[j]); }
    }
    comps.push(list);
  }
  // order components by size desc, then min node, as the Python does
  const order = comps.map((l, i) => i).sort((a, b) => comps[b].length - comps[a].length ||
    Math.min(...comps[a].map(k => nodes[k])) - Math.min(...comps[b].map(k => nodes[k])));
  const rank = new Int32Array(order.length); order.forEach((c, r) => { rank[c] = r; });
  this.componentOf = new Map(nodes.map((n, k) => [n, rank[comp[k]]]));
  this.cache = new Map();
  this.totalHomes = S.reduce((t, s) => t + s.homes, 0);
}

Network.prototype.needed = function (i) { return this.S[i].homes > 0; };

// Dijkstra from one node (cached) -> {d: Float64Array, p: Int32Array (pred node index), e: Int32Array (pred seg)}
Network.prototype.sp = function (node) {
  let r = this.cache.get(node); if (r) return r;
  r = this._dijkstra([this.ix.get(node)], Infinity);
  if (this.cache.size > 1500) this.cache.clear();
  this.cache.set(node, r); return r;
};
Network.prototype._dijkstra = function (srcIx, cutoff) {
  const N = this.N, d = new Float64Array(N).fill(Infinity), p = new Int32Array(N).fill(-1),
    e = new Int32Array(N).fill(-1), h = new Heap(), g = this.gadj;
  for (const s of srcIx) { d[s] = 0; h.push(0, s); }
  while (h.size) {
    const x = h.pop(), dx = h.lastKey;
    if (dx > d[x]) continue;
    if (dx > cutoff) break;
    const a = g[x];
    for (let j = 0; j < a.length; j += 3) {
      const y = a[j], nd = dx + a[j + 1];
      if (nd < d[y]) { d[y] = nd; p[y] = x; e[y] = a[j + 2]; h.push(nd, y); }
    }
  }
  return { d, p, e };
};
Network.prototype.dist = function (a, b) { return this.sp(a).d[this.ix.get(b)]; };
// [[x, y, seg]] along a shortest walk a -> b, using tree r rooted at a
Network.prototype.pathFromTree = function (r, b) {
  const out = []; let cur = this.ix.get(b);
  while (r.p[cur] >= 0) { const prev = r.p[cur]; out.push([this.nodes[prev], this.nodes[cur], r.e[cur]]); cur = prev; }
  return out.reverse();
};
Network.prototype.path = function (a, b) { return a === b ? [] : this.pathFromTree(this.sp(a), b); };
Network.prototype.distFromNode = function (start) {
  const r = this.sp(start), m = new Map();
  for (let k = 0; k < this.N; k++) if (isFinite(r.d[k])) m.set(this.nodes[k], r.d[k]);
  return m;
};
Network.prototype.nearestNode = function (lon, lat, nodes) {
  let best = null, bd = Infinity;
  for (const n of (nodes || this.nodes)) {
    const c = this.coord.get(n); if (!c) continue;
    const d = ((c[0] - lon) * KX) ** 2 + ((c[1] - lat) * KY) ** 2;
    if (d < bd || (d === bd && n < best)) { best = n; bd = d; }
  }
  return best;
};

// ---------------------------------------------------------------- areas
function mid(net, i) {
  const c = net.S[i].coords; if (!c || c.length < 4) return [0, 0];
  return [(c[0] + c[c.length - 2]) / 2 * KX, (c[1] + c[c.length - 1]) / 2 * KY];
}
function split(net, members, maxM) {
  const total = members.reduce((t, i) => t + net.S[i].len, 0);
  if (total <= maxM || members.length <= 1) return [[...members].sort((a, b) => a - b)];
  const pts = new Map(members.map(i => [i, mid(net, i)]));
  const xs = members.map(i => pts.get(i)[0]), ys = members.map(i => pts.get(i)[1]);
  const axis = (Math.max(...xs) - Math.min(...xs)) >= (Math.max(...ys) - Math.min(...ys)) ? 0 : 1;
  const order = [...members].sort((a, b) => pts.get(a)[axis] - pts.get(b)[axis] || a - b);
  let acc = 0, cut = 1;
  for (let k = 0; k < order.length; k++) {
    acc += net.S[order[k]].len;
    if (acc >= total / 2) { cut = Math.max(1, Math.min(order.length - 1, k + 1)); break; }
  }
  return split(net, order.slice(0, cut), maxM).concat(split(net, order.slice(cut), maxM));
}

function areas(net, todo, maxM = AREA_MAX_NEEDED_M) {
  if (!todo.size) return [];
  const parent = new Map(); for (const i of todo) parent.set(i, i);
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { let ra = find(a), rb = find(b); if (ra !== rb) { if (rb < ra) [ra, rb] = [rb, ra]; parent.set(rb, ra); } };
  const byNode = new Map();
  for (const i of todo) {
    const s = net.S[i];
    for (const n of [s.u, s.v]) { if (!byNode.has(n)) byNode.set(n, []); byNode.get(n).push(i); }
  }
  for (const m of byNode.values()) for (let k = 1; k < m.length; k++) union(m[0], m[k]);
  // near-touching through a short connector hop
  for (const [n, m] of byNode) {
    const r = net._dijkstra([net.ix.get(n)], AREA_LINK_M);
    for (let k = 0; k < net.N; k++) {
      if (r.d[k] <= AREA_LINK_M) { const other = byNode.get(net.nodes[k]); if (other) union(m[0], other[0]); }
    }
  }
  const groups = new Map();
  for (const i of todo) { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); }
  const out = [];
  for (const root of [...groups.keys()].sort((a, b) => a - b)) {
    const comp = net.componentOf.get(net.S[root].u);
    for (const piece of split(net, groups.get(root), maxM)) {
      const labels = {};
      for (const i of piece) { const h = net.S[i].hood || '__unlabelled__'; labels[h] = (labels[h] || 0) + net.S[i].len / MI; }
      out.push({
        id: 'a' + Math.min(...piece), members: piece, component: comp,
        needed_m: piece.reduce((t, i) => t + net.S[i].len, 0),
        homes: piece.reduce((t, i) => t + net.S[i].homes, 0), labels,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- tour
function piecesOf(net, segs) {
  const parent = new Map();
  const find = x => { if (!parent.has(x)) parent.set(x, x); while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (const i of segs) { const s = net.S[i]; const a = find(s.u), b = find(s.v); if (a !== b) parent.set(Math.max(a, b), Math.min(a, b)); }
  const g = new Map();
  for (const i of segs) { const s = net.S[i]; const r = find(s.u); if (!g.has(r)) g.set(r, new Set()); g.get(r).add(s.u); g.get(r).add(s.v); }
  return [...g.keys()].sort((a, b) => a - b).map(k => g.get(k));
}

// Minimum-weight perfect matching of odd nodes. Exact for up to 16 nodes, else greedy + 2-opt.
function matchOdd(net, odd) {
  const n = odd.length, D = odd.map(a => { const r = net.sp(a); return odd.map(b => r.d[net.ix.get(b)]); });
  if (n <= 16) {
    const full = (1 << n) - 1, dp = new Float64Array(1 << n).fill(Infinity), ch = new Int32Array(1 << n).fill(-1);
    dp[0] = 0;
    for (let m = 0; m < full; m++) {
      if (dp[m] === Infinity) continue;
      let i = 0; while (m & (1 << i)) i++;
      for (let j = i + 1; j < n; j++) {
        if (m & (1 << j)) continue;
        const nm = m | (1 << i) | (1 << j), v = dp[m] + D[i][j];
        if (v < dp[nm]) { dp[nm] = v; ch[nm] = i * 64 + j; }
      }
    }
    const pairs = []; let m = full;
    while (m) { const c = ch[m]; if (c < 0) break; const i = c >> 6, j = c & 63; pairs.push([odd[i], odd[j]]); m &= ~((1 << i) | (1 << j)); }
    return pairs;
  }
  const edges = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) edges.push([D[i][j], i, j]);
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const used = new Uint8Array(n), P = [];
  for (const [, i, j] of edges) if (!used[i] && !used[j]) { used[i] = used[j] = 1; P.push([i, j]); }
  let improved = true;
  while (improved) {
    improved = false;
    for (let x = 0; x < P.length; x++) for (let y = x + 1; y < P.length; y++) {
      const [a, b] = P[x], [c, d] = P[y], cur = D[a][b] + D[c][d];
      if (D[a][c] + D[b][d] < cur - 1e-6) { P[x] = [a, c]; P[y] = [b, d]; improved = true; }
      else if (D[a][d] + D[b][c] < cur - 1e-6) { P[x] = [a, d]; P[y] = [b, c]; improved = true; }
    }
  }
  return P.map(([i, j]) => [odd[i], odd[j]]);
}

function tour(net, segs, start) {
  segs = [...new Set(segs)].sort((a, b) => a - b);
  if (!segs.length) return [];
  const E = []; // [a, b, seg]
  for (const i of segs) E.push([net.S[i].u, net.S[i].v, i]);
  const pieces = piecesOf(net, segs);
  if (!pieces.some(p => p.has(start))) pieces.push(new Set([start]));
  const joined = new Set(pieces.find(p => p.has(start)));
  let rest = pieces.filter(p => !p.has(start));
  while (rest.length) {
    const r = net._dijkstra([...joined].map(n => net.ix.get(n)), Infinity);
    let best = null;
    rest.forEach((p, k) => {
      for (const n of p) {
        const d = r.d[net.ix.get(n)];
        if (isFinite(d) && (!best || d < best[0] || (d === best[0] && n < best[2]))) best = [d, k, n];
      }
    });
    if (!best) return null;
    for (const [a, b, seg] of net.pathFromTree(r, best[2])) E.push([a, b, seg]);
    for (const n of rest[best[1]]) joined.add(n);
    rest.splice(best[1], 1);
  }
  const deg = new Map();
  for (const [a, b] of E) { deg.set(a, (deg.get(a) || 0) + 1); deg.set(b, (deg.get(b) || 0) + 1); }
  const odd = [...deg].filter(([, d]) => d % 2).map(([n]) => n).sort((a, b) => a - b);
  if (odd.length) for (const [a, b] of matchOdd(net, odd)) for (const [x, y, seg] of net.path(a, b)) E.push([x, y, seg]);
  if (!deg.has(start)) return [];
  // Hierholzer
  const inc = new Map();
  E.forEach(([a, b], k) => {
    if (!inc.has(a)) inc.set(a, []); if (!inc.has(b)) inc.set(b, []);
    inc.get(a).push(k); if (b !== a) inc.get(b).push(k); else inc.get(a).push(k);
  });
  const used = new Uint8Array(E.length), ptr = new Map(), stack = [[start, -1]], circ = [];
  while (stack.length) {
    const [v] = stack[stack.length - 1], L = inc.get(v) || [];
    let p = ptr.get(v) || 0;
    while (p < L.length && used[L[p]]) p++;
    ptr.set(v, p);
    if (p < L.length) {
      const k = L[p]; used[k] = 1;
      const [a, b] = E[k]; stack.push([a === v ? b : a, k]);
    } else { const [, k] = stack.pop(); if (k >= 0) circ.push(E[k][2]); }
  }
  return circ.reverse();
}

function startFor(net, segs, near) {
  const nodes = [...new Set(segs.flatMap(i => [net.S[i].u, net.S[i].v]))].sort((a, b) => a - b);
  if (near) return net.nearestNode(near[0], near[1], nodes);
  let best = null;
  for (const n of nodes) {
    const nb = net.adj.get(n) || [], deg = nb.length;
    if (deg < 2) continue;
    const names = new Set(nb.map(([, si]) => net.S[si].name).filter(Boolean));
    const key = -(deg * 2 + names.size * 3 + (names.size >= 2 ? 4 : 0));
    if (!best || key < best[0] || (key === best[0] && n < best[1])) best = [key, n];
  }
  return best ? best[1] : nodes[0];
}

const lenOf = (net, seq) => seq.reduce((t, i) => t + net.S[i].len, 0);

function makeWalk(net, start, seq, areaSegs, todo, completes, remaining) {
  const open = todo || new Set(areaSegs);
  const credited = [...new Set(seq)].filter(i => open.has(i) && net.needed(i)).sort((a, b) => a - b);
  return { start, seq, credited, homes: credited.reduce((t, i) => t + net.S[i].homes, 0),
    completes, remaining, length: lenOf(net, seq) };
}

function plan(net, areaSegs, budget, opts = {}) {
  areaSegs = [...new Set(areaSegs)].sort((a, b) => a - b);
  if (!areaSegs.length) return null;
  const start = opts.start != null ? opts.start : startFor(net, areaSegs, opts.near);
  const full = tour(net, areaSegs, start);
  if (full == null) return null;
  if (lenOf(net, full) <= budget) return makeWalk(net, start, full, areaSegs, opts.todo, true, 0);
  const dist = net.sp(start).d, dn = n => dist[net.ix.get(n)];
  const key = new Map(areaSegs.map(i => [i, Math.min(dn(net.S[i].u), dn(net.S[i].v))]));
  const inArea = new Set(areaSegs);
  const chosen = radius => {
    const keep = new Set(areaSegs.filter(i => key.get(i) <= radius));
    let changed = true;
    while (changed) {
      changed = false;
      const kn = new Set(); for (const i of keep) { kn.add(net.S[i].u); kn.add(net.S[i].v); }
      for (const i of areaSegs) {
        if (keep.has(i)) continue;
        const s = net.S[i], dead = net.degree.get(s.u) === 1 || net.degree.get(s.v) === 1;
        if (dead && (kn.has(s.u) || kn.has(s.v))) { keep.add(i); changed = true; }
      }
      // a whole short dead-end branch goes with its mouth, not just its last segment
      for (const n of kn) for (const [, j] of net.adj.get(n) || []) {
        if (keep.has(j) || !inArea.has(j)) continue;
        const br = deadBranch(net, j, n);
        if (br) for (const k of br.segs) if (inArea.has(k) && !keep.has(k)) { keep.add(k); changed = true; }
      }
    }
    return keep;
  };
  const radii = [...new Set(areaSegs.map(i => key.get(i)).filter(isFinite))].sort((a, b) => a - b);
  let best = null, lo = 0, hi = radii.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1, keep = chosen(radii[m]);
    const seq = keep.size ? tour(net, [...keep], start) : [];
    if (seq && seq.length && lenOf(net, seq) <= budget) { best = seq; lo = m + 1; } else hi = m - 1;
  }
  if (!best) return null;
  const inSeq = new Set(best);
  const remaining = areaSegs.filter(i => !inSeq.has(i)).reduce((t, i) => t + net.S[i].len, 0);
  return makeWalk(net, start, best, areaSegs, opts.todo, remaining === 0, remaining);
}

// ---------------------------------------------------------------- missions
function walkForArea(net, area, allAreas, budget, todo, near, start) {
  let w = plan(net, area.members, budget, { near, start, todo });
  if (!w) return [null, []];
  const included = [area];
  if (!w.completes || w.length >= SWEEP_BELOW * budget) return [absorbStubs(net, w, budget, todo), included];
  const dist = net.sp(w.start).d, dn = n => dist[net.ix.get(n)];
  const others = [];
  for (const a of allAreas) {
    if (a.id === area.id || a.component !== area.component) continue;
    let d = Infinity; for (const i of a.members) d = Math.min(d, dn(net.S[i].u), dn(net.S[i].v));
    if (d < budget / 2) others.push([d, a.id, a]);
  }
  others.sort((x, y) => x[0] - y[0] || (x[1] < y[1] ? -1 : 1));
  let members = [...area.members];
  for (const [, , a] of others.slice(0, MAX_SWEEP_AREAS * 2)) {
    if (included.length > MAX_SWEEP_AREAS) break;
    const trial = plan(net, members.concat(a.members), budget, { start: w.start, todo });
    if (!trial) continue;
    if (trial.completes) {
      w = trial; members = members.concat(a.members); included.push(a);
      if (w.length >= SWEEP_BELOW * budget) break;
    } else {
      const ts = new Set(trial.seq);
      if (members.every(i => ts.has(i)) && trial.length > w.length) {
        w = trial; w.completes = true; w.remaining = 0; included.push(a); break;
      }
    }
  }
  return [absorbStubs(net, w, budget, todo), included];
}

// The branch reached from node `a` through segment `i`, if it is a tree (nothing
// beyond it joins back up) no longer than STUB_MAX_M in all.
function deadBranch(net, i, a) {
  const s = net.S[i], seen = new Set([a]), segs = new Set([i]);
  let len = s.len; const stack = [s.u === a ? s.v : s.u];
  while (stack.length) {
    const n = stack.pop(); if (seen.has(n)) return null; seen.add(n);
    for (const [m, j] of net.adj.get(n) || []) {
      if (segs.has(j)) continue;
      segs.add(j); len += net.S[j].len;
      if (len > STUB_MAX_M) return null;
      stack.push(m);
    }
  }
  return { len, segs: [...segs] };
}

// Area splitting and the budget trim can each cut a short dead end off a route that
// passes its mouth. Walking past a cul-de-sac with homes and leaving it for another
// day makes no sense to the walker, so fold such branches back in.
function absorbStubs(net, w, budget, todo) {
  if (!w) return w;
  const open = todo || new Set(w.credited), limit = Math.max(budget, w.length) * STUB_SLACK;
  let cur = w;
  for (let round = 0; round < 3; round++) {
    const inSeq = new Set(cur.seq), nodes = new Set(cur.seq.flatMap(i => [net.S[i].u, net.S[i].v]));
    const cands = [], seenBr = new Set();
    for (const n of [...nodes].sort((a, b) => a - b)) for (const [, j] of net.adj.get(n) || []) {
      if (inSeq.has(j) || seenBr.has(j)) continue;
      const br = deadBranch(net, j, n); if (!br) continue;
      seenBr.add(j);
      const homes = br.segs.filter(k => open.has(k) && net.needed(k)).reduce((t, k) => t + net.S[k].homes, 0);
      if (homes) cands.push([homes / br.len, br]);
    }
    if (!cands.length) break;
    cands.sort((x, y) => y[0] - x[0]);
    let extra = 0; const add = [];
    for (const [, br] of cands) if (cur.length + extra + 2 * br.len <= limit) { extra += 2 * br.len; add.push(...br.segs); }
    if (!add.length) break;
    const seq = tour(net, cur.seq.concat(add), cur.start);
    if (!seq || !seq.length || lenOf(net, seq) > limit) break;
    cur = makeWalk(net, cur.start, seq, null, open, cur.completes, cur.remaining);
  }
  return cur;
}

function toMission(net, w, included, budgetMiles, reserved, todo) {
  const cset = new Set(w.credited), left = {};
  for (const i of todo) if (!cset.has(i)) { const h = net.S[i].hood || '__unlabelled__'; left[h] = (left[h] || 0) + 1; }
  const finishes = [...new Set(w.credited.map(i => net.S[i].hood || '__unlabelled__'))].filter(h => !left[h]);
  const labels = {};
  for (const i of w.credited) { const h = net.S[i].hood || '__unlabelled__'; labels[h] = (labels[h] || 0) + net.S[i].len / MI; }
  const miles = w.length / MI, overlap = w.credited.filter(i => reserved.has(i)).length;
  const fit = Math.min(miles / Math.max(budgetMiles, 0.01), 1);
  const score = w.homes + (w.completes ? 150 : 0) + 150 * fit - 200 * overlap / Math.max(w.credited.length, 1);
  return { walk: w, areas: included.map(a => a.id), budgetMiles, miles, homes: w.homes, score,
    labels, finishes, completes: w.completes, remainingMiles: w.remaining / MI };
}

function discover(net, todo, budgetMiles, opts = {}) {
  const reserved = opts.reserved || new Set(), near = opts.near || null, slate = opts.slate || 5;
  const all = areas(net, todo);
  if (!all.length) return [];
  const budget = budgetMiles * MI;
  const rankKey = a => {
    const held = a.members.filter(i => reserved.has(i)).length / a.members.length;
    let nd = 0;
    if (near) { const c = net.coord.get(net.S[a.members[0]].u); if (c) nd = ((c[0] - near[0]) * KX) ** 2 + ((c[1] - near[1]) * KY) ** 2; }
    return [held > MAX_RESERVED_SHARE ? 1 : 0, nd, 2 * a.needed_m <= budget ? 0 : 1, -a.homes, a.id];
  };
  const cmp = (x, y) => { for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1; return 0; };
  const keyed = all.map(a => [rankKey(a), a]).sort((x, y) => cmp(x[0], y[0]));
  const ranked = keyed.map(x => x[1]);
  const missions = [], usedAreas = new Set();
  for (const a of ranked.slice(0, MAX_AREAS_EVALUATED)) {
    if (usedAreas.has(a.id)) continue;
    const [w, inc] = walkForArea(net, a, all, budget, todo, near, null);
    if (!w || w.credited.length < 1) continue;
    if (inc.some(x => usedAreas.has(x.id))) continue;
    inc.forEach(x => usedAreas.add(x.id));
    missions.push(toMission(net, w, inc, budgetMiles, reserved, todo));
  }
  if (!missions.length) {
    for (const a of ranked.slice(MAX_AREAS_EVALUATED)) {
      const [w, inc] = walkForArea(net, a, all, budget, todo, near, null);
      if (w && w.credited.length) { missions.push(toMission(net, w, inc, budgetMiles, reserved, todo)); break; }
    }
  }
  if (!missions.length) {
    let best = null;
    for (const a of [...all].sort((x, y) => x.needed_m - y.needed_m || (x.id < y.id ? -1 : 1)).slice(0, MAX_AREAS_EVALUATED)) {
      const w = plan(net, a.members, Infinity, { near, todo });
      if (w && w.credited.length && (!best || w.length < best[0].length)) best = [w, [a]];
    }
    if (best) { const m = toMission(net, best[0], best[1], budgetMiles, reserved, todo); m.longer = true; missions.push(m); }
  }
  if (!near) missions.sort((a, b) => b.score - a.score);
  return missions.slice(0, slate);
}

// A walk that starts exactly where the walker is (routing_service.generate).
function fromHere(net, todo, lon, lat, budgetMiles, reserved = new Set()) {
  const start = net.nearestNode(lon, lat), ci = net.componentOf.get(start);
  const all = areas(net, todo), here = all.filter(a => a.component === ci);
  if (!here.length) return { start, mission: null, reason: 'none-here' };
  const d = net.sp(start).d, dn = n => d[net.ix.get(n)];
  const ad = a => Math.min(...a.members.map(i => Math.min(dn(net.S[i].u), dn(net.S[i].v))));
  const held = a => a.members.filter(i => reserved.has(i)).length / a.members.length > 0.5 ? 1 : 0;
  here.sort((a, b) => held(a) - held(b) || ad(a) - ad(b) || (a.id < b.id ? -1 : 1));
  const budget = budgetMiles * MI;
  for (const a of here.slice(0, 4)) {
    const [w, inc] = walkForArea(net, a, all, budget, todo, null, start);
    if (w && w.credited.length) return { start, mission: toMission(net, w, inc, budgetMiles, reserved, todo) };
  }
  return { start, mission: null, reason: 'too-short' };
}

// The walk as an ordered list of [lon,lat], and as named legs.
function line(net, w) {
  const out = []; let cur = w.start;
  for (const i of w.seq) {
    const s = net.S[i], c = s.coords, pts = [];
    for (let k = 0; k < c.length; k += 2) pts.push([c[k], c[k + 1]]);
    if (s.u !== cur) pts.reverse();
    if (out.length && pts.length && out[out.length - 1][0] === pts[0][0] && out[out.length - 1][1] === pts[0][1]) pts.shift();
    out.push(...pts); cur = s.u === cur ? s.v : s.u;
  }
  return out;
}
function legs(net, w) {
  const out = [];
  for (const i of w.seq) {
    const s = net.S[i], name = s.name || (s.id.startsWith('GAP') ? null : 'path');
    if (!name) { if (out.length) out[out.length - 1].m += s.len; continue; }
    const last = out[out.length - 1];
    if (last && last.name === name) { last.m += s.len; last.homes += w.credited.includes(i) ? s.homes : 0; }
    else out.push({ name, m: s.len, homes: w.credited.includes(i) ? s.homes : 0 });
  }
  // fold short unnamed bits into the leg before them
  const res = [];
  for (const l of out) {
    const prev = res[res.length - 1];
    if (l.name === 'path' && l.m < 60 && !l.homes && prev) { prev.m += l.m; continue; }
    if (prev && prev.name === l.name) { prev.m += l.m; prev.homes += l.homes; continue; }
    res.push(l);
  }
  return res;
}

const api = { Network, areas, tour, plan, walkForArea, discover, fromHere, line, legs, MI };
if (typeof module !== 'undefined' && module.exports) module.exports = api; root.Planner = api;
})(globalThis);
