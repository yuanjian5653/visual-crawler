"""流程 JSON 校验、遍历、字段 schema 收集。"""
from __future__ import annotations

import copy
import re
import uuid
from collections.abc import Iterator
from typing import Any

NODE_TYPES = ["open", "wait", "click", "input", "scroll", "login", "loop_list", "loop_page", "extract", "filter", "back"]
LOOP_TYPES = ("loop_list", "loop_page")
SELECTOR_TYPES = ("css", "xpath")
WITHIN_MODES = ("page", "loop_item", "loop_outer", "loop_outer2", "repeat_item")
FIELD_MODES = ("text", "href", "attr", "html", "media", "var")
SOURCE_MODES = ("text", "href", "attr", "html", "var")  # 筛选等「取值判断」场景不支持下载媒体
FORMAT_OPS = ("trim", "collapse_space", "replace", "regex", "prefix", "suffix", "html_decode")
FILTER_OPS = ("contains_any", "contains_all", "contains", "not_contains", "equals", "regex", "not_regex")
FILTER_OP_LABELS = {
    "contains_any": "包含任一",
    "contains_all": "包含全部",
    "contains": "包含",
    "not_contains": "不包含",
    "equals": "等于",
    "regex": "正则匹配",
    "not_regex": "正则不匹配",
}
FORMAT_LABELS = {
    "trim": "去首尾空白",
    "collapse_space": "合并空白",
    "replace": "替换文本",
    "regex": "正则替换",
    "prefix": "加前缀",
    "suffix": "加后缀",
    "html_decode": "HTML 解码",
}

DEFAULT_SETTINGS: dict[str, Any] = {
    "headless": True,
    "default_timeout_ms": 15000,
    "action_delay_ms": 300,
    "action_delay_jitter_ms": 0,
    # 节点失败自动重试：retry_times 次，每次间隔 retry_delay_ms
    "retry_times": 1,
    "retry_delay_ms": 1000,
    "subtables": {},
    # dedup.main：主表去重字段；across_runs：跨运行去重（同一任务历史已采过的键跳过）
    "dedup": {"main": [], "across_runs": False},
    "common_fields": ["title", "price", "link", "image", "shop", "sales"],
}


def new_node_id(prefix: str = "n") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:8]}"


def _uniq_str(items: list) -> list[str]:
    out: list[str] = []
    for x in items or []:
        v = str(x).strip()
        if v and v not in out:
            out.append(v)
    return out


def normalize_settings(settings: dict | None) -> dict:
    s = copy.deepcopy(DEFAULT_SETTINGS)
    if isinstance(settings, dict):
        for k, v in settings.items():
            s[k] = v
    if not isinstance(s.get("subtables"), dict):
        s["subtables"] = {}
    if not isinstance(s.get("dedup"), dict):
        s["dedup"] = {"main": [], "across_runs": False}
    if not isinstance(s["dedup"].get("main"), list):
        s["dedup"]["main"] = []
    s["dedup"]["main"] = _uniq_str(s["dedup"]["main"])
    s["dedup"]["across_runs"] = bool(s["dedup"].get("across_runs"))
    if not isinstance(s.get("common_fields"), list):
        s["common_fields"] = list(DEFAULT_SETTINGS["common_fields"])
    try:
        s["default_timeout_ms"] = int(s.get("default_timeout_ms") or 15000)
    except Exception:
        s["default_timeout_ms"] = 15000
    try:
        s["action_delay_ms"] = max(0, int(s.get("action_delay_ms") if s.get("action_delay_ms") is not None else 300))
    except Exception:
        s["action_delay_ms"] = 300
    try:
        s["action_delay_jitter_ms"] = max(0, int(s.get("action_delay_jitter_ms") or 0))
    except Exception:
        s["action_delay_jitter_ms"] = 0
    try:
        s["retry_times"] = max(0, min(5, int(s.get("retry_times") if s.get("retry_times") is not None else 1)))
    except Exception:
        s["retry_times"] = 1
    try:
        s["retry_delay_ms"] = max(0, min(30000, int(s.get("retry_delay_ms") if s.get("retry_delay_ms") is not None else 1000)))
    except Exception:
        s["retry_delay_ms"] = 1000
    s["headless"] = bool(s.get("headless"))
    return s


def iter_nodes(nodes: list, parent: dict | None = None, depth: int = 0) -> Iterator[tuple[dict, dict | None, int]]:
    for node in nodes or []:
        if not isinstance(node, dict):
            continue
        yield node, parent, depth
        if node.get("type") in LOOP_TYPES or isinstance(node.get("children"), list):
            yield from iter_nodes(node.get("children") or [], node, depth + 1)


