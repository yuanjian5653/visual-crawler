"""京东 / 淘宝 / 拼多多：第一版占位采集器。"""

from __future__ import annotations

from .base import CollectorBase, RunContext


class PlaceholderCollector(CollectorBase):
    """未适配平台：明确提示，不假装成功。"""

    def __init__(self, platform: str, label: str):
        self.platform = platform
        self.label = label

    def run(self, ctx: RunContext) -> None:
        ctx.log(f"{self.label} 采集器尚未适配（第一版只做通了小米商城）。", "warn")
        ctx.log("后续适配要点：", "warn")
        if self.platform == "jd":
            ctx.log("  - 京东：商品详情页/搜索接口需处理签名与登录态", "warn")
        elif self.platform == "taobao":
            ctx.log("  - 淘宝/天猫：必须登录（Cookie 凭证）+ 抓接口响应", "warn")
        elif self.platform == "pdd":
            ctx.log("  - 拼多多：登录门槛与风控较高，建议先人工登录再抓包", "warn")
        raise NotImplementedError(f"{self.label} 采集器尚未适配")
