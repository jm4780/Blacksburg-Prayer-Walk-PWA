/**
 * Demo backend: the FastAPI server's walker-facing endpoints, answered inside the page.
 *
 * Built only with VITE_DEMO=1 (npm run build:demo). It lets the real app run as a Claude
 * artifact — no server — so it can be tried on a phone in the Claude app. The planner is
 * the JS port in ./planner.js; walks are stored in the artifact's shared database when
 * it is available, otherwise in this browser.
 *
 * Mirrors api/app/routers/{identity,missions,routes,progress}.py and the services they
 * call. Identity stays in this browser: names and emails are never written to the
 * shared store.
 */
import './planner.js'

declare const __BUILD_ID__: string
const P: any = (self as any).Planner
const MI = 1609.344
const PACE = 3.0
const MIN_MIN = 20, MAX_MIN = 90, STEP = 5
const BANDS: [string, number][] = [['Quick', 1.0], ['Short', 2.0], ['Medium', 3.5], ['Long', 5.0], ['Extended', 7.5]]
const CAMPUS = 'Virginia Tech'
const UNL = '__unlabelled__'
const HOLD_MS = 4 * 3600 * 1000

type WalkDoc = {
  id: string; participant_id: string; status: string; band: string; target_miles: number
  distance_miles: number; estimated_minutes: number; start_node: number
  planned_segment_ids: string[]; planned_required_ids: string[]; planned_connector_ids: string[]
  created_at: string; started_at: string | null; resolved_at: string | null; outcome: string | null
  final_segment_ids: string[] | null; final_distance_miles: number | null; feedback?: any
}

let net: any = null
let S: any = null              // static.json
const walks = new Map<string, WalkDoc>()
let db: any = null
const requests = new Map<string, any>()
const slateCache = new Map<string, any[]>()

// ------------------------------------------------------------------ helpers
const base = new URL('.', document.baseURI)
const asset = (p: string) => new URL(p, base).href
const now = () => new Date().toISOString()
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
const clampMin = (m: number) => Math.max(MIN_MIN, Math.min(MAX_MIN, Math.round(m / STEP) * STEP))
const minToMi = (m: number) => Math.round(m / 60 * PACE * 1000) / 1000
const miToMin = (mi: number) => Math.round(mi / PACE * 60)
const r2 = (x: number) => Math.round(x * 100) / 100
function hash(s: string) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(16).padStart(8, '0')
}
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg) } }

// ------------------------------------------------------------------ storage
const LS = 'bpw.demo.walks'
const PEOPLE = 'bpw.demo.people'
function lsGet(k: string, d: any) { try { return JSON.parse(localStorage.getItem(k) || '') } catch { return d } }
function lsSet(k: string, v: any) { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* no storage */ } }
let memPeople: Record<string, any> = lsGet(PEOPLE, {}) || {}

async function save(w: WalkDoc) {
  walks.set(w.id, w); slateCache.clear()
  if (db) await db.doc('walks/' + w.id).set(w)
  else lsSet(LS, [...walks.values()])
}

function doneIds(): Set<string> {
  const out = new Set<string>()
  for (const w of walks.values())
    if (w.status === 'COMPLETED') for (const s of w.final_segment_ids || []) out.add(s)
  return out
}
function heldIds(exclude?: string | null): Set<string> {
  const out = new Set<string>(), t = Date.now()
  for (const w of walks.values()) {
    if (w.participant_id === exclude) continue
    if ((w.status === 'PREVIEW' || w.status === 'ACTIVE') && t - Date.parse(w.created_at) < HOLD_MS)
      for (const s of w.planned_required_ids) out.add(s)
  }
  return out
}
function todo(): Set<number> {
  const d = doneIds(), out = new Set<number>()
  for (const s of net.S) if (s.homes > 0 && !d.has(s.id)) out.add(s.idx)
  return out
}
const toIdx = (ids: Iterable<string>) => {
  const o = new Set<number>(); for (const id of ids) { const i = net.idxOf.get(id); if (i != null) o.add(i) } return o
}

