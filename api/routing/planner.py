"""Walk planning: finish an area, one closed loop at a time.

The whole engine, per CONTEXT.md and decision D8:

  areas   The town's *needed* segments (home streets with homes not yet prayed for) are
          grouped into areas: segments that touch, or nearly touch, split into compact
          pieces small enough to walk in about an hour. Areas never cross a gap in the
          walkable network.

  tour    A walk over an area is a rural postman tour: the shortest closed walk that
          traverses every needed segment in it. Connect the pieces by shortest paths,
          pair odd junctions by shortest paths, then trace one Eulerian circuit. Dead
          ends come out as an out-and-back by construction, and walking back out of one
          costs nothing but its length. There is no score, no randomness and no length
          band.

  budget  If the tour is longer than the walker's time, keep the needed segments
          nearest the start (whole branches, never a dead end apart from the street it
          hangs off) and tour those. What is left stays together as the rest of the area.

  credit  A walk credits exactly the needed segments it traverses, including those on
          the way in and out. The planner and the credit step count the same thing.

Deliberately domain-neutral: `Segment.households` is read as the value of a segment,
and nothing here knows the walks are prayer walks.
"""
from __future__ import annotations

import heapq
import math
from collections import defaultdict
from dataclasses import dataclass, field

import networkx as nx

M_PER_MILE = 1609.344

ENGINE_VERSION = "3.0.0"

# Needed length one area may hold. A tour is typically 1.3–1.6x its needed length, so
# this gives walks of roughly 40–60 minutes at 3 mph. Tuned with the town simulation.
AREA_MAX_NEEDED_M = 1.4 * M_PER_MILE
# Needed segments this close (walking distance through connectors) belong to the same
# area even when they do not touch.
AREA_LINK_M = 120.0
# A walk shorter than this fraction of the request is still offered, but a walk that
# credits nothing is never offered.
MIN_NEEDED_SEGMENTS = 1
# Odd junctions are paired with others within this distance first (they are in one
# area, so the true pairing is local); the search widens only if that fails.
PAIR_CUTOFF_M = 3000.0


# ------------------------------------------------------------------------ state
class CompletionState:
    """Which segments are already credited, and which are held by other walkers."""

    def __init__(self, net, complete=(), reserved=None):
        self.net = net
        self.complete = set(complete)
        self.reserved = dict(reserved or {})

    def is_complete(self, idx: int) -> bool:
        return idx in self.complete

    def todo(self) -> set[int]:
        return {s.idx for s in self.net.segments if s.needed and s.idx not in self.complete}


# ------------------------------------------------------------------------ walk
@dataclass
class Walk:
    """A closed walk: an ordered list of segment indices from a start node back to it."""
    start_node: int
    seg_seq: list
    credited: list                      # needed, not-yet-credited segments traversed
    homes: int
    area_id: str | None = None
    completes_area: bool = False
    area_remaining_needed_m: float = 0.0
    score: object = None                # kept for callers that stored a score; always None

    @property
    def start_node_id(self) -> int:
        return self.start_node

    def length_m(self, net) -> float:
        return sum(net.segments[i].length_m for i in self.seg_seq)

    def miles(self, net) -> float:
        return self.length_m(net) / M_PER_MILE

    def required_covered(self, net) -> list:
        """Every needed segment the walk traverses, credited before or not."""
        return sorted({i for i in self.seg_seq if net.segments[i].needed})

    def node_sequence(self, net) -> list:
        out, cur = [self.start_node], self.start_node
        for i in self.seg_seq:
            s = net.segments[i]
            cur = s.v if s.u == cur else s.u
            out.append(cur)
        return out


@dataclass
class Area:
    id: str
    members: list                       # needed segment indices
    component: int
    needed_m: float
    homes: int
    labels: dict = field(default_factory=dict)


