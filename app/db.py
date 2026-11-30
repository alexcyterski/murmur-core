"""SQLite persistence for nodes, readings and settings."""
from __future__ import annotations

import bisect
import json
import os
import sqlite3
import threading
import time
from collections import OrderedDict
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS nodes (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    location    TEXT NOT NULL DEFAULT '',
    sensor      TEXT,
    fw          TEXT,
    ip          TEXT,
    mac         TEXT,
    model       TEXT,
    interval    INTEGER,
    led         INTEGER NOT NULL DEFAULT 1,
    battery     INTEGER,
    reported_interval INTEGER,
    rssi        INTEGER,
    uptime      INTEGER,
    status      TEXT NOT NULL DEFAULT 'unknown',
    error       TEXT,
    first_seen  REAL,
    last_seen   REAL,
    t_off       REAL NOT NULL DEFAULT 0,
    h_off       REAL NOT NULL DEFAULT 0,
    p_off       REAL NOT NULL DEFAULT 0,
    t_min       REAL,
    t_max       REAL,
    h_min       REAL,
    h_max       REAL,
    last_t      REAL,
    last_h      REAL,
    last_p      REAL,
    last_ts     REAL,
    last_stored INTEGER,
    n_reports   INTEGER NOT NULL DEFAULT 0,
    n_ignored   INTEGER NOT NULL DEFAULT 0,
    outdoor     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS readings (
    node_id TEXT    NOT NULL,
    ts      INTEGER NOT NULL,
    t       REAL,
    h       REAL,
    p       REAL
);
CREATE INDEX IF NOT EXISTS idx_readings_node_ts ON readings (node_id, ts);
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_config (
    node_id TEXT PRIMARY KEY,
    desired TEXT NOT NULL
);
"""

DEFAULT_SETTINGS: dict = {
    "temp_unit": "C",          # C | F
    "pressure_unit": "hPa",    # hPa | inHg | mmHg | kPa
    "theme": "dark",           # dark | light | system
    "accent": "#3e6ae1",
    "time_format": "24h",      # 24h | 12h
    "spark_range": "6h",       # sparkline window on dashboard cards
    "sort_by": "name",         # name | location | temperature | recent
    "retention_days": 90,      # 0 = keep forever
    "resolution": 0,           # min seconds between stored points (0 = store every reading)
    "offline_after": 180,      # seconds without data before a node is considered offline
    "insights": True,          # pressure trend, damp risk and ventilation advice
    "weather": False,          # fetch outside conditions online when no node is outdoors
    "weather_place": "",       # label of the chosen place, for display
    "weather_lat": None,       # rounded to ~1 km before it is stored
    "weather_lon": None,
}

NODE_COLUMNS = {
    "name", "location", "sensor", "fw", "ip", "mac", "model", "interval", "led", "battery", "reported_interval", "rssi",
    "uptime", "status", "error", "first_seen", "last_seen", "t_off", "h_off", "p_off",
    "t_min", "t_max", "h_min", "h_max", "last_t", "last_h", "last_p", "last_ts", "last_stored",
    "n_reports", "n_ignored", "outdoor",
}

# Columns added after the first release. CREATE TABLE IF NOT EXISTS leaves existing
# tables alone, so each one is added here if an older database is missing it.
MIGRATIONS = [
    ("nodes", "battery", "INTEGER"),
    ("nodes", "reported_interval", "INTEGER"),
    ("nodes", "n_reports", "INTEGER NOT NULL DEFAULT 0"),
    ("nodes", "n_ignored", "INTEGER NOT NULL DEFAULT 0"),
    ("nodes", "outdoor", "INTEGER NOT NULL DEFAULT 0"),
]

METRIC_COLUMNS = {"t", "h", "p"}

ROLLUP_CACHE_SIZE = 64      # (node, bucket size) pairs; a 2000-point entry is ~0.5 MB at most
_FOREVER = 1 << 62


class Database:
    def __init__(self, path: str):
        self.path = path
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        # Bumped whenever past readings change (purge, delete, bulk insert), so caches
        # built from history know to start over. Live inserts only append.
        self.history_version = 0
        self._rollups: OrderedDict[tuple[str, int], dict] = OrderedDict()  # see history_stats
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._conn.executescript(SCHEMA)
            self._migrate()

    def _migrate(self) -> None:
        for table, column, decl in MIGRATIONS:
            cols = {r["name"] for r in self._conn.execute(f"PRAGMA table_info({table})")}
            if column not in cols:
                self._conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")

    # -- primitives -------------------------------------------------------
    def _all(self, sql: str, args=()) -> list[sqlite3.Row]:
        with self._lock:
            return self._conn.execute(sql, args).fetchall()

    def _one(self, sql: str, args=()) -> sqlite3.Row | None:
        with self._lock:
            return self._conn.execute(sql, args).fetchone()

    def _exec(self, sql: str, args=()) -> None:
        with self._lock:
            self._conn.execute(sql, args)

    # -- nodes ------------------------------------------------------------
    def nodes(self) -> list[dict]:
        return [dict(r) for r in self._all("SELECT * FROM nodes ORDER BY name COLLATE NOCASE")]

    def node(self, node_id: str) -> dict | None:
        row = self._one("SELECT * FROM nodes WHERE id = ?", (node_id,))
        return dict(row) if row else None

    def create_node(self, node_id: str, name: str, now: float) -> None:
        self._exec(
            "INSERT OR IGNORE INTO nodes (id, name, first_seen) VALUES (?, ?, ?)",
            (node_id, name, now),
        )

    def update_node(self, node_id: str, **fields) -> None:
        cols = [c for c in fields if c in NODE_COLUMNS]
        if not cols:
            return
        sql = f"UPDATE nodes SET {', '.join(f'{c} = ?' for c in cols)} WHERE id = ?"
        self._exec(sql, [fields[c] for c in cols] + [node_id])

    def delete_node(self, node_id: str) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM node_config WHERE node_id = ?", (node_id,))
            self._conn.execute("DELETE FROM readings WHERE node_id = ?", (node_id,))
            self._conn.execute("DELETE FROM nodes WHERE id = ?", (node_id,))
            self.history_version += 1

    def desired_config(self, node_id: str) -> dict:
        row = self._one("SELECT desired FROM node_config WHERE node_id = ?", (node_id,))
        return json.loads(row[0]) if row else {}

    def patch_node(self, node_id: str, **fields) -> None:
        """Save dashboard edits and their MQTT overrides together, before publishing."""
        overrides = {k: v for k, v in fields.items() if k in ("name", "interval", "led", "battery")}
        with self._lock:
            self._conn.execute("BEGIN")
            try:
                if overrides:
                    desired = {**self.desired_config(node_id), **overrides}
                    for key in ("led", "battery"):
                        if key in desired:
                            desired[key] = bool(desired[key])
                    self._conn.execute(
                        "INSERT INTO node_config (node_id, desired) VALUES (?, ?) "
                        "ON CONFLICT(node_id) DO UPDATE SET desired = excluded.desired",
                        (node_id, json.dumps(desired)),
                    )
                self.update_node(node_id, **fields)
                self._conn.execute("COMMIT")
            except Exception:
                self._conn.execute("ROLLBACK")
                raise

    # -- readings ---------------------------------------------------------
    def add_reading(self, node_id: str, ts: int, t, h, p) -> None:
        self._exec(
            "INSERT INTO readings (node_id, ts, t, h, p) VALUES (?, ?, ?, ?, ?)",
            (node_id, ts, t, h, p),
        )

    def add_readings(self, rows: list[tuple]) -> None:
        with self._lock:
            self._conn.execute("BEGIN")
            self._conn.executemany(
                "INSERT INTO readings (node_id, ts, t, h, p) VALUES (?, ?, ?, ?, ?)", rows
            )
            self._conn.execute("COMMIT")
            self.history_version += 1

    def history(self, node_id: str, since: int, bucket: int) -> list[list]:
        rows = self._all(
            """
            SELECT (ts / ?) * ? AS b, AVG(t), AVG(h), AVG(p)
            FROM readings WHERE node_id = ? AND ts >= ?
            GROUP BY b ORDER BY b
            """,
            (bucket, bucket, node_id, since),
        )
        return [[r[0], _r(r[1]), _r(r[2]), _r(r[3])] for r in rows]

    def stats(self, node_id: str, since: int) -> dict:
        r = self._one(
            """
            SELECT COUNT(*), MIN(t), AVG(t), MAX(t), MIN(h), AVG(h), MAX(h), MIN(p), AVG(p), MAX(p)
            FROM readings WHERE node_id = ? AND ts >= ?
            """,
            (node_id, since),
        )
        def trio(i):
            return {"min": _r(r[i]), "avg": _r(r[i + 1]), "max": _r(r[i + 2])}
        return {"count": r[0], "t": trio(1), "h": trio(4), "p": trio(7)}

    def window_avg(self, node_id: str, col: str, start: int, end: int) -> tuple[int, float | None]:
        """Number of readings and the mean of one metric between two timestamps."""
        if col not in METRIC_COLUMNS:
            raise ValueError(col)
        r = self._one(
            f"SELECT COUNT({col}), AVG({col}) FROM readings WHERE node_id = ? AND ts >= ? AND ts < ?",
            (node_id, start, end),
        )
        return r[0], r[1]

    def time_at_or_above(self, node_id: str, col: str, start: int, end: int,
                         threshold: float, max_gap: int) -> tuple[int, int]:
        """Seconds covered by readings of one metric between two timestamps, and how
        many of those it was at or above a threshold. Each reading holds until the next
        one, for at most max_gap seconds, so slow and fast nodes are weighted alike."""
        if col not in METRIC_COLUMNS:
            raise ValueError(col)
        r = self._one(
            f"""
            WITH r AS (
                SELECT {col} AS v, MIN(COALESCE(LEAD(ts) OVER (ORDER BY ts), ?), ts + ?) - ts AS dur
                FROM readings WHERE node_id = ? AND ts >= ? AND ts < ? AND {col} IS NOT NULL
            )
            SELECT COALESCE(SUM(dur), 0), COALESCE(SUM(CASE WHEN v >= ? THEN dur ELSE 0 END), 0) FROM r
            """,
            (end, max_gap, node_id, start, end, threshold),
        )
        return r[0], r[1]

    def aggregates(self, node_id: str, since: int, bucket: int, until: int | None = None) -> list[tuple]:
        """Per bucket: (start, rows, then count, sum, min, max for each of t, h and p).
        Totals rather than averages, so buckets can be merged into bigger spans exactly."""
        rows = self._all(
            """
            SELECT (ts / ?) * ?, COUNT(*),
                   COUNT(t), SUM(t), MIN(t), MAX(t),
                   COUNT(h), SUM(h), MIN(h), MAX(h),
                   COUNT(p), SUM(p), MIN(p), MAX(p)
            FROM readings WHERE node_id = ? AND ts >= ? AND ts < ?
            GROUP BY ts / ? ORDER BY 1
            """,
            (bucket, bucket, node_id, since, _FOREVER if until is None else until, bucket),
        )
        return [tuple(r) for r in rows]

    def history_stats(self, node_id: str, since: int, bucket: int, now: int | None = None) -> tuple[list[list], dict]:
        """history() and stats() together, from cached bucket totals.

        A long range reads every stored row, which takes a second or more on a busy
        node while holding the lock that live readings wait on. Buckets that have
        closed never change, so they are kept per (node, bucket size); each call only
        reads the partial bucket at the start of the range and the one still filling.
        """
        live_start = int(now or time.time()) // bucket * bucket
        first_full = -(-since // bucket) * bucket  # ceil
        with self._lock:
            head = self.aggregates(node_id, since, bucket, min(first_full, live_start)) if since < first_full else []
            middle = self._closed_buckets(node_id, bucket, first_full, live_start) if first_full < live_start else []
            tail = self.aggregates(node_id, max(since, live_start), bucket)
        rows = head + middle + tail

        # row: (start, rows, then count, sum, min, max for t at 2, h at 6, p at 10)
        points = [[r[0], _avg(r[3], r[2]), _avg(r[7], r[6]), _avg(r[11], r[10])] for r in rows]
        total = [sum(r[1] for r in rows)]
        for i in (2, 6, 10):  # count column of t, h, p
            n = sum(r[i] for r in rows)
            s = sum(r[i + 1] for r in rows if r[i])
            lo = min((r[i + 2] for r in rows if r[i]), default=None)
            hi = max((r[i + 3] for r in rows if r[i]), default=None)
            total.append({"min": _r(lo), "avg": _avg(s, n), "max": _r(hi)})
        return points, {"count": total[0], "t": total[1], "h": total[2], "p": total[3]}

    def _closed_buckets(self, node_id: str, bucket: int, start: int, end: int) -> list[tuple]:
        """Bucket totals in [start, end), where end is the start of the bucket still filling."""
        key = (node_id, bucket)
        e = self._rollups.get(key)
        if e is None or e["version"] != self.history_version or e["start"] > start or e["through"] > end:
            e = {"version": self.history_version, "start": start, "through": start, "rows": []}
        if e["through"] < end:
            e["rows"].extend(self.aggregates(node_id, e["through"], bucket, end))
            e["through"] = end
        if e["start"] < start:  # the range has moved on; drop what fell off the front
            e["rows"] = e["rows"][bisect.bisect_left(e["rows"], (start,)):]
            e["start"] = start
        self._rollups[key] = e
        self._rollups.move_to_end(key)
        while len(self._rollups) > ROLLUP_CACHE_SIZE:
            self._rollups.popitem(last=False)
        return list(e["rows"])

    def iter_readings(self, node_id: str, since: int):
        with self._lock:
            rows = self._conn.execute(
                "SELECT ts, t, h, p FROM readings WHERE node_id = ? AND ts >= ? ORDER BY ts",
                (node_id, since),
            ).fetchall()
        yield from rows

    def iter_reading_rows(self, node_id: str, chunk: int = 20_000):
        """Every stored reading of a node as (rowid, ts, t, h, p), oldest first. Read in chunks so a long
        history neither sits in memory at once nor holds the lock that live readings wait on."""
        after = (-1, -1)
        while True:
            with self._lock:
                rows = self._conn.execute(
                    "SELECT rowid, ts, t, h, p FROM readings WHERE node_id = ? AND (ts, rowid) > (?, ?)"
                    " ORDER BY ts, rowid LIMIT ?",
                    (node_id, after[0], after[1], chunk),
                ).fetchall()
            yield from (tuple(r) for r in rows)
            if len(rows) < chunk:
                return
            after = (rows[-1]["ts"], rows[-1]["rowid"])

    def delete_reading_rows(self, node_id: str, rowids: list[int]) -> int:
        with self._lock:
            self._conn.execute("BEGIN")
            removed = 0
            try:
                for i in range(0, len(rowids), 500):
                    part = rowids[i:i + 500]
                    cur = self._conn.execute(
                        f"DELETE FROM readings WHERE node_id = ? AND rowid IN ({','.join('?' * len(part))})",
                        (node_id, *part),
                    )
                    removed += cur.rowcount
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
            self._conn.execute("COMMIT")
            if removed:
                self.history_version += 1
            return removed

    def purge(self, before: int) -> int:
        with self._lock:
            cur = self._conn.execute("DELETE FROM readings WHERE ts < ?", (before,))
            if cur.rowcount:
                self.history_version += 1
            return cur.rowcount

    def summary(self) -> dict:
        r = self._one("SELECT COUNT(*), MIN(ts) FROM readings")
        size = 0
        for suffix in ("", "-wal"):
            try:
                size += os.path.getsize(self.path + suffix)
            except OSError:
                pass
        return {"readings": r[0], "oldest": r[1], "db_bytes": size}

    # -- settings ---------------------------------------------------------
    def settings(self) -> dict:
        out = dict(DEFAULT_SETTINGS)
        for row in self._all("SELECT key, value FROM settings"):
            if row["key"] in DEFAULT_SETTINGS:
                out[row["key"]] = json.loads(row["value"])
        return out

    def save_settings(self, values: dict) -> dict:
        with self._lock:
            for k, v in values.items():
                if k in DEFAULT_SETTINGS:
                    self._conn.execute(
                        "INSERT INTO settings (key, value) VALUES (?, ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (k, json.dumps(v)),
                    )
        return self.settings()


def _r(v, nd: int = 2):
    return None if v is None else round(v, nd)


def _avg(total, n):
    return _r(total / n) if n else None
