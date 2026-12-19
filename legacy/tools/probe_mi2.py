"""分析小米商城 detail bundle：找出所有后端 API 路径（用于定位评论接口）。"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUNDLE = ROOT / "docs" / "octoparse-analysis" / "mi-detail-bundle.js"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    t = BUNDLE.read_text(encoding="utf-8", errors="ignore")

    # host.xxx + "/path" 形式
    for m in re.finditer(r'host\.(\w+)\s*\+\s*["\'](/[^"\']+)', t):
        print("API:", m.group(1), m.group(2))

    # 所有以 / 开头的字符串字面量，过滤出像接口的
    cand = sorted(set(re.findall(r'["\'](/[a-z][a-z0-9_/-]{3,80})["\']', t)))
    print("--- 路径字符串 ---")
    for c in cand:
        print("  ", c)

    # 搜"评论/评价"相关的关键词
    print("--- 关键词计数 ---")
    for kw in ("comment", "Comment", "evaluate", "评价", "commentList", "getComment"):
        print(f"  {kw}: {t.count(kw)}")

    # 找所有 chunk 名（webpack 按需加载）
    chunks = sorted(set(re.findall(r'([A-Za-z0-9_/-]+)\.(?:js|html)', t)))
    hits = [c for c in chunks if any(k in c.lower() for k in ("comment", "buy", "detail", "evaluate"))]
    print("--- chunk 名候选 ---")
    for c in hits[:40]:
        print("  ", c)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
