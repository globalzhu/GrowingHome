"""物种参数模板：从 hub/species/*.yaml 读取。"""
from __future__ import annotations

from pathlib import Path

import yaml

SPECIES_DIR = Path(__file__).resolve().parent.parent / "species"

REQUIRED = ("water_temp", "bask_temp", "photoperiod_h", "feeding")


def load_all(directory: Path | str = SPECIES_DIR) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for p in sorted(Path(directory).glob("*.yaml")):
        with open(p, encoding="utf-8") as f:
            data = yaml.safe_load(f)
        missing = [k for k in REQUIRED if k not in data]
        if missing:
            raise ValueError(f"{p.name} 缺少字段: {missing}")
        out[data["id"]] = data
    return out


def stage_for(profile: dict, turtles: list[dict]) -> str:
    """有任何一只背甲小于幼体阈值就按幼体参数（更暖、更勤喂）。没有档案时默认幼体。"""
    limit = profile.get("juvenile_max_shell_mm", 80)
    shells = [t.get("shell_mm") for t in turtles if t.get("shell_mm")]
    if not shells:
        return "juvenile"
    return "juvenile" if min(shells) < limit else "adult"


def water_band(profile: dict, stage: str) -> dict:
    wt = profile["water_temp"]
    return wt.get(stage) or wt["adult"]
