# Artifact prototype

The whole app in the browser, published as a Claude artifact for trying out the walk planner.

- `planner.js`: a port of `api/routing/planner.py` and `missions.py` (engine 3.0.0, D8). The one difference: odd-junction pairing is exact up to 16 junctions; above that it is greedy, then improved by swapping pairs.
- `town.json`: the routing network (gap bridges included), from `python prototype/export_town.py prototype/town.json`.
- `node prototype/sim.js`: the town simulation, 45 minutes per walk. The latest run took 128 walks to reach 18,164 of 18,164 homes. The server planner took 141.

Saved walks go to the artifact's shared database, or to this browser if the database is unavailable.

Note: `town.json` carries a home count for each segment. Keep the artifact private until that has been decided.
