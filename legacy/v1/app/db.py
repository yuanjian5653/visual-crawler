"""SQLite 存储层：任务 / 运行 / 日志 / 商品 / 评论。"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"

_lock = threading.RLock()


def db_path() -> Path:
    return Path(os.environ.get("SCRAPER_DB") or (DATA_DIR / "app.db"))


SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'xiaomi',
  type TEXT NOT NULL DEFAULT 'custom',
  config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued',   -- queued/running/success/failed/stopped
  started_at TEXT,
  finished_at TEXT,
  stats TEXT NOT NULL DEFAULT '{}',
  error TEXT
);
CREATE TABLE IF NOT EXISTS run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  run_id INTEGER,
  platform TEXT,
  product_id TEXT,
  name TEXT,
  price TEXT,
  market_price TEXT,
  url TEXT,
  image TEXT,
  desc TEXT,
  skus TEXT DEFAULT '[]',
  params TEXT DEFAULT '{}',
  raw TEXT,
  collected_at TEXT,
  UNIQUE(task_id, platform, product_id)
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  run_id INTEGER,
  platform TEXT,
  product_id TEXT,
  comment_id TEXT,
  user TEXT,
  content TEXT,
  rating TEXT,
  time TEXT,
  raw TEXT,
  collected_at TEXT,
  UNIQUE(task_id, platform, product_id, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_logs_run ON run_logs(run_id);
CREATE INDEX IF NOT EXISTS idx_products_run ON products(run_id);
CREATE INDEX IF NOT EXISTS idx_comments_run ON comments(run_id);
"""


def _conn() -> sqlite3.Connection:
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db() -> None:
    with _lock:
        conn = _conn()
        try:
            conn.executescript(SCHEMA)
            conn.commit()
        finally:
            conn.close()


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _rows(rows) -> list[dict]:
    return [dict(r) for r in rows]


def _exec(sql: str, params: tuple = ()) -> int:
    with _lock:
        conn = _conn()
        try:
            cur = conn.execute(sql, params)
            conn.commit()
            return cur.lastrowid
        finally:
            conn.close()


def _query(sql: str, params: tuple = ()) -> list[dict]:
    with _lock:
        conn = _conn()
        try:
            return _rows(conn.execute(sql, params).fetchall())
        finally:
            conn.close()


# ---------------- tasks ----------------
def list_tasks() -> list[dict]:
    rows = _query("SELECT * FROM tasks ORDER BY id DESC")
    for r in rows:
        r["config"] = json.loads(r["config"] or "{}")
    return rows


def get_task(task_id: int) -> dict | None:
    rows = _query("SELECT * FROM tasks WHERE id=?", (task_id,))
    if not rows:
        return None
    r = rows[0]
    r["config"] = json.loads(r["config"] or "{}")
    return r


def create_task(name: str, platform: str, type_: str, config: dict) -> int:
    t = now()
    return _exec(
        "INSERT INTO tasks(name, platform, type, config, created_at, updated_at) VALUES(?,?,?,?,?,?)",
        (name, platform, type_, json.dumps(config, ensure_ascii=False), t, t),
    )


def update_task(task_id: int, name: str, platform: str, type_: str, config: dict) -> None:
    _exec(
        "UPDATE tasks SET name=?, platform=?, type=?, config=?, updated_at=? WHERE id=?",
        (name, platform, type_, json.dumps(config, ensure_ascii=False), now(), task_id),
    )


def delete_task(task_id: int) -> None:
    _exec("DELETE FROM tasks WHERE id=?", (task_id,))


# ---------------- runs ----------------
def create_run(task_id: int) -> int:
    return _exec("INSERT INTO runs(task_id, status) VALUES(?, 'queued')", (task_id,))


def get_run(run_id: int) -> dict | None:
    rows = _query("SELECT * FROM runs WHERE id=?", (run_id,))
    if not rows:
        return None
    r = rows[0]
    r["stats"] = json.loads(r["stats"] or "{}")
    return r


def list_runs(limit: int = 100) -> list[dict]:
    rows = _query(
        "SELECT r.*, t.name AS task_name, t.platform AS platform FROM runs r "
        "LEFT JOIN tasks t ON t.id=r.task_id ORDER BY r.id DESC LIMIT ?",
        (limit,),
    )
    for r in rows:
        r["stats"] = json.loads(r["stats"] or "{}")
    return rows


