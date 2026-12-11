"""The walk planner, on small hand-built networks and on the real town.

These check what a walker sees (CONTEXT.md rules): which streets a walk covers, that it
is one closed loop, how long it is, and what it credits. Not how the planner works
inside.
"""
from __future__ import annotations

import pytest

from api.routing import missions as M
from api.routing import planner as P
from api.routing.network import Network, Segment

DEG = 1 / 100_000      # about a metre, in degrees, for hand-drawn coordinates


def seg(idx, u, v, a, b, homes=0, name=None):
    (x1, y1), (x2, y2) = a, b
    length = (((x2 - x1) * 88_800.0) ** 2 + ((y2 - y1) * 111_320.0) ** 2) ** 0.5
    return Segment(id=f"S{idx}", idx=idx, u=u, v=v, length_m=length,
                   role="REQUIRED" if homes else "OPTIONAL_CONNECTOR",
                   segment_type="STREET", display_name=name, normalized_name=name,
                   households=homes, is_dead_end=False, walk_stress=2, access_type=None,
                   campus_obligation=None, campus_corridor=None, connector_class=None,
                   neighborhood="Test", road_class=None, path_type=None,
                   is_derived=False, coords=[[x1, y1], [x2, y2]])


def network(segs):
    adj = {}
    for s in segs:
        adj.setdefault(s.u, []).append((s.v, s.idx))
        adj.setdefault(s.v, []).append((s.u, s.idx))
    return Network(version="t", network_id="test", snapshot_date="t", built_at="t",
                   frozen_at="t", segments=segs, excluded={}, adjacency=adj,
                   node_count=len(adj), stats={}, source_versions={})


def p(x, y):
    return (-80.41 + x * 100 * DEG, 37.22 + y * 100 * DEG)


def ladder():
    """Three parallel streets (rungs) between two side streets, plus a cul-de-sac.

        1 ---a--- 2 ---e--- 7 (dead end, homes)
        |         |
        3 ---b--- 4
        |         |
        5 ---c--- 6
    """
    segs = [
        seg(0, 1, 2, p(0, 2), p(2, 2), homes=5, name="Top"),
        seg(1, 3, 4, p(0, 1), p(2, 1), homes=5, name="Middle"),
        seg(2, 5, 6, p(0, 0), p(2, 0), homes=5, name="Bottom"),
        seg(3, 1, 3, p(0, 2), p(0, 1), name="West"),
        seg(4, 3, 5, p(0, 1), p(0, 0), name="West"),
        seg(5, 2, 4, p(2, 2), p(2, 1), name="East"),
        seg(6, 4, 6, p(2, 1), p(2, 0), name="East"),
        seg(7, 2, 7, p(2, 2), p(3, 2), homes=3, name="Cul-de-sac"),
    ]
    return network(segs)


def closed(net, w):
    nodes = w.node_sequence(net)
    return nodes[0] == nodes[-1]


def continuous(net, w):
    cur = w.start_node
    for i in w.seg_seq:
        s = net.segments[i]
        if cur not in (s.u, s.v):
            return False
        cur = s.v if s.u == cur else s.u
    return True


def test_the_middle_street_is_walked_when_its_neighbours_are_done():
    """The screenshot complaint: two parallel streets covered, the one between them
    never walked."""
    net = ladder()
    wg = P.WalkGraph(net)
    state = P.CompletionState(net, complete={0, 2, 7})
    todo = state.todo()
    assert todo == {1}
    (area,) = P.areas(net, wg, todo)
    w = P.plan(net, wg, area.members, budget_m=10_000, todo=todo)
    assert 1 in w.seg_seq
    assert w.credited == [1]
    assert closed(net, w) and continuous(net, w)


def test_a_dead_end_is_included_as_an_out_and_back():
    net = ladder()
    wg = P.WalkGraph(net)
    todo = P.CompletionState(net).todo()
    (area,) = P.areas(net, wg, todo)
    w = P.plan(net, wg, area.members, budget_m=10_000, todo=todo)
    assert w.seg_seq.count(7) == 2, "walk in to the end of the cul-de-sac and back out"
    assert set(w.credited) == {0, 1, 2, 7}
    assert w.completes_area
    assert closed(net, w) and continuous(net, w)


def test_the_tour_is_no_longer_than_it_needs_to_be():
    net = ladder()
    wg = P.WalkGraph(net)
    todo = P.CompletionState(net).todo()
    (area,) = P.areas(net, wg, todo)
    w = P.plan(net, wg, area.members, budget_m=10_000, todo=todo)
    # Every street once (1,066.8 m) plus the cheapest way to even out the four odd
    # junctions: back out of the cul-de-sac (88.8 m) and one rung again (177.6 m).
    assert w.length_m(net) == pytest.approx(1_333.2, abs=1.0)


def test_a_short_budget_keeps_the_walk_connected_and_dead_ends_with_their_street():
    net = ladder()
    wg = P.WalkGraph(net)
    todo = P.CompletionState(net).todo()
    (area,) = P.areas(net, wg, todo)
    w = P.plan(net, wg, area.members, budget_m=650, start=1, todo=todo)
    assert w is not None and w.length_m(net) <= 650
    assert closed(net, w) and continuous(net, w)
    if 0 in w.credited:
        assert 7 in w.credited, "the cul-de-sac off Top Street was dropped on its own"
    assert not w.completes_area
    # What is left is still one area for the next walker.
    rest = todo - set(w.credited)
    assert len(P.areas(net, wg, rest)) == 1


def test_planned_and_credited_agree():
    net = ladder()
    wg = P.WalkGraph(net)
    todo = P.CompletionState(net).todo()
    (area,) = P.areas(net, wg, todo)
    w = P.plan(net, wg, area.members, budget_m=10_000, todo=todo)
    assert set(w.credited) == {i for i in w.seg_seq if i in todo}


def test_planning_is_deterministic():
    net = ladder()
    wg = P.WalkGraph(net)
    todo = P.CompletionState(net).todo()
    (area,) = P.areas(net, wg, todo)
    a = P.plan(net, wg, area.members, budget_m=10_000, todo=todo)
    b = P.plan(net, wg, area.members, budget_m=10_000, todo=todo)
    assert a.seg_seq == b.seg_seq


# --------------------------------------------------------------- the real town
def test_the_whole_town_reaches_every_home(ns):
    """Walk the top mission over and over until nothing is left. The campaign must
    reach 100% of homes, every walk must be one closed loop, and the end must not
    collapse into dozens of scraps."""
    net, wg = ns.net, ns.wg
    done: set[int] = set()
    lengths = []
    for _ in range(400):
        state = P.CompletionState(net, done)
        slate = M.discover(net, wg, state, budget_miles=2.25, slate_size=1)
        if not slate:
            break
        m = slate[0]
        assert closed(net, m.route) and continuous(net, m.route)
        assert m.route.credited, "a walk that prays for no one"
        done |= set(m.route.credited)
        lengths.append(m.distance_miles)
    homes_done = sum(net.segments[i].households for i in done)
    assert homes_done == ns.total_households_on_required
    late = lengths[len(lengths) * 3 // 4:]
    assert sum(1 for x in late if x < 0.3) <= len(late) // 3, \
        "the last quarter of the campaign is mostly scraps"
