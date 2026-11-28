"""Checks for climate insights, daily rollups, the history cache, the outdoor flag and schema upgrades."""
import importlib
import os
from pathlib import Path
import random
import sqlite3
import tempfile
import time
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

import httpx

from app import db as db_module
from app import insights
from app.db import Database
from app.hub import Hub

NOW = 1_800_000_000

# The nodes table exactly as murmur-core 1.0.0 created it.
V1_0_SCHEMA = """
CREATE TABLE nodes (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
    sensor TEXT, fw TEXT, ip TEXT, mac TEXT, model TEXT, interval INTEGER,
    led INTEGER NOT NULL DEFAULT 1, rssi INTEGER, uptime INTEGER,
    status TEXT NOT NULL DEFAULT 'unknown', error TEXT, first_seen REAL, last_seen REAL,
    t_off REAL NOT NULL DEFAULT 0, h_off REAL NOT NULL DEFAULT 0, p_off REAL NOT NULL DEFAULT 0,
    t_min REAL, t_max REAL, h_min REAL, h_max REAL,
    last_t REAL, last_h REAL, last_p REAL, last_ts REAL, last_stored INTEGER
);
CREATE TABLE readings (node_id TEXT NOT NULL, ts INTEGER NOT NULL, t REAL, h REAL, p REAL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


def view(node_id="room", t=None, h=None, outdoor=False, online=True):
    return {"id": node_id, "outdoor": outdoor, "online": online, "last": {"t": t, "h": h}}


class PsychrometricsTests(unittest.TestCase):
    def test_absolute_humidity_matches_reference_values(self):
        # 20 °C at 50 %RH holds about 8.6 g/m³; saturated air at 0 °C about 4.8 g/m³
        self.assertAlmostEqual(insights.absolute_humidity(20, 50), 8.6, delta=0.1)
        self.assertAlmostEqual(insights.absolute_humidity(0, 100), 4.8, delta=0.1)

    def test_rh_from_ah_inverts_absolute_humidity(self):
        ah = insights.absolute_humidity(23.5, 61)
        self.assertAlmostEqual(insights.rh_from_ah(ah, 23.5), 61, places=6)


class VentilationTests(unittest.TestCase):
    def outdoor(self, t, h):
        return insights.outdoor_reference([view("out", t, h, outdoor=True)])

    def test_cold_dry_outside_air_dries_a_humid_room(self):
        v = insights.ventilation(view(t=22, h=70), self.outdoor(5, 80))
        self.assertEqual(v["action"], "open")
        self.assertLess(v["rh_after"], 35)
        self.assertTrue(v["brief"])

    def test_humid_outside_air_means_keep_closed(self):
        v = insights.ventilation(view(t=22, h=70), self.outdoor(24, 90))
        self.assertEqual(v["action"], "closed")
        self.assertFalse(v["brief"])

    def test_comfortable_room_gets_no_advice(self):
        self.assertIsNone(insights.ventilation(view(t=22, h=45), self.outdoor(5, 80))["action"])

    def test_no_advice_without_reference_or_reading(self):
        out = self.outdoor(5, 80)
        self.assertIsNone(insights.ventilation(view(t=22, h=70), None))
        self.assertIsNone(insights.ventilation(view(t=None, h=70), out))
        self.assertIsNone(insights.ventilation(view(t=22, h=70, online=False), out))
        self.assertIsNone(insights.ventilation(view("out", 5, 80, outdoor=True), out))

    def test_outdoor_reference_ignores_offline_and_incomplete_nodes(self):
        ref = insights.outdoor_reference([
            view("a", 10, 80, outdoor=True),
            view("b", 0, 90, outdoor=True, online=False),
            view("c", 4, None, outdoor=True),
            view("d", 30, 30),
        ])
        self.assertEqual(ref["nodes"], ["a"])
        self.assertEqual(ref["t"], 10)
        self.assertIsNone(insights.outdoor_reference([view("d", 30, 30)]))


class HistoryInsightTests(unittest.TestCase):
    def setUp(self):
        self.db = Database(":memory:")
        self.addCleanup(self.db._conn.close)
        self.db.create_node("room", "room", 0)

    def test_pressure_trend_bands(self):
        three_h = insights.PRESSURE_WINDOW
        for p_then, p_now, trend in ((1010, 1010.5, "steady"), (1010, 1008, "falling"),
                                     (1010, 1005, "falling_fast"), (1010, 1012, "rising"),
                                     (1010, 1014, "rising_fast")):
            with self.subTest(trend=trend):
                self.db._conn.execute("DELETE FROM readings")
                self.db.add_readings([("room", NOW - three_h, 20, 50, p_then), ("room", NOW - 60, 20, 50, p_now)])
                result = insights.pressure_trend(self.db, "room", NOW)
                self.assertEqual(result["trend"], trend)
                self.assertAlmostEqual(result["delta_3h"], p_now - p_then)

    def test_pressure_trend_needs_recent_data_and_history(self):
        self.assertIsNone(insights.pressure_trend(self.db, "room", NOW))  # never measured
        self.db.add_reading("room", NOW - 60, 20, 50, 1010)
        self.assertEqual(insights.pressure_trend(self.db, "room", NOW), {"trend": None, "now": 1010})

    def test_damp_risk_counts_hours_above_threshold(self):
        rows = [("room", NOW - 86400 + m * 60, 20, 78 if m < 8 * 60 else 50, None) for m in range(24 * 60)]
        self.db.add_readings(rows)
        damp = insights.damp_risk(self.db, "room", NOW)
        self.assertEqual(damp["level"], "elevated")
        self.assertAlmostEqual(damp["hours"], 8, delta=0.2)
        self.assertAlmostEqual(damp["covered"], 24, delta=0.2)
        self.assertIsNone(insights.damp_risk(self.db, "other", NOW))

    def test_slow_nodes_get_the_same_damp_hours(self):
        # one reading an hour (interval or storage resolution at its maximum)
        rows = [("room", NOW - 86400 + k * 3600, 20, 78 if k < 8 else 50, None) for k in range(24)]
        self.db.add_readings(rows)
        damp = insights.damp_risk(self.db, "room", NOW, every=3600)
        self.assertEqual(damp["level"], "elevated")
        self.assertAlmostEqual(damp["hours"], 8, delta=0.1)
        self.assertAlmostEqual(damp["covered"], 24, delta=0.1)

    def test_damp_risk_does_not_fill_long_silences(self):
        # two damp hours, then the node went quiet
        self.db.add_readings([("room", NOW - 86400 + m * 60, 20, 80, None) for m in range(120)])
        damp = insights.damp_risk(self.db, "room", NOW, every=30)
        # 120 readings span 119 min, and the last one holds for DAMP_MIN_GAP
        self.assertAlmostEqual(damp["hours"], (119 * 60 + insights.DAMP_MIN_GAP) / 3600, delta=0.06)
        self.assertEqual(damp["covered"], damp["hours"])
        self.assertEqual(damp["level"], "ok")

    def test_pressure_trend_widens_its_windows_for_slow_nodes(self):
        self.db.add_readings([("room", NOW - k * 3600 - 1500, 20, 50, 1010 - k) for k in range(5)])
        self.assertIsNone(insights.pressure_trend(self.db, "room", NOW))  # 25 min old: outside 20 min
        result = insights.pressure_trend(self.db, "room", NOW, every=3600)
        self.assertEqual(result["trend"], "rising")

    def test_compute_uses_storage_resolution_as_spacing(self):
        self.db.save_settings({"resolution": 3600})
        self.db.add_readings([("room", NOW - 86400 + k * 3600, 20, 80, None) for k in range(24)])
        out = insights.compute(self.db, [view("room", 20, 80) | {"interval": 5}], now=NOW)
        self.assertEqual(out["nodes"]["room"]["damp"]["level"], "high")

    def test_daily_cache_sees_new_readings_and_history_changes(self):
        day = 86400
        start = int(datetime(2026, 3, 1, tzinfo=timezone.utc).timestamp())
        self.db.add_readings([("room", start + 3600, 10, 40, None), ("room", start + day + 3600, 12, 45, None)])
        now = start + day + 7200
        first = insights.daily(self.db, "room", 30, "UTC", now=now)
        self.assertEqual([r[0] for r in first["days"]], ["2026-03-01", "2026-03-02"])

        self.db.add_reading("room", now + 60, 20, 55, None)  # live insert, later today
        again = insights.daily(self.db, "room", 30, "UTC", now=now + 120)
        self.assertEqual(again["days"][-1][1:4], [12, 16, 20])
        self.assertEqual(again["days"][0], first["days"][0])

        # the next day finishes yesterday's numbers in the cache
        nxt = insights.daily(self.db, "room", 30, "UTC", now=now + day)
        self.assertEqual(nxt["days"][-1][1:4], [12, 16, 20])
        self.assertEqual(nxt["today"], "2026-03-03")

        self.db.purge(start + day)  # retention removes the first day
        self.assertEqual([r[0] for r in insights.daily(self.db, "room", 30, "UTC", now=now + day)["days"]],
                         ["2026-03-02"])

    def test_daily_rollup_uses_the_requested_time_zone(self):
        late = int(datetime(2026, 1, 1, 23, 30, tzinfo=timezone.utc).timestamp())
        self.db.add_readings([("room", late, 10, 40, 1000), ("room", late + 3600, 20, 60, None)])
        utc = insights.daily(self.db, "room", 30, "UTC", now=late + 7200)
        self.assertEqual([r[0] for r in utc["days"]], ["2026-01-01", "2026-01-02"])
        ny = insights.daily(self.db, "room", 30, "America/New_York", now=late + 7200)
        self.assertEqual(ny["tz"], "America/New_York")
        self.assertEqual(ny["today"], "2026-01-01")
        self.assertEqual(ny["days"], [["2026-01-01", 10, 15, 20, 40, 50, 60, 1000]])

    def test_unknown_time_zone_falls_back_to_utc(self):
        for name in ("Not/AZone", "../../etc/passwd", ""):
            self.assertEqual(insights.daily(self.db, "room", 1, name, now=NOW)["tz"], "UTC")


class HistoryCacheTests(unittest.TestCase):
    """history_stats() must give what the plain history() and stats() queries give."""

    def setUp(self):
        self.db = Database(":memory:")
        self.addCleanup(self.db._conn.close)
        self.db.create_node("room", "room", 0)
        rnd = random.Random(7)
        rows = []
        for k in range(3 * 86400 // 37):  # uneven spacing so buckets hold different counts
            ts = NOW - 3 * 86400 + k * 37
            rows.append(("room", ts, round(rnd.uniform(15, 25), 2), None if k % 5 == 0 else round(rnd.uniform(30, 80), 2),
                         round(rnd.uniform(990, 1030), 2) if k % 3 else None))
        self.db.add_readings(rows)

    def assertMatches(self, since, bucket, now):
        points, stats = self.db.history_stats("room", since, bucket, now=now)
        want = self.db.history("room", since, bucket)
        self.assertEqual([p[0] for p in points], [p[0] for p in want])
        for got, exp in zip(points, want):
            for g, x in zip(got[1:], exp[1:]):
                if x is None:
                    self.assertIsNone(g)
                else:
                    self.assertAlmostEqual(g, x, delta=0.011)  # float sums may round the other way
        exp = self.db.stats("room", since)
        self.assertEqual(stats["count"], exp["count"])
        for m in "thp":
            self.assertEqual(stats[m]["min"], exp[m]["min"])
            self.assertEqual(stats[m]["max"], exp[m]["max"])
            self.assertAlmostEqual(stats[m]["avg"], exp[m]["avg"], delta=0.011)

    def test_matches_uncached_queries_as_time_moves_on(self):
        bucket = 2 * 86400 // 320 + 1  # not a divisor of the range, so the first bucket is partial
        for step in range(4):
            now = NOW + step * 1000
            self.db.add_reading("room", now - 1, 21, 50, 1000)  # a live reading lands each time
            with self.subTest(step=step):
                self.assertMatches(now - 2 * 86400, bucket, now)
        self.assertEqual(len(self.db._rollups), 1)

    def test_aligned_range_and_history_changes(self):
        bucket = 600
        since = (NOW - 86400) // bucket * bucket
        self.assertMatches(since, bucket, NOW)
        self.db.purge(NOW - 12 * 3600)  # retention: the cache must forget purged rows
        self.assertMatches(since, bucket, NOW)
        self.db.delete_node("room")
        self.assertEqual(self.db.history_stats("room", since, bucket, now=NOW)[1]["count"], 0)

    def test_cache_is_bounded(self):
        for b in range(100, 100 + db_module.ROLLUP_CACHE_SIZE + 10):
            self.db.history_stats("room", NOW - 86400, b, now=NOW)
        self.assertEqual(len(self.db._rollups), db_module.ROLLUP_CACHE_SIZE)


class OutdoorApiTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        with patch.dict(os.environ, {"DATA_DIR": cls.temp.name}):
            cls.main = importlib.import_module("app.main")

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    async def asyncSetUp(self):
        self.db = Database(":memory:")
        self.addCleanup(self.db._conn.close)
        self.hub = Hub(self.db, "murmur")
        self.sent = []
        self.patches = patch.multiple(self.main, db=self.db, hub=self.hub)
        self.patches.start()
        self.addCleanup(self.patches.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.main.app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        now = time.time()
        await self.hub.handle_state("inside", {"t": 22, "h": 72}, now=now)
        await self.hub.handle_state("garden", {"t": 4, "h": 85}, now=now)

    async def publish(self, topic, payload, retain):
        self.sent.append(topic)

    async def test_outdoor_flag_is_local_and_drives_insights(self):
        self.hub.publisher = self.publish
        r = await self.client.patch("/api/nodes/garden", json={"outdoor": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["node"]["outdoor"])
        self.assertIsNone(r.json()["pushed"])  # never sent to the node
        self.assertEqual(self.db.desired_config("garden"), {})
        self.assertEqual(self.sent, [])

        ins = (await self.client.get("/api/insights")).json()
        self.assertEqual(ins["outdoor"]["nodes"], ["garden"])
        self.assertEqual(ins["nodes"]["inside"]["vent"]["action"], "open")
        self.assertIsNone(ins["nodes"]["garden"]["damp"])
        self.assertIsNone(ins["nodes"]["garden"]["vent"])

        r = await self.client.patch("/api/nodes/garden", json={"outdoor": None})
        self.assertTrue(r.json()["node"]["outdoor"])  # null leaves it unchanged
        await self.client.patch("/api/nodes/garden", json={"outdoor": False})
        self.assertIsNone((await self.client.get("/api/insights")).json()["outdoor"])

    async def test_daily_endpoint(self):
        r = await self.client.get("/api/nodes/inside/daily", params={"tz": "Europe/London", "days": 7})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["tz"], "Europe/London")
        self.assertEqual(r.json()["days"][-1][1:4], [22, 22, 22])
        self.assertEqual((await self.client.get("/api/nodes/nope/daily")).status_code, 404)


class UpgradeTests(unittest.TestCase):
    def test_v1_0_database_gains_every_new_column(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "murmur.db")
            conn = sqlite3.connect(path)
            conn.executescript(V1_0_SCHEMA)
            conn.execute("INSERT INTO nodes (id, name, first_seen) VALUES ('legacy', 'Bedroom', 100)")
            conn.execute("INSERT INTO readings VALUES ('legacy', 100, 21, 40, NULL)")
            conn.commit()
            conn.close()

            db = Database(path)
            node = db.node("legacy")
            self.assertEqual(node["name"], "Bedroom")
            self.assertIsNone(node["battery"])
            self.assertIsNone(node["reported_interval"])
            self.assertEqual((node["n_reports"], node["n_ignored"], node["outdoor"]), (0, 0, 0))
            self.assertEqual(db.stats("legacy", 0)["count"], 1)
            db._conn.close()
            Database(path)._conn.close()  # opening again is a no-op


if __name__ == "__main__":
    unittest.main()
