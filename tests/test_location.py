"""Location and small-component matrix (§20).

Permission granted and denied are browser-side and covered in `web/e2e/slice.mjs`;
what the server can be held to is what it does with the point it is handed. These are
the awkward starts: a parking lot, a spot between two pieces of the network, and
inside the Corporate Research Center.
"""
from __future__ import annotations

import pytest

from .conftest import CRC, DOWNTOWN, auth, network_version, register

BANDS = ("Quick", "Short", "Medium", "Long", "Extended")


@pytest.fixture(scope="module")
def h(client):
    return auth(register(client, "walker-location@example.com")["token"])


def generate(client, h, lat, lon, **kw):
    return client.post("/api/routes/generate",
                       json=dict(lat=lat, lon=lon, **kw), headers=h)


def test_start_snaps_to_a_public_walking_node(client, h, ns):
    """A parking lot has no centreline, so the walk must start at the nearest node of
    the walkable network rather than failing."""
    r = generate(client, h, 37.2288, -80.4155).json()
    assert r["component"] is not None
    assert r["coverage_area_id"], "no coverage area resolved for a lot start"
    v = next(v for v in r["variants"] if v["available"])
    assert v["start_point"] is not None


def test_walk_starts_and_ends_where_the_walker_is(client, h, ns):
    """A walk from here is a closed loop from the walker's own nearest node."""
    r = generate(client, h, DOWNTOWN["lat"], DOWNTOWN["lon"]).json()
    start = ns.wg.nearest_node(DOWNTOWN["lon"], DOWNTOWN["lat"])
    for v in r["variants"]:
        if not v["available"]:
            continue
        assert v["start_point"] == list(ns.wg.coord[start])
        line = v["geometry"]["coordinates"]
        assert line[0] == line[-1], "the walk does not come back to its start"


def test_start_inside_the_corporate_research_center(client, h):
    r = generate(client, h, CRC["lat"], CRC["lon"]).json()
    assert r["coverage_area_id"] == f"comp-{r['component']['index']}"
    # The CRC has homes on it, so something must be offered.
    assert r["available_bands"], "no route offered inside the CRC"


def test_a_walk_never_leaves_its_piece_of_the_network(client, h, ns):
    """Walks never cross between disconnected pieces of the walkable network."""
    r = generate(client, h, 37.2295, -80.4310).json()
    ci = r["component"]["index"]
    for v in r["variants"]:
        for sid in v["segment_ids"]:
            seg = ns.net.segments[ns.idx_of_id[sid]]
            assert ns.wg.component_of[seg.u] == ci


def test_no_useful_route_state_is_structured_not_padded(client, h, ns):
    """When there is nothing left to walk, say so: do not inflate a route."""
    from api.app.services import routing_service
    from api.routing.planner import CompletionState
    everything = CompletionState(ns.net, {s.idx for s in ns.net.segments if s.needed})
    out = routing_service.generate(ns, DOWNTOWN["lon"], DOWNTOWN["lat"], everything, 7)
    assert not out["available_bands"]
    for v in out["variants"]:
        assert not v["available"]
        assert v["state"] in {"NO_USEFUL_ROUTE_NEAR_START", "SELECT_DIFFERENT_START_AREA",
                              "LONGER_ROUTE_REQUIRED"}
        assert v["reason"]


def test_coverage_area_and_state_version_are_recorded(client, h):
    """§7: both are resolved server-side and stored, so a route is reproducible."""
    from sqlalchemy import select

    from api.app.db import SessionLocal
    from api.app.models import RouteRequest

    r = generate(client, h, DOWNTOWN["lat"], DOWNTOWN["lon"]).json()
    assert r["coverage_area_id"]
    assert r["completion_state_version"].startswith("cs-")
    with SessionLocal() as db:
        row = db.get(RouteRequest, r["request_id"])
    assert row.coverage_area_id == r["coverage_area_id"]
    assert row.completion_state_version == r["completion_state_version"]


def test_requested_family_narrows_the_response(client, h):
    r = generate(client, h, DOWNTOWN["lat"], DOWNTOWN["lon"],
                 requested_family="Medium").json()
    assert [v["band"] for v in r["variants"]] == ["Medium"]


def test_variants_carry_the_versions_that_produced_them(client, h):
    r = generate(client, h, DOWNTOWN["lat"], DOWNTOWN["lon"]).json()
    for v in r["variants"]:
        assert v["network_version"] == network_version()
        assert v["engine_version"] == r["engine_version"]
        assert v["seed"] == r["seed"]
