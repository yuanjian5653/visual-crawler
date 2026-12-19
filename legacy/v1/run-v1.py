"""启动入口：python run.py [--port 8000] → http://127.0.0.1:8000"""

from __future__ import annotations

import argparse
from pathlib import Path

from app.env_setup import use_project_temp

ROOT = Path(__file__).resolve().parent


def main() -> None:
    parser = argparse.ArgumentParser(description="网店数据采集器")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    use_project_temp(ROOT)  # 必须在 uvicorn 启动 / 浏览器驱动前设置

    import uvicorn

    print(f"\n  网店数据采集器已启动： http://{args.host}:{args.port}\n  按 Ctrl+C 停止\n")
    uvicorn.run("app.main:app", host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
