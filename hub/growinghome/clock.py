"""统一时钟。真实运行时就是系统时间；模拟模式可以加速（sim_speed），方便几分钟看完一整天。"""
from __future__ import annotations

import time
from datetime import datetime, tzinfo


class Clock:
    def __init__(self, tz: tzinfo, speed: float = 1.0, start_ts: float | None = None):
        self.tz = tz
        self.speed = max(0.01, float(speed))
        self._real0 = time.time()
        self._sim0 = start_ts if start_ts is not None else self._real0

    def ts(self) -> float:
        return self._sim0 + (time.time() - self._real0) * self.speed

    def now(self) -> datetime:
        return datetime.fromtimestamp(self.ts(), self.tz)

    def today(self) -> str:
        return self.now().date().isoformat()

    def real_seconds(self, sim_seconds: float) -> float:
        return sim_seconds / self.speed


class ManualClock(Clock):
    """测试用：时间只在 advance() 时前进。"""

    def __init__(self, tz: tzinfo, start_ts: float):
        super().__init__(tz, 1.0, start_ts)
        self._t = start_ts

    def ts(self) -> float:
        return self._t

    def advance(self, seconds: float) -> None:
        self._t += seconds
