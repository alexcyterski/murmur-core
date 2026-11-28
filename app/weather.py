"""Outside conditions from Open-Meteo, for ventilation advice when no node is outdoors.

Opt-in: nothing is sent anywhere until the user turns on online weather and picks a
place in Settings. Even then the server only asks for current weather while insights
are on and no outdoor node is reporting, or for past weather when the user adds it to
the Compare chart. The coordinates it sends are rounded to about a kilometre.
Open-Meteo needs no account or API key.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import urllib.parse
import urllib.request
from typing import Callable

from . import __version__
from .db import Database
from .insights import absolute_humidity, outdoor_reference

log = logging.getLogger("murmur.weather")

FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search"
SOURCE = "Open-Meteo"

REFRESH = 15 * 60       # Open-Meteo updates current conditions every 15 minutes
RETRY = 5 * 60          # after a failed fetch
STALE = 90 * 60         # older than this and the reading is not used
TICK = 60               # how often the loop checks whether a fetch is due
TIMEOUT = 10
COORD_DIGITS = 2        # ~1 km
MAX_BYTES = 1_000_000

# Compare chart history. surface_pressure (not sea-level) matches what a node's sensor reads.
HISTORY_VARS = "temperature_2m,relative_humidity_2m,surface_pressure"
HISTORY_FINE_SPAN = 2 * 86400   # ranges up to this use 15-minute steps, longer ones hourly
HISTORY_FINE_STEP = 900
HISTORY_MAX_DAYS = 92           # the most Open-Meteo's forecast API looks back

Fetch = Callable[[str, dict], dict]


def round_coord(v: float) -> float:
    return round(float(v), COORD_DIGITS)


def _num(v) -> float | None:
    return None if v is None else round(float(v), 2)


def http_json(url: str, params: dict) -> dict:
    """GET a JSON document. Blocking; run it in a thread."""
    req = urllib.request.Request(
        f"{url}?{urllib.parse.urlencode(params)}",
        headers={"User-Agent": f"murmur-core/{__version__}", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:  # noqa: S310 - fixed https URLs above
        return json.loads(r.read(MAX_BYTES))


class Weather:
    def __init__(self, db: Database, fetch: Fetch = http_json):
        self.db = db
        self.fetch = fetch
        self.current: dict | None = None   # {t, h, ts, lat, lon, fetched}
        self.error: str | None = None
        self._next_try = 0.0
        self._wake = asyncio.Event()
        self._history: dict[tuple, dict] = {}   # (coords, step) -> {fetched, days, rows}

    # -- what to use --------------------------------------------------------
    @staticmethod
    def coords(settings: dict) -> tuple[float, float] | None:
        """The place to ask about, if online weather is switched on and set up."""
        if not (settings.get("insights") and settings.get("weather")):
            return None
        lat, lon = settings.get("weather_lat"), settings.get("weather_lon")
        if lat is None or lon is None:
            return None
        return round_coord(lat), round_coord(lon)

    def wanted(self, settings: dict, views: list[dict]) -> tuple[float, float] | None:
        """Coordinates to fetch for, or None when weather isn't needed right now."""
        coords = self.coords(settings)
        if coords is None or outdoor_reference(views) is not None:
            return None  # off, not set up, or a real outdoor node is reporting
        return coords

    def reference(self, settings: dict, now: float | None = None) -> dict | None:
        """The latest reading, shaped like insights.outdoor_reference, if it is usable."""
        cur = self.current
        coords = self.coords(settings)
        now = now or time.time()
        if cur is None or coords is None or (cur["lat"], cur["lon"]) != coords or now - cur["ts"] > STALE:
            return None
        return {
            "t": cur["t"], "h": cur["h"], "ah": round(absolute_humidity(cur["t"], cur["h"]), 2),
            "nodes": [], "source": "weather", "provider": SOURCE,
            "place": settings.get("weather_place") or "", "ts": cur["ts"],
        }

    def status(self, settings: dict) -> dict:
        ref = self.reference(settings)
        return {
            "enabled": self.coords(settings) is not None,
            "provider": SOURCE,
            "place": settings.get("weather_place") or "",
            "current": None if ref is None else {"t": ref["t"], "h": ref["h"], "ts": ref["ts"]},
            "error": self.error,
        }

    # -- fetching ---------------------------------------------------------------
    async def refresh(self, lat: float, lon: float) -> dict:
        data = await asyncio.to_thread(self.fetch, FORECAST_URL, {
            "latitude": lat, "longitude": lon,
            "current": "temperature_2m,relative_humidity_2m",
            "timeformat": "unixtime",
        })
        try:
            cur = data["current"]
            t, h, ts = float(cur["temperature_2m"]), float(cur["relative_humidity_2m"]), int(cur["time"])
        except (KeyError, TypeError, ValueError) as e:
            raise ValueError("unexpected response from Open-Meteo") from e
        if not (-90 <= t <= 60 and 0 <= h <= 100):
            raise ValueError(f"implausible weather reading t={t} h={h}")
        self.current = {"t": t, "h": h, "ts": ts, "lat": lat, "lon": lon, "fetched": time.time()}
        return self.current

    async def history(self, settings: dict, span: int, now: float | None = None) -> dict:
        """Past outside conditions for the Compare chart, shaped like a node's history.

        One request covers the whole range (Open-Meteo keeps the last 92 days), at
        15-minute steps for short ranges and hourly beyond that. Results are kept for
        REFRESH seconds so the chart's auto-refresh doesn't call out every time.
        """
        coords = self.coords(settings)
        if coords is None:
            raise LookupError("online weather is off or has no place set")
        now = int(now or time.time())
        step = HISTORY_FINE_STEP if span <= HISTORY_FINE_SPAN else 3600
        days = min(HISTORY_MAX_DAYS, -(-span // 86400) + 1)
        key = (coords, step)
        hit = self._history.get(key)
        if hit is None or hit["days"] < days or time.time() - hit["fetched"] >= REFRESH:
            series = "minutely_15" if step == HISTORY_FINE_STEP else "hourly"
            data = await asyncio.to_thread(self.fetch, FORECAST_URL, {
                "latitude": coords[0], "longitude": coords[1], series: HISTORY_VARS,
                "past_days": days, "forecast_days": 1, "timeformat": "unixtime",
            })
            try:
                block = data[series]
                rows = [
                    [int(ts), _num(t), _num(h), _num(p)]
                    for ts, t, h, p in zip(block["time"], block["temperature_2m"],
                                           block["relative_humidity_2m"], block["surface_pressure"])
                ]
            except (KeyError, TypeError, ValueError) as e:
                raise ValueError("unexpected response from Open-Meteo") from e
            hit = {"fetched": time.time(), "days": days, "rows": rows}
            self._history = {k: v for k, v in self._history.items() if k[0] == coords}  # forget old places
            self._history[key] = hit

        since = now - span
        points = [r for r in hit["rows"] if since <= r[0] <= now and any(v is not None for v in r[1:])]

        def trio(i):
            vals = [r[i] for r in points if r[i] is not None]
            if not vals:
                return {"min": None, "avg": None, "max": None}
            return {"min": min(vals), "avg": round(sum(vals) / len(vals), 2), "max": max(vals)}

        return {
            "since": since, "until": now, "bucket": step, "points": points,
            "stats": {"count": len(points), "t": trio(1), "h": trio(2), "p": trio(3)},
            "provider": SOURCE, "place": settings.get("weather_place") or "",
        }

    async def search(self, query: str) -> list[dict]:
        data = await asyncio.to_thread(self.fetch, GEOCODE_URL, {
            "name": query, "count": 6, "language": "en", "format": "json",
        })
        out = []
        for r in data.get("results") or []:
            try:
                lat, lon = round_coord(r["latitude"]), round_coord(r["longitude"])
            except (KeyError, TypeError, ValueError):
                continue
            parts = [str(r.get(k)) for k in ("name", "admin1", "country") if r.get(k)]
            label = ", ".join(dict.fromkeys(parts))  # drop repeats like "Monaco, Monaco"
            out.append({"label": label[:120], "lat": lat, "lon": lon})
        return out

    def due(self, coords: tuple[float, float], now: float) -> bool:
        # a settings change calls wake(), which clears the retry wait, so a new place is fetched at once
        if now < self._next_try:
            return False
        cur = self.current
        return cur is None or (cur["lat"], cur["lon"]) != coords or now - cur["fetched"] >= REFRESH

    async def tick(self, views: list[dict]) -> None:
        coords = self.wanted(self.db.settings(), views)
        now = time.time()
        if coords is None or not self.due(coords, now):
            return
        try:
            await self.refresh(*coords)
            self.error = None
            self._next_try = 0.0
        except Exception as e:  # network, HTTP or parse errors all look the same to the user
            self.error = str(e)[:200] or e.__class__.__name__
            self._next_try = now + RETRY
            log.warning("weather: %s", self.error)

    def wake(self) -> None:
        """Check again now, e.g. after the weather settings changed."""
        self._next_try = 0.0
        self._wake.set()

    async def run(self, views: Callable[[], list[dict]]) -> None:
        while True:
            try:
                await self.tick(views())
            except Exception:
                log.exception("weather loop failed")
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=TICK)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()
