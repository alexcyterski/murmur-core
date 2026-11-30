"""Find glitches among readings already stored: ones that predate the live spike filter, or that an older
version of it only half caught.

Two kinds of reading are flagged, and only once the series has come back (a jump that stays is real):

* one the live filter would drop today - further than MAX_JUMP from the readings before it and never
  confirmed by CONFIRM_READINGS readings agreeing with each other. Like the live filter, the check is
  skipped across an outage, so a node that comes back somewhere colder is not mistaken for a glitch.
* one further than half that from the readings before it, in a report that lost a channel the report
  before it had. Older versions dropped only the channel that jumped past its limit and kept the rest of a
  glitched report, e.g. humidity 41 -> 17 -> 41 % with no temperature: a 24-point jump, under the live
  limit of 25 on its own.

So a real event is never flagged unless the live filter would also discard it: a shower taking humidity
from 55 to 80 % and back is kept.
"""
from __future__ import annotations

from collections import deque
from statistics import median_low
from typing import Iterable

from .hub import CONFIRM_READINGS, MAX_JUMP

PARTIAL_JUMP = {k: v / 2 for k, v in MAX_JUMP.items()}  # for reports missing a channel
CHANNELS = ("t", "h", "p")
OUTAGE_SPACINGS = 3  # as the live filter: a reading more than 3 report intervals after the last starts over


def find_glitches(rows: Iterable, min_gap: float = 90) -> list[dict]:
    """rows: (rowid, ts, t, h, p) in time order. Returns the glitched rows, oldest first, as
    {"rowid", "ts", "t", "h", "p", "channels": {key: value before the jump}}.

    `min_gap` is the shortest silence treated as an outage (3 report intervals); it grows with the
    spacing of the readings themselves, since a node's interval may have changed over its history.

    As in the live filter, a glitch in one channel discards the whole row: a glitch usually hits every
    channel of a report even when only one of them jumps far enough to show it.
    """
    base: dict[str, float | None] = dict.fromkeys(CHANNELS)
    last_ts: dict[str, int | None] = dict.fromkeys(CHANNELS)
    # readings that jumped, awaiting what follows: (row, jump, partial)
    pending: dict[str, list[tuple]] = {k: [] for k in CHANNELS}
    streak: dict[str, tuple[float, int] | None] = dict.fromkeys(CHANNELS)  # as Hub._confirm
    found: dict[int, dict] = {}
    spacings: deque[int] = deque(maxlen=5)
    prev_ts, prev_present = None, frozenset()

    def flag(items, key, was):
        for row, jump, partial in items:
            if jump > MAX_JUMP[key] or partial:
                hit = found.setdefault(row[0], {"rowid": row[0], "ts": row[1], "t": row[2], "h": row[3], "p": row[4], "channels": {}})
                hit["channels"][key] = was

    for row in rows:
        rowid, ts, *vals = row
        # judged against the spacing before this reading, which may itself follow an outage
        outage = max(min_gap, OUTAGE_SPACINGS * median_low(spacings)) if spacings else float("inf")
        if prev_ts is not None and ts > prev_ts:
            spacings.append(ts - prev_ts)
        present = frozenset(k for k, v in zip(CHANNELS, vals) if v is not None)
        partial = bool(prev_present - present)

        for key, v in zip(CHANNELS, vals):
            if v is None:
                continue
            if last_ts[key] is not None and ts - last_ts[key] > outage:
                base[key] = None  # nothing recent to compare with; an unresolved jump stays unjudged
                pending[key].clear()
            last_ts[key] = ts
            b, run = base[key], pending[key]
            if b is None or abs(v - b) <= PARTIAL_JUMP[key]:
                flag(run, key, b)  # came straight back
                run.clear()
                streak[key] = None
                base[key] = v
                continue
            run.append((row, abs(v - b), partial))
            s = streak[key]
            count = s[1] + 1 if s is not None and abs(v - s[0]) <= MAX_JUMP[key] else 1
            streak[key] = (v, count)
            if count >= CONFIRM_READINGS:  # readings agree on a new level: a real change
                flag(run[:-count], key, b)  # what came before them was never confirmed
                run.clear()
                streak[key] = None
                base[key] = v

        prev_ts = ts
        if present:
            prev_present = present
    return sorted(found.values(), key=lambda g: (g["ts"], g["rowid"]))
