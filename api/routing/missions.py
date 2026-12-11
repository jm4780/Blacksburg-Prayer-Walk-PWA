"""Mission discovery: which area to walk next, from where, and the walk itself.

Built on `planner` (CONTEXT.md, decision D8). A mission is one area of remaining needed
segments and the closed walk that covers as much of it as the walker's time allows.
When an area is small and time is left over, the walk sweeps in the nearest other areas
too, so the end of the campaign is collected in whole walks rather than abandoned as
scattered fragments.

Deliberately domain-neutral: `Segment.households` is read as the value of a segment.
Naming and presentation live in `api/app/services/mission_service`.
"""
from __future__ import annotations

import hashlib
from collections import defaultdict
from dataclasses import dataclass, field

from . import planner as P

M_PER_MILE = P.M_PER_MILE

# Areas considered per request, best first, before the walk is actually planned.
MAX_AREAS_EVALUATED = 12
# An area more than this share held by another walker is left to them.
MAX_RESERVED_SHARE = 0.5
# Sweep in neighbouring areas while the walk is shorter than this share of the budget.
SWEEP_BELOW = 0.8
MAX_SWEEP_AREAS = 8


@dataclass
class CandidateStart:
    node_index: int                    # network node id
    lon: float
    lat: float
    degree: int
    streets: list


@dataclass
class Mission:
    id: str
    cluster_id: str
    start: CandidateStart
    route: P.Walk
    budget_miles: float
    distance_miles: float
    new_coverage_miles: float
    value: int                         # homes on newly credited segments
    score: float
    completes_cluster: bool
    cluster_remaining_miles: float
    area_labels: dict = field(default_factory=dict)
    segment_ids: list = field(default_factory=list)
    required_segment_ids: list = field(default_factory=list)
    reserved_overlap: int = 0
    meta: dict = field(default_factory=dict)


def _start(net, wg, node) -> CandidateStart:
    lon, lat = wg.coord.get(node, (0.0, 0.0))
    nbrs = net.adjacency.get(node, ())
    streets = sorted({net.segments[si].display_name for _, si in nbrs
                      if net.segments[si].display_name})
    return CandidateStart(node_index=node, lon=float(lon), lat=float(lat),
                          degree=len(nbrs), streets=streets)


def _mission_id(net, start_node, budget_miles, seg_ids) -> str:
    h = hashlib.sha256()
    h.update(net.network_id.encode())
    h.update(str(start_node).encode())
    h.update(f"{budget_miles:.2f}".encode())
    for s in seg_ids:
        h.update(s.encode())
    return h.hexdigest()[:16]


def walk_for_area(net, wg, area: P.Area, all_areas, budget_m: float, todo: set,
                  near: tuple | None = None, start: int | None = None):
    """Plan the area; if time is left, sweep in the nearest other areas of the same
    walkable component. Returns (walk, areas_included) or (None, [])."""
    w = P.plan(net, wg, area.members, budget_m, near=near, start=start, todo=todo)
    if w is None:
        return None, []
    included = [area]
    if not w.completes_area or w.length_m(net) >= SWEEP_BELOW * budget_m:
        return w, included

    dist = wg.dist_from([w.start_node])
    others = []
    for a in all_areas:
        if a.id == area.id or a.component != area.component:
            continue
        d = min(min(dist.get(net.segments[i].u, 1e18), dist.get(net.segments[i].v, 1e18))
                for i in a.members)
        if d < budget_m / 2:
            others.append((d, a.id, a))
    others.sort(key=lambda x: (x[0], x[1]))

    members = list(area.members)
    for _, _, a in others[:MAX_SWEEP_AREAS * 2]:
        if len(included) > MAX_SWEEP_AREAS:
            break
        trial = P.plan(net, wg, members + a.members, budget_m, start=w.start_node,
                       todo=todo)
        if trial is None:
            continue
        if trial.completes_area:
            w, members = trial, members + a.members
            included.append(a)
            if w.length_m(net) >= SWEEP_BELOW * budget_m:
                break
        elif set(members) <= set(trial.seg_seq) and trial.length_m(net) > w.length_m(net):
            # The neighbour does not fit whole: walk the part of it nearest the start.
            # Every area already included is still finished, and what is left of the
            # neighbour stays together for the next walker.
            w = trial
            w.completes_area = True
            w.area_remaining_needed_m = 0.0
            included.append(a)
            break
    return w, included


