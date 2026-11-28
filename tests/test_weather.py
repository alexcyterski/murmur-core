"""Checks for the online weather fallback and the insights setting. Nothing here touches the network."""
import importlib
import os
import tempfile
import time
import unittest
from unittest.mock import patch

import httpx

from app import insights, weather as wx
from app.db import Database
from app.hub import Hub

ON = {"insights": True, "weather": True, "weather_place": "Testville", "weather_lat": 51.5074, "weather_lon": -0.1278}


def view(node_id, t, h, outdoor=False, online=True):
    return {"id": node_id, "outdoor": outdoor, "online": online, "interval": 30, "last": {"t": t, "h": h}}


class FakeFetch:
    def __init__(self, t=4.0, h=85.0, ts=None, fail=None):
        self.calls = []
        self.t, self.h, self.ts, self.fail = t, h, ts, fail

    def __call__(self, url, params):
        self.calls.append((url, dict(params)))
        if self.fail:
            raise self.fail
        if "past_days" in params:
            step = 900 if "minutely_15" in params else 3600
            series = "minutely_15" if step == 900 else "hourly"
            end = (int(time.time()) // step + 24 * 3600 // step) * step  # includes forecast hours
            times = list(range(end - params["past_days"] * 86400 - 86400, end, step))
            return {series: {
                "time": times,
                "temperature_2m": [10.0 + (i % 7) for i in range(len(times))],
                "relative_humidity_2m": [80 for _ in times],
                "surface_pressure": [None if i % 2 else 1000.5 for i in range(len(times))],
            }}
        if url == wx.GEOCODE_URL:
            return {"results": [
                {"name": "London", "admin1": "England", "country": "United Kingdom", "latitude": 51.50853, "longitude": -0.12574},
                {"name": "Monaco", "admin1": "Monaco", "country": "Monaco", "latitude": 43.73, "longitude": 7.42},
                {"name": "broken"},
            ]}
        return {"current": {"time": self.ts or int(time.time()), "temperature_2m": self.t, "relative_humidity_2m": self.h}}


class WeatherTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = Database(":memory:")
        self.addCleanup(self.db._conn.close)
        self.fetch = FakeFetch()
        self.w = wx.Weather(self.db, fetch=self.fetch)

    def test_only_asks_when_switched_on_set_up_and_needed(self):
        self.assertEqual(self.w.wanted(ON, []), (51.51, -0.13))  # rounded to ~1 km
        self.assertIsNone(self.w.wanted({**ON, "insights": False}, []))
        self.assertIsNone(self.w.wanted({**ON, "weather": False}, []))
        self.assertIsNone(self.w.wanted({**ON, "weather_lat": None}, []))
        self.assertIsNone(self.w.wanted(ON, [view("garden", 5, 80, outdoor=True)]))  # a real outdoor node wins
        # an outdoor node that is offline doesn't count
        self.assertIsNotNone(self.w.wanted(ON, [view("garden", 5, 80, outdoor=True, online=False)]))

    async def test_refresh_sends_rounded_coordinates_only(self):
        await self.w.refresh(51.51, -0.13)
        url, params = self.fetch.calls[0]
        self.assertEqual(url, wx.FORECAST_URL)
        self.assertEqual((params["latitude"], params["longitude"]), (51.51, -0.13))
        self.assertEqual(set(params), {"latitude", "longitude", "current", "timeformat"})
        ref = self.w.reference(ON)
        self.assertEqual((ref["t"], ref["h"], ref["source"], ref["place"]), (4.0, 85.0, "weather", "Testville"))
        self.assertAlmostEqual(ref["ah"], insights.absolute_humidity(4, 85), places=2)

    async def test_reference_is_dropped_when_stale_moved_or_switched_off(self):
        self.fetch.ts = int(time.time()) - wx.STALE - 60
        await self.w.refresh(51.51, -0.13)
        self.assertIsNone(self.w.reference(ON))
        self.fetch.ts = None
        await self.w.refresh(51.51, -0.13)
        self.assertIsNone(self.w.reference({**ON, "weather_lat": 48.85}))  # a different place
        self.assertIsNone(self.w.reference({**ON, "weather": False}))
        self.assertIsNotNone(self.w.reference(ON))

    async def test_rejects_bad_responses(self):
        self.fetch.t = 500
        with self.assertRaises(ValueError):
            await self.w.refresh(1, 1)
        self.w.fetch = lambda url, params: {"oops": True}
        with self.assertRaises(ValueError):
            await self.w.refresh(1, 1)
        self.assertIsNone(self.w.current)

    async def test_tick_refreshes_on_schedule_and_backs_off_after_errors(self):
        self.db.save_settings(ON)
        await self.w.tick([])
        await self.w.tick([])  # fresh: no second request
        self.assertEqual(len(self.fetch.calls), 1)

        self.w.current["fetched"] -= wx.REFRESH
        self.fetch.fail = OSError("network is unreachable")
        await self.w.tick([])
        self.assertEqual(self.w.error, "network is unreachable")
        await self.w.tick([])  # waits RETRY before trying again
        self.assertEqual(len(self.fetch.calls), 2)
        self.assertIsNotNone(self.w.reference(ON))  # the last good reading is kept until stale

        self.fetch.fail = None
        self.w.wake()  # e.g. the user picked a new place
        await self.w.tick([])
        self.assertIsNone(self.w.error)
        self.assertEqual(len(self.fetch.calls), 3)

        await self.w.tick([view("garden", 5, 80, outdoor=True)])
        self.w.current["fetched"] -= wx.REFRESH
        await self.w.tick([view("garden", 5, 80, outdoor=True)])
        self.assertEqual(len(self.fetch.calls), 3)  # not needed while an outdoor node reports

    async def test_history_for_compare(self):
        now = int(time.time())
        day = await self.w.history(ON, 86400, now=now)
        _, params = self.fetch.calls[-1]
        self.assertIn("minutely_15", params)  # short ranges get 15-minute steps
        self.assertEqual((params["latitude"], params["longitude"], params["past_days"]), (51.51, -0.13, 2))
        self.assertEqual(day["bucket"], 900)
        self.assertTrue(all(now - 86400 <= p[0] <= now for p in day["points"]))  # no forecast, nothing older
        self.assertGreater(len(day["points"]), 90)
        self.assertEqual(day["stats"]["h"], {"min": 80, "avg": 80, "max": 80})
        self.assertEqual(day["stats"]["p"]["min"], 1000.5)  # gaps in one variable don't break the others

        await self.w.history(ON, 3600, now=now)
        self.assertEqual(len(self.fetch.calls), 1)  # served from the cache
        month = await self.w.history(ON, 30 * 86400, now=now)
        self.assertEqual(month["bucket"], 3600)
        self.assertEqual(self.fetch.calls[-1][1]["past_days"], 31)
        await self.w.history(ON, 90 * 86400, now=now)
        self.assertEqual(self.fetch.calls[-1][1]["past_days"], 91)  # needs more days: fetched again
        await self.w.history(ON, 7 * 86400, now=now)
        self.assertEqual(len(self.fetch.calls), 3)

        with self.assertRaises(LookupError):
            await self.w.history({**ON, "weather": False}, 86400)

    async def test_place_search_labels_and_rounds(self):
        results = await self.w.search("lon")
        self.assertEqual(results, [
            {"label": "London, England, United Kingdom", "lat": 51.51, "lon": -0.13},
            {"label": "Monaco", "lat": 43.73, "lon": 7.42},
        ])

    def test_outdoor_nodes_beat_the_weather_feed(self):
        fallback = {"t": 30.0, "h": 90.0, "ah": 27.3, "nodes": [], "source": "weather"}
        views = [view("room", 22, 70), view("garden", 4, 85, outdoor=True)]
        out = insights.compute(self.db, views, fallback=fallback)
        self.assertEqual(out["outdoor"]["source"], "nodes")
        self.assertEqual(out["nodes"]["room"]["vent"]["action"], "open")
        out = insights.compute(self.db, views[:1], fallback=fallback)
        self.assertEqual(out["outdoor"]["source"], "weather")
        self.assertEqual(out["nodes"]["room"]["vent"]["action"], "closed")


class WeatherApiTests(unittest.IsolatedAsyncioTestCase):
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
        self.fetch = FakeFetch(t=5.0, h=80.0)
        self.weather = wx.Weather(self.db, fetch=self.fetch)
        self.patches = patch.multiple(self.main, db=self.db, hub=self.hub, weather=self.weather)
        self.patches.start()
        self.addCleanup(self.patches.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.main.app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        await self.hub.handle_state("inside", {"t": 22, "h": 72}, now=time.time())

    async def test_weather_feeds_ventilation_when_no_node_is_outdoors(self):
        ins = (await self.client.get("/api/insights")).json()
        self.assertTrue(ins["enabled"])
        self.assertIsNone(ins["outdoor"])  # off by default: nothing fetched
        self.assertEqual(self.fetch.calls, [])

        r = await self.client.put("/api/settings", json={"weather": True, "weather_place": "  Testville ",
                                                          "weather_lat": 51.50853, "weather_lon": -0.12574})
        self.assertEqual(r.status_code, 200, r.text)
        s = r.json()
        self.assertEqual((s["weather_lat"], s["weather_lon"], s["weather_place"]), (51.51, -0.13, "Testville"))

        await self.weather.tick(self.hub.views())
        ins = (await self.client.get("/api/insights")).json()
        self.assertEqual(ins["outdoor"]["source"], "weather")
        self.assertEqual(ins["outdoor"]["place"], "Testville")
        self.assertEqual(ins["nodes"]["inside"]["vent"]["action"], "open")
        status = (await self.client.get("/api/weather")).json()
        self.assertTrue(status["enabled"])
        self.assertEqual(status["current"]["t"], 5.0)

    async def test_insights_can_be_switched_off(self):
        await self.client.put("/api/settings", json={"insights": False})
        ins = (await self.client.get("/api/insights")).json()
        self.assertEqual(ins, {"enabled": False, "generated": ins["generated"], "outdoor": None, "nodes": {}})
        await self.client.put("/api/settings", json={"insights": True})
        self.assertIn("inside", (await self.client.get("/api/insights")).json()["nodes"])

    async def test_place_search_endpoint(self):
        r = await self.client.get("/api/weather/places", params={"q": "London"})
        self.assertEqual(r.json()["results"][0]["label"], "London, England, United Kingdom")
        self.assertEqual((await self.client.get("/api/weather/places", params={"q": "L"})).status_code, 422)
        self.fetch.fail = OSError("offline")
        self.assertEqual((await self.client.get("/api/weather/places", params={"q": "London"})).status_code, 502)

    async def test_history_endpoint(self):
        self.assertEqual((await self.client.get("/api/weather/history")).status_code, 404)  # off by default
        self.assertEqual(self.fetch.calls, [])
        await self.client.put("/api/settings", json={k: v for k, v in ON.items() if k != "insights"})
        r = await self.client.get("/api/weather/history", params={"range": "7d"})
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual((body["range"], body["bucket"], body["place"]), ("7d", 3600, "Testville"))
        self.assertEqual(len(body["points"][0]), 4)  # [ts, t, h, p] like a node's history
        self.assertEqual((await self.client.get("/api/weather/history", params={"range": "2w"})).status_code, 400)
        self.weather._history.clear()
        self.fetch.fail = OSError("offline")
        self.assertEqual((await self.client.get("/api/weather/history")).status_code, 502)

    async def test_bad_coordinates_are_rejected(self):
        r = await self.client.put("/api/settings", json={"weather_lat": 123})
        self.assertEqual(r.status_code, 422)


if __name__ == "__main__":
    unittest.main()
