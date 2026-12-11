# Blacksburg Prayer Walk — Domain Context

The app exists so the church can, together, pray for **every home in Blacksburg**.
Streets are how people get to the homes; homes are what is counted.

Decisions behind these rules: `docs/03-decisions.md` (D8 and onward). Where an
older phase doc disagrees with this file, this file wins.

## Glossary

**Home**
One dwelling unit: a house, an apartment unit, or a dorm room. The unit of the goal.
_Avoid:_ household, occupied household, residence (as separate concepts), address point.

**Home street**
The one street segment a home is credited through. Normally the nearest walkable
segment fronting it. For an apartment complex or dorm with no mapped internal paths,
it is the segment at the complex's entrance, and every unit in it shares that segment.
Every home has exactly one home street.

**Segment**
A piece of walkable way between two intersections (or an intersection and a dead end).
The unit of routing and of crediting. Street, trail, or path alike.

**Needed segment**
A segment that is the home street for at least one home not yet prayed for.
This is the to-do list. Segment type does not matter: a path with homes on it is needed.
_Avoid:_ required, obligation (old terms tied to street mileage).

**Connector**
Any walkable segment with no homes on it. Used only to get somewhere or close a loop.
Never on the to-do list, never counted, never penalized for being walked.

**Prayed for**
A home is prayed for once any walk has credited its home street. Once is enough;
either direction, either side of the street.

**Credit**
How a walk marks segments as walked. No GPS. When a walker confirms a walk, every
needed segment on the planned route is credited, and the walker can add any other
segment they walked with one tap on the map, or remove one they skipped.
Credit is for the whole segment.

**Coverage %**
Homes prayed for ÷ all homes in town. The headline number. Street miles are not the
goal and are shown, if at all, only as "miles walked".

**Walk** (route)
One closed loop from a start point back to it, inside one area, that credits every
needed segment in that area it can within the walker's time. Walking into a dead end
and back out is normal and is never treated as wasted distance.

**Mission**
A walk the app suggests: an area with unprayed homes, a start point, and a time.

**Area**
A group of needed segments close enough to cover in one walk. A good walk finishes
an area rather than sampling several.

## Rules

1. The goal is 100% of homes. Anything that does not help get a home prayed for is
   not part of the goal.
2. A walk must not leave a needed segment in its area unwalked when walking it fits in
   the time. Short dead ends are the first thing to include, not the first to drop.
3. Every home must be reachable by some walk. A home that no walk can reach is a data
   bug to fix, not a permanent gap in the percentage.
4. What a walk plans and what it credits must agree: the router may only plan routes
   in terms of the same segments the credit step counts.