# ------------------------------------------------------------------------ graph
class WalkGraph:
    """The walkable network as an undirected multigraph keyed by segment index."""

    def __init__(self, net):
        self.net = net
        g = nx.MultiGraph()
        for s in net.segments:
            g.add_edge(s.u, s.v, key=s.idx, weight=s.length_m)
        self.g = g
        self.component_of: dict[int, int] = {}
        comps = sorted(nx.connected_components(g), key=lambda c: (-len(c), min(c)))
        for ci, nodes in enumerate(comps):
            for n in nodes:
                self.component_of[n] = ci
        self.components = comps
        # Node coordinates (WGS84), read off segment ends.
        self.coord: dict[int, tuple] = {}
        for s in net.segments:
            if s.coords:
                self.coord.setdefault(s.u, tuple(s.coords[0]))
                self.coord.setdefault(s.v, tuple(s.coords[-1]))
        self._nodes = sorted(self.coord)
        self._all_pairs()

    # -- shortest paths --------------------------------------------------------
    # All-pairs shortest walking distance, computed once per network (about a second).
    # Every planning question after that is a table lookup.
    def _all_pairs(self):
        import numpy as np
        from scipy.sparse import csr_matrix
        from scipy.sparse.csgraph import dijkstra as sp_dijkstra
        nodes = sorted(self.g.nodes)
        self.ix = {n: k for k, n in enumerate(nodes)}
        self.nodes_by_ix = nodes
        best: dict[tuple, tuple] = {}
        for s in self.net.segments:
            if s.u == s.v:
                continue
            key = (min(s.u, s.v), max(s.u, s.v))
            if key not in best or (s.length_m, s.idx) < best[key]:
                best[key] = (s.length_m, s.idx)
        self.edge_between = {k: v[1] for k, v in best.items()}
        rows, cols, w = [], [], []
        for (a, b), (length, _) in best.items():
            rows.append(self.ix[a]); cols.append(self.ix[b]); w.append(max(length, 1e-6))
        m = csr_matrix((w, (rows, cols)), shape=(len(nodes), len(nodes)))
        self.D, self.P = sp_dijkstra(m, directed=False, return_predecessors=True)
        self.D = self.D.astype(np.float32)

    def dist(self, a: int, b: int) -> float:
        return float(self.D[self.ix[a], self.ix[b]])

    def path_edges_between(self, a: int, b: int) -> list:
        """[(x, y, seg)] along the shortest walk from a to b."""
        ia, ib = self.ix[a], self.ix[b]
        if ia == ib:
            return []
        out, cur = [], ib
        while cur != ia:
            prev = int(self.P[ia, cur])
            if prev < 0:
                return []
            x, y = self.nodes_by_ix[prev], self.nodes_by_ix[cur]
            out.append((x, y, self.edge_between[(min(x, y), max(x, y))]))
            cur = prev
        out.reverse()
        return out

    def dist_from(self, sources) -> dict:
        """node -> shortest distance from the nearest of `sources`."""
        import numpy as np
        rows = self.D[[self.ix[s] for s in sources]]
        best = rows.min(axis=0)
        return {self.nodes_by_ix[k]: float(d) for k, d in enumerate(best) if np.isfinite(d)}

    # -- snapping --------------------------------------------------------------
    def nearest_node(self, lon: float, lat: float, nodes=None) -> int | None:
        best, best_d = None, math.inf
        kx = 88_800.0       # metres per degree longitude at Blacksburg
        ky = 111_320.0
        for n in (nodes if nodes is not None else self._nodes):
            c = self.coord.get(n)
            if c is None:
                continue
            d = ((c[0] - lon) * kx) ** 2 + ((c[1] - lat) * ky) ** 2
            if d < best_d or (d == best_d and n < best):
                best, best_d = n, d
        return best

    def node_distance_m(self, a: int, b: int) -> float:
        ca, cb = self.coord.get(a), self.coord.get(b)
        if ca is None or cb is None:
            return math.inf
        return math.hypot((ca[0] - cb[0]) * 88_800.0, (ca[1] - cb[1]) * 111_320.0)


# ------------------------------------------------------------------------ areas
def _mid(net, i):
    c = net.segments[i].coords
    if not c:
        return (0.0, 0.0)
    a, b = c[0], c[-1]
    return ((a[0] + b[0]) / 2 * 88_800.0, (a[1] + b[1]) / 2 * 111_320.0)


def _split(net, members, max_m):
    """Recursive bisection of a group of segments along its longer axis until every
    piece holds at most max_m of needed length. Deterministic."""
    total = sum(net.segments[i].length_m for i in members)
    if total <= max_m or len(members) <= 1:
        return [sorted(members)]
    pts = {i: _mid(net, i) for i in members}
    xs = [p[0] for p in pts.values()]
    ys = [p[1] for p in pts.values()]
    axis = 0 if (max(xs) - min(xs)) >= (max(ys) - min(ys)) else 1
    order = sorted(members, key=lambda i: (pts[i][axis], i))
    # Cut at the length-weighted median, so both halves carry similar walking.
    acc, cut = 0.0, 1
    for k, i in enumerate(order):
        acc += net.segments[i].length_m
        if acc >= total / 2:
            cut = max(1, min(len(order) - 1, k + 1))
            break
    return _split(net, order[:cut], max_m) + _split(net, order[cut:], max_m)


