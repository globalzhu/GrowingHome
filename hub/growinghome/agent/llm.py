"""大模型提供方：Claude（Anthropic Messages API）、OpenAI 兼容接口（通义千问、DeepSeek 等）、离线 Mock。

只用标准库 urllib 发请求，不依赖任何 SDK。所有任务按档位（smart / vision / fast）选模型。
"""
from __future__ import annotations

import base64
import json
import logging
import re
import time
import urllib.error
import urllib.request

log = logging.getLogger("gh.llm")


class LLMError(RuntimeError):
    pass


def extract_json(text: str) -> dict:
    """从模型输出里取出第一个 JSON 对象（兼容 ```json 代码块和前后多余文字）。"""
    if not text:
        raise LLMError("空响应")
    m = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    candidates = [m.group(1)] if m else []
    start = text.find("{")
    if start >= 0:
        depth, in_str, esc = 0, False, False
        for i, ch in enumerate(text[start:], start):
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    candidates.append(text[start:i + 1])
                    break
    for c in candidates:
        try:
            obj = json.loads(c)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            continue
    raise LLMError(f"响应里没有可解析的 JSON：{text[:200]}")


def _post(url: str, headers: dict, body: dict, timeout: float, retries: int = 2) -> dict:
    data = json.dumps(body).encode("utf-8")
    last = None
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, data=data, headers={"content-type": "application/json", **headers})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:500]
            last = LLMError(f"HTTP {e.code}: {detail}")
            if e.code not in (429, 500, 502, 503, 504, 529):
                break
        except Exception as e:  # noqa: BLE001
            last = LLMError(str(e))
        time.sleep(2 * (attempt + 1))
    raise last or LLMError("请求失败")


class Provider:
    name = "base"

    def __init__(self, cfg: dict, timeout_s: float = 60):
        self.cfg = cfg
        self.models = cfg.get("models", {})
        self.timeout = timeout_s

    def model(self, tier: str) -> str:
        return self.models.get(tier) or self.models.get("smart")

    def complete(self, task: str, tier: str, system: str, user_text: str,
                 images: list[bytes] | None = None, max_tokens: int = 1500, context: dict | None = None) -> str:
        raise NotImplementedError

    def complete_json(self, *args, **kwargs) -> dict:
        return extract_json(self.complete(*args, **kwargs))


class AnthropicProvider(Provider):
    name = "claude"

    def complete(self, task, tier, system, user_text, images=None, max_tokens=1500, context=None) -> str:
        if not self.cfg.get("api_key"):
            raise LLMError("未配置 Anthropic API Key（ANTHROPIC_API_KEY）")
        content = []
        for img in images or []:
            content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                                        "data": base64.b64encode(img).decode()}})
        content.append({"type": "text", "text": user_text})
        body = {"model": self.model(tier), "max_tokens": max_tokens, "system": system,
                "messages": [{"role": "user", "content": content}]}
        url = self.cfg.get("base_url", "https://api.anthropic.com").rstrip("/") + "/v1/messages"
        res = _post(url, {"x-api-key": self.cfg["api_key"], "anthropic-version": "2023-06-01"}, body, self.timeout)
        return "".join(b.get("text", "") for b in res.get("content", []) if b.get("type") == "text")


class OpenAICompatProvider(Provider):
    name = "openai_compat"

    def complete(self, task, tier, system, user_text, images=None, max_tokens=1500, context=None) -> str:
        if not self.cfg.get("api_key"):
            raise LLMError("未配置 OpenAI 兼容接口的 API Key（OPENAI_COMPAT_API_KEY）")
        if images:
            content = [{"type": "text", "text": user_text}] + [
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(i).decode()}}
                for i in images
            ]
        else:
            content = user_text
        body = {"model": self.model(tier), "max_tokens": max_tokens, "temperature": 0.3,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}]}
        url = self.cfg["base_url"].rstrip("/") + "/chat/completions"
        res = _post(url, {"authorization": f"Bearer {self.cfg['api_key']}"}, body, self.timeout)
        return res["choices"][0]["message"]["content"] or ""


class MockProvider(Provider):
    """离线模拟：不调用任何外部服务，按规则给出合理输出，用于模拟模式和测试。"""

    name = "mock"

    def complete(self, task, tier, system, user_text, images=None, max_tokens=1500, context=None) -> str:
        ctx = context or {}
        if task == "plan":
            return json.dumps(self._plan(ctx), ensure_ascii=False)
        if task == "health":
            return json.dumps({
                "turtle_visible": True,
                "risk_level": "normal",
                "observations": {"eyes": "睁开、无肿胀", "shell": "未见白斑或软化", "skin": "未见异常", "behavior": "活动正常"},
                "summary": "（模拟 AI）画面中未见异常迹象。",
                "suggestions": [],
                "vet_recommended": False,
            }, ensure_ascii=False)
        if task == "locate":
            where = (ctx.get("sim_truth") or {}).get("turtle", {}).get("where", "unknown")
            return json.dumps({"where": where, "confidence": 0.9 if where != "unknown" else 0.2})
        if task == "feeding_review":
            left = (ctx.get("sim_truth") or {}).get("food_in_water")
            units = ctx.get("units") or 1
            ratio = 1.0 if left is None else max(0.0, min(1.0, 1 - left / units))
            return json.dumps({"eaten_ratio": round(ratio, 2), "leftover": "无" if ratio > 0.9 else "有少量残饵",
                               "summary": f"（模拟 AI）估计吃掉约 {ratio:.0%}"}, ensure_ascii=False)
        if task == "chat":
            s = ctx.get("status", {}).get("readings", {})
            reply = (f"（模拟 AI）现在水温约 {s.get('water_temp_1', '—')} ℃，晒点 {s.get('bask_temp', '—')} ℃。"
                     "接入真实大模型后我可以结合历史数据回答。")
            return json.dumps({"reply": reply, "actions": []}, ensure_ascii=False)
        if task == "explain":
            return json.dumps({"summary": "（模拟 AI）请按告警提示检查设备。", "steps": []}, ensure_ascii=False)
        return "{}"

    @staticmethod
    def _plan(ctx: dict) -> dict:
        base = dict(ctx.get("default_plan") or {})
        notes = []
        fb = ctx.get("feeding_7d") or []
        ratios = [f.get("eaten_ratio") for f in fb if f.get("eaten_ratio") is not None]
        if base.get("feedings") and ratios and sum(ratios) / len(ratios) < 0.7:
            for f in base["feedings"]:
                f["units"] = max(1, f["units"] - 1)
            notes.append("最近剩饵偏多，份量减 1")
        tds = ctx.get("water_quality", {})
        if tds.get("tds_rise") and tds["tds_rise"] > tds.get("tds_rise_alert", 150):
            base["water_change"] = {"recommended": True, "percent": 30, "reason": f"TDS 比换水后高了 {tds['tds_rise']:.0f} ppm"}
        base["summary"] = "（模拟 AI）" + ("；".join(notes) if notes else "环境稳定，沿用物种默认节律。")
        base["human_tasks"] = [{"title": "检查过滤棉是否需要冲洗", "priority": "low"}]
        return base


def build_provider(ai_cfg: dict) -> Provider:
    name = ai_cfg.get("provider", "mock")
    timeout = float(ai_cfg.get("timeout_s", 60))
    pcfg = (ai_cfg.get("providers") or {}).get(name, {})
    if name == "claude":
        return AnthropicProvider(pcfg, timeout)
    if name == "openai_compat":
        return OpenAICompatProvider(pcfg, timeout)
    return MockProvider({}, timeout)
