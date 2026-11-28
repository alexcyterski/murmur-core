"""Climate insights derived from stored readings: pressure trend, damp risk,
ventilation advice and per-day rollups.

Everything here returns raw numbers in °C, %RH and hPa. The dashboard turns
them into sentences so the user's unit preferences apply.
"""
from __future__ import annotations

import math
import threading
import time
import weakref
from collections import OrderedDict
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .db import Database

# Pressure change over 3 hours, in hPa, loosely following the barometric tendency
# bands used in weather reports.
PRESSURE_WINDOW = 3 * 3600
PRESSURE_SAMPLE = 20 * 60        # average this long at each end of the window (at least)
PRESSURE_STEADY = 1.0
PRESSURE_FAST = 3.5

# Mould grows when surfaces stay damp; sustained room RH at or above 70% is the
# usual warning level.
DAMP_RH = 70.0
DAMP_ELEVATED_H = 6
DAMP_HIGH_H = 12
DAMP_MIN_GAP = 600               # a reading counts for at least this long before it's a gap

# Ventilation advice kicks in above this indoor RH, and only when outside air
# would bring it down by at least VENT_GAIN points once warmed to room temperature.
VENT_RH = 60.0
VENT_GAIN = 10.0
VENT_BRIEF_DT = 10.0             # this much colder outside -> air briefly

DAY_BUCKET = 900                 # 15 min keeps local midnights exact for :30 and :45 zones


# -- psychrometrics -----------------------------------------------------------
def _svp(t: float) -> float:
    """Saturation vapour pressure in hPa (Magnus formula)."""
    return 6.112 * math.exp(17.67 * t / (t + 243.5))


def absolute_humidity(t: float, rh: float) -> float:
    """Water vapour density in g/m³."""
    return _svp(t) * rh * 2.1674 / (273.15 + t)


def rh_from_ah(ah: float, t: float) -> float:
    return ah * (273.15 + t) / (_svp(t) * 2.1674)


# -- individual insights ------------------------------------------------------
def spacing(node: dict, settings: dict) -> int:
    """Expected seconds between stored readings: the report interval, or the storage
    resolution when that is coarser. Slow nodes need wider windows."""
    return max(int(node.get("interval") or 30), int(settings.get("resolution") or 0))


def pressure_trend(db: Database, node_id: str, now: int, every: int = 0) -> dict | None:
    sample = max(PRESSURE_SAMPLE, every)
    n_now, p_now = db.window_avg(node_id, "p", now - sample, now + 1)
    if not n_now:
        return None
    then = now - PRESSURE_WINDOW
    n_then, p_then = db.window_avg(node_id, "p", then - sample, then + sample)
    if not n_then:
        return {"trend": None, "now": round(p_now, 1)}  # measured, but not enough history yet
    delta = p_now - p_then
    mag = abs(delta)
    direction = "rising" if delta > 0 else "falling"
    trend = "steady" if mag < PRESSURE_STEADY else f"{direction}_fast" if mag >= PRESSURE_FAST else direction
    return {"trend": trend, "delta_3h": round(delta, 2), "now": round(p_now, 1)}


def damp_risk(db: Database, node_id: str, now: int, every: int = 0) -> dict | None:
    # a reading stands for the time until the next one, but a silence much longer than
    # the node's interval is missing data, not more of the same humidity
    max_gap = max(DAMP_MIN_GAP, 2 * every)
    covered, above = db.time_at_or_above(node_id, "h", now - 86400, now + 1, DAMP_RH, max_gap)
    if not covered:
        return None
    hours = above / 3600
    level = "high" if hours >= DAMP_HIGH_H else "elevated" if hours >= DAMP_ELEVATED_H else "ok"
    return {
        "level": level,
        "hours": round(hours, 1),
        "covered": round(min(24.0, covered / 3600), 1),
        "threshold": DAMP_RH,
    }


def outdoor_reference(nodes: list[dict]) -> dict | None:
    """Average of the online outdoor nodes that currently report temperature and humidity."""
    live = [n for n in nodes if n["outdoor"] and n["online"] and n["last"]["t"] is not None and n["last"]["h"] is not None]
    if not live:
        return None
    t = sum(n["last"]["t"] for n in live) / len(live)
    ah = sum(absolute_humidity(n["last"]["t"], n["last"]["h"]) for n in live) / len(live)
    return {"t": round(t, 2), "h": round(min(100.0, rh_from_ah(ah, t)), 1), "ah": round(ah, 2),
            "nodes": [n["id"] for n in live]}


def ventilation(node: dict, outdoor: dict | None) -> dict | None:
    t, h = node["last"]["t"], node["last"]["h"]
    if node["outdoor"] or outdoor is None or not node["online"] or t is None or h is None:
        return None
    ah_in = absolute_humidity(t, h)
    rh_after = min(100.0, rh_from_ah(outdoor["ah"], t))
    action = None
    if h >= VENT_RH:
        if rh_after <= h - VENT_GAIN:
            action = "open"
        elif outdoor["ah"] >= ah_in:
            action = "closed"
    return {
        "action": action,
        "ah_in": round(ah_in, 2),
        "ah_out": outdoor["ah"],
        "rh_after": round(rh_after, 1),
        "brief": outdoor["t"] < t - VENT_BRIEF_DT,
    }


