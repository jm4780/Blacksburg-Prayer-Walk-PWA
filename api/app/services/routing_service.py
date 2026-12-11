"""Route generation: the documented backend contract (§7).

One request produces up to five nested variants. The contract is deliberately narrow:
the browser sends where the walker is and how far they want to go, and receives, per
variant, everything an interface needs to describe the walk and everything an auditor
needs to reproduce it — and no residential data of any kind.

Determinism and diversity (§11):

  Same (start node, seed, completion state, network id) -> byte-identical variants.
  Different requests get different seeds, so two walkers who tap "generate" on the
  same corner at the same moment get different routes even before reservations bite.

The seed is stored on the request, so a route can be regenerated months later and
checked against what was served.
"""
from __future__ import annotations

import hashlib
import secrets

from ...routing import missions as mission_engine
from ...routing import planner
from ...routing.planner import ENGINE_VERSION, Walk
from .network_state import NetworkService

M_PER_MILE = 1609.344
PACE_MPH = 3.0

# The sizes the "walk from here" screen offers, in miles. Names kept so stored requests
# and the size control keep working.
BANDS = [("Quick", 1.0), ("Short", 2.0), ("Medium", 3.5), ("Long", 5.0),
         ("Extended", 7.5)]
# How many nearby areas to try per size before giving up on that size.
NEAR_AREAS_TRIED = 4


def new_seed() -> int:
    # Planning is deterministic; the seed is recorded for the request contract only.
    return secrets.randbelow(2**31)


def minutes(miles: float) -> int:
    return int(round(miles / PACE_MPH * 60.0))


def _node_point(ns: NetworkService, w: Walk) -> list | None:
    c = ns.wg.coord.get(w.start_node)
    return list(c) if c else None


def _component_payload(ns: NetworkService, ci: int | None) -> dict | None:
    if ci is None or ci >= len(ns.components):
        return None
    c = ns.components[ci]
    return dict(index=c.index, description=c.description,
                classification=c.classification,
                required_miles=round(c.required_miles, 3),
                supported_bands=[b for b, _ in BANDS], complete_area_miles=None)


def completion_state_version(state) -> str:
    h = hashlib.sha256()
    for i in sorted(state.complete):
        h.update(str(i).encode())
        h.update(b",")
    return f"cs-{len(state.complete)}-{h.hexdigest()[:12]}"


def _unavailable(band, target, state_name, reason, comp, seed, version):
    return dict(
        band=band, target_miles=target, available=False, state=state_name, reason=reason,
        distance_miles=None, estimated_minutes=None, new_required_miles=None,
        repeated_miles=None, efficiency=None, households=None, walk_quality=None,
        dead_end_returns_miles=None, closing_leg_miles=None, segment_count=None,
        required_segment_count=None, nests_within_shorter=None, component=comp,
        score_components=None, campus_credited_miles=None, suggested_band=None,
        nearest_incomplete_miles=None, segment_ids=[], required_segment_ids=[],
        connector_segment_ids=[], start_point=None, end_point=None, route_score=None,
        seed=seed, network_version=version, engine_version=ENGINE_VERSION, geometry=None)


def _variant(ns, band, target, w: Walk, comp, seed, version):
    net = ns.net
    dist = w.miles(net)
    new_m = sum(net.segments[i].length_m for i in w.credited) / M_PER_MILE
    seen, repeated = set(), 0.0
    for i in w.seg_seq:
        if i in seen:
            repeated += net.segments[i].length_m
        seen.add(i)
    covered = w.required_covered(net)
    return dict(
        band=band, target_miles=target, available=True, state="ROUTE_AVAILABLE",
        reason="", distance_miles=round(dist, 2), estimated_minutes=minutes(dist),
        new_required_miles=round(new_m, 2), repeated_miles=round(repeated / M_PER_MILE, 2),
        efficiency=round(new_m / dist, 3) if dist else None, households=w.homes,
        walk_quality=None, dead_end_returns_miles=None, closing_leg_miles=None,
        segment_count=len(w.seg_seq), required_segment_count=len(covered),
        nests_within_shorter=None, component=comp, score_components={},
        campus_credited_miles=0.0, suggested_band=None, nearest_incomplete_miles=None,
        segment_ids=ns.ids(w.seg_seq),
        required_segment_ids=sorted(ns.ids(w.credited)),
        connector_segment_ids=sorted({ns.id_of_idx[i] for i in set(w.seg_seq)
                                      if not net.segments[i].needed}),
        start_point=_node_point(ns, w), end_point=_node_point(ns, w), route_score=None,
        seed=seed, network_version=version, engine_version=ENGINE_VERSION,
        geometry=_line(ns, w))


