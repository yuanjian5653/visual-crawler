"""最小化的 asar 读取器：只读文件头和按路径抽文件，不依赖 npm 包。

用法：
    python tools/asar_reader.py list   <app.asar>
    python tools/asar_reader.py extract <app.asar> <路径在asar内> <输出文件>
    python tools/asar_reader.py grep   <app.asar> <正则> [--max N]

asar 格式：8 字节头（4 字节 pickle 大小 + 4 字节 header pickle 大小）+ header JSON + 文件内容拼接
"""

import json
import re
import struct
import sys
from pathlib import Path


class Asar:
    def __init__(self, path: str):
        self.path = Path(path)
        self.base = 0
        self.header = {}
        with self.path.open("rb") as f:
            head = f.read(8)
            if len(head) < 8:
                raise ValueError("文件太小，不是 asar")
            _, header_pickle_size = struct.unpack("<II", head)
            pickle = f.read(header_pickle_size)
            # pickle 布局：[4字节 payload 大小][4字节 JSON 字符串长度][JSON 文本]
            json_size = struct.unpack("<I", pickle[4:8])[0]
            self.header = json.loads(pickle[8 : 8 + json_size].decode("utf-8"))
            self.base = 8 + header_pickle_size

    def iter_files(self, node=None, prefix=""):
        node = node or self.header
        for name, item in node.get("files", {}).items():
            full = f"{prefix}/{name}" if prefix else name
            if "files" in item:
                yield from self.iter_files(item, full)
            else:
                yield full, item

    def read(self, member: str) -> bytes:
        node = self.header
        for part in member.strip("/").split("/"):
            node = node.get("files", {}).get(part)
            if node is None:
                raise KeyError(member)
        if "files" in node:
            raise IsADirectoryError(member)
        if node.get("unpacked"):
            raise ValueError(f"{member} 在 app.asar.unpacked 里，请直接读磁盘")
        size = int(node.get("size", 0))
        with self.path.open("rb") as f:
            f.seek(self.base + int(node.get("offset", 0)))
            return f.read(size)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) < 3:
        print(__doc__)
        return 2

    cmd, asar_path = sys.argv[1], sys.argv[2]
    asar = Asar(asar_path)

    if cmd == "list":
        needle = sys.argv[3] if len(sys.argv) > 3 else ""
        for name, item in asar.iter_files():
            if needle in name:
                print(f"{int(item.get('size', 0)):>12}  {name}")
    elif cmd == "extract":
        data = asar.read(sys.argv[3])
        out = Path(sys.argv[4])
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(data)
        print(f"已写出 {out} ({len(data)} 字节)")
    elif cmd == "grep":
        pattern = re.compile(sys.argv[3])
        limit = 100
        if "--max" in sys.argv:
            limit = int(sys.argv[sys.argv.index("--max") + 1])
        hits = 0
        for name, item in asar.iter_files():
            if not name.endswith((".js", ".json", ".html", ".css")):
                continue
            if int(item.get("size", 0)) > 30_000_000:  # 跳过超大文件
                continue
            try:
                text = asar.read(name).decode("utf-8", "ignore")
            except Exception:
                continue
            if pattern.search(text):
                print(name)
                hits += 1
                if hits >= limit:
                    break
    else:
        print("未知命令:", cmd)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
