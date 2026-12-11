"""Export what the in-browser demo backend needs: the routing network and the static
parts of the progress map. Run from the repo root:  python web/demo/export_data.py
Writes web/demo/data/town.json and web/demo/data/static.json."""
import json, math, os, sys
sys.path.insert(0, '.')
from api.routing.network import load
from api.app.routers import progress
from api.app.services.network_state import network_service
from api.app.services import mission_service as ms

OUT = os.path.join('web', 'demo', 'data'); os.makedirs(OUT, exist_ok=True)
ns = network_service(); net = ns.net
names, hoods = {}, {}
def ix(d, k):
    if k is None: return -1
    if k not in d: d[k] = len(d)
    return d[k]
segs = []
for s in net.segments:
    flat = []
    for p in s.coords: flat += [round(p[0], 6), round(p[1], 6)]
    segs.append([s.id, s.u, s.v, round(s.length_m, 2), s.households, ix(names, s.display_name),
                 ix(hoods, s.neighborhood), flat, 1 if s.is_derived else 0])
json.dump(dict(snapshot=net.snapshot_date, names=list(names), hoods=list(hoods), segs=segs),
          open(os.path.join(OUT, 'town.json'), 'w'), separators=(',', ':'))

feats = []
for s in net.segments:
    if not s.needed or not s.coords: continue
    feats.append({"type": "Feature", "geometry": {"type": "LineString", "coordinates": s.coords},
                  "properties": {"id": s.id, "name": s.display_name,
                                 "kind": "CAMPUS" if s.campus_obligation == "CANONICAL" else s.segment_type,
                                 "road_class": s.road_class, "path_type": s.path_type,
                                 "neighborhood": s.neighborhood, "done": False, "held": False}})
static = dict(
    network_id=net.network_id, network_version=ns.manifest["canonical_network_version"],
    engine_version=ns.manifest.get("engine_version"), version=net.version,
    total_homes=ns.total_households_on_required,
    denominator_miles=ns.required_denominator_miles,
    households_held=net.stats["households_held"], required_segments=net.stats["required_segments"],
    mileage=ns.manifest["mileage"],
    options=dict(min_minutes=ms.MIN_MINUTES, max_minutes=ms.MAX_MINUTES, step_minutes=ms.STEP_MINUTES,
                 default_minutes=45, pace_mph=ms.DEFAULT_PACE_MPH,
                 pace_note="Walking time is an estimate. Distances come from the canonical network; pace is assumed, not measured."),
    map=dict(type="FeatureCollection", features=feats, boundary=progress._boundary(),
             open_space=progress._open_space(), context=progress._context_roads(),
             excludes=["household points", "residential addresses", "participant identity",
                       "excluded private drives and limited-access roads"]),
)
json.dump(static, open(os.path.join(OUT, 'static.json'), 'w'), separators=(',', ':'))
print('ok', len(segs), len(feats))
