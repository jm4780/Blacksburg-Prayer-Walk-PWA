import json, sys, math
sys.path.insert(0, '.')
from api.routing.network import load
net = load('latest')
print(len(net.segments), net.stats.get('gap_bridges'), sum(s.households for s in net.segments))
names, hoods = {}, {}
def ix(d, k):
    if k is None: return -1
    if k not in d: d[k] = len(d)
    return d[k]
def simplify(pts, tol):
    if len(pts) < 3: return pts
    kx, ky = 88800, 111320
    a, b = pts[0], pts[-1]
    dx, dy = (b[0]-a[0])*kx, (b[1]-a[1])*ky
    L = math.hypot(dx, dy) or 1e-9
    best, bi = -1, 0
    for i in range(1, len(pts)-1):
        px, py = (pts[i][0]-a[0])*kx, (pts[i][1]-a[1])*ky
        d = abs(dx*py - dy*px)/L if L > 1e-6 else math.hypot(px, py)
        if d > best: best, bi = d, i
    if best <= tol: return [a, b]
    return simplify(pts[:bi+1], tol)[:-1] + simplify(pts[bi:], tol)
segs = []
for s in net.segments:
    assert s.idx == len(segs)
    c = simplify([tuple(p) for p in s.coords], 2.0) if s.coords else []
    flat = []
    for p in c: flat += [round(p[0], 5), round(p[1], 5)]
    segs.append([s.id, s.u, s.v, round(s.length_m, 1), s.households, ix(names, s.display_name), ix(hoods, s.neighborhood), flat])
out = dict(snapshot=net.snapshot_date, names=list(names), hoods=list(hoods), segs=segs)
json.dump(out, open(sys.argv[1], 'w'), separators=(',', ':'))