def compute(db: Database, views: list[dict], now: int | None = None, fallback: dict | None = None) -> dict:
    """fallback: an outside reading from elsewhere (online weather), used only when no
    outdoor node is reporting."""
    now = int(now or time.time())
    settings = db.settings()
    outdoor = outdoor_reference(views)
    if outdoor is not None:
        outdoor["source"] = "nodes"
    else:
        outdoor = fallback
    out = {}
    for n in views:
        every = spacing(n, settings)
        out[n["id"]] = {
            "pressure": pressure_trend(db, n["id"], now, every),
            "damp": None if n["outdoor"] else damp_risk(db, n["id"], now, every),
            "vent": ventilation(n, outdoor),
        }
    return {"enabled": True, "generated": now, "outdoor": outdoor, "nodes": out}


# -- daily rollups ------------------------------------------------------------
def zone(name: str | None):
    if not name:
        return timezone.utc
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return timezone.utc


def _blank() -> list:
    # count, sum, min, max for t and h; count, sum for p
    return [0, 0.0, None, None, 0, 0.0, None, None, 0, 0.0]


def _lo(a, b):
    return b if a is None else a if b is None else min(a, b)


def _hi(a, b):
    return b if a is None else a if b is None else max(a, b)


def _merge(a: list, b: list) -> list:
    """Combine two day accumulators (either may be a bucket row's numbers)."""
    return [a[0] + b[0], a[1] + b[1], _lo(a[2], b[2]), _hi(a[3], b[3]),
            a[4] + b[4], a[5] + b[5], _lo(a[6], b[6]), _hi(a[7], b[7]),
            a[8] + b[8], a[9] + b[9]]


# Rolling a year of readings up into days reads every row, which takes a second or
# more on a busy node and holds the database lock. Finished days never change, so
# they are kept per (node, time zone) and only today is read again on each request.
_DAY_CACHE: "weakref.WeakKeyDictionary[Database, OrderedDict]" = weakref.WeakKeyDictionary()
_DAY_CACHE_LOCK = threading.Lock()
DAY_CACHE_SIZE = 64


def _day_totals(db: Database, node_id: str, tz, since: int, cutoff: int) -> tuple[dict, dict]:
    """(finished days from the cache, days touched by readings since cutoff)."""
    key = (node_id, getattr(tz, "key", "UTC"))
    with _DAY_CACHE_LOCK:
        per_db = _DAY_CACHE.setdefault(db, OrderedDict())
        e = per_db.get(key)
        if e is None or e["version"] != db.history_version or e["start"] > since or e["through"] > cutoff:
            e = {"version": db.history_version, "start": since, "through": since, "days": {}}
        live: dict[str, list] = {}
        for b, _n, tn, ts_, tlo, thi, hn, hs, hlo, hhi, pn, ps, _plo, _phi in db.aggregates(node_id, e["through"], DAY_BUCKET):
            row = [tn, ts_ or 0.0, tlo, thi, hn, hs or 0.0, hlo, hhi, pn, ps or 0.0]  # SUM of nothing is NULL
            target = e["days"] if b < cutoff else live
            day = datetime.fromtimestamp(b, tz).date().isoformat()
            target[day] = _merge(target.get(day) or _blank(), row)
        e["through"] = cutoff
        per_db[key] = e
        per_db.move_to_end(key)
        while len(per_db) > DAY_CACHE_SIZE:
            per_db.popitem(last=False)
        return dict(e["days"]), live


def daily(db: Database, node_id: str, days: int, tz_name: str | None, now: int | None = None) -> dict:
    """Per local day: [date, t_min, t_avg, t_max, h_min, h_avg, h_max, p_avg]."""
    tz = zone(tz_name)
    now = int(now or time.time())
    since = (now - days * 86400) // DAY_BUCKET * DAY_BUCKET
    today = datetime.fromtimestamp(now, tz).date()
    # buckets that end by local midnight belong to finished days
    midnight = int(datetime(today.year, today.month, today.day, tzinfo=tz).timestamp())
    cutoff = max(since, midnight // DAY_BUCKET * DAY_BUCKET)
    done, live = _day_totals(db, node_id, tz, since, cutoff)
    first = datetime.fromtimestamp(since, tz).date().isoformat()
    acc = {d: _merge(done.get(d) or _blank(), live.get(d) or _blank())
           for d in set(done) | set(live) if d >= first}

    def r(v):
        return None if v is None else round(v, 2)

    rows = []
    for day in sorted(acc):
        a = acc[day]
        rows.append([
            day,
            r(a[2]), r(a[1] / a[0]) if a[0] else None, r(a[3]),
            r(a[6]), r(a[5] / a[4]) if a[4] else None, r(a[7]),
            r(a[9] / a[8]) if a[8] else None,
        ])
    return {"tz": getattr(tz, "key", "UTC"), "today": today.isoformat(), "days": rows}