def generate(ns: NetworkService, lon: float, lat: float, state, seed: int,
             requested_family: str | None = None) -> dict:
    """A walk from where the walker is, for each size: the nearest unfinished areas,
    toured from the walker's own start point (CONTEXT.md: Walk)."""
    net, wg = ns.net, ns.wg
    start = wg.nearest_node(lon, lat)
    ci = wg.component_of.get(start)
    comp = _component_payload(ns, ci)
    version = ns.manifest["canonical_network_version"]
    todo = state.todo()
    all_areas = planner.areas(net, wg, todo)
    reserved = set(state.reserved)
    here = [a for a in all_areas if a.component == ci]
    dist = wg.dist_from([start])

    def area_dist(a):
        return min(min(dist.get(net.segments[i].u, 1e18), dist.get(net.segments[i].v, 1e18))
                   for i in a.members)

    def held(a):
        return sum(1 for i in a.members if i in reserved) / len(a.members) > 0.5

    here.sort(key=lambda a: (held(a), area_dist(a), a.id))

    bands = [b for b in BANDS if not requested_family or b[0] == requested_family] or BANDS
    variants = []
    for band, target in bands:
        budget_m = target * M_PER_MILE
        w = None
        for a in here[:NEAR_AREAS_TRIED]:
            w, _ = mission_engine.walk_for_area(net, wg, a, all_areas, budget_m, todo,
                                                start=start)
            if w is not None and w.credited:
                break
            w = None
        if w is not None:
            variants.append(_variant(ns, band, target, w, comp, seed, version))
        elif not here:
            variants.append(_unavailable(
                band, target, "SELECT_DIFFERENT_START_AREA",
                "Every home reachable from here has been prayed for. Try another part "
                "of town, or take a suggested walk.", comp, seed, version))
        else:
            variants.append(_unavailable(
                band, target, "LONGER_ROUTE_REQUIRED",
                "The nearest unfinished homes are too far for this size. Try a longer "
                "walk.", comp, seed, version))

    available = [v for v in variants if v["available"]]
    return dict(
        start_node=start,
        coverage_area_id=(f"comp-{ci}" if ci is not None else None),
        completion_state_version=completion_state_version(state),
        seed=seed, network_id=net.network_id, engine_version=ENGINE_VERSION,
        component=comp, variants=variants,
        available_bands=[v["band"] for v in available],
        state=(available[-1]["state"] if available
               else (variants[-1]["state"] if variants else "NO_USEFUL_ROUTE_NEAR_START")),
        routes={v["band"]: v["geometry"] for v in available},
    )


def _engine_version() -> str:
    return ENGINE_VERSION


def _line(ns: NetworkService, route) -> dict:
    """The walk as one ordered LineString in WGS84.

    Segment coordinate lists are stored in their own digitised direction, so each has
    to be flipped to match the direction of travel or the line zigzags.
    """
    coords: list = []
    cur = route.start_node
    for idx in route.seg_seq:
        seg = ns.net.segments[idx]
        pts = list(seg.coords)
        nxt = seg.v if seg.u == cur else seg.u
        if pts:
            if seg.u != cur:
                pts.reverse()
            if coords and coords[-1] == pts[0]:
                pts = pts[1:]
            coords.extend(pts)
        cur = nxt
    return {"type": "LineString", "coordinates": coords}