// ------------------------------------------------------------------ wording (mission_service)
function dominant(labels: Record<string, number>) {
  const named = Object.entries(labels).filter(([k]) => k !== UNL).sort((a, b) => b[1] - a[1])
  const total = Object.values(labels).reduce((t, v) => t + v, 0) || 1
  return named.length ? { name: named[0][0], share: named[0][1] / total, second: named[1]?.[0] ?? null }
    : { name: null as string | null, share: 0, second: null as string | null }
}
function startStreets(node: number): string[] {
  return [...new Set<string>((net.adj.get(node) || []).map(([, i]: any) => net.S[i].name).filter(Boolean))].sort()
}
function describe(m: any) {
  const { name, share, second } = dominant(m.labels)
  const by: Record<string, number> = {}
  for (const i of m.walk.credited) { const n = net.S[i].name; if (n) by[n] = (by[n] || 0) + net.S[i].len }
  const streets = Object.entries(by).sort((a, b) => b[1] - a[1]).map(x => x[0])
  let title: string
  if (name && m.finishes.includes(name)) title = `Finish the remaining streets in ${name}`
  else if (name === CAMPUS) title = 'Pray through the Virginia Tech campus corridors'
  else if (name && share >= 0.6) title = `Continue praying through ${name}`
  else if (name) title = second ? `Pray through ${name} and ${second}` : `Continue praying through ${name}`
  else if (streets.length) title = `Pray through the streets around ${streets[0]}`
  else title = 'Pray through this area'
  const h = m.homes
  const households_line = h >= 25 ? `About ${h.toLocaleString()} homes` : h > 1 ? `${h} homes`
    : h === 1 ? '1 home' : name === CAMPUS ? 'Campus walkways — no homes on this route' : 'No homes on this route'
  const st = startStreets(m.walk.start)
  return {
    title, households_line, has_households: h > 0, area: name,
    areas: Object.keys(m.labels).filter(k => k !== UNL),
    start_description: st.length >= 2 ? `${st[0]} at ${st[1]}` : st[0] || 'the start of the route',
    streets: st,
  }
}
function line(startNode: number, seq: number[]) {
  return { type: 'LineString', coordinates: P.line(net, { start: startNode, seq }) }
}
function missionId(m: any, budget: number) {
  return hash(net.snapshot + '|' + m.walk.start + '|' + budget.toFixed(2) + '|' + m.walk.seq.map((i: number) => net.S[i].id).join(','))
    + hash(m.walk.seq.join(','))
}
function payload(m: any) {
  const d = describe(m), c = net.coord.get(m.walk.start)
  const lat = c[1], lon = c[0]
  return {
    id: m.id, title: d.title, households_line: d.households_line, has_households: d.has_households,
    households: m.homes, completes_area: m.completes, area: d.area, areas: d.areas,
    estimated_minutes: miToMin(r2(m.miles)), distance_miles: r2(m.miles),
    start: { lat, lon, description: d.start_description, streets: d.streets },
    geometry: line(m.walk.start, m.walk.seq),
    segment_ids: m.walk.seq.map((i: number) => net.S[i].id),
    required_segment_ids: m.walk.credited.map((i: number) => net.S[i].id).sort(),
    network_version: `v${S.version}`, engine_version: S.engine_version,
    directions: {
      apple: `https://maps.apple.com/?daddr=${lat.toFixed(6)},${lon.toFixed(6)}&dirflg=d`,
      google: `https://www.google.com/maps/dir/?api=1&destination=${lat.toFixed(6)},${lon.toFixed(6)}`,
      geo: `geo:${lat.toFixed(6)},${lon.toFixed(6)}`,
    },
  }
}
function slate(minutes: number, me: string | null) {
  const t = todo(), held = toIdx(heldIds(me))
  const key = `${clampMin(minutes)}|${[...t].length}|${hash([...t].join(','))}|${hash([...held].sort().join(','))}`
  let s = slateCache.get(key)
  if (!s) {
    const budget = minToMi(clampMin(minutes))
    s = P.discover(net, t, budget, { reserved: held, slate: 5 })
    for (const m of s!) m.id = missionId(m, budget)
    slateCache.set(key, s!)
  }
  return s!
}
function assign(c: any[], me: string | null) {
  if (!me) return c[0]
  return c[parseInt(hash(me), 16) % c.length]
}

