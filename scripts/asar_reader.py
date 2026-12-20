"""极简 Electron ASAR 读取器：列出 / 提取 app.asar 中的文件。

用法:
  python scripts/asar_reader.py list <app.asar> [filter]
  python scripts/asar_reader.py extract <app.asar> <内部路径> <输出文件>
"""
from __future__ import annotations

import json
import struct
import sys
from pathlib import Path


class Asar:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._f = self.path.open("rb")
        size_buf = self._f.read(8)
        _, header_pickle_size = struct.unpack("<II", size_buf)
        header_buf = self._f.read(header_pickle_size)
        json_len = struct.unpack("<I", header_buf[4:8])[0]
        self.header = json.loads(header_buf[8 : 8 + json_len].decode("utf-8"))
        self.data_offset = 8 + header_pickle_size

    def _node(self, inner: str):
        node = self.header
        for part in inner.replace("\\", "/").strip("/").split("/"):
            node = node["files"][part]
        return node

    def read(self, inner: str) -> bytes:
        node = self._node(inner)
        if node.get("unpacked"):
            # unpacked 文件实际放在 app.asar.unpacked/ 下
            return (Path(str(self.path) + ".unpacked") / inner).read_bytes()
        if "offset" not in node or node["offset"] is None:
            raise IsADirectoryError(inner)
        self._f.seek(self.data_offset + int(node["offset"]))
        return self._f.read(int(node["size"]))

    def iter_files(self, node=None, prefix=""):
        node = node or self.header
        for name, child in node.get("files", {}).items():
            p = f"{prefix}/{name}" if prefix else name
            if "files" in child:
                yield from self.iter_files(child, p)
            else:
                yield p, int(child.get("size", 0))


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__)
        return 1
    cmd, asar_path = argv[1], argv[2]
    a = Asar(asar_path)
    if cmd == "list":
        flt = argv[3].lower() if len(argv) > 3 else ""
        for p, size in a.iter_files():
            if flt in p.lower():
                print(f"{size:>12}  {p}")
    elif cmd == "extract":
        inner, out = argv[3], argv[4]
        data = a.read(inner)
        Path(out).parent.mkdir(parents=True, exist_ok=True)
        Path(out).write_bytes(data)
        print(f"wrote {out} ({len(data)} bytes)")
    else:
        print(__doc__)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