def find_node(nodes: list, node_id: str) -> tuple[dict | None, list | None, int]:
    """返回 (node, 所在的同级列表, 索引)。"""
    for i, node in enumerate(nodes or []):
        if not isinstance(node, dict):
            continue
        if node.get("id") == node_id:
            return node, nodes, i
        if isinstance(node.get("children"), list):
            found = find_node(node["children"], node_id)
            if found[0] is not None:
                return found
    return None, None, -1


def find_parent_loop(nodes: list, node_id: str, parent: dict | None = None) -> dict | None:
    """返回包含 node_id 的最近一层循环节点。"""
    for node in nodes or []:
        if not isinstance(node, dict):
            continue
        if node.get("id") == node_id:
            return parent if parent and parent.get("type") in LOOP_TYPES else None
        if isinstance(node.get("children"), list):
            r = find_parent_loop(node["children"], node_id, node if node.get("type") in LOOP_TYPES else parent)
            if r is not None:
                return r
    return None


def remove_node(nodes: list, node_id: str) -> dict | None:
    node, siblings, idx = find_node(nodes, node_id)
    if node is None:
        return None
    siblings.pop(idx)
    return node


def append_child(nodes: list, parent_id: str | None, new_node: dict) -> bool:
    """把节点追加到 root(parent_id=None) 或指定循环节点的 children 末尾。"""
    if not parent_id:
        nodes.append(new_node)
        return True
    parent, _, _ = find_node(nodes, parent_id)
    if parent is None or parent.get("type") not in LOOP_TYPES:
        return False
    parent.setdefault("children", []).append(new_node)
    return True


def _is_target_valid(t: Any) -> bool:
    if not isinstance(t, dict):
        return False
    sel = t.get("selector")
    if not isinstance(sel, str) or not sel.strip():
        return False
    return t.get("selector_type") in SELECTOR_TYPES


def _validate_target(t: Any, where: str, errors: list[str], required: bool = True) -> None:
    if t is None and not required:
        return
    if not _is_target_valid(t):
        errors.append(f"{where}：选择器无效（需要 selector_type=css/xpath 且 selector 非空）")
        return
    w = t.get("within", "page")
    if w not in WITHIN_MODES:
        errors.append(f"{where}：within 只能是 page / loop_item / loop_outer / loop_outer2 / repeat_item")
    try:
        int(t.get("nth", 0) or 0)
    except Exception:
        errors.append(f"{where}：nth 必须为整数")
    if "frames" in t and t.get("frames") is not None:
        fr = t.get("frames")
        if not isinstance(fr, list) or any(not isinstance(x, str) for x in fr):
            errors.append(f"{where}：frames 必须是 iframe 选择器字符串数组")
        else:
            cleaned = [x.strip() for x in fr if x.strip()]
            if cleaned:
                t["frames"] = cleaned
            else:
                t.pop("frames", None)


def _validate_format_list(steps: Any, where: str, errors: list[str]) -> None:
    for j, op in enumerate(steps or [], 1):
        if not isinstance(op, dict) or op.get("op") not in FORMAT_OPS:
            errors.append(f"{where}第 {j} 个格式化步骤无效")
        elif op.get("op") in ("replace", "regex", "prefix", "suffix"):
            need = "find" if op["op"] == "replace" else "pattern" if op["op"] == "regex" else "text"
            if need not in op:
                errors.append(f"{where}格式化步骤 {op['op']} 缺少参数 {need}")


def _validate_fields(fields: Any, where: str, errors: list[str], seen_keys: set[str]) -> None:
    if not isinstance(fields, list) or not fields:
        errors.append(f"{where}：至少需要 1 个字段")
        return
    for i, f in enumerate(fields, 1):
        if not isinstance(f, dict):
            errors.append(f"{where} 第 {i} 个字段格式错误")
            continue
        key = str(f.get("key") or "").strip()
        if not key:
            errors.append(f"{where} 第 {i} 个字段缺少 key")
        elif key in seen_keys:
            errors.append(f"{where}：字段 key「{key}」重复（任务内必须唯一）")
        else:
            seen_keys.add(key)
        fmode = f.get("mode", "text")
        if fmode not in FIELD_MODES:
            errors.append(f"{where} 字段「{key or i}」：mode 只能是 text / href / attr / html / media / var")
        if fmode == "media":
            mcfg = f.get("media")
            if mcfg is not None and not isinstance(mcfg, dict):
                errors.append(f"{where} 字段「{key or i}」：media 配置必须是对象（kind / download）")
            elif isinstance(mcfg, dict) and str(mcfg.get("kind") or "auto") not in ("auto", "image", "video", "audio"):
                errors.append(f"{where} 字段「{key or i}」：media.kind 只能是 auto / image / video / audio")
        if fmode == "var":
            if not str(f.get("var") or "").strip():
                errors.append(f"{where} 字段「{key or i}」：mode=var 时必须填变量名 var")
        else:
            if fmode == "attr" and not str(f.get("attr") or "").strip():
                errors.append(f"{where} 字段「{key or i}」：mode=attr 时必须填属性名")
            _validate_target(f.get("target"), f"{where} 字段「{key or i}」", errors)
        _validate_format_list(f.get("format"), f"{where} 字段「{key or i}」", errors)


