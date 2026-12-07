"""把 web/ 下的 Web App 和 web/demo/mock.js 打包成一个独立的 HTML 文件（浏览器演示版）。

用法：python tools/build_demo.py  →  dist/demo.html
演示版不需要 Hub：所有 /api 请求由 mock.js 在页面里模拟，硬件由虚拟龟缸代替。
"""
from __future__ import annotations

import base64
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
OUT = ROOT / "dist" / "demo.html"

DEMO_CSS = """
.demo-bar { position: sticky; top: 53px; z-index: 4; display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between;
  align-items: center; padding: 8px 16px; background: #E8A33D26; color: var(--ink); font-size: 12px; border-bottom: 1px solid var(--line); }
.demo-speed { display: flex; gap: 4px; }
.demo-speed button { border: 1px solid var(--moss); background: transparent; color: var(--moss); border-radius: 8px; padding: 4px 10px;
  font-size: 12px; min-height: 32px; cursor: pointer; }
.demo-speed button.on { background: var(--moss); color: #fff; }
"""


def main() -> None:
    html = (WEB / "index.html").read_text(encoding="utf-8")
    css = (WEB / "style.css").read_text(encoding="utf-8") + DEMO_CSS
    icon = "data:image/svg+xml;base64," + base64.b64encode((WEB / "icon.svg").read_bytes()).decode()
    mock = (WEB / "demo" / "mock.js").read_text(encoding="utf-8")
    app = (WEB / "app.js").read_text(encoding="utf-8")
    tuya = (WEB / "tuya.js").read_text(encoding="utf-8")
    html = html.replace('<script src="/static/tuya.js"></script>', f"<script>\n{tuya}\n</script>")

    html = html.replace('<link rel="manifest" href="/static/manifest.webmanifest">\n', "")
    html = html.replace('<link rel="stylesheet" href="/static/style.css">', f"<style>\n{css}\n</style>")
    html = html.replace("/static/icon.svg", icon)
    html = html.replace("<title>GrowingHome</title>", "<title>GrowingHome 演示</title>")
    html = html.replace('<script src="/static/app.js"></script>', f"<script>\n{mock}\n</script>\n<script>\n{app}\n</script>")
    for needle in ("/static/", 'src="/api'):
        assert needle not in html, f"演示版里还有未内联的引用：{needle}"
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT} ({len(html) // 1024} KB)")


if __name__ == "__main__":
    main()