// ------------------------------------------------------------------ walks
function directions(w: WalkDoc) {
  const steps: any[] = []
  for (const sid of w.planned_segment_ids) {
    const i = net.idxOf.get(sid); if (i == null) continue
    const s = net.S[i], name = s.name || (s.derived ? 'crossing' : 'unnamed path'), mi = s.len / MI
    const last = steps[steps.length - 1]
    if (last && last.name === name && last.derived === s.derived) { last.miles = r2(last.miles + mi); continue }
    steps.push({ name, miles: r2(mi), derived: s.derived, required: s.homes > 0, campus_alternative: false })
  }
  return steps.filter(s => s.miles >= 0.01)
}
function walkOut(w: WalkDoc) {
  const seq = w.planned_segment_ids.map(id => net.idxOf.get(id)).filter((i: any) => i != null)
  const c = net.coord.get(w.start_node)
  return {
    id: w.id, status: w.status, band: w.band, target_miles: w.target_miles,
    distance_miles: w.distance_miles, estimated_minutes: w.estimated_minutes,
    network_id: S.network_id, engine_version: S.engine_version,
    required_segment_count: w.planned_required_ids.length,
    planned_required_ids: [...w.planned_required_ids],
    households: w.planned_required_ids.reduce((t, id) => t + (net.S[net.idxOf.get(id)]?.homes || 0), 0),
    start_point: c ? [c[0], c[1]] : null,
    created_at: w.created_at, started_at: w.started_at, resolved_at: w.resolved_at,
    outcome: w.outcome, geometry: seq.length ? line(w.start_node, seq) : null,
    directions: directions(w),
  }
}
function newWalk(me: string, band: string, target: number, startNode: number, seq: number[], credited: number[], miles: number): WalkDoc {
  const segIds = seq.map(i => net.S[i].id), req = credited.map(i => net.S[i].id).sort()
  const reqSet = new Set(req)
  return {
    id: rid(), participant_id: me, status: 'PREVIEW', band, target_miles: target,
    distance_miles: r2(miles), estimated_minutes: miToMin(r2(miles)), start_node: startNode,
    planned_segment_ids: segIds, planned_required_ids: req,
    planned_connector_ids: [...new Set(segIds.filter(s => !reqSet.has(s)))].sort(),
    created_at: now(), started_at: null, resolved_at: null, outcome: null,
    final_segment_ids: null, final_distance_miles: null,
  }
}
async function clearPreviews(me: string) {
  for (const w of [...walks.values()]) {
    if (w.participant_id !== me) continue
    if (w.status === 'ACTIVE') throw new HttpError(409, `You already have a walk in progress (${w.distance_miles} mi). Finish or cancel it before starting another.`)
  }
  for (const w of [...walks.values()])
    if (w.participant_id === me && w.status === 'PREVIEW') await save({ ...w, status: 'DISCARDED', resolved_at: now() })
}
function own(id: string, me: string) {
  const w = walks.get(id)
  if (!w || w.participant_id !== me) throw new HttpError(404, 'unknown walk')
  return w
}