def _to_mission(net, wg, w, included, budget_miles, reserved, todo=None) -> Mission:
    credited = w.credited
    # Labels (neighbourhoods) this walk finishes outright: every segment still to do
    # under that label is on this walk. Only then may a title say "finish".
    finishes = []
    if todo is not None:
        cset = set(credited)
        left = defaultdict(int)
        for i in todo:
            if i not in cset:
                left[net.segments[i].neighborhood or "__unlabelled__"] += 1
        finishes = sorted({net.segments[i].neighborhood or "__unlabelled__"
                           for i in credited} - {k for k, v in left.items() if v})
    labels = defaultdict(float)
    for i in credited:
        labels[net.segments[i].neighborhood or "__unlabelled__"] += \
            net.segments[i].length_m / M_PER_MILE
    seg_ids = [net.segments[i].id for i in w.seg_seq]
    new_m = sum(net.segments[i].length_m for i in credited)
    homes = sum(net.segments[i].households for i in credited)
    dist_mi = w.miles(net)
    # Homes reached, plus a bonus for finishing an area, minus anything someone else
    # is already walking. A person would recognise every term.
    overlap = sum(1 for i in credited if i in reserved)
    # Use the time the walker gave: a walk far shorter than asked is a worse answer.
    fit = min(dist_mi / max(budget_miles, 0.01), 1.0)
    score = (homes + (150.0 if w.completes_area else 0.0) + 150.0 * fit
             - 200.0 * overlap / max(len(credited), 1))
    area = included[0]
    return Mission(
        id=_mission_id(net, w.start_node, budget_miles, seg_ids),
        cluster_id=area.id, start=_start(net, wg, w.start_node), route=w,
        budget_miles=budget_miles, distance_miles=round(dist_mi, 2),
        new_coverage_miles=round(new_m / M_PER_MILE, 3), value=homes, score=score,
        completes_cluster=w.completes_area,
        cluster_remaining_miles=round(w.area_remaining_needed_m / M_PER_MILE, 2),
        area_labels={k: round(v, 3) for k, v in
                     sorted(labels.items(), key=lambda x: (-x[1], x[0]))},
        segment_ids=seg_ids,
        # What this walk will credit: the needed segments on it still to do.
        required_segment_ids=sorted(net.segments[i].id for i in credited),
        reserved_overlap=overlap,
        meta=dict(engine=dict(engine_version=P.ENGINE_VERSION),
                  areas=[a.id for a in included], finishes_labels=finishes),
    )


def discover(net, wg, state, budget_miles: float, reserved_indices=None,
             slate_size: int = 5, near: tuple | None = None, engine=None) -> list[Mission]:
    """A ranked slate of missions, each in a different area."""
    reserved = set(reserved_indices or ())
    todo = state.todo()
    all_areas = P.areas(net, wg, todo)
    if not all_areas:
        return []
    budget_m = budget_miles * M_PER_MILE

    def rank(a: P.Area):
        held = sum(1 for i in a.members if i in reserved) / len(a.members)
        # A full tour runs about twice its needed length; prefer areas this walk can
        # finish, then the most homes, then nearest to the walker if we know where
        # they are.
        fits = 2.0 * a.needed_m <= budget_m
        near_d = 0.0
        if near is not None:
            n = wg.nearest_node(near[0], near[1],
                                [net.segments[a.members[0]].u])
            c = wg.coord.get(n)
            if c:
                near_d = ((c[0] - near[0]) * 88_800) ** 2 + ((c[1] - near[1]) * 111_320) ** 2
        return (held > MAX_RESERVED_SHARE, near_d if near is not None else 0.0,
                not fits, -a.homes, a.id)

    ranked = sorted(all_areas, key=rank)
    missions, used_areas = [], set()
    for a in ranked[:MAX_AREAS_EVALUATED]:
        if a.id in used_areas:
            continue
        w, included = walk_for_area(net, wg, a, all_areas, budget_m, todo, near=near)
        if w is None or len(w.credited) < P.MIN_NEEDED_SEGMENTS:
            continue
        m = _to_mission(net, wg, w, included, budget_miles, reserved, todo)
        if any(x.id in used_areas for x in included):
            continue
        used_areas.update(x.id for x in included)
        missions.append(m)

    if not missions:
        # Nothing ranked fitted. Try the rest, then — rather than tell the walker the
        # town is finished when it is not — offer the shortest whole-area walk left,
        # even if it is longer than they asked for. Its real length is shown.
        for a in ranked[MAX_AREAS_EVALUATED:]:
            w, included = walk_for_area(net, wg, a, all_areas, budget_m, todo, near=near)
            if w is not None and w.credited:
                missions.append(_to_mission(net, wg, w, included, budget_miles, reserved, todo))
                break
    if not missions:
        best = None
        for a in sorted(all_areas, key=lambda a: (a.needed_m, a.id))[:MAX_AREAS_EVALUATED]:
            w = P.plan(net, wg, a.members, float("inf"), near=near, todo=todo)
            if w is not None and w.credited and (best is None or
                                                 w.length_m(net) < best[0].length_m(net)):
                best = (w, [a])
        if best is not None:
            m = _to_mission(net, wg, best[0], best[1], budget_miles, reserved, todo)
            m.meta["longer_than_requested"] = True
            missions.append(m)

    if near is None:
        missions.sort(key=lambda m: (-m.score, m.id))
    return missions[:slate_size]
