"""Finding and removing glitches already stored, e.g. ones kept by older versions of the live spike filter."""
import importlib
import os
import tempfile
import unittest
from unittest.mock import patch

import httpx

from app.db import Database
from app.glitches import find_glitches
from app.hub import Hub


def rows(*readings, start=1795920000, step=600):
    """(t, h) pairs -> (rowid, ts, t, h, p) rows ten minutes apart."""
    return [(i + 1, start + i * step, t, h, None) for i, (t, h) in enumerate(readings)]


def flagged(found):
    return [(g["t"], g["h"], g["channels"]) for g in found]


class FindGlitchesTests(unittest.TestCase):
    def test_partial_rows_left_by_the_old_filter(self):
        # From a live export: the old per-channel filter dropped the bad temperature but kept the bad humidity,
        # which is under the live 25-point limit on its own.
        found = find_glitches(rows((20.99, 41.2), (None, 16.7), (20.99, 41.4)))
        self.assertEqual(flagged(found), [(None, 16.7, {"h": 41.2})])

    def test_glitch_repeated_twice_then_back(self):
        found = find_glitches(rows((20.49, 44.4), (None, 19.7), (-1.31, 19.7), (None, 44.3), (20.49, 44.2)))
        self.assertEqual(flagged(found), [(None, 19.7, {"h": 44.4}), (-1.31, 19.7, {"t": 20.49})])

    def test_real_step_change_is_kept(self):
        # Three readings agreeing on the new level make it real, however sudden.
        self.assertEqual(find_glitches(rows((21.0, 40), (12.0, 40), (12.1, 40), (12.2, 40), (12.3, 40))), [])

    def test_small_fast_changes_are_kept(self):
        self.assertEqual(find_glitches(rows((21.0, 40), (21.0, 52), (21.0, 40), (24.9, 40), (21.0, 40))), [])

    def test_unresolved_jump_at_the_end_is_kept(self):
        # Nothing has come after it yet, so it may be the start of a real change.
        self.assertEqual(find_glitches(rows((21.0, 40), (21.0, 40.2), (5.0, 40.1))), [])

    def test_short_real_event_is_kept(self):
        # A shower at 10-minute spacing: fast and brief, but no more than the live filter accepts.
        self.assertEqual(find_glitches(rows((21.0, 55), (21.4, 80), (21.3, 78), (21.1, 58))), [])
        self.assertEqual(find_glitches(rows((21.0, 55), (21.4, 75), (21.1, 58))), [])

    def test_jump_the_live_filter_drops_is_flagged_when_it_comes_back(self):
        found = find_glitches(rows((21.0, 40), (21.0, 40), (21.0, 70), (21.0, 41)))
        self.assertEqual(flagged(found), [(21.0, 70, {"h": 40})])

    def test_half_limit_applies_only_to_reports_missing_a_channel(self):
        self.assertEqual(find_glitches(rows((21.0, 41.2), (21.0, 16.7), (21.0, 41.4))), [])

    def test_change_across_an_outage_is_kept(self):
        # Back after three days somewhere colder, then moved again: the live filter would accept all of it.
        r = rows((21.0, 40), (21.1, 40)) + [(3, 1795920600 + 3 * 86400, 8.0, 40, None), (4, 1795920600 + 3 * 86400 + 600, 21.0, 40, None)]
        self.assertEqual(find_glitches(r, min_gap=1800), [])

    def test_disagreeing_wild_readings_are_not_a_real_change(self):
        found = find_glitches(rows((20.0, 40), (-1.0, 40), (45.0, 40), (3.0, 40), (20.1, 40), (20.0, 40)))
        self.assertEqual([g["t"] for g in found], [-1.0, 45.0, 3.0])

    def test_unconfirmed_readings_before_a_real_change_are_flagged(self):
        found = find_glitches(rows((20.0, 40), (-30.0, 40), (5.0, 40), (5.1, 40), (5.2, 40), (5.1, 40)))
        self.assertEqual([g["t"] for g in found], [-30.0])

    def test_other_channels_still_compared_across_a_missing_one(self):
        found = find_glitches(rows((21.0, 40), (None, 40.1), (2.0, 40.2), (None, 40.1), (21.1, 40)))
        self.assertEqual(flagged(found), [(2.0, 40.2, {"t": 21.0})])


class GlitchApiTests(unittest.IsolatedAsyncioTestCase):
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
        self.hub = Hub(self.db, "home/murmur")
        self.patches = patch.multiple(self.main, db=self.db, hub=self.hub)
        self.patches.start()
        self.addCleanup(self.patches.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.main.app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.db.create_node("test", "Test", 1795920000)
        self.db.add_readings([("test", ts, t, h, p) for _, ts, t, h, p in rows(
            (20.99, 41.2), (None, 16.7), (20.99, 41.4), (20.9, 41.5), (-1.31, 41.4), (20.9, 41.6))])

    def stored(self):
        return [(r["t"], r["h"]) for r in self.db._all("SELECT t, h FROM readings ORDER BY ts")]

    async def test_scan_then_remove_reviewed_glitches(self):
        scan = (await self.client.get("/api/nodes/test/glitches")).json()
        self.assertEqual(scan["count"], 2)
        self.assertEqual([r["channels"] for r in scan["readings"]], [{"h": 41.2}, {"t": 20.9}])
        # history caches must not keep serving the removed readings
        self.assertEqual(self.db.history_stats("test", 1795920000, 600, 1795930000)[1]["h"]["min"], 16.7)

        res = await self.client.post("/api/nodes/test/glitches/remove", json={"ts": scan["ts"]})
        self.assertEqual(res.json(), {"removed": 2})
        self.assertEqual(self.stored(), [(20.99, 41.2), (20.99, 41.4), (20.9, 41.5), (20.9, 41.6)])
        self.assertEqual(self.db.history_stats("test", 1795920000, 600, 1795930000)[1]["h"]["min"], 41.2)

    async def test_only_reviewed_readings_are_removed(self):
        scan = (await self.client.get("/api/nodes/test/glitches")).json()
        res = await self.client.post("/api/nodes/test/glitches/remove", json={"ts": scan["ts"][:1]})
        self.assertEqual(res.json(), {"removed": 1})
        self.assertIn((-1.31, 41.4), self.stored())
        # a reviewed time that is not a glitch is left alone
        res = await self.client.post("/api/nodes/test/glitches/remove", json={"ts": [1795920000]})
        self.assertEqual(res.json(), {"removed": 0})

    async def test_scan_is_capped_at_what_one_removal_accepts(self):
        with patch.object(self.main, "GLITCH_SCAN_MAX", 1):
            scan = (await self.client.get("/api/nodes/test/glitches")).json()
        self.assertEqual((scan["count"], scan["more"], len(scan["ts"])), (1, True, 1))

    async def test_unknown_node(self):
        self.assertEqual((await self.client.get("/api/nodes/nope/glitches")).status_code, 404)