// ------------------------------------------------------------------ generate (routing_service)
function generate(me: string, lon: number, lat: number) {
  const t = todo(), held = toIdx(heldIds(me))
  const start = net.nearestNode(lon, lat), ci = net.componentOf.get(start)
  const all = P.areas(net, t), here = all.filter((a: any) => a.component === ci)
  const d = net.sp(start).d, dn = (n: number) => d[net.ix.get(n)]
  const ad = (a: any) => Math.min(...a.members.map((i: number) => Math.min(dn(net.S[i].u), dn(net.S[i].v))))
  const isHeld = (a: any) => a.members.filter((i: number) => held.has(i)).length / a.members.length > 0.5 ? 1 : 0
  here.sort((a: any, b: any) => isHeld(a) - isHeld(b) || ad(a) - ad(b) || (a.id < b.id ? -1 : 1))
  const comp = ci == null ? null : {
    index: ci, description: ci === 0 ? 'Blacksburg' : 'A separate part of the walkable network',
    classification: ci === 0 ? 'MAIN' : 'ISOLATED', required_miles: 0,
    supported_bands: BANDS.map(b => b[0]), complete_area_miles: null,
  }
  const seed = 0, version = S.network_version
  const blank = (band: string, target: number, state: string, reason: string) => ({
    band, target_miles: target, available: false, state, reason, distance_miles: null, estimated_minutes: null,
    new_required_miles: null, repeated_miles: null, efficiency: null, households: null, walk_quality: null,
    dead_end_returns_miles: null, closing_leg_miles: null, segment_count: null, required_segment_count: null,
    nests_within_shorter: null, component: comp, score_components: null, campus_credited_miles: null,
    suggested_band: null, nearest_incomplete_miles: null, segment_ids: [], required_segment_ids: [],
    connector_segment_ids: [], start_point: null, end_point: null, route_score: null, seed,
    network_version: version, engine_version: S.engine_version, geometry: null,
  })
  const variants: any[] = []
  for (const [band, target] of BANDS) {
    let w: any = null
    for (const a of here.slice(0, 4)) {
      const [ww] = P.walkForArea(net, a, all, target * MI, t, null, start)
      if (ww && ww.credited.length) { w = ww; break }
    }
    if (w) {
      const dist = w.length / MI, newM = w.credited.reduce((s: number, i: number) => s + net.S[i].len, 0) / MI
      const seen = new Set<number>(); let rep = 0
      for (const i of w.seq) { if (seen.has(i)) rep += net.S[i].len; seen.add(i) }
      const c = net.coord.get(start), segIds = w.seq.map((i: number) => net.S[i].id)
      const req = w.credited.map((i: number) => net.S[i].id).sort()
      variants.push({
        ...blank(band, target, 'ROUTE_AVAILABLE', ''), available: true,
        distance_miles: r2(dist), estimated_minutes: miToMin(dist), new_required_miles: r2(newM),
        repeated_miles: r2(rep / MI), efficiency: dist ? Math.round(newM / dist * 1000) / 1000 : null,
        households: w.homes, segment_count: w.seq.length,
        required_segment_count: new Set(w.seq.filter((i: number) => net.S[i].homes > 0)).size,
        score_components: {}, campus_credited_miles: 0, segment_ids: segIds, required_segment_ids: req,
        connector_segment_ids: [...new Set(w.seq.filter((i: number) => net.S[i].homes === 0).map((i: number) => net.S[i].id))].sort(),
        start_point: [c[0], c[1]], end_point: [c[0], c[1]], geometry: line(start, w.seq),
        _walk: { start, seq: w.seq, credited: w.credited, miles: dist },
      })
    } else if (!here.length) {
      variants.push(blank(band, target, 'SELECT_DIFFERENT_START_AREA',
        'Every home reachable from here has been prayed for. Try another part of town, or take a suggested walk.'))
    } else {
      variants.push(blank(band, target, 'LONGER_ROUTE_REQUIRED',
        'The nearest unfinished homes are too far for this size. Try a longer walk.'))
    }
  }
  const available = variants.filter(v => v.available)
  const request_id = rid()
  requests.set(request_id, { me, variants })
  const strip = (v: any) => { const { _walk, ...rest } = v; return rest }
  return {
    request_id, network_id: S.network_id, network_version: version, engine_version: S.engine_version,
    seed, state: available.length ? available[available.length - 1].state : (variants[variants.length - 1]?.state ?? 'NO_USEFUL_ROUTE_NEAR_START'),
    coverage_area_id: ci != null ? `comp-${ci}` : null, completion_state_version: 'cs-' + doneIds().size,
    component: comp, available_bands: available.map(v => v.band), variants: variants.map(strip),
  }
}

