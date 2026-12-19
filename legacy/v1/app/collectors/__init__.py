"""采集器注册表。"""

from __future__ import annotations

from .placeholders import PlaceholderCollector
from .xiaomi import XiaomiCollector

PLATFORM_LABELS = {
    "xiaomi": "小米商城",
    "jd": "京东",
    "taobao": "淘宝/天猫",
    "pdd": "拼多多",
}


def get_collector(platform: str, settings: dict | None = None):
    if platform == "xiaomi":
        return XiaomiCollector(settings)
    if platform in ("jd", "taobao", "pdd"):
        return PlaceholderCollector(platform, PLATFORM_LABELS[platform])
    raise ValueError(f"未知平台：{platform}")
