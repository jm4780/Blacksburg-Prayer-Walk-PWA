// Walk planner, ported from api/routing/planner.py + missions.py (engine 3.0.0, D8).
// Pure logic, no DOM: runs in the page and under node for testing.
(function (root) {
'use strict';
const MI = 1609.344;
const AREA_LINK_M = 120;
const MAX_AREAS_EVALUATED = 12;
const MAX_RESERVED_SHARE = 0.5;
const MAX_SWEEP_AREAS = 8;
// PATCHES. The town is divided once, up front, into small patches of streets, each a
// walk of about TILE_M on its own. A walk is always one or more WHOLE patches: the
// planner never trims a patch to fit a time budget, because every trim left a scrap
// of street behind that someone later had to make a special trip for.
const TILE_M = 0.9 * MI;
const TILE_TINY = 0.5;       // a patch walkable in under this share of TILE_M ...
const TILE_MERGE_MAX = 1.6;  // ... joins a neighbour, if the pair stays this short
const BRANCH_M = 600;        // a dead-end branch this short travels with its mouth
const WALK_FILL = 0.92;      // stop adding patches once the walk is this full
const OVER_OK = 1.3;         // a single patch may run this far over a short budget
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
function groups(net, todo) {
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
  return [...groups.keys()].sort((a, b) => a - b).map(r => groups.get(r).sort((a, b) => a - b));
}

// ---------------------------------------------------------------- patches
// A short dead-end branch reached from node `a` through segment `i`: a tree (nothing
// beyond it joins back up) of at most BRANCH_M in all. null if it is not one.
function deadBranch(net, i, a, maxM = BRANCH_M) {
  const s = net.S[i], seen = new Set([a]), segs = [i];
  let len = s.len; const stack = [s.u === a ? s.v : s.u], used = new Set([i]);
  while (stack.length) {
    const n = stack.pop(); if (seen.has(n)) return null; seen.add(n);
    for (const [m, j] of net.adj.get(n) || []) {
      if (used.has(j)) continue;
      used.add(j); segs.push(j); len += net.S[j].len;
      if (len > maxM) return null;
      stack.push(m);
    }
  }
  return { len, segs };
}

// The walk length of a set of streets, from its own best start.
function tourLen(net, segs) {
  const seq = tour(net, segs, startFor(net, segs, null));
  return seq ? lenOf(net, seq) : Infinity;
}

// Units are what a patch is cut from: one street, or a street together with every
// short dead end that hangs off it, so a cul-de-sac can never land in a different
// patch from the road it opens onto.
function unitsOf(net, members) {
  const inSet = new Set(members), parent = new Map(members.map(i => [i, i]));
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb)); };
  const branchAt = new Map(); // "node|seg" -> branch, so each is traced once
  for (const i of members) {
    const s = net.S[i];
    for (const a of [s.u, s.v]) {
      if ((net.degree.get(a) || 0) < 2) continue;
      for (const [, j] of net.adj.get(a) || []) {
        if (j === i) continue;
        const key = a + '|' + j;
        if (!branchAt.has(key)) branchAt.set(key, deadBranch(net, j, a));
        const br = branchAt.get(key);
        // i opens onto the dead end at a: they go in the same patch
        if (br && !br.segs.includes(i)) for (const k of br.segs) if (inSet.has(k)) union(i, k);
      }
    }
  }
  const units = new Map();
  for (const i of members) { const r = find(i); if (!units.has(r)) units.set(r, []); units.get(r).push(i); }
  return [...units.values()].map(u => ({ segs: u.sort((a, b) => a - b), at: mid(net, u[0]) }));
}

function cut(net, units) {
  const segs = units.flatMap(u => u.segs);
  const street = segs.reduce((t, i) => t + net.S[i].len, 0);
  // the walk is at least the street length, so only measure the walk when it could fit
  if (units.length <= 1 || (street <= TILE_M && tourLen(net, segs) <= TILE_M)) return [segs.sort((a, b) => a - b)];
  const xs = units.map(u => u.at[0]), ys = units.map(u => u.at[1]);
  const axis = (Math.max(...xs) - Math.min(...xs)) >= (Math.max(...ys) - Math.min(...ys)) ? 0 : 1;
  const order = [...units].sort((a, b) => a.at[axis] - b.at[axis] || a.segs[0] - b.segs[0]);
  const w = u => u.segs.reduce((t, i) => t + net.S[i].len, 0), total = order.reduce((t, u) => t + w(u), 0);
  let acc = 0, k = 1;
  for (; k < order.length - 1; k++) { acc += w(order[k - 1]); if (acc >= total / 2) break; }
  return cut(net, order.slice(0, k)).concat(cut(net, order.slice(k)));
}