// ------------------------------------------------------------------ metrics & map
function metrics() {
  const done = doneIds(), idx = toIdx(done)
  let miles = 0, homes = 0, segs = 0
  for (const i of idx) { const s = net.S[i]; if (s.homes > 0) { miles += s.len; homes += s.homes; segs++ } }
  miles /= MI
  const completed = [...walks.values()].filter(w => w.status === 'COMPLETED')
  const walked = completed.reduce((t, w) => t + (w.final_distance_miles ?? w.distance_miles), 0)
  const total = S.total_homes
  return {
    network_id: S.network_id, network_version: S.network_version,
    percent_prayed_for: {
      value: total ? Math.round(1000 * homes / total) / 10 : 0,
      numerator_homes: homes, denominator_homes: total,
      numerator_miles: r2(miles), denominator_miles: r2(S.denominator_miles),
      definition: 'Homes prayed for, divided by all homes in Blacksburg (decision D8). A home is a dwelling unit from the Town\'s 911 address points: a house or an apartment. Each home has one home street, and it counts as prayed for once someone walks that street. Apartment complexes with no mapped internal paths count through the street at their entrance.',
    },
    total_miles_walked: {
      value: Math.round(walked * 10) / 10,
      definition: 'The sum of the planned length of every completed walk. This counts the whole walk including approach and the way home, so it is larger than the required mileage covered — it is how far people walked, not how much ground was newly covered.',
    },
    estimated_households_prayed_for: {
      value: homes, total,
      definition: 'An ESTIMATE. Dwelling units from the Town\'s 911 address points, deduplicated, each given exactly one home street, counted once when that street is recorded as prayed for. A count of homes, not of occupied households; no occupancy model is applied. Dorm rooms are not yet included: no dorm locations are in the Town\'s data.',
      held_for_review: S.households_held,
    },
    required_segments_total: S.required_segments, required_segments_complete: segs,
    completed_walks: completed.length,
    distinct_walkers: new Set(completed.map(w => w.participant_id)).size,
    mileage_breakdown: S.mileage,
  }
}
function progressMap() {
  const done = doneIds(), held = heldIds(null)
  return {
    ...S.map, network_id: S.network_id, network_version: S.network_version,
    features: S.map.features.map((f: any) => ({
      ...f, properties: { ...f.properties, done: done.has(f.properties.id), held: held.has(f.properties.id) && !done.has(f.properties.id) },
    })),
  }
}

// ------------------------------------------------------------------ router
function who(headers: Headers): any | null {
  const a = headers.get('Authorization') || ''
  const tok = a.startsWith('Bearer ') ? a.slice(7) : ''
  return Object.values(memPeople).find((p: any) => p.id === tok) || null
}
function need(headers: Headers) {
  const p = who(headers)
  if (!p) throw new HttpError(401, 'Sign in first.')
  return p
}

