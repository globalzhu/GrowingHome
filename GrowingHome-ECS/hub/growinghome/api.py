"""HTTP API 与 Web App 托管（Starlette）。

权限：配置了 auth.admin_token 后，所有写操作需要 admin 令牌；配置了 viewer_token 后，读操作需要
viewer 或 admin 令牌。两者都为空时不鉴权（只适合在家里局域网调试）。
令牌放在请求头 `Authorization: Bearer <token>` 或查询参数 `?token=`。
"""
from __future__ import annotations

import asyncio
import contextlib
import hmac
import logging
from pathlib import Path

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from .agent import keeper
from .devices import DeviceError

log = logging.getLogger("gh.api")
WEB_DIR = Path(__file__).resolve().parents[2] / "web"


def build_app(hub) -> Starlette:
    auth = hub.cfg.get("auth", {})
    admin_token, viewer_token = auth.get("admin_token") or "", auth.get("viewer_token") or ""
    if not admin_token:
        log.warning("未设置 auth.admin_token：任何能访问 Hub 的人都可以控制设备，只建议在局域网调试时这样做")

    def token_of(req: Request) -> str:
        h = req.headers.get("authorization", "")
        if h.lower().startswith("bearer "):
            return h[7:].strip()
        return req.query_params.get("token", "")

    def role_of(req: Request) -> str | None:
        t = token_of(req)
        if admin_token and t and hmac.compare_digest(t, admin_token):
            return "admin"
        if viewer_token and t and hmac.compare_digest(t, viewer_token):
            return "viewer"
        if not admin_token:
            return "admin"
        if not viewer_token:
            return "viewer"
        return None

    def need(req: Request, role: str) -> JSONResponse | None:
        r = role_of(req)
        if r is None or (role == "admin" and r != "admin"):
            return JSONResponse({"error": "未授权"}, status_code=401)
        return None

    async def body(req: Request) -> dict:
        try:
            data = await req.json()
            return data if isinstance(data, dict) else {}
        except Exception:  # noqa: BLE001
            return {}

    def bad(msg: str, code: int = 400) -> JSONResponse:
        return JSONResponse({"error": msg}, status_code=code)

    # ------------------------------------------------------------ 读
    async def status(req):
        if (e := need(req, "viewer")):
            return e
        data = await asyncio.to_thread(hub.status)
        data["role"] = role_of(req)
        data["tuya_setup"] = bool(admin_token) and data["role"] == "admin"
        return JSONResponse(data)

    async def telemetry(req):
        if (e := need(req, "viewer")):
            return e
        keys = [k for k in req.query_params.get("keys", "water_temp_1,bask_temp,air_temp").split(",") if k]
        hours = min(24 * 90, max(1, float(req.query_params.get("hours", 24))))
        now = hub.clock.ts()
        bucket = int(max(60, hours * 3600 / 240))
        out = {k: [{"t": p["t"], "v": round(p["v"], 3)} for p in hub.store.series(k, now - hours * 3600, now, bucket)]
               for k in keys[:8]}
        return JSONResponse({"bucket_s": bucket, "series": out})

    async def events(req):
        if (e := need(req, "viewer")):
            return e
        limit = min(200, int(req.query_params.get("limit", 50)))
        return JSONResponse({"events": hub.store.events(limit=limit, min_level=req.query_params.get("min_level"))})

    async def plan_get(req):
        if (e := need(req, "viewer")):
            return e
        date = req.query_params.get("date") or hub.clock.today()
        return JSONResponse({"date": date, "row": hub.store.get_plan(date), "active": hub.active_plan(date),
                             "recent": [{"date": p["date"], "status": p["status"], "source": p["source"],
                                         "summary": p["plan"].get("summary")} for p in hub.store.recent_plans(7)]})

    async def health_list(req):
        if (e := need(req, "viewer")):
            return e
        rows = hub.store.health_checks(limit=20)
        for r in rows:
            r["image"] = Path(r["image_path"]).name if r.get("image_path") else None
            r.pop("image_path", None)
        return JSONResponse({"checks": rows})

    async def turtles_get(req):
        if (e := need(req, "viewer")):
            return e
        ts = hub.turtles()
        for t in ts:
            t["history"] = hub.store.measurements(t["id"], 60)
        return JSONResponse({"turtles": ts, "feedings": hub.store.feedings(hub.clock.ts() - 14 * 86400)})

    async def snapshot(req):
        if (e := need(req, "viewer")):
            return e
        jpeg = await asyncio.to_thread(hub.camera.grab_jpeg) if hub.camera else None
        if not jpeg:
            return bad("没有画面", 404)
        return Response(jpeg, media_type="image/jpeg", headers={"cache-control": "no-store"})

    async def snapshot_file(req):
        if (e := need(req, "viewer")):
            return e
        name = Path(req.path_params["name"]).name
        p = hub.snapshots.dir / name
        if not p.exists():
            return bad("not found", 404)
        return FileResponse(p, media_type="image/jpeg")

    async def meta(req):
        if (e := need(req, "viewer")):
            return e
        return JSONResponse({"species": [{"id": s["id"], "name": s["name"]} for s in hub.species_all.values()],
                             "current": hub.species_id, "approval": hub.approval_mode(),
                             "devices": {n: sw.describe() for n, sw in hub.switches.items()},
                             "feeder": hub.feeder.describe() if hub.feeder else None,
                             "simulation": hub.sim is not None})

    # ------------------------------------------------------------ 写
    async def tuya_setup(req):
        if not admin_token:
            return bad("请先在 Hub 设置 GH_ADMIN_TOKEN，再用管理员令牌登录", 403)
        if (e := need(req, "admin")):
            return e
        action = req.path_params.get("action")
        if not action:
            result = hub.tuya.summary()
        else:
            if action not in ("scan", "probe", "save", "remove"):
                return bad("未知操作", 404)
            try:
                result = await asyncio.to_thread(hub.tuya.execute, action, await body(req))
            except (ValueError, DeviceError) as ex:
                return bad(str(ex))
            except Exception:
                return bad("接入失败，请检查局域网、TinyTuya 版本及数据目录权限", 503)
        return JSONResponse(result, headers={"cache-control": "no-store"})

    async def plan_approve(req):
        if (e := need(req, "admin")):
            return e
        date = (await body(req)).get("date") or hub.clock.today()
        if not hub.store.get_plan(date):
            return bad("该日期没有计划", 404)
        hub.approve_plan(date)
        return JSONResponse({"ok": True})

    async def plan_regenerate(req):
        if (e := need(req, "admin")):
            return e
        date = (await body(req)).get("date") or hub.clock.today()
        row = await asyncio.to_thread(keeper.generate_plan, hub, date, "manual")
        return JSONResponse({"ok": True, "row": row})

    async def switch_command(name, b):
        state, duration = b.get("state"), b.get("minutes", 30)
        if state != "auto" and (type(state) is not bool or type(duration) not in (int, float) or not 0 < duration <= 1440):
            return bad("开关须为布尔值或 auto，手动时长应大于 0 且不超过 1440 分钟")
        try:
            device = await asyncio.to_thread(hub.controller.manual_switch, name, state, duration)
        except KeyError:
            return bad("没有这个设备", 404)
        if device.get("error"):
            return bad(device["error"], 503)
        if state != "auto" and device.get("state") != state:
            return bad("安全规则已阻止本次操作，请检查告警", 409)
        return JSONResponse({"ok": True, "device": device})

    async def device_set(req):
        if (e := need(req, "admin")):
            return e
        return await switch_command(req.path_params["name"], await body(req))

    async def feed(req):
        if (e := need(req, "admin")):
            return e
        b = await body(req)
        if hub.feeder is None:
            return bad("没有配置喂食器")
        if type(b.get("units")) is not int or b["units"] <= 0:
            return bad("请指定投喂份数")
        ok, why = await asyncio.to_thread(hub.controller.manual_feed, b["units"], b.get("food", "pellet"))
        return JSONResponse({"ok": ok, "message": why}, status_code=200 if ok else 409)

    async def turtles_post(req):
        if (e := need(req, "admin")):
            return e
        b = await body(req)
        if not b.get("name"):
            return bad("需要 name")
        tid = hub.store.add_turtle(b["name"], b.get("species"), b.get("sex"), b.get("acquired"), b.get("notes"))
        if b.get("weight_g") or b.get("shell_mm"):
            hub.store.add_measurement(tid, b.get("weight_g"), b.get("shell_mm"), "manual", ts=hub.clock.ts())
        return JSONResponse({"ok": True, "id": tid})

    async def measurement_post(req):
        if (e := need(req, "admin")):
            return e
        b = await body(req)
        tid = int(req.path_params["tid"])
        hub.store.add_measurement(tid, b.get("weight_g"), b.get("shell_mm"), "manual", ts=hub.clock.ts())
        up = hub.profile.get("upgrade_tank_shell_mm")
        if b.get("shell_mm") and up and float(b["shell_mm"]) >= up:
            hub.notify("info", "upgrade_tank", f"背甲已到 {b['shell_mm']} mm，建议准备更大的缸")
        return JSONResponse({"ok": True})

    async def health_run(req):
        if (e := need(req, "admin")):
            return e
        res = await asyncio.to_thread(keeper.health_check, hub, "manual")
        return JSONResponse({"ok": res is not None, "result": res})

    async def chat(req):
        if (e := need(req, "admin")):
            return e
        msg = str((await body(req)).get("message", ""))[:1000]
        if not msg:
            return bad("消息为空")
        return JSONResponse(await asyncio.to_thread(keeper.chat, hub, msg))

    async def action_execute(req):
        if (e := need(req, "admin")):
            return e
        a = (await body(req)).get("action") or {}
        if a.get("type") == "set_device" and isinstance(a.get("device"), str):
            return await switch_command(a["device"], a)
        if a.get("type") == "feed":
            if type(a.get("units")) is not int or a["units"] <= 0:
                return bad("请指定投喂份数")
            ok, why = await asyncio.to_thread(hub.controller.manual_feed, a["units"])
            return JSONResponse({"ok": ok, "message": why})
        if a.get("type") == "regenerate_plan":
            await asyncio.to_thread(keeper.generate_plan, hub, hub.clock.today(), "chat")
            return JSONResponse({"ok": True})
        return bad("不支持的动作")

    async def settings(req):
        if (e := need(req, "admin")):
            return e
        b = await body(req)
        if b.get("species"):
            try:
                hub.set_species(b["species"])
            except ValueError as ex:
                return bad(str(ex))
        if b.get("approval") in ("auto", "confirm_big", "manual"):
            hub.store.setting_set("approval", b["approval"])
        if "owner_notes" in b:
            hub.store.setting_set("owner_notes", str(b["owner_notes"])[:1000])
        return JSONResponse({"ok": True})

    async def water_changed(req):
        """换水后点一下：记录 TDS 基线，用来判断下一次什么时候该换。"""
        if (e := need(req, "admin")):
            return e
        tds = hub.state.readings.get("tds")
        if isinstance(tds, (int, float)):
            hub.store.counter_set("tds_after_water_change", float(tds))
        hub.store.add_event("info", "water_changed", f"已换水（TDS 基线 {tds}）", ts=hub.clock.ts())
        return JSONResponse({"ok": True})

    async def sim_fault(req):
        if (e := need(req, "admin")):
            return e
        if hub.sim is None:
            return bad("只在模拟模式可用")
        b = await body(req)
        if b.get("fault") not in ("leak", "level_low", "level_high", "probe_fault"):
            return bad("fault 只能是 leak / level_low / level_high / probe_fault")
        hub.sim.set_fault(b["fault"], bool(b.get("on", True)))
        await asyncio.to_thread(hub.controller.tick)
        return JSONResponse({"ok": True, "faults": hub.sim.truth()["faults"]})

    async def index(req):
        return FileResponse(WEB_DIR / "index.html")

    @contextlib.asynccontextmanager
    async def lifespan(app):
        await hub.start()
        try:
            yield
        finally:
            await hub.stop()

    routes = [
        Route("/", index),
        Route("/api/status", status),
        Route("/api/tuya", tuya_setup),
        Route("/api/tuya/{action}", tuya_setup, methods=["POST"]),
        Route("/api/telemetry", telemetry),
        Route("/api/events", events),
        Route("/api/plan", plan_get),
        Route("/api/plan/approve", plan_approve, methods=["POST"]),
        Route("/api/plan/regenerate", plan_regenerate, methods=["POST"]),
        Route("/api/devices/{name}", device_set, methods=["POST"]),
        Route("/api/feed", feed, methods=["POST"]),
        Route("/api/turtles", turtles_get),
        Route("/api/turtles", turtles_post, methods=["POST"]),
        Route("/api/turtles/{tid:int}/measurements", measurement_post, methods=["POST"]),
        Route("/api/health", health_list),
        Route("/api/health/run", health_run, methods=["POST"]),
        Route("/api/chat", chat, methods=["POST"]),
        Route("/api/actions/execute", action_execute, methods=["POST"]),
        Route("/api/settings", settings, methods=["POST"]),
        Route("/api/water-changed", water_changed, methods=["POST"]),
        Route("/api/snapshot.jpg", snapshot),
        Route("/api/snapshots/{name}", snapshot_file),
        Route("/api/meta", meta),
        Route("/api/sim/fault", sim_fault, methods=["POST"]),
    ]
    if WEB_DIR.exists():
        routes.append(Mount("/static", app=StaticFiles(directory=str(WEB_DIR)), name="static"))
    return Starlette(routes=routes, lifespan=lifespan)