def _validate_filter(node: dict, label: str, errors: list[str]) -> None:
    source = node.get("source")
    if not isinstance(source, dict):
        errors.append(f"节点「{label}」：筛选节点缺少取值配置 source")
    else:
        smode = source.get("mode", "text")
        if smode not in SOURCE_MODES:
            errors.append(f"节点「{label}」：source.mode 只能是 text / href / attr / html / var")
        if smode == "var":
            if not str(source.get("var") or "").strip():
                errors.append(f"节点「{label}」：source.mode=var 时必须填变量名 var")
        else:
            if smode == "attr" and not str(source.get("attr") or "").strip():
                errors.append(f"节点「{label}」：source.mode=attr 时必须填属性名")
            _validate_target(source.get("target"), f"节点「{label}」的取值元素", errors)
        _validate_format_list(source.get("format"), f"节点「{label}」", errors)
    match = node.get("match")
    if not isinstance(match, dict):
        errors.append(f"节点「{label}」：筛选节点缺少匹配条件 match")
        return
    op = str(match.get("op") or "contains")
    match["op"] = op
    if op not in FILTER_OPS:
        errors.append(f"节点「{label}」：match.op 只能是 " + " / ".join(FILTER_OPS))
        return
    if op in ("contains_any", "contains_all"):
        vals = match.get("values")
        if not isinstance(vals, list):
            vals = []
        cleaned = [str(v).strip() for v in vals if str(v).strip()]
        match["values"] = cleaned
        if not cleaned:
            errors.append(f"节点「{label}」：匹配方式为「{FILTER_OP_LABELS[op]}」时至少需要 1 个关键词 values")
    else:
        val = str(match.get("value") or "").strip()
        match["value"] = val
        if not val:
            errors.append(f"节点「{label}」：匹配方式为「{FILTER_OP_LABELS[op]}」时必须填写匹配值 value")
        elif op in ("regex", "not_regex"):
            try:
                re.compile(val)
            except re.error as exc:
                errors.append(f"节点「{label}」：正则表达式无效：{exc}")
    mismatch = node.get("on_mismatch", "skip_iteration")
    if mismatch != "skip_iteration":
        errors.append(f"节点「{label}」：on_mismatch 目前只支持 skip_iteration")
    node["on_mismatch"] = "skip_iteration"


