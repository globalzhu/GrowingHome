"""启动 Hub：python -m growinghome --config config.yaml"""
from __future__ import annotations

import argparse
import logging


def main() -> None:
    ap = argparse.ArgumentParser(description="GrowingHome hub")
    ap.add_argument("--config", default="config.yaml", help="配置文件路径")
    ap.add_argument("--simulate", action="store_true", help="强制使用模拟模式（不需要任何硬件）")
    ap.add_argument("--log-level", default="INFO")
    args = ap.parse_args()
    logging.basicConfig(level=args.log_level, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    import uvicorn

    from .api import build_app
    from .app import Hub
    from .config import load_config

    cfg = load_config(args.config)
    if args.simulate:
        cfg["simulation"] = True
    hub = Hub(cfg)
    app = build_app(hub)
    uvicorn.run(app, host=cfg["http"]["host"], port=int(cfg["http"]["port"]), log_level=args.log_level.lower())


if __name__ == "__main__":
    main()