def areas(net, wg: WalkGraph, todo: set[int], max_needed_m: float = AREA_MAX_NEEDED_M
          ) -> list[Area]:
    """Group the town's remaining needed segments into walkable areas."""
    if not todo:
        return []
    parent = {i: i for i in todo}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            if rb < ra:
                ra, rb = rb, ra
            parent[rb] = ra

    # Touching segments.
    by_node = defaultdict(list)
    for i in todo:
        s = net.segments[i]
        by_node[s.u].append(i)
        by_node[s.v].append(i)
    for members in by_node.values():
        for other in members[1:]:
            union(members[0], other)
    # Near-touching: a short connector hop joins two groups.
    import numpy as np
    nodes = sorted(by_node)
    ni = [wg.ix[n] for n in nodes]
    near = wg.D[np.ix_(ni, ni)] <= AREA_LINK_M
    for x, y in zip(*np.nonzero(near)):
        if x < y:
            union(by_node[nodes[x]][0], by_node[nodes[y]][0])

    groups = defaultdict(list)
    for i in todo:
        groups[find(i)].append(i)

    out = []
    for root in sorted(groups):
        comp = wg.component_of.get(net.segments[root].u, -1)
        for piece in _split(net, groups[root], max_needed_m):
            labels = defaultdict(float)
            for i in piece:
                labels[net.segments[i].neighborhood or "__unlabelled__"] += \
                    net.segments[i].length_m / M_PER_MILE
            out.append(Area(
                id=f"a{min(piece)}",
                members=piece,
                component=comp,
                needed_m=sum(net.segments[i].length_m for i in piece),
                homes=sum(net.segments[i].households for i in piece),
                labels={k: round(v, 3) for k, v in
                        sorted(labels.items(), key=lambda x: (-x[1], x[0]))},
            ))
    return out


# ------------------------------------------------------------------------ tour
def _components_of(net, segs):
    """Connected pieces of a set of segments, as lists of node sets."""
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for i in segs:
        s = net.segments[i]
        a, b = find(s.u), find(s.v)
        if a != b:
            parent[max(a, b)] = min(a, b)
    groups = defaultdict(set)
    for i in segs:
        s = net.segments[i]
        groups[find(s.u)].update((s.u, s.v))
    return [groups[k] for k in sorted(groups)]


