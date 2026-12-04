"""取帧与本地活动度计算。

source 支持：
- "sim"                         模拟器画面
- 0 / "/dev/video0"             USB 摄像头（OpenCV）
- "rtsp://user:pass@ip:554/stream1"  网络摄像头，例如 Tapo C110（OpenCV/FFmpeg）
- "http://127.0.0.1:1984/api/frame.jpeg?src=tank"  从 go2rtc 取一帧（推荐：摄像头只被 go2rtc 占用）
"""
from __future__ import annotations

import logging
import threading
import time
import urllib.request
from pathlib import Path

import numpy as np

try:
    import cv2  # type: ignore
except Exception:  # noqa: BLE001
    cv2 = None

log = logging.getLogger("gh.camera")


class Camera:
    def __init__(self, source, sim=None, timeout_s: float = 8.0):
        self.source = source
        self.sim = sim
        self.timeout_s = timeout_s
        self._cap = None
        self._lock = threading.Lock()

    def grab_jpeg(self) -> bytes | None:
        src = self.source
        try:
            if src == "sim":
                return self.sim.render_jpeg() if self.sim else None
            if isinstance(src, str) and src.startswith(("http://", "https://")):
                with urllib.request.urlopen(src, timeout=self.timeout_s) as r:
                    return r.read()
            return self._grab_cv()
        except Exception as e:  # noqa: BLE001
            log.warning("grab failed: %s", e)
            return None

    def _grab_cv(self) -> bytes | None:
        if cv2 is None:
            return None
        with self._lock:
            if self._cap is None or not self._cap.isOpened():
                src = int(self.source) if str(self.source).isdigit() else self.source
                self._cap = cv2.VideoCapture(src)
            for _ in range(4):  # 丢掉缓冲里的旧帧
                self._cap.grab()
            ok, frame = self._cap.read()
            if not ok:
                self._cap.release()
                self._cap = None
                return None
            ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
            return buf.tobytes() if ok else None


class ActivityMeter:
    """相邻两帧的像素差异 → 0–100 的活动分数。只是粗略指标，不调用大模型。"""

    def __init__(self):
        self.prev = None

    def update(self, jpeg: bytes) -> float | None:
        if cv2 is None or not jpeg:
            return None
        img = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
        if img is None:
            return None
        small = cv2.GaussianBlur(cv2.resize(img, (160, 120)), (5, 5), 0)
        if self.prev is None:
            self.prev = small
            return None
        diff = cv2.absdiff(small, self.prev)
        self.prev = small
        changed = float((diff > 18).mean())
        return round(min(100.0, changed * 400), 1)


class SnapshotStore:
    def __init__(self, directory: str | Path, keep_days: int = 7):
        self.dir = Path(directory)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.keep_days = keep_days

    def save(self, jpeg: bytes, ts: float, tag: str = "snap") -> str:
        name = time.strftime("%Y%m%d-%H%M%S", time.localtime(ts)) + f"-{tag}.jpg"
        p = self.dir / name
        p.write_bytes(jpeg)
        return str(p)

    def latest(self, n: int = 1, tag: str | None = None) -> list[Path]:
        files = sorted(self.dir.glob(f"*-{tag}.jpg" if tag else "*.jpg"))
        return files[-n:]

    def prune(self, now: float) -> None:
        cutoff = now - self.keep_days * 86400
        for p in self.dir.glob("*.jpg"):
            try:
                if p.stat().st_mtime < cutoff:
                    p.unlink()
            except OSError:
                pass