def update_run(run_id: int, **fields) -> None:
    if "stats" in fields and not isinstance(fields["stats"], str):
        fields["stats"] = json.dumps(fields["stats"], ensure_ascii=False)
    cols = ", ".join(f"{k}=?" for k in fields)
    _exec(f"UPDATE runs SET {cols} WHERE id=?", (*fields.values(), run_id))


def add_log(run_id: int, message: str, level: str = "info") -> None:
    _exec("INSERT INTO run_logs(run_id, ts, level, message) VALUES(?,?,?,?)", (run_id, now(), level, message))


def get_logs(run_id: int, after_id: int = 0, limit: int = 2000) -> list[dict]:
    return _query(
        "SELECT * FROM run_logs WHERE run_id=? AND id>? ORDER BY id LIMIT ?", (run_id, after_id, limit)
    )


# ---------------- items ----------------
def upsert_product(task_id: int, run_id: int, item: dict) -> None:
    _exec(
        "INSERT INTO products(task_id, run_id, platform, product_id, name, price, market_price, url, image, desc, skus, params, raw, collected_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT(task_id, platform, product_id) DO UPDATE SET "
        "run_id=excluded.run_id, name=excluded.name, price=excluded.price, market_price=excluded.market_price, "
        "url=excluded.url, image=excluded.image, desc=excluded.desc, skus=excluded.skus, params=excluded.params, "
        "raw=excluded.raw, collected_at=excluded.collected_at",
        (
            task_id,
            run_id,
            item.get("platform", ""),
            str(item.get("product_id", "")),
            item.get("name", ""),
            item.get("price", ""),
            item.get("market_price", ""),
            item.get("url", ""),
            item.get("image", ""),
            item.get("desc", ""),
            json.dumps(item.get("skus") or [], ensure_ascii=False),
            json.dumps(item.get("params") or {}, ensure_ascii=False),
            json.dumps(item.get("raw") or {}, ensure_ascii=False),
            now(),
        ),
    )


def upsert_comment(task_id: int, run_id: int, item: dict) -> None:
    _exec(
        "INSERT INTO comments(task_id, run_id, platform, product_id, comment_id, user, content, rating, time, raw, collected_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT(task_id, platform, product_id, comment_id) DO UPDATE SET "
        "run_id=excluded.run_id, user=excluded.user, content=excluded.content, rating=excluded.rating, "
        "time=excluded.time, raw=excluded.raw, collected_at=excluded.collected_at",
        (
            task_id,
            run_id,
            item.get("platform", ""),
            str(item.get("product_id", "")),
            str(item.get("comment_id", "")),
            item.get("user", ""),
            item.get("content", ""),
            item.get("rating", ""),
            item.get("time", ""),
            json.dumps(item.get("raw") or {}, ensure_ascii=False),
            now(),
        ),
    )


def get_products(run_id: int | None = None, task_id: int | None = None, limit: int = 5000) -> list[dict]:
    sql, params = "SELECT * FROM products WHERE 1=1", []
    if run_id is not None:
        sql += " AND run_id=?"
        params.append(run_id)
    if task_id is not None:
        sql += " AND task_id=?"
        params.append(task_id)
    sql += " ORDER BY id LIMIT ?"
    params.append(limit)
    rows = _query(sql, tuple(params))
    for r in rows:
        r["skus"] = json.loads(r["skus"] or "[]")
        r["params"] = json.loads(r["params"] or "{}")
    return rows


def get_comments(run_id: int | None = None, task_id: int | None = None, limit: int = 5000) -> list[dict]:
    sql, params = "SELECT * FROM comments WHERE 1=1", []
    if run_id is not None:
        sql += " AND run_id=?"
        params.append(run_id)
    if task_id is not None:
        sql += " AND task_id=?"
        params.append(task_id)
    sql += " ORDER BY id LIMIT ?"
    params.append(limit)
    return _query(sql, tuple(params))


def stats() -> dict:
    with _lock:
        conn = _conn()
        try:
            out = {}
            for table in ("tasks", "runs", "products", "comments"):
                out[table] = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            return out
        finally:
            conn.close()
