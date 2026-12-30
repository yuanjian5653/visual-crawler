"""SQLite 存储层：任务 / 登录会话 / 运行 / 日志 / 截图 / 主表 items / 子表 subtable_rows。"""
from __future__ import annotations

import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from .runtime_paths import data_dir

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = Path(os.environ.get("APP_DB_PATH") or (data_dir() / "app.db"))


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def set_db_path(path: str | Path) -> None:
    global DB_PATH
    DB_PATH = Path(path)


@contextmanager
def db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
        yield conn
        conn.commit()
    finally:
        conn.close()


SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  flow TEXT NOT NULL DEFAULT '{"version":1,"flow":[]}',
  settings TEXT NOT NULL DEFAULT '{}',
  model TEXT DEFAULT '',
  folder TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_sessions (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  storage_state TEXT NOT NULL,
  summary TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued',
  flow_snapshot TEXT NOT NULL,
  settings_snapshot TEXT NOT NULL DEFAULT '{}',
  started_at TEXT,
  finished_at TEXT,
  error TEXT DEFAULT '',
  stats TEXT DEFAULT '{}',
  checkpoint TEXT DEFAULT '',
  attach TEXT DEFAULT '{}',
  layout TEXT DEFAULT '',
  model_snapshot TEXT DEFAULT '',
  board TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS task_dedupe (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  dedup_key TEXT NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, dedup_key)
);
CREATE TABLE IF NOT EXISTS run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  node_id TEXT DEFAULT '',
  message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_shots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node_id TEXT DEFAULT '',
  kind TEXT DEFAULT 'fail',
  path TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subtable_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  parent_item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_run ON items(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_sub_run ON subtable_rows(run_id, table_name, parent_item_id, seq);
CREATE INDEX IF NOT EXISTS idx_logs_run ON run_logs(run_id, id);
"""


def init_db() -> None:
    with db() as conn:
        conn.executescript(SCHEMA)
        # 旧库迁移：runs.checkpoint（断点续跑进度 JSON）
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(runs)").fetchall()}
        if "checkpoint" not in cols:
            conn.execute("ALTER TABLE runs ADD COLUMN checkpoint TEXT DEFAULT ''")
        if "attach" not in cols:
            conn.execute("ALTER TABLE runs ADD COLUMN attach TEXT DEFAULT '{}'")
        if "layout" not in cols:
            conn.execute("ALTER TABLE runs ADD COLUMN layout TEXT DEFAULT ''")
        if "model_snapshot" not in cols:
            conn.execute("ALTER TABLE runs ADD COLUMN model_snapshot TEXT DEFAULT ''")
        if "board" not in cols:
            conn.execute("ALTER TABLE runs ADD COLUMN board TEXT DEFAULT ''")
        tcols = {r["name"] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
        if "model" not in tcols:
            conn.execute("ALTER TABLE tasks ADD COLUMN model TEXT DEFAULT ''")
        if "folder" not in tcols:
            conn.execute("ALTER TABLE tasks ADD COLUMN folder TEXT NOT NULL DEFAULT ''")
        if "tags" not in tcols:
            conn.execute("ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'")


def _json_loads(s: str | None, default):
    try:
        return json.loads(s) if s else default
    except Exception:
        return default


# ---------------- tasks ----------------
def _task_row(row: sqlite3.Row) -> dict:
    d = dict(row)
    d["flow"] = _json_loads(d.get("flow"), {"version": 1, "flow": []})
    d["settings"] = _json_loads(d.get("settings"), {})
    if "model" in d:
        d["model"] = _json_loads(d.get("model"), None)
        if not isinstance(d["model"], dict):
            d["model"] = None
    if "folder" in d:
        d["folder"] = str(d.get("folder") or "")
    if "tags" in d:
        tags = _json_loads(d.get("tags"), [])
        if isinstance(tags, str):
            tags = [x.strip() for x in tags.split(",")]
        if not isinstance(tags, list):
            tags = []
        d["tags"] = [str(x).strip() for x in tags if str(x).strip()]
    return d


def create_task(name: str, description: str = "", flow: dict | None = None, settings: dict | None = None,
                model: dict | None = None, folder: str = "", tags: list | None = None) -> dict:
    t = now()
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO tasks(name, description, flow, settings, model, folder, tags, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (name, description or "", json.dumps(flow or {"version": 1, "flow": []}, ensure_ascii=False),
             json.dumps(settings or {}, ensure_ascii=False),
             json.dumps(model, ensure_ascii=False) if model else "",
             str(folder or "").strip(), json.dumps(tags or [], ensure_ascii=False), t, t),
        )
        tid = cur.lastrowid
    return get_task(tid)


def get_task(task_id: int) -> dict | None:
    with db() as conn:
        row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    return _task_row(row) if row else None


def list_tasks() -> list[dict]:
    with db() as conn:
        rows = conn.execute(
            """SELECT t.*,
                 (SELECT id FROM runs r WHERE r.task_id=t.id ORDER BY id DESC LIMIT 1) AS last_run_id,
                 (SELECT status FROM runs r WHERE r.task_id=t.id ORDER BY id DESC LIMIT 1) AS last_run_status,
                 (SELECT finished_at FROM runs r WHERE r.task_id=t.id ORDER BY id DESC LIMIT 1) AS last_run_finished_at,
                 (SELECT started_at FROM runs r WHERE r.task_id=t.id ORDER BY id DESC LIMIT 1) AS last_run_started_at,
                 (SELECT COUNT(*) FROM items i JOIN runs r ON i.run_id=r.id WHERE r.task_id=t.id) AS total_rows
               FROM tasks t ORDER BY t.updated_at DESC, t.id DESC"""
        ).fetchall()
    out = []
    for r in rows:
        d = _task_row(r)
        flow = d.get("flow") or {}
        d["node_count"] = count_nodes(flow.get("flow") or [])
        out.append(d)
    return out


def update_task(task_id: int, name: str, description: str, flow: dict, settings: dict,
                model: dict | None = None, folder: str | None = None, tags: list | None = None) -> dict | None:
    existing = get_task(task_id) or {}
    folder_val = (existing.get("folder") or "") if folder is None else str(folder).strip()
    tags_val = (existing.get("tags") or []) if tags is None else tags
    with db() as conn:
        if model is None:
            conn.execute(
                "UPDATE tasks SET name=?, description=?, flow=?, settings=?, folder=?, tags=?, updated_at=? WHERE id=?",
                (name, description or "", json.dumps(flow, ensure_ascii=False),
                 json.dumps(settings, ensure_ascii=False), folder_val,
                 json.dumps(tags_val, ensure_ascii=False), now(), task_id),
            )
        else:
            conn.execute(
                "UPDATE tasks SET name=?, description=?, flow=?, settings=?, model=?, folder=?, tags=?, updated_at=? WHERE id=?",
                (name, description or "", json.dumps(flow, ensure_ascii=False),
                 json.dumps(settings, ensure_ascii=False), json.dumps(model, ensure_ascii=False), folder_val,
                 json.dumps(tags_val, ensure_ascii=False), now(), task_id),
            )
    return get_task(task_id)


def delete_task(task_id: int) -> None:
    with db() as conn:
        conn.execute("DELETE FROM tasks WHERE id=?", (task_id,))


def duplicate_task(task_id: int) -> dict | None:
    t = get_task(task_id)
    if not t:
        return None
    return create_task(t["name"] + " (副本)", t.get("description", ""), t["flow"], t["settings"], t.get("model"),
                       folder=t.get("folder") or "", tags=t.get("tags") or [])


def count_nodes(nodes: list) -> int:
    n = 0
    for node in nodes or []:
        n += 1
        n += count_nodes(node.get("children") or [])
    return n


# ---------------- task sessions ----------------
def save_session(task_id: int, storage_state: dict, summary: str = "") -> None:
    t = now()
    with db() as conn:
        conn.execute(
            """INSERT INTO task_sessions(task_id, storage_state, summary, created_at, updated_at)
               VALUES(?,?,?,?,?)
               ON CONFLICT(task_id) DO UPDATE SET storage_state=excluded.storage_state,
                 summary=excluded.summary, updated_at=excluded.updated_at""",
            (task_id, json.dumps(storage_state, ensure_ascii=False), summary, t, t),
        )


def get_session(task_id: int) -> dict | None:
    with db() as conn:
        row = conn.execute("SELECT * FROM task_sessions WHERE task_id=?", (task_id,)).fetchone()
    if not row:
        return None
    d = dict(row)
    d["storage_state"] = _json_loads(d["storage_state"], {})
    return d


def get_session_meta(task_id: int) -> dict | None:
    with db() as conn:
        row = conn.execute("SELECT task_id, summary, created_at, updated_at FROM task_sessions WHERE task_id=?", (task_id,)).fetchone()
    return dict(row) if row else None


def delete_session(task_id: int) -> None:
    with db() as conn:
        conn.execute("DELETE FROM task_sessions WHERE task_id=?", (task_id,))


# ---------------- runs ----------------
def _run_row(row: sqlite3.Row) -> dict:
    d = dict(row)
    for k in ("flow_snapshot", "settings_snapshot", "stats"):
        if k in d:
            d[k] = _json_loads(d[k], {} if k != "flow_snapshot" else {"version": 1, "flow": []})
    if "attach" in d:
        d["attach"] = _json_loads(d.get("attach"), {}) or {}
    if "board" in d:
        d["board"] = _json_loads(d.get("board"), {}) or {}
    if "model_snapshot" in d:
        d["model_snapshot"] = _json_loads(d.get("model_snapshot"), None)
        if not isinstance(d["model_snapshot"], dict):
            d["model_snapshot"] = None
    return d


def create_run(task_id: int, flow: dict, settings: dict, model: dict | None = None) -> dict:
    t = now()
    with db() as conn:
        cur = conn.execute(
            """INSERT INTO runs(task_id, status, flow_snapshot, settings_snapshot, model_snapshot, started_at, stats)
               VALUES(?,?,?,?,?,?,?)""",
            (task_id, "queued", json.dumps(flow, ensure_ascii=False), json.dumps(settings, ensure_ascii=False),
             json.dumps(model, ensure_ascii=False) if model else "", t,
             json.dumps({"rows": 0, "subtables": {}}, ensure_ascii=False)),
        )
        rid = cur.lastrowid
    return get_run(rid)


_RUN_FIELDS = {"status", "started_at", "finished_at", "error", "stats", "checkpoint", "attach", "layout", "model_snapshot", "board"}


def update_run(run_id: int, **fields) -> None:
    sets, vals = [], []
    for k, v in fields.items():
        if k not in _RUN_FIELDS:
            continue
        if k in ("stats", "attach", "board") and not isinstance(v, str):
            v = json.dumps(v, ensure_ascii=False)
        sets.append(f"{k}=?")
        vals.append(v)
    if not sets:
        return
    vals.append(run_id)
    with db() as conn:
        conn.execute(f"UPDATE runs SET {', '.join(sets)} WHERE id=?", vals)


def get_run(run_id: int) -> dict | None:
    with db() as conn:
        row = conn.execute(
            """SELECT r.*, t.name AS task_name FROM runs r LEFT JOIN tasks t ON r.task_id=t.id WHERE r.id=?""",
            (run_id,),
        ).fetchone()
        if not row:
            return None
        d = _run_row(row)
        shots = conn.execute("SELECT * FROM run_shots WHERE run_id=? ORDER BY id", (run_id,)).fetchall()
        d["shots"] = [dict(s) for s in shots]
        task = conn.execute("SELECT id, name FROM tasks WHERE id=?", (d["task_id"],)).fetchone()
        d["task_exists"] = task is not None
    return d


def list_runs(task_id: int | None = None, limit: int = 100) -> list[dict]:
    with db() as conn:
        sql = """SELECT r.*, t.name AS task_name FROM runs r LEFT JOIN tasks t ON r.task_id=t.id"""
        params: list = []
        if task_id is not None:
            sql += " WHERE r.task_id=?"
            params.append(task_id)
        sql += " ORDER BY r.id DESC LIMIT ?"
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
    out = []
    for r in rows:
        d = _run_row(r)
        out.append(d)
    return out


def add_log(run_id: int, level: str, message: str, node_id: str = "") -> int:
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO run_logs(run_id, ts, level, node_id, message) VALUES(?,?,?,?,?)",
            (run_id, now(), level, node_id or "", message),
        )
        return cur.lastrowid


def get_logs(run_id: int, after_id: int = 0, limit: int = 2000) -> list[dict]:
    with db() as conn:
        rows = conn.execute(
            "SELECT * FROM run_logs WHERE run_id=? AND id>? ORDER BY id LIMIT ?", (run_id, after_id, limit)
        ).fetchall()
    return [dict(r) for r in rows]


def add_shot(run_id: int, node_id: str, kind: str, path: str) -> int:
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO run_shots(run_id, node_id, kind, path, ts) VALUES(?,?,?,?,?)",
            (run_id, node_id or "", kind or "fail", path, now()),
        )
        return cur.lastrowid


def get_shot(shot_id: int) -> dict | None:
    with db() as conn:
        row = conn.execute("SELECT * FROM run_shots WHERE id=?", (shot_id,)).fetchone()
    return dict(row) if row else None


# ---------------- items / subtables ----------------
def add_item(run_id: int, seq: int, data: dict) -> int:
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO items(run_id, seq, data, created_at) VALUES(?,?,?,?)",
            (run_id, seq, json.dumps(data, ensure_ascii=False), now()),
        )
        return cur.lastrowid


def add_subtable_row(run_id: int, parent_item_id: int, table_name: str, seq: int, data: dict) -> int:
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO subtable_rows(run_id, parent_item_id, table_name, seq, data) VALUES(?,?,?,?,?)",
            (run_id, parent_item_id, table_name, seq, json.dumps(data, ensure_ascii=False)),
        )
        return cur.lastrowid


def count_items(run_id: int, table: str = "main") -> int:
    with db() as conn:
        if table == "main":
            return conn.execute("SELECT COUNT(*) FROM items WHERE run_id=?", (run_id,)).fetchone()[0]
        tname = table.split(":", 1)[1] if table.startswith("sub:") else table
        return conn.execute(
            "SELECT COUNT(*) FROM subtable_rows WHERE run_id=? AND table_name=?", (run_id, tname)
        ).fetchone()[0]


def max_item_seq(run_id: int) -> int:
    with db() as conn:
        return int(conn.execute("SELECT COALESCE(MAX(seq), 0) FROM items WHERE run_id=?", (run_id,)).fetchone()[0] or 0)


def reconcile_orphan_runs() -> int:
    """服务启动时清理上次进程遗留的 queued/running 运行：标记为 failed（保留 checkpoint，可断点续跑）。"""
    with db() as conn:
        cur = conn.execute(
            """UPDATE runs SET status='failed',
                      error='上次运行因服务退出而中断' || CASE WHEN COALESCE(checkpoint, '') NOT IN ('', '{}') THEN '（可点「继续运行」从断点续跑）' ELSE '' END,
                      finished_at=COALESCE(finished_at, ?)
                WHERE status IN ('queued', 'running')""",
            (now(),),
        )
        return int(cur.rowcount or 0)


# ---------------- 跨运行去重 ----------------
def claim_dedupe_key(task_id: int, dedup_key: str, run_id: int) -> bool:
    """尝试为本次运行占用一个去重键：返回 True=可写入（新键），False=历史/本次已存在。"""
    with db() as conn:
        cur = conn.execute(
            "INSERT OR IGNORE INTO task_dedupe(task_id, dedup_key, run_id, created_at) VALUES(?,?,?,?)",
            (task_id, dedup_key, run_id, now()),
        )
        return cur.rowcount > 0


def get_items_page(run_id: int, table: str = "main", offset: int = 0, limit: int = 200) -> list[dict]:
    with db() as conn:
        if table == "main":
            rows = conn.execute(
                "SELECT id, seq, data FROM items WHERE run_id=? ORDER BY seq LIMIT ? OFFSET ?",
                (run_id, limit, offset),
            ).fetchall()
            return [{"id": r["id"], "seq": r["seq"], "data": _json_loads(r["data"], {})} for r in rows]
        tname = table.split(":", 1)[1] if table.startswith("sub:") else table
        rows = conn.execute(
            """SELECT s.id, s.seq, s.data, s.parent_item_id, i.seq AS parent_seq
                 FROM subtable_rows s JOIN items i ON s.parent_item_id=i.id
                WHERE s.run_id=? AND s.table_name=? ORDER BY i.seq, s.seq LIMIT ? OFFSET ?""",
            (run_id, tname, limit, offset),
        ).fetchall()
        return [
            {"id": r["id"], "seq": r["seq"], "parent_item_id": r["parent_item_id"], "parent_seq": r["parent_seq"],
             "data": _json_loads(r["data"], {})}
            for r in rows
        ]


def all_items(run_id: int) -> list[dict]:
    with db() as conn:
        rows = conn.execute("SELECT id, seq, data FROM items WHERE run_id=? ORDER BY seq", (run_id,)).fetchall()
    return [{"id": r["id"], "seq": r["seq"], "data": _json_loads(r["data"], {})} for r in rows]


def all_subtable_rows(run_id: int) -> dict[str, list[dict]]:
    with db() as conn:
        rows = conn.execute(
            """SELECT s.table_name, s.seq, s.data, i.seq AS parent_seq
                 FROM subtable_rows s JOIN items i ON s.parent_item_id=i.id
                WHERE s.run_id=? ORDER BY i.seq, s.table_name, s.seq""",
            (run_id,),
        ).fetchall()
    out: dict[str, list[dict]] = {}
    for r in rows:
        out.setdefault(r["table_name"], []).append(
            {"parent_seq": r["parent_seq"], "seq": r["seq"], "data": _json_loads(r["data"], {})}
        )
    return out


def subtable_rows_by_table(run_id: int, table_name: str) -> list[dict]:
    """某个子表在一个运行里的全部行（按主表行号、子表行号排序，带 parent_seq）。"""
    with db() as conn:
        rows = conn.execute(
            """SELECT s.seq, s.data, i.seq AS parent_seq
                 FROM subtable_rows s JOIN items i ON s.parent_item_id=i.id
                WHERE s.run_id=? AND s.table_name=? ORDER BY i.seq, s.seq""",
            (run_id, table_name),
        ).fetchall()
    return [{"parent_seq": r["parent_seq"], "seq": r["seq"], "data": _json_loads(r["data"], {})} for r in rows]


def overview() -> dict:
    with db() as conn:
        return {
            "tasks": conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0],
            "runs": conn.execute("SELECT COUNT(*) FROM runs").fetchone()[0],
            "rows": conn.execute("SELECT COUNT(*) FROM items").fetchone()[0],
        }
