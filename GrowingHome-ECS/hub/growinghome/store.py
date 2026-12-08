"""SQLite 存储：时序读数、事件、计划、喂食、健康巡检、龟档案、设备日志、计数器。"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS telemetry (ts REAL NOT NULL, key TEXT NOT NULL, value REAL);
CREATE INDEX IF NOT EXISTS idx_tel_key_ts ON telemetry(key, ts);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, level TEXT NOT NULL,
  code TEXT NOT NULL, message TEXT NOT NULL, data TEXT);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS plans (
  date TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL,
  plan TEXT NOT NULL, raw TEXT, adjustments TEXT, created_at REAL NOT NULL, approved_at REAL);
CREATE TABLE IF NOT EXISTS feedings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, units INTEGER NOT NULL,
  food TEXT, source TEXT, plan_slot TEXT, result TEXT, eaten_ratio REAL);
CREATE TABLE IF NOT EXISTS health_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, risk TEXT NOT NULL,
  summary TEXT, result TEXT, image_path TEXT);
CREATE TABLE IF NOT EXISTS turtles (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, species TEXT, sex TEXT,
  acquired TEXT, notes TEXT);
CREATE TABLE IF NOT EXISTS measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, turtle_id INTEGER NOT NULL,
  weight_g REAL, shell_mm REAL, source TEXT);
CREATE TABLE IF NOT EXISTS device_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, device TEXT NOT NULL,
  state INTEGER NOT NULL, reason TEXT);
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, kind TEXT NOT NULL, value TEXT);
CREATE INDEX IF NOT EXISTS idx_obs_kind_ts ON observations(kind, ts);
CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value REAL NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


class Store:
    def __init__(self, path: str | Path):
        path = Path(path)
        if str(path) != ":memory:":
            path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        with self._lock:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.executescript(SCHEMA)
            self._db.commit()

    # ---------- 通用 ----------
    def _exec(self, sql: str, args: tuple = ()) -> sqlite3.Cursor:
        with self._lock:
            cur = self._db.execute(sql, args)
            self._db.commit()
            return cur

    def _all(self, sql: str, args: tuple = ()) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, args).fetchall()]

    def _one(self, sql: str, args: tuple = ()) -> dict | None:
        rows = self._all(sql, args)
        return rows[0] if rows else None

    # ---------- 时序 ----------
    def add_telemetry(self, ts: float, values: dict[str, Any]) -> None:
        rows = []
        for k, v in values.items():
            if isinstance(v, (int, float)) and v == v:  # bool 也是 int；v == v 去掉 NaN
                rows.append((ts, k, float(v)))
        if not rows:
            return
        with self._lock:
            self._db.executemany("INSERT INTO telemetry(ts,key,value) VALUES (?,?,?)", rows)
            self._db.commit()

    def series(self, key: str, since: float, until: float | None = None, bucket_s: int = 300) -> list[dict]:
        until = until if until is not None else 1e12
        return self._all(
            "SELECT CAST(ts / ? AS INTEGER) * ? AS t, AVG(value) AS v, MIN(value) AS lo, MAX(value) AS hi "
            "FROM telemetry WHERE key=? AND ts BETWEEN ? AND ? GROUP BY CAST(ts / ? AS INTEGER) ORDER BY t",
            (bucket_s, bucket_s, key, since, until, bucket_s),
        )

    def stats(self, key: str, since: float, until: float | None = None) -> dict | None:
        until = until if until is not None else 1e12
        row = self._one(
            "SELECT COUNT(*) n, AVG(value) avg, MIN(value) min, MAX(value) max FROM telemetry "
            "WHERE key=? AND ts BETWEEN ? AND ?",
            (key, since, until),
        )
        return row if row and row["n"] else None

    # ---------- 事件 ----------
    def add_event(self, level: str, code: str, message: str, data: dict | None = None, ts: float | None = None) -> int:
        cur = self._exec(
            "INSERT INTO events(ts,level,code,message,data) VALUES (?,?,?,?,?)",
            (ts or time.time(), level, code, message, json.dumps(data, ensure_ascii=False) if data else None),
        )
        return int(cur.lastrowid)

    def events(self, limit: int = 50, since: float = 0, min_level: str | None = None) -> list[dict]:
        rows = self._all("SELECT * FROM events WHERE ts>=? ORDER BY ts DESC LIMIT ?", (since, limit))
        order = {"info": 0, "warning": 1, "critical": 2}
        if min_level:
            rows = [r for r in rows if order.get(r["level"], 0) >= order.get(min_level, 0)]
        for r in rows:
            r["data"] = json.loads(r["data"]) if r["data"] else None
        return rows

    # ---------- 计划 ----------
    def save_plan(self, date: str, plan: dict, status: str, source: str, raw: Any = None, adjustments: list | None = None) -> None:
        self._exec(
            "INSERT OR REPLACE INTO plans(date,status,source,plan,raw,adjustments,created_at,approved_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (
                date,
                status,
                source,
                json.dumps(plan, ensure_ascii=False),
                json.dumps(raw, ensure_ascii=False) if raw is not None else None,
                json.dumps(adjustments or [], ensure_ascii=False),
                time.time(),
                time.time() if status == "active" else None,
            ),
        )

    def get_plan(self, date: str) -> dict | None:
        row = self._one("SELECT * FROM plans WHERE date=?", (date,))
        if not row:
            return None
        row["plan"] = json.loads(row["plan"])
        row["raw"] = json.loads(row["raw"]) if row["raw"] else None
        row["adjustments"] = json.loads(row["adjustments"]) if row["adjustments"] else []
        return row

    def latest_active_plan(self, before_date: str) -> dict | None:
        row = self._one(
            "SELECT date FROM plans WHERE status='active' AND date<? ORDER BY date DESC LIMIT 1", (before_date,)
        )
        return self.get_plan(row["date"]) if row else None

    def set_plan_status(self, date: str, status: str) -> None:
        self._exec(
            "UPDATE plans SET status=?, approved_at=? WHERE date=?",
            (status, time.time() if status == "active" else None, date),
        )

    def recent_plans(self, limit: int = 7) -> list[dict]:
        rows = self._all("SELECT date FROM plans ORDER BY date DESC LIMIT ?", (limit,))
        return [p for p in (self.get_plan(r["date"]) for r in rows) if p]

    # ---------- 喂食 ----------
    def add_feeding(self, ts: float, units: int, food: str, source: str, plan_slot: str | None = None) -> int:
        cur = self._exec(
            "INSERT INTO feedings(ts,units,food,source,plan_slot) VALUES (?,?,?,?,?)",
            (ts, units, food, source, plan_slot),
        )
        return int(cur.lastrowid)

    def update_feeding_result(self, feeding_id: int, result: str, eaten_ratio: float | None) -> None:
        self._exec("UPDATE feedings SET result=?, eaten_ratio=? WHERE id=?", (result, eaten_ratio, feeding_id))

    def feedings(self, since: float, until: float | None = None) -> list[dict]:
        return self._all(
            "SELECT * FROM feedings WHERE ts BETWEEN ? AND ? ORDER BY ts DESC", (since, until if until is not None else 1e12)
        )

    # ---------- 健康 ----------
    def add_health_check(self, ts: float, risk: str, summary: str, result: dict, image_path: str | None) -> int:
        cur = self._exec(
            "INSERT INTO health_checks(ts,risk,summary,result,image_path) VALUES (?,?,?,?,?)",
            (ts, risk, summary, json.dumps(result, ensure_ascii=False), image_path),
        )
        return int(cur.lastrowid)

    def health_checks(self, limit: int = 20) -> list[dict]:
        rows = self._all("SELECT * FROM health_checks ORDER BY ts DESC LIMIT ?", (limit,))
        for r in rows:
            r["result"] = json.loads(r["result"]) if r["result"] else None
        return rows

    # ---------- 龟档案 ----------
    def turtles(self) -> list[dict]:
        rows = self._all("SELECT * FROM turtles ORDER BY id")
        for t in rows:
            m = self._one(
                "SELECT weight_g, shell_mm, ts FROM measurements WHERE turtle_id=? ORDER BY ts DESC LIMIT 1", (t["id"],)
            )
            t["weight_g"] = m["weight_g"] if m else None
            t["shell_mm"] = m["shell_mm"] if m else None
            t["measured_at"] = m["ts"] if m else None
        return rows

    def add_turtle(self, name: str, species: str | None = None, sex: str | None = None,
                   acquired: str | None = None, notes: str | None = None) -> int:
        cur = self._exec(
            "INSERT INTO turtles(name,species,sex,acquired,notes) VALUES (?,?,?,?,?)", (name, species, sex, acquired, notes)
        )
        return int(cur.lastrowid)

    def add_measurement(self, turtle_id: int, weight_g: float | None, shell_mm: float | None,
                        source: str = "manual", ts: float | None = None) -> None:
        self._exec(
            "INSERT INTO measurements(ts,turtle_id,weight_g,shell_mm,source) VALUES (?,?,?,?,?)",
            (ts or time.time(), turtle_id, weight_g, shell_mm, source),
        )

    def measurements(self, turtle_id: int, limit: int = 200) -> list[dict]:
        return self._all(
            "SELECT * FROM measurements WHERE turtle_id=? ORDER BY ts DESC LIMIT ?", (turtle_id, limit)
        )

    # ---------- 观察（视觉位置、活动度） ----------
    def add_observation(self, kind: str, value: Any, ts: float | None = None) -> None:
        self._exec(
            "INSERT INTO observations(ts,kind,value) VALUES (?,?,?)",
            (ts or time.time(), kind, json.dumps(value, ensure_ascii=False)),
        )

    def observations(self, kind: str, since: float, until: float | None = None) -> list[dict]:
        rows = self._all(
            "SELECT ts, value FROM observations WHERE kind=? AND ts BETWEEN ? AND ? ORDER BY ts",
            (kind, since, until if until is not None else 1e12),
        )
        for r in rows:
            r["value"] = json.loads(r["value"])
        return rows

    # ---------- 设备日志 / 计数器 / 设置 ----------
    def log_device(self, device: str, state: bool, reason: str, ts: float | None = None) -> None:
        self._exec(
            "INSERT INTO device_log(ts,device,state,reason) VALUES (?,?,?,?)",
            (ts or time.time(), device, 1 if state else 0, reason),
        )

    def device_log(self, limit: int = 100) -> list[dict]:
        return self._all("SELECT * FROM device_log ORDER BY ts DESC LIMIT ?", (limit,))

    def counter_add(self, key: str, delta: float) -> float:
        with self._lock:
            self._db.execute(
                "INSERT INTO counters(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=value+?",
                (key, delta, delta),
            )
            self._db.commit()
        return self.counter_get(key)

    def counter_get(self, key: str) -> float:
        row = self._one("SELECT value FROM counters WHERE key=?", (key,))
        return float(row["value"]) if row else 0.0

    def counter_set(self, key: str, value: float) -> None:
        self._exec("INSERT OR REPLACE INTO counters(key,value) VALUES (?,?)", (key, value))

    def setting_get(self, key: str, default: Any = None) -> Any:
        row = self._one("SELECT value FROM settings WHERE key=?", (key,))
        return json.loads(row["value"]) if row else default

    def setting_set(self, key: str, value: Any) -> None:
        self._exec("INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)", (key, json.dumps(value, ensure_ascii=False)))

    def prune(self, days: int) -> None:
        cutoff = time.time() - days * 86400
        for table in ("telemetry", "observations", "device_log"):
            self._exec(f"DELETE FROM {table} WHERE ts < ?", (cutoff,))
