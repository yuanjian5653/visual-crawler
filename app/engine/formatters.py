"""字段格式化操作（对应八爪鱼 FormatType 的常用子集）。"""
from __future__ import annotations

import html
import re


def apply_format(value: str, ops: list | None) -> str:
    v = "" if value is None else str(value)
    for op in ops or []:
        if not isinstance(op, dict):
            continue
        kind = op.get("op")
        try:
            if kind == "trim":
                v = v.strip()
            elif kind == "collapse_space":
                v = re.sub(r"\s+", " ", v).strip()
            elif kind == "replace":
                find = str(op.get("find", ""))
                if find:
                    v = v.replace(find, str(op.get("replace", "")))
            elif kind == "regex":
                pattern = str(op.get("pattern", ""))
                if pattern:
                    v = re.sub(pattern, str(op.get("replacement", "")), v)
            elif kind == "prefix":
                if v != "":
                    v = str(op.get("text", "")) + v
            elif kind == "suffix":
                if v != "":
                    v = v + str(op.get("text", ""))
            elif kind == "html_decode":
                v = html.unescape(v)
        except Exception:
            # 格式化失败保留上一步的值，不让整次运行失败
            continue
    return v
