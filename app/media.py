"""媒体文件采集（图片 / 视频 / 音频）：解析页面真实媒体地址，下载到 data/media 目录。

字段 mode=media 时由引擎调用：
- 解析元素真实媒体地址（img: currentSrc/src/data-src/data-original/srcset；video/audio: currentSrc/src/source）
- 默认下载到 <数据目录>/media/<run_目录>/<hash-原文件名>.<ext>，字段值保存相对数据目录的路径 `media/run_12/xxxx.jpg`
- 下载失败或 URL 无法访问时保留原始媒体 URL（不丢数据，日志有告警）
- 字段配置 media.kind: auto/image/video/audio；media.download=false 时只返回媒体 URL 不下载
"""
from __future__ import annotations

import base64
import hashlib
import re
from pathlib import Path
from urllib.parse import unquote, urlparse

from .runtime_paths import data_dir

# 单个媒体文件上限（字节）：防止超大视频把内存/磁盘撑爆
MAX_MEDIA_BYTES = 200 * 1024 * 1024

_EXT_KIND = {
    ".jpg": "image", ".jpeg": "image", ".png": "image", ".gif": "image", ".webp": "image",
    ".bmp": "image", ".svg": "image", ".avif": "image", ".ico": "image",
    ".mp4": "video", ".m4v": "video", ".mov": "video", ".webm": "video", ".ogv": "video",
    ".mkv": "video", ".avi": "video", ".flv": "video", ".wmv": "video",
    ".mp3": "audio", ".wav": "audio", ".ogg": "audio", ".m4a": "audio", ".aac": "audio",
    ".flac": "audio", ".opus": "audio", ".weba": "audio",
}
_CTYPE_EXT = {
    "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png", "image/gif": ".gif",
    "image/webp": ".webp", "image/svg+xml": ".svg", "image/bmp": ".bmp", "image/avif": ".avif",
    "image/x-icon": ".ico",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
    "video/x-matroska": ".mkv", "video/ogg": ".ogv", "video/x-msvideo": ".avi",
    "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/aac": ".aac",
    "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/ogg": ".ogg", "audio/webm": ".weba",
}

# 在页面元素上解析真实媒体地址：loc.evaluate(MEDIA_ELEMENT_JS, want)（返回 {url, kind} 或 null）
MEDIA_ELEMENT_JS = r"""(el, want) => {
  if (!el || el.nodeType !== 1) return null;
  const mode = ['image', 'video', 'audio'].includes(want) ? want : 'auto';
  const abs = (u) => {
    const s = String(u || '').trim();
    if (!s) return '';
    try { return new URL(s, location.href).href; } catch (e) { return s; }
  };
  const fromSrcset = (s) => {
    const parts = String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return '';
    let best = '', bestW = -1;
    for (const p of parts) {
      const seg = p.split(/\s+/);
      const u = seg[0]; const d = seg[1] || '';
      let w = 1;
      if (d.endsWith('w')) w = parseFloat(d) || 1;
      else if (d.endsWith('x')) w = (parseFloat(d) || 1) * 1000;
      if (w > bestW) { bestW = w; best = u; }
    }
    return best;
  };
  const isPlaceholder = (u) => /^data:image\/(gif|png);base64,/i.test(u) && u.length < 500;
  const pickBest = (list) => {
    const ok = list.map((x) => String(x || '').trim()).filter(Boolean);
    if (!ok.length) return '';
    return ok.find((u) => !isPlaceholder(u)) || ok[0];
  };
  const pickImg = (n) => pickBest([
    n.getAttribute('data-src'), n.getAttribute('data-original'), n.getAttribute('data-lazy-src'),
    n.getAttribute('data-url'), n.getAttribute('data-echo'),
    n.currentSrc, n.getAttribute('src'),
    fromSrcset(n.getAttribute('srcset') || n.getAttribute('data-srcset')),
  ]);
  const pickAv = (n) => {
    const direct = pickBest([n.currentSrc, n.getAttribute('src'), n.getAttribute('data-src'), n.getAttribute('data-url')]);
    if (direct) return direct;
    const srcEl = n.querySelector && n.querySelector('source[src], source[data-src]');
    if (srcEl) return pickBest([srcEl.getAttribute('src'), srcEl.getAttribute('data-src'), fromSrcset(srcEl.getAttribute('srcset'))]);
    return fromSrcset(n.getAttribute('srcset')) || '';
  };
  const mediaOf = (e) => {
    const tag = String(e.tagName || '').toLowerCase();
    if (tag === 'img') { const u = pickImg(e); return u ? { url: abs(u), kind: 'image' } : null; }
    if (tag === 'video') { const u = pickAv(e); return u ? { url: abs(u), kind: 'video' } : null; }
    if (tag === 'audio') { const u = pickAv(e); return u ? { url: abs(u), kind: 'audio' } : null; }
    if (tag === 'source') {
      const u = pickBest([e.getAttribute('src'), e.getAttribute('data-src'), fromSrcset(e.getAttribute('srcset'))]);
      if (!u) return null;
      const p = String((e.parentElement && e.parentElement.tagName) || '').toLowerCase();
      return { url: abs(u), kind: p === 'video' ? 'video' : p === 'audio' ? 'audio' : 'image' };
    }
    return null;
  };
  const self = mediaOf(el);
  if (self) {
    if (mode !== 'auto' && self.kind !== mode) return null;
    return self;
  }
  if (String(el.tagName || '').toLowerCase() === 'a' && el.href) {
    const k = (() => {
      const p = String(el.getAttribute('href') || '').split('?')[0].toLowerCase();
      if (/\.(jpe?g|png|gif|webp|bmp|svg|avif)$/.test(p)) return 'image';
      if (/\.(mp4|m4v|mov|webm|ogv|mkv|avi)$/.test(p)) return 'video';
      if (/\.(mp3|wav|ogg|m4a|aac|flac)$/.test(p)) return 'audio';
      return '';
    })();
    if (k && (mode === 'auto' || mode === k)) return { url: abs(el.getAttribute('href')), kind: k };
  }
  // 容器元素：在内部查找媒体（优先 video/audio，其次 img）
  const order = mode === 'image' ? ['img']
    : mode === 'video' ? ['video', 'source']
      : mode === 'audio' ? ['audio', 'source']
        : ['video', 'audio', 'img', 'source'];
  for (const tag of order) {
    const nodes = Array.from(el.querySelectorAll(tag));
    for (const n of nodes) {
      const m = mediaOf(n);
      if (m) return m;
    }
  }
  return null;
}"""