// Every street with homes, divided into patches. Computed once per network.
function patches(net) {
  if (net._patches) return net._patches;
  const all = net.S.filter(s => net.needed(s.idx)).map(s => s.idx), out = [];
  for (const g of groups(net, new Set(all))) {
    let pieces = cut(net, unitsOf(net, g)).map(p => ({ segs: p, len: tourLen(net, p) }));
    // fold tiny pieces into the neighbour they make the shortest walk with
    for (let changed = true; changed && pieces.length > 1;) {
      changed = false;
      pieces.sort((a, b) => a.len - b.len || a.segs[0] - b.segs[0]);
      const t = pieces[0]; if (t.len >= TILE_TINY * TILE_M) break;
      const tn = t.segs.flatMap(i => [net.S[i].u, net.S[i].v]);
      const r = net._dijkstra(tn.map(n => net.ix.get(n)), TILE_M);
      const near = pieces.slice(1).map(p => [Math.min(...p.segs.flatMap(i => [r.d[net.ix.get(net.S[i].u)], r.d[net.ix.get(net.S[i].v)]])), p])
        .filter(x => isFinite(x[0])).sort((a, b) => a[0] - b[0]).slice(0, 4);
      let best = null;
      for (const [, p] of near) {
        const segs = p.segs.concat(t.segs), len = tourLen(net, segs);
        if (len <= TILE_MERGE_MAX * TILE_M && (!best || len - p.len < best[0])) best = [len - p.len, p, segs, len];
      }
      if (best) { best[1].segs = best[2].sort((a, b) => a - b); best[1].len = best[3]; pieces.shift(); changed = true; }
      else { t.len = Infinity; changed = true; } // nothing to join: leave it as its own patch
    }
    for (const p of pieces) out.push(p.segs);
  }
  net._patches = out.map(segs => ({ id: 'p' + segs[0], segs }));
  net._patchOf = new Map(); for (const p of net._patches) for (const i of p.segs) net._patchOf.set(i, p);
  return net._patches;
}

// The patches that still have streets to walk, each cut down to those streets.
function areas(net, todo) {
  if (!todo.size) return [];
  const out = [];
  for (const p of patches(net)) {
    const piece = p.segs.filter(i => todo.has(i));
    if (!piece.length) continue;
    const labels = {};
    for (const i of piece) { const h = net.S[i].hood || '__unlabelled__'; labels[h] = (labels[h] || 0) + net.S[i].len / MI; }
    out.push({
      id: p.id, members: piece, component: net.componentOf.get(net.S[piece[0]].u),
      needed_m: piece.reduce((t, i) => t + net.S[i].len, 0),
      homes: piece.reduce((t, i) => t + net.S[i].homes, 0), labels,
    });
  }
  // streets with homes that no patch holds (none today, but never lose one)
  const held = new Set(patches(net).flatMap(p => p.segs)), loose = [...todo].filter(i => !held.has(i));
  for (const i of loose) out.push({ id: 'x' + i, members: [i], component: net.componentOf.get(net.S[i].u),
    needed_m: net.S[i].len, homes: net.S[i].homes, labels: { [net.S[i].hood || '__unlabelled__']: net.S[i].len / MI } });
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
  // the whole patch, never trimmed
  let w = plan(net, area.members, Infinity, { near, start, todo });
  if (!w) return [null, []];
  if (w.length > budget * OVER_OK && start != null) return [null, []];
  const included = [area];
  if (w.length >= WALK_FILL * budget) return [w, included];
  // then whole neighbouring patches, nearest first, while the walk still fits
  const seedNodes = area.members.flatMap(i => [net.S[i].u, net.S[i].v]);
  const r = net._dijkstra([...new Set(seedNodes)].map(n => net.ix.get(n)), budget / 2);
  const dn = n => r.d[net.ix.get(n)];
  const others = [];
  for (const a of allAreas) {
    if (a.id === area.id || a.component !== area.component) continue;
    let d = Infinity; for (const i of a.members) d = Math.min(d, dn(net.S[i].u), dn(net.S[i].v));
    if (isFinite(d)) others.push([d, a.id, a]);
  }
  others.sort((x, y) => x[0] - y[0] || (x[1] < y[1] ? -1 : 1));
  let members = [...area.members];
  for (const [, , a] of others.slice(0, MAX_SWEEP_AREAS * 2)) {
    if (included.length > MAX_SWEEP_AREAS || w.length >= WALK_FILL * budget) break;
    const trial = plan(net, members.concat(a.members), Infinity, { start: w.start, todo });
    if (trial && trial.length <= budget) { w = trial; members = members.concat(a.members); included.push(a); }
  }
  return [w, included];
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
  // COVERAGE GROWS OUTWARD. Patches that border streets already prayed for go first,
  // those boxed in on the most sides first of all, so the covered part of town spreads
  // as one piece and never leaves holes to come back for.
  const doneNodes = new Set();
  for (const s of net.S) if (net.needed(s.idx) && !todo.has(s.idx)) { doneNodes.add(s.u); doneNodes.add(s.v); }
  const border = a => new Set(a.members.flatMap(i => [net.S[i].u, net.S[i].v]).filter(n => doneNodes.has(n))).size;
  for (const a of all) a.border = border(a);
  const rankKey = a => {
    const held = a.members.filter(i => reserved.has(i)).length / a.members.length;
    let nd = 0;
    if (near) { const c = net.coord.get(net.S[a.members[0]].u); if (c) nd = ((c[0] - near[0]) * KX) ** 2 + ((c[1] - near[1]) * KY) ** 2; }
    return [held > MAX_RESERVED_SHARE ? 1 : 0, nd, -a.border, -a.homes, a.id];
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
  for (const m of missions) m.border = m.areas.reduce((t, id) => t + (all.find(a => a.id === id)?.border || 0), 0);
  if (!near) missions.sort((a, b) => (b.border > 0) - (a.border > 0) || b.border - a.border || b.score - a.score);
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

const api = { Network, areas, patches, tour, plan, walkForArea, discover, fromHere, line, legs, MI };
if (typeof module !== 'undefined' && module.exports) module.exports = api; root.Planner = api;
})(globalThis);