def validate_flow(flow: Any, settings: Any) -> tuple[dict, dict, list[str]]:
    """校验并规范化 flow/settings，返回 (flow, settings, errors)。errors 为空表示通过。"""
    errors: list[str] = []
    if not isinstance(flow, dict) or not isinstance(flow.get("flow"), list):
        raise ValueError("flow 必须是 {version:1, flow:[...]}")
    norm_flow = copy.deepcopy(flow)
    norm_flow.setdefault("version", 1)
    norm_settings = normalize_settings(settings)
    seen_ids: set[str] = set()
    seen_keys: set[str] = set()
    subtable_keys: dict[str, list[dict]] = {}

    for node, _parent, depth in iter_nodes(norm_flow["flow"]):
        nid = node.get("id")
        if not isinstance(nid, str) or not nid:
            errors.append(f"节点缺少 id：{node.get('title') or node.get('type')}")
            continue
        if nid in seen_ids:
            errors.append(f"节点 id 重复：{nid}")
        seen_ids.add(nid)
        ntype = node.get("type")
        label = node.get("title") or nid
        if ntype not in NODE_TYPES:
            errors.append(f"节点 {label}：未知类型 {ntype!r}")
            continue
        if not isinstance(node.get("title"), str):
            node["title"] = str(ntype)
        if ntype == "open":
            url = str(node.get("url") or "").strip()
            if not url:
                errors.append(f"节点「{label}」：网址不能为空")
            elif not (url.startswith(("http://", "https://")) or "{page}" in url):
                errors.append(f"节点「{label}」：网址必须以 http(s):// 开头")
            if node.get("wait_until") not in (None, "load", "domcontentloaded", "networkidle"):
                errors.append(f"节点「{label}」：wait_until 无效")
        elif ntype == "wait":
            mode = node.get("mode", "delay")
            if mode not in ("delay", "element"):
                errors.append(f"节点「{label}」：wait.mode 只能是 delay / element")
            elif mode == "delay":
                try:
                    if int(node.get("ms", 0)) < 0:
                        raise ValueError
                except Exception:
                    errors.append(f"节点「{label}」：ms 必须是非负整数")
            else:
                _validate_target(node.get("target"), f"节点「{label}」", errors)
        elif ntype == "click":
            _validate_target(node.get("target"), f"节点「{label}」", errors)
        elif ntype == "input":
            _validate_target(node.get("target"), f"节点「{label}」", errors)
            if not isinstance(node.get("text"), str):
                errors.append(f"节点「{label}」：输入文本必须是字符串")
        elif ntype == "scroll":
            if node.get("scope", "page") not in ("page", "container"):
                errors.append(f"节点「{label}」：scroll.scope 只能是 page / container")
            if node.get("scope") == "container":
                _validate_target(node.get("container"), f"节点「{label}」", errors)
            if node.get("mode", "screen") not in ("screen", "bottom", "times"):
                errors.append(f"节点「{label}」：scroll.mode 只能是 screen / bottom / times")
            if node.get("mode") == "times":
                try:
                    if int(node.get("times", 1)) < 1:
                        raise ValueError
                except Exception:
                    errors.append(f"节点「{label}」：times 必须 ≥1")
        elif ntype == "loop_list":
            _validate_target(node.get("items"), f"节点「{label}」", errors)
            try:
                if int(node.get("max_loops", 0) or 0) < 0:
                    raise ValueError
            except Exception:
                errors.append(f"节点「{label}」：max_loops 必须是非负整数")
            try:
                if int(node.get("wait_ms", 0) or 0) < 0:
                    raise ValueError
            except Exception:
                errors.append(f"节点「{label}」：wait_ms 必须是非负整数")
            children = node.setdefault("children", [])
            if not isinstance(children, list):
                errors.append(f"节点「{label}」：children 必须是数组")
        elif ntype == "loop_page":
            mode = node.get("mode", "click_next")
            if mode not in ("click_next", "scroll", "url_template"):
                errors.append(f"节点「{label}」：loop_page.mode 只能是 click_next / scroll / url_template")
            if mode == "click_next":
                _validate_target(node.get("next"), f"节点「{label}」", errors)
            if mode == "url_template":
                tpl = str(node.get("url_template") or "")
                if "{page}" not in tpl:
                    errors.append(f"节点「{label}」：url_template 必须包含 {{page}}")
            try:
                if int(node.get("max_pages", 20) or 0) < 1:
                    raise ValueError
            except Exception:
                errors.append(f"节点「{label}」：max_pages 必须 ≥1")
            children = node.setdefault("children", [])
            if not isinstance(children, list):
                errors.append(f"节点「{label}」：children 必须是数组")
        elif ntype == "extract":
            table = str(node.get("table") or "main")
            node["table"] = table
            _validate_fields(node.get("fields"), f"节点「{label}」", errors, seen_keys)
            if node.get("repeat"):
                _validate_target(node["repeat"], f"节点「{label}」repeat", errors)
            if table == "main":
                for f in node.get("fields") or []:
                    if isinstance(f, dict) and str(f.get("key") or "").strip():
                        subtable_keys.setdefault("main", []).append({"key": str(f["key"]).strip(), "name": f.get("name") or f["key"]})
            elif table != "loop_vars":
                for f in node.get("fields") or []:
                    if isinstance(f, dict) and str(f.get("key") or "").strip():
                        subtable_keys.setdefault(table, []).append({"key": str(f["key"]).strip(), "name": f.get("name") or f["key"]})
        elif ntype == "filter":
            _validate_filter(node, label, errors)
        elif ntype == "back":
            pass
        if depth > 8:
            errors.append(f"节点「{label}」：循环嵌套过深（>8 层）")

    def _check_filter_scope(nodes: list, ancestors: list[str]) -> None:
        for n in nodes or []:
            if not isinstance(n, dict):
                continue
            nt = n.get("type")
            if nt == "filter" and "loop_list" not in ancestors:
                errors.append(f"节点「{n.get('title') or n.get('id')}」：筛选节点必须放在列表循环内使用")
            ch = n.get("children")
            if isinstance(ch, list):
                _check_filter_scope(ch, [*ancestors, str(nt)])

    _check_filter_scope(norm_flow["flow"], [])

    # 补全/同步子表定义
    for name, cols in subtable_keys.items():
        if name == "main":
            continue
        cfg = norm_settings["subtables"].get(name)
        if not isinstance(cfg, dict):
            cfg = {"name": name}
        existing = {c.get("key"): c for c in (cfg.get("columns") or []) if isinstance(c, dict)}
        merged = []
        seen_c = set()
        for c in cols:
            if c["key"] in seen_c:
                continue
            seen_c.add(c["key"])
            old = existing.get(c["key"], {})
            merged.append({"key": c["key"], "name": old.get("name") or c["name"]})
        cfg["name"] = cfg.get("name") or name
        cfg["columns"] = merged
        norm_settings["subtables"][name] = cfg

    return norm_flow, norm_settings, errors