def tour(net, wg: WalkGraph, segs, start: int) -> list | None:
    """Shortest closed walk from `start` traversing every segment in `segs`.

    Returns the ordered segment sequence, or None if `segs` cannot all be reached from
    `start`.
    """
    segs = sorted(set(segs))
    if not segs:
        return []
    t = nx.MultiGraph()
    for i in segs:
        s = net.segments[i]
        t.add_edge(s.u, s.v, seg=i)

    # 1. Connect the pieces (and the start) with shortest connecting paths, Prim-style.
    pieces = _components_of(net, segs)
    if not any(start in p for p in pieces):
        pieces.append({start})
    joined = set(next(p for p in pieces if start in p))
    rest = [p for p in pieces if start not in p]
    import numpy as np
    while rest:
        jl = sorted(joined)
        jrows = wg.D[[wg.ix[n] for n in jl]]
        best = None
        for k, p in enumerate(rest):
            pl = sorted(p)
            sub = jrows[:, [wg.ix[n] for n in pl]]
            flat = int(np.argmin(sub))
            d = float(sub.flat[flat])
            if not np.isfinite(d):
                continue
            src, n = jl[flat // len(pl)], pl[flat % len(pl)]
            if best is None or (d, n) < (best[0], best[3]):
                best = (d, k, src, n)
        if best is None:
            return None                       # a piece in another component
        _, k, src, n = best
        for a, b, seg in wg.path_edges_between(src, n):
            t.add_edge(a, b, seg=seg)
        joined |= rest.pop(k)

    # 2. Make every junction even: pair odd nodes by shortest paths (exact matching).
    odd = sorted(n for n, d in t.degree() if d % 2)
    if odd:
        import numpy as np
        k = nx.Graph()
        k.add_nodes_from(odd)
        oi = [wg.ix[n] for n in odd]
        sub = wg.D[np.ix_(oi, oi)]
        for x in range(len(odd)):
            for y in range(x + 1, len(odd)):
                d = float(sub[x, y])
                if np.isfinite(d):
                    k.add_edge(odd[x], odd[y], weight=-d)
        match = nx.max_weight_matching(k, maxcardinality=True)
        for a, b in sorted(tuple(sorted(e)) for e in match):
            for x, y, seg in wg.path_edges_between(a, b):
                t.add_edge(x, y, seg=seg)

    # 3. One closed circuit from the start.
    if start not in t:
        return []
    seq = []
    for a, b, key in nx.eulerian_circuit(t, source=start, keys=True):
        seq.append(t.edges[a, b, key]["seg"])
    return seq


def _start_for(net, wg, segs, near: tuple | None):
    """Where to start: nearest node to `near`, else the best-connected junction of named
    streets in the area (easy to find on a map; never a dead end)."""
    nodes = sorted({n for i in segs for n in (net.segments[i].u, net.segments[i].v)})
    if near is not None:
        return wg.nearest_node(near[0], near[1], nodes)
    best = None
    for n in nodes:
        nbrs = net.adjacency.get(n, ())
        deg = len(nbrs)
        if deg < 2:
            continue
        names = {net.segments[si].display_name for _, si in nbrs
                 if net.segments[si].display_name}
        key = (-(deg * 2 + len(names) * 3 + (4 if len(names) >= 2 else 0)), n)
        if best is None or key < best[0]:
            best = (key, n)
    return best[1] if best else nodes[0]


def plan(net, wg: WalkGraph, area_segs, budget_m: float, near: tuple | None = None,
         start: int | None = None, todo: set | None = None) -> Walk | None:
    """The walk for this area and this much time.

    Tours the whole area if it fits. Otherwise keeps the needed segments within a radius
    of the start — plus any dead end hanging off a kept segment — and binary-searches the
    radius for the largest walk that fits the budget.
    """
    area_segs = sorted(set(area_segs))
    if not area_segs:
        return None
    if start is None:
        start = _start_for(net, wg, area_segs, near)

    full = tour(net, wg, area_segs, start)
    if full is None:
        return None
    if _len(net, full) <= budget_m:
        return _walk(net, start, full, area_segs, todo, completes=True, remaining=0.0)

    # Distance from the start to each segment's nearer end.
    dist = wg.dist_from([start])
    key = {i: min(dist.get(net.segments[i].u, math.inf),
                  dist.get(net.segments[i].v, math.inf)) for i in area_segs}
    degree = defaultdict(int)
    for s in net.segments:
        degree[s.u] += 1
        if s.v != s.u:
            degree[s.v] += 1

    def chosen(radius):
        keep = {i for i in area_segs if key[i] <= radius}
        # A dead end goes with the street it hangs off: if its junction is on a kept
        # segment, keep it too (repeat, for dead-end chains).
        changed = True
        while changed:
            changed = False
            kept_nodes = {n for i in keep for n in (net.segments[i].u, net.segments[i].v)}
            for i in area_segs:
                if i in keep:
                    continue
                s = net.segments[i]
                dead = degree[s.u] == 1 or degree[s.v] == 1
                if dead and (s.u in kept_nodes or s.v in kept_nodes):
                    keep.add(i)
                    changed = True
        return keep

    radii = sorted({key[i] for i in area_segs if key[i] < math.inf})
    best = None
    lo, hi = 0, len(radii) - 1
    while lo <= hi:
        mid = (lo + hi) // 2
        keep = chosen(radii[mid])
        seq = tour(net, wg, keep, start) if keep else []
        if seq and _len(net, seq) <= budget_m:
            best = (keep, seq)
            lo = mid + 1
        else:
            hi = mid - 1
    if best is None:
        return None
    keep, seq = best
    remaining = sum(net.segments[i].length_m for i in area_segs if i not in set(seq))
    return _walk(net, start, seq, area_segs, todo, completes=remaining == 0,
                 remaining=remaining)


def _len(net, seq):
    return sum(net.segments[i].length_m for i in seq)


def _walk(net, start, seq, area_segs, todo, completes, remaining):
    # Credit is every needed segment the walk traverses that is still to do — those on
    # the way in and out included — so what is planned and what is credited agree.
    open_ = set(todo) if todo is not None else set(area_segs)
    credited = sorted({i for i in seq if i in open_ and net.segments[i].needed})
    return Walk(start_node=start, seg_seq=list(seq), credited=credited,
                homes=sum(net.segments[i].households for i in credited),
                completes_area=completes, area_remaining_needed_m=remaining)