async function handle(method: string, url: URL, headers: Headers, body: any): Promise<any> {
  await ready
  const path = url.pathname.replace(/^.*?\/api\//, '/api/')
  const q = (k: string, d: number) => { const v = url.searchParams.get(k); return v == null ? d : Number(v) }
  let m: RegExpMatchArray | null

  if (path === '/api/health') return { status: 'ok', network_data: { neighborhoods: 1, note: null } }
  if (path === '/api/version') return { build_id: String(__BUILD_ID__).split('+')[0], dirty: false, branch: null, started_at: now() }

  if (path === '/api/identity/register' && method === 'POST') {
    const email = String(body.email || '').trim()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(422, 'that does not look like an email address')
    const key = email.toLowerCase(), old = memPeople[key]
    const p = { id: old?.id || 'p-' + rid(), first_name: String(body.first_name || '').trim() || old?.first_name || '',
      last_name: String(body.last_name || '').trim() || old?.last_name || '', email, is_admin: false }
    memPeople[key] = p; lsSet(PEOPLE, memPeople)
    return { ...p, token: p.id, returning: !!old }
  }
  if (path === '/api/identity/me') return { ...need(headers), returning: true }

  if (path === '/api/missions/options') return S.options
  if (path === '/api/missions/recommend') {
    const me = who(headers)?.id ?? null, minutes = q('minutes', 45)
    const c = slate(minutes, me)
    if (!c.length) return { available: false, minutes: clampMin(minutes), reason: 'Every required street is recorded as prayed for. There is nothing left to assign.', mission: null, alternatives: [], network_version: `v${S.version}` }
    const chosen = assign(c, me)
    return {
      available: true, minutes: clampMin(minutes), requested_minutes: minutes, mission: payload(chosen),
      alternatives: c.filter(x => x.id !== chosen.id).map(x => ({ id: x.id, title: describe(x).title,
        estimated_minutes: miToMin(r2(x.miles)), distance_miles: r2(x.miles), households: x.homes })),
      slate_size: c.length, network_version: `v${S.version}`,
    }
  }
  if ((m = path.match(/^\/api\/missions\/([^/]+)\/accept$/)) && method === 'POST') {
    const me = need(headers).id, minutes = q('minutes', 45)
    const chosen = slate(minutes, me).find(x => x.id === m![1])
    if (!chosen) throw new HttpError(409, "That walk is no longer available. Ask for a new recommendation and we'll find you another.")
    await clearPreviews(me)
    const w = newWalk(me, `${clampMin(minutes)}min`, minToMi(clampMin(minutes)), chosen.walk.start, chosen.walk.seq, chosen.walk.credited, chosen.miles)
    await save(w)
    return { walk_id: w.id, mission_id: chosen.id, distance_miles: w.distance_miles, estimated_minutes: w.estimated_minutes }
  }
  if ((m = path.match(/^\/api\/missions\/([^/]+)$/))) {
    const me = who(headers)?.id ?? null, minutes = q('minutes', 45)
    const x = slate(minutes, me).find(y => y.id === m![1])
    if (!x) throw new HttpError(404, 'That mission is no longer on offer — the town has moved on since it was suggested. Ask for a new recommendation.')
    return { available: true, minutes: clampMin(minutes), mission: payload(x), alternatives: [], network_version: `v${S.version}` }
  }

  if (path === '/api/routes/generate' && method === 'POST') {
    const me = need(headers).id
    if (body.lat == null || body.lon == null) throw new HttpError(422, 'a start point is required')
    if (!(body.lon >= -80.55 && body.lon <= -80.33 && body.lat >= 37.15 && body.lat <= 37.30))
      throw new HttpError(422, 'that start point is outside the Blacksburg area')
    return generate(me, Number(body.lon), Number(body.lat))
  }
  if (path === '/api/walks/select' && method === 'POST') {
    const me = need(headers).id, r = requests.get(body.request_id)
    if (!r || r.me !== me) throw new HttpError(404, 'unknown route request')
    const v = r.variants.find((x: any) => x.band === body.band && x.available)
    if (!v) throw new HttpError(409, `the ${body.band} size is not available for this request`)
    await clearPreviews(me)
    const w = newWalk(me, v.band, v.target_miles, v._walk.start, v._walk.seq, v._walk.credited, v._walk.miles)
    await save(w)
    return walkOut(w)
  }
  if (path === '/api/walks/current') {
    const me = need(headers).id
    const w = [...walks.values()].filter(x => x.participant_id === me && (x.status === 'PREVIEW' || x.status === 'ACTIVE'))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
    return w ? walkOut(w) : null
  }
  if ((m = path.match(/^\/api\/walks\/([^/]+)\/(start|discard|complete|feedback)$/))) {
    const me = need(headers).id, w = own(m[1], me), act = m[2]
    if (act === 'start' && method === 'POST') {
      if (w.status !== 'PREVIEW' && w.status !== 'ACTIVE') throw new HttpError(409, `walk is ${w.status}, cannot be started`)
      const n = { ...w, status: 'ACTIVE', started_at: w.started_at || now() }; await save(n); return walkOut(n)
    }
    if (act === 'discard' && method === 'POST') {
      if (w.status === 'COMPLETED') throw new HttpError(409, 'walk is already completed')
      const n = { ...w, status: 'DISCARDED', resolved_at: now() }; await save(n); return walkOut(n)
    }
    if (act === 'complete' && method === 'POST') return complete(w, body)
    if (act === 'feedback') {
      if (method === 'POST') {
        const updated = !!w.feedback
        await save({ ...w, feedback: body })
        return { id: w.id, walk_id: w.id, rating: body.rating ?? null, updated, reproduce: {} }
      }
      return w.feedback ? { id: w.id, walk_id: w.id, rating: w.feedback.rating ?? null, updated: true, reproduce: {} } : null
    }
  }
  if ((m = path.match(/^\/api\/walks\/([^/]+)$/))) return walkOut(own(m[1], need(headers).id))

  if (path === '/api/progress/metrics') return metrics()
  if (path === '/api/progress/map') return progressMap()

  throw new HttpError(404, 'This part of the app needs the real server and is not in the demo.')
}

async function complete(w: WalkDoc, body: any) {
  if (w.status === 'COMPLETED') throw new HttpError(409, 'This walk is already recorded, so there is nothing left to submit. If what we recorded is wrong, tell us and we will correct it.')
  if (w.status === 'DISCARDED') throw new HttpError(409, 'walk was discarded')
  if (w.status === 'PREVIEW') throw new HttpError(409, 'This walk was never started, so there is nothing to record. Tap Start when you set off, and confirm it when you are back.')
  const outcome = body.outcome, planned = w.planned_required_ids
  if (!['AS_PLANNED', 'EDITED', 'DID_NOT_COMPLETE'].includes(outcome)) throw new HttpError(422, `unknown outcome ${outcome}`)
  if (outcome === 'EDITED' && !(body.segment_ids || []).length)
    throw new HttpError(422, 'select the streets you covered, or report that you did not complete the walk')
  if (outcome === 'EDITED') {
    // An edit may reach a quarter mile off the planned route, no further (completion.py).
    const on = new Set(w.planned_segment_ids), pts: number[][] = []
    for (const sid of w.planned_segment_ids) {
      const c = net.S[net.idxOf.get(sid)]?.coords || []
      for (let k = 0; k < c.length; k += 2) pts.push([c[k] * 88800, c[k + 1] * 111320])
    }
    const near = (sid: string) => {
      const c = net.S[net.idxOf.get(sid)]?.coords || []
      for (let k = 0; k < c.length; k += 2) {
        const x = c[k] * 88800, y = c[k + 1] * 111320
        if (pts.some(p => (p[0] - x) ** 2 + (p[1] - y) ** 2 <= 402 ** 2)) return true
      }
      return false
    }
    const stray = (body.segment_ids as string[]).filter(s => net.idxOf.has(s) && !on.has(s) && !near(s))
    if (stray.length) {
      const names = [...new Set(stray.map(s => net.S[net.idxOf.get(s)].name || 'an unnamed path'))].slice(0, 3).join(', ')
      throw new HttpError(422, `${stray.length === 1 ? 'One street is' : `${stray.length} streets are`} too far from this walk's route to record against it (${names}). Pick streets on the route or near it, or tell us you did not complete the walk.`)
    }
  }
  const already = new Set(w.final_segment_ids || [])
  if (outcome === 'DID_NOT_COMPLETE') {
    await save({ ...w, status: 'COMPLETED', outcome, resolved_at: now(), final_segment_ids: [], final_distance_miles: 0 })
    return { walk_id: w.id, outcome, segments_recorded: 0, segments_newly_recorded: 0, segments_already_recorded: 0,
      campus_credited_segments: 0, idempotent: true, miles_credited: 0, manual_additions: 0, manual_removals: planned.length, final_distance_miles: 0 }
  }
  const chosen = outcome === 'AS_PLANNED' ? planned : (body.segment_ids as string[]).filter(s => net.idxOf.has(s))
  const req = [...toIdx(chosen)].filter(i => net.S[i].homes > 0)
  const final = req.map(i => net.S[i].id).sort()
  const pset = new Set(planned), fset = new Set(final)
  const additions = final.filter(s => !pset.has(s)), removals = planned.filter(s => !fset.has(s))
  let dist = w.distance_miles
  if (outcome !== 'AS_PLANNED') {
    const conn = w.planned_connector_ids.reduce((t, s) => t + (net.S[net.idxOf.get(s)]?.len || 0), 0)
    dist = Math.round((req.reduce((t, i) => t + net.S[i].len, 0) + conn) / MI * 1000) / 1000
  }
  const fresh = final.filter(s => !already.has(s)).length
  await save({ ...w, status: 'COMPLETED', outcome, resolved_at: now(), final_segment_ids: final, final_distance_miles: dist })
  return {
    walk_id: w.id, outcome, segments_recorded: final.length, segments_newly_recorded: fresh,
    segments_already_recorded: final.length - fresh, campus_credited_segments: 0, idempotent: fresh === 0,
    miles_credited: Math.round(req.reduce((t, i) => t + net.S[i].len, 0) / MI * 1000) / 1000,
    manual_additions: additions.length, manual_removals: removals.length, final_distance_miles: dist,
  }
}

// ------------------------------------------------------------------ boot
async function loadData() {
  const [town, stat] = await Promise.all([
    fetchOrig(asset('demo/town.json')).then(r => r.json()),
    fetchOrig(asset('demo/static.json')).then(r => r.json()),
  ])
  net = new P.Network(town); S = stat
  for (const w of (lsGet(LS, []) || []) as WalkDoc[]) walks.set(w.id, w)
  connectDb()
}
async function connectDb() {
  const c = (window as any).claude
  if (!c || !c.use) return
  let d: any = null
  try { d = await c.use('db') } catch { /* unavailable */ }
  if (!d) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10000)
    d.collection('walks').onSnapshot((snap: any) => {
      clearTimeout(timer)
      if (snap.metadata?.fromCache && !db) return
      db = d
      walks.clear(); for (const doc of snap.docs) { const w = doc.data(); if (w && w.id) walks.set(w.id, w) }
      slateCache.clear()
      window.dispatchEvent(new Event('bpw-demo-sync'))
      resolve()
    }, () => { clearTimeout(timer); resolve() })
  })
}

