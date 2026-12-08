"""配置加载：YAML 文件 + 默认值 + 环境变量覆盖密钥。"""
from __future__ import annotations

import copy
import os
from datetime import datetime, tzinfo
from pathlib import Path
from typing import Any

import yaml

DEFAULTS: dict[str, Any] = {
    "home_id": "home1",
    "timezone": None,  # None = 使用系统时区，例如 "Asia/Shanghai"、"America/Chicago"
    "simulation": False,
    "sim_speed": 1.0,  # 模拟时间倍速（只在 simulation 模式下生效）
    "data_dir": "./data",
    "species": "generic",
    "tank": {"length_cm": 40, "width_cm": 40, "height_cm": 30, "water_depth_cm": 12},
    "turtles": [],  # [{name, species?, sex?, shell_mm, weight_g}]
    "http": {"host": "0.0.0.0", "port": 8080},
    "auth": {"admin_token": "", "viewer_token": ""},
    "mqtt": {
        "enabled": True,
        "host": "localhost",
        "port": 1883,
        "username": "",
        "password": "",
        "node_id": "core1",
    },
    "devices": {},
    "feeder": {"grams_per_unit": 0.4},
    "control": {
        "interval_s": 5,
        "heater_on_below": 0.3,
        "heater_off_above": 0.2,
        "min_switch_interval_s": 120,
        "node_offline_s": 120,
        "probe_max_diff_c": 1.5,
        "telemetry_store_interval_s": 60,
        "night_setback_c": 1.0,
        "brumation_enabled": False,
    },
    "ai": {
        "provider": "mock",  # claude | openai_compat | mock
        "approval": "confirm_big",  # auto | confirm_big | manual
        "plan_time": "05:30",
        "health_check_times": ["10:30", "16:00"],
        "location_check_min": 15,  # 0 = 关闭视觉位置识别
        "feeding_review_delay_min": 20,
        "timeout_s": 60,
        "providers": {
            "claude": {
                "api_key": "",
                "base_url": "https://api.anthropic.com",
                "models": {
                    "smart": "claude-sonnet-5-5",
                    "vision": "claude-sonnet-5-5",
                    "fast": "claude-haiku-5-5",
                },
            },
            "openai_compat": {
                "api_key": "",
                # 通义千问（北京）: https://dashscope.aliyuncs.com/compatible-mode/v1
                # DeepSeek: https://api.deepseek.com
                "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                "models": {"smart": "qwen-plus", "vision": "qwen3-vl-plus", "fast": "qwen-flash"},
            },
        },
    },
    "camera": {
        "enabled": True,
        # 0 / "/dev/video0" = USB 摄像头；"rtsp://..." = 网络摄像头；
        # "http://127.0.0.1:1984/api/frame.jpeg?src=tank" = 从 go2rtc 取帧；"sim" = 模拟画面
        "source": "sim",
        "snapshot_interval_min": 5,
        "keep_days": 7,
        "live_url": "",  # go2rtc 播放页，例如 http://hub.local:1984/stream.html?src=tank
    },
    "notify": {"min_level": "warning", "repeat_min": 30, "channels": []},
    "retention_days": 180,
}

SECRET_ENV = {
    ("auth", "admin_token"): "GH_ADMIN_TOKEN",
    ("auth", "viewer_token"): "GH_VIEWER_TOKEN",
    ("mqtt", "password"): "GH_MQTT_PASSWORD",
    ("ai", "providers", "claude", "api_key"): "ANTHROPIC_API_KEY",
    ("ai", "providers", "openai_compat", "api_key"): "OPENAI_COMPAT_API_KEY",
}


def deep_merge(base: dict, override: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def _set_path(d: dict, path: tuple, value: Any) -> None:
    for p in path[:-1]:
        d = d.setdefault(p, {})
    d[path[-1]] = value


def _get_path(d: dict, path: tuple) -> Any:
    for p in path:
        if not isinstance(d, dict) or p not in d:
            return None
        d = d[p]
    return d


def load_config(path: str | os.PathLike | None = None) -> dict:
    data: dict = {}
    if path and Path(path).exists():
        with open(path, encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}
    cfg = deep_merge(DEFAULTS, data)
    for keypath, env in SECRET_ENV.items():
        if os.environ.get(env) and not _get_path(cfg, keypath):
            _set_path(cfg, keypath, os.environ[env])
    if os.environ.get("GH_SIMULATION") in ("1", "true", "yes"):
        cfg["simulation"] = True
    cfg["_path"] = str(path) if path else None
    return cfg


def get_tz(cfg: dict) -> tzinfo:
    name = cfg.get("timezone")
    if name:
        from zoneinfo import ZoneInfo

        return ZoneInfo(name)
    return datetime.now().astimezone().tzinfo  # type: ignore[return-value]
