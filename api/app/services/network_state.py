"""The frozen network and its walk graph, loaded once, plus completion state from the DB.

Coverage is measured in homes (CONTEXT.md, decision D8). The to-do list is the set of
*needed* segments: home streets with homes not yet prayed for.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache

from sqlalchemy import select
from sqlalchemy.orm import Session

from ...routing import network as net_mod
from ...routing import planner
from ...routing.planner import CompletionState
from ..config import settings
from ..models import Completion, Reservation

M_PER_MILE = 1609.344


@dataclass
class Component:
    """A connected piece of the walkable network. Walks never cross between pieces."""
    index: int
    description: str
    classification: str
    required_miles: float          # needed miles in this piece
    households: int
    supports_bands: list
    in_denominator: bool = True


class NetworkService:
    """Holds the loaded network, the walk graph, and the id<->index maps."""

    def __init__(self, date: str):
        self.net = net_mod.load(date, quiet=True)
        self.wg = planner.WalkGraph(self.net)
        self.idx_of_id = {s.id: s.idx for s in self.net.segments}
        self.id_of_idx = {s.idx: s.id for s in self.net.segments}
        self.manifest = net_mod.freeze_manifest(self.net)
        self.manifest["engine_version"] = planner.ENGINE_VERSION

        by_comp: dict[int, list] = {}
        for s in self.net.segments:
            by_comp.setdefault(self.wg.component_of.get(s.u, -1), []).append(s)
        self.components = []
        for ci in sorted(by_comp):
            segs = by_comp[ci]
            needed = [s for s in segs if s.needed]
            names = sorted({s.neighborhood for s in needed if s.neighborhood})
            self.components.append(Component(
                index=ci,
                description=(", ".join(names[:3]) or "unnamed area")
                + (" (main network)" if ci == 0 else ""),
                classification="MAIN" if ci == 0 else "SEPARATE_WALKABLE_AREA",
                required_miles=sum(s.length_m for s in needed) / M_PER_MILE,
                households=sum(s.households for s in needed),
                supports_bands=[]))
        self.total_households_on_required = sum(s.households for s in self.net.segments)
        self.required_denominator_miles = round(
            sum(s.length_m for s in self.net.segments if s.needed) / M_PER_MILE, 3)
        self.component_summary = dict(
            components=len(self.components),
            components_with_homes=sum(1 for c in self.components if c.households),
            homes_total=self.total_households_on_required,
            homes_on_main_network=self.components[0].households if self.components else 0,
            required_miles_in_denominator=self.required_denominator_miles,
            rule=("Every connected piece of the walkable network can be covered by a "
                  "closed walk, so every home counts toward 100%. Walks never cross "
                  "between pieces."))

    # ------------------------------------------------------------- conversions
    def indices(self, segment_ids) -> set[int]:
        return {self.idx_of_id[s] for s in segment_ids if s in self.idx_of_id}

    def ids(self, indices) -> list[str]:
        return [self.id_of_idx[i] for i in indices if i in self.id_of_idx]

    def required_ids(self, indices) -> list[str]:
        return [self.id_of_idx[i] for i in indices
                if i in self.id_of_idx and self.net.segments[i].needed]

    # ----------------------------------------------------------------- state
    def completed_indices(self, db: Session) -> set[int]:
        rows = db.execute(select(Completion.segment_id).distinct()).scalars().all()
        return self.indices(rows)

    def active_reservations(self, db: Session, exclude_participant: str | None = None
                            ) -> dict[int, str]:
        """segment index -> participant id holding a live reservation."""
        now = datetime.now(timezone.utc)
        q = select(Reservation.segment_id, Reservation.participant_id).where(
            Reservation.released_at.is_(None), Reservation.expires_at > now)
        out = {}
        for seg_id, pid in db.execute(q).all():
            if exclude_participant is not None and pid == exclude_participant:
                continue
            i = self.idx_of_id.get(seg_id)
            if i is not None:
                out[i] = pid
        return out

    def completion_state(self, db: Session, participant_id: str | None = None
                         ) -> CompletionState:
        reserved = self.active_reservations(db, exclude_participant=participant_id)
        return CompletionState(self.net, self.completed_indices(db), reserved)


@lru_cache
def network_service() -> NetworkService:
    return NetworkService(settings().snapshot_date)
