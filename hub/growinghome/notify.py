"""告警推送：ntfy、Bark、Telegram、飞书、企业微信、钉钉、通用 Webhook。

config.yaml 示例：
notify:
  min_level: warning        # info | warning | critical
  repeat_min: 30            # 同一告警多久内不重复推送
  channels:
    - {type: ntfy, url: https://ntfy.sh, topic: my-turtle-xyz}
    - {type: bark, url: https://api.day.app/YOUR_KEY}
    - {type: telegram, bot_token: "123:abc", chat_id: "456", min_level: critical}
    - {type: feishu, webhook: https://open.feishu.cn/open-apis/bot/v2/hook/xxx}
    - {type: wecom, webhook: https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx}
    - {type: dingtalk, webhook: https://oapi.dingtalk.com/robot/send?access_token=xxx}
    - {type: webhook, url: https://example.com/hook}
"""
from __future__ import annotations

import json
import logging
import threading
import time
import urllib.parse
import urllib.request

log = logging.getLogger("gh.notify")
LEVELS = {"info": 0, "warning": 1, "critical": 2}
ICON = {"info": "ℹ️", "warning": "⚠️", "critical": "🚨"}


def _post_json(url: str, body: dict, headers: dict | None = None) -> None:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"content-type": "application/json", **(headers or {})})
    urllib.request.urlopen(req, timeout=10).read()


class Notifier:
    def __init__(self, cfg: dict):
        self.cfg = cfg or {}
        self.channels = self.cfg.get("channels") or []
        self.min_level = self.cfg.get("min_level", "warning")
        self.repeat_s = float(self.cfg.get("repeat_min", 30)) * 60
        self._last: dict[str, float] = {}
        self.sent: list[dict] = []  # 最近发送记录（测试与界面展示用）

    def send(self, level: str, code: str, message: str, title: str = "GrowingHome") -> bool:
        if LEVELS.get(level, 0) < LEVELS.get(self.min_level, 1):
            return False
        now = time.time()
        if now - self._last.get(code, 0) < self.repeat_s:
            return False
        self._last[code] = now
        self.sent.append({"ts": now, "level": level, "code": code, "message": message})
        self.sent = self.sent[-50:]
        for ch in self.channels:
            if LEVELS.get(level, 0) < LEVELS.get(ch.get("min_level", self.min_level), 1):
                continue
            threading.Thread(target=self._send_one, args=(ch, level, title, message), daemon=True).start()
        return True

    def _send_one(self, ch: dict, level: str, title: str, message: str) -> None:
        text = f"{ICON.get(level, '')} {title}\n{message}"
        t = ch.get("type")
        try:
            if t == "ntfy":
                url = ch.get("url", "https://ntfy.sh").rstrip("/") + "/" + ch["topic"]
                headers = {"Title": title.encode("utf-8").decode("latin-1", "ignore") or "GrowingHome",
                           "Priority": {"info": "3", "warning": "4", "critical": "5"}[level]}
                if ch.get("token"):
                    headers["Authorization"] = f"Bearer {ch['token']}"
                req = urllib.request.Request(url, data=message.encode("utf-8"), headers=headers)
                urllib.request.urlopen(req, timeout=10).read()
            elif t == "bark":
                url = ch["url"].rstrip("/") + "/" + urllib.parse.quote(title) + "/" + urllib.parse.quote(message)
                if level == "critical":
                    url += "?level=critical"
                urllib.request.urlopen(url, timeout=10).read()
            elif t == "telegram":
                _post_json(f"https://api.telegram.org/bot{ch['bot_token']}/sendMessage",
                           {"chat_id": ch["chat_id"], "text": text})
            elif t == "feishu":
                _post_json(ch["webhook"], {"msg_type": "text", "content": {"text": text}})
            elif t == "wecom":
                _post_json(ch["webhook"], {"msgtype": "text", "text": {"content": text}})
            elif t == "dingtalk":
                _post_json(ch["webhook"], {"msgtype": "text", "text": {"content": text}})
            elif t == "webhook":
                _post_json(ch["url"], {"level": level, "title": title, "message": message})
            else:
                log.warning("unknown notify channel %s", t)
        except Exception as e:  # noqa: BLE001
            log.warning("notify via %s failed: %s", t, e)