const fetchOrig = window.fetch.bind(window)
const ready = loadData()

// Absolute /basemap/ and /fonts/ paths in the app assume it is served at the site root.
// In an artifact it is not, so point them at this build's own copies.
function rebase(u: URL): string | null {
  if (u.origin !== location.origin || base.pathname === '/') return null
  if (u.pathname.startsWith('/basemap/') || u.pathname.startsWith('/fonts/')) return new URL(u.pathname.slice(1), base).href
  return null
}

window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const u = new URL(raw, document.baseURI)
  if (u.pathname.includes('/api/') && u.origin === location.origin) {
    const method = (init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined))
    let body: any = {}
    try { body = init.body ? JSON.parse(String(init.body)) : {} } catch { body = {} }
    try {
      const out = await handle(method, u, headers, body)
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } })
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500
      if (!(e instanceof HttpError)) console.error(e)
      return new Response(JSON.stringify({ detail: e.message || 'demo error' }), { status, headers: { 'Content-Type': 'application/json' } })
    }
  }
  if (u.origin === location.origin && /\.(pmtiles|pbf)$/.test(u.pathname)) {
    // Packed as base64 JSON by demo/pack.mjs; hand MapLibre the original bytes.
    const target = (rebase(u) || u.href) + '.json'
    const r = await fetchOrig(target)
    if (!r.ok) return new Response(null, { status: r.status })
    const bin = atob(await r.json()), bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new Response(bytes.buffer, { status: 200 })
  }
  const moved = rebase(u)
  if (moved && u.pathname.endsWith('/basemap/blacksburg.json')) {
    // The style names its glyphs and boundary by absolute path, and MapLibre's worker
    // fetches those itself. Point them at this build's copies.
    const text = (await (await fetchOrig(moved, init)).text())
      .split('"/basemap/').join(`"${new URL('basemap/', base).href}`)
      .split('"/fonts/').join(`"${new URL('fonts/', base).href}`)
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  if (moved) return fetchOrig(moved, init)
  return fetchOrig(input as any, init)
}
