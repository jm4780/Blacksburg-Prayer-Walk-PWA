# Demo build (Claude artifact)

The real app with no server, so it can be tried in the Claude app on a phone.

- `src/demo/backend.ts` answers the app's `/api/*` requests inside the page. It mirrors the walker-facing FastAPI endpoints.
- `src/demo/planner.js` is a JS port of `api/routing/planner.py` and `missions.py` (engine 3.0.0, D8). The one difference: odd-junction pairing is exact up to 16 junctions; above that it is greedy, then improved by swapping pairs.
- Walks are saved to the artifact's shared database. Names and emails stay in the browser.

Build it from the repo root:

```bash
python web/demo/export_data.py
```

```bash
cd web && npm run build:demo
```

The result is `web/dist-demo/`, which is published as the artifact.

Town simulation (45-minute walks): `node web/demo/sim.cjs`. The latest run reached 18,164 of 18,164 homes in 128 walks; the server planner took 141.

`demo/data/` is generated and not committed: it holds a home count for each street segment. Keep the artifact private until that has been decided.