def validate_task_payload(flow: Any, settings: Any) -> tuple[dict, dict, list[str]]:
    try:
        return validate_flow(flow, settings)
    except ValueError as exc:
        return flow or {"version": 1, "flow": []}, normalize_settings(settings), [str(exc)]


def collect_schema(flow_snapshot: dict, settings: dict | None = None) -> dict:
    """从 flow 快照收集导出/展示列定义。返回 {main:[{key,name}], subtables:{name:{title,columns}}}。"""
    settings = settings or {}
    main: list[dict] = []
    main_keys: set[str] = set()
    subtables: dict[str, dict] = {}
    nodes = (flow_snapshot or {}).get("flow") or []
    for node, _, _ in iter_nodes(nodes):
        if node.get("type") != "extract":
            continue
        table = str(node.get("table") or "main")
        if table == "loop_vars":
            continue
        for f in node.get("fields") or []:
            if not isinstance(f, dict):
                continue
            key = str(f.get("key") or "").strip()
            if not key:
                continue
            col = {"key": key, "name": f.get("name") or key, "mode": str(f.get("mode") or "text")}
            if table == "main":
                if key not in main_keys:
                    main_keys.add(key)
                    main.append(col)
            else:
                st = subtables.setdefault(table, {"title": table, "columns": []})
                if not any(c["key"] == key for c in st["columns"]):
                    st["columns"].append(col)
    for name, cfg in (settings.get("subtables") or {}).items():
        if name in subtables and isinstance(cfg, dict):
            subtables[name]["title"] = cfg.get("name") or name
            for c in subtables[name]["columns"]:
                for sc in cfg.get("columns") or []:
                    if isinstance(sc, dict) and sc.get("key") == c["key"] and sc.get("name"):
                        c["name"] = sc["name"]
    return {"main": main, "subtables": subtables}


def node_summary(node: dict) -> str:
    """节点的一行摘要（给流程画布/列表显示）。"""
    t = node.get("type")
    if t == "open":
        return str(node.get("url") or "")
    if t == "click":
        return (node.get("target") or {}).get("selector", "")
    if t == "input":
        return f"输入：{str(node.get('text') or '')[:30]}"
    if t == "wait":
        if node.get("mode") == "element":
            return f"等待元素 {(node.get('target') or {}).get('selector', '')}"
        return f"{node.get('ms', 0)} ms"
    if t == "scroll":
        return {"screen": "滚动一屏", "bottom": "滚动到底部", "times": f"滚动 {node.get('times', 1)} 次"}.get(node.get("mode", "screen"), "")
    if t == "login":
        return "手动登录并保存会话"
    if t == "loop_list":
        return f"{len(node.get('children') or [])} 步 · {(node.get('items') or {}).get('selector', '')}"
    if t == "loop_page":
        mode = {"click_next": "点击下一页", "scroll": "滚动加载", "url_template": "URL 模板"}.get(node.get("mode", "click_next"), "")
        return f"{mode} · 最多 {node.get('max_pages', 20)} 页 · {len(node.get('children') or [])} 步"
    if t == "extract":
        table = node.get("table") or "main"
        n = len(node.get("fields") or [])
        return f"{'主表' if table == 'main' else '子表 ' + table} · {n} 个字段"
    if t == "filter":
        match = node.get("match") or {}
        op = FILTER_OP_LABELS.get(str(match.get("op") or ""), "条件")
        vals = [str(v) for v in (match.get("values") or []) if str(v).strip()] or [str(match.get("value") or "") if match.get("value") else ""]
        vals = [v for v in vals if v]
        return f"{op}：{' / '.join(vals)[:48] or '未设置'} · 不匹配跳过本项"
    if t == "back":
        return "返回上一级页面"
    return ""