def media_root() -> Path:
    """媒体文件根目录：<数据目录>/media（自动创建）。"""
    d = data_dir() / "media"
    d.mkdir(parents=True, exist_ok=True)
    return d


def guess_kind(url: str = "", content_type: str = "") -> str:
    """根据 Content-Type 或 URL 后缀判断媒体类型：image / video / audio / file。"""
    ct = (content_type or "").lower().split(";")[0].strip()
    if ct.startswith("image/"):
        return "image"
    if ct.startswith("video/"):
        return "video"
    if ct.startswith("audio/"):
        return "audio"
    ext = Path(urlparse(url or "").path.lower()).suffix
    return _EXT_KIND.get(ext, "file")


def ext_for(url: str = "", content_type: str = "", kind: str = "") -> str:
    """确定保存文件的扩展名（优先 Content-Type，其次 URL 后缀，最后按类型兜底）。"""
    ct = (content_type or "").lower().split(";")[0].strip()
    if ct in _CTYPE_EXT:
        return _CTYPE_EXT[ct]
    ext = Path(urlparse(url or "").path).suffix.lower()
    if re.fullmatch(r"\.[a-z0-9]{2,5}", ext):
        return ext
    return {"image": ".jpg", "video": ".mp4", "audio": ".mp3"}.get(kind or "", ".bin")


def safe_stem(url: str) -> str:
    """从 URL 路径生成可读且安全的文件名主体（保留原文件名便于辨认）。"""
    stem = unquote(Path(urlparse(url or "").path).stem or "")
    stem = re.sub(r"[^A-Za-z0-9_-]+", "-", stem).strip("-")[:40]
    return stem or "media"


def make_filename(url: str, content_type: str = "", kind: str = "") -> str:
    """生成稳定且防冲突的媒体文件名：<url hash 10位>-<原文件名>.<ext>。"""
    h = hashlib.sha1((url or "").encode("utf-8", "ignore")).hexdigest()[:10]
    k = kind if kind in ("image", "video", "audio") else guess_kind(url, content_type)
    return f"{h}-{safe_stem(url)}{ext_for(url, content_type, k)}"


def run_rel_dir(run_id: int | None = None, task_id: int | None = None, preview_only: bool = False) -> str:
    """媒体存放子目录（相对 media/）：正式运行按运行 id，调试按任务 id，其它归 adhoc。"""
    if run_id is not None:
        return f"run_{int(run_id)}"
    if task_id is not None:
        return f"task_{int(task_id)}_debug"
    return "adhoc"


def media_rel_path(rel_dir: str, filename: str) -> str:
    """字段值里的相对数据目录路径（统一用 / 分隔，前端以 /media/... 访问）。"""
    return f"media/{rel_dir}/{filename}"


def decode_data_url(url: str) -> tuple[bytes, str]:
    """解码 data: URL，返回 (bytes, content_type)；无法解析返回 (b'', '')。"""
    m = re.match(r"^data:([^;,]*)(;base64)?,(.*)$", url or "", re.S)
    if not m:
        return b"", ""
    ctype = m.group(1) or ""
    raw = m.group(3) or ""
    try:
        if m.group(2):
            return base64.b64decode(raw), ctype
        return unquote(raw).encode("utf-8"), ctype
    except Exception:
        return b"", ""
