"""Loopback-only WebRTC source for the local virtual toy. No camera is opened."""
import asyncio
import hmac
import json
import os
import sqlite3
import time
import uuid
from pathlib import Path
from fractions import Fraction

import aioice.ice
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from av import VideoFrame
from PIL import Image, ImageDraw
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

# The development gateway must neither advertise LAN addresses nor use external STUN.
aioice.ice.get_host_addresses=lambda use_ipv4,use_ipv6: ["127.0.0.1"] if use_ipv4 else []
peers={}
key=os.environ["GH_RTC_KEY"]
journal=Path(os.environ["GH_GATEWAY_JOURNAL"])
class RailVideo(VideoStreamTrack):
    def __init__(self):
        super().__init__()
        self.base=Image.open(Path(os.environ["GH_MEDIA_DIR"])/"poster-pip.png").convert("RGB").resize((640,360))
        self.frame=0
        self.start=None
    async def recv(self):
        if self.start is None:self.start=time.monotonic()
        await asyncio.sleep(max(0,self.start+self.frame/15-time.monotonic()))
        pos=50
        if journal.exists():
            db=sqlite3.connect(f"file:{journal}?mode=ro",uri=True,timeout=.05)
            try:
                row=db.execute("select result from toy_steps where pet='pip' order by rowid desc limit 1").fetchone()
                if row:pos=json.loads(row[0])["position"]
            except sqlite3.OperationalError: pass
            finally: db.close()
        img=self.base.copy()
        draw=ImageDraw.Draw(img)
        draw.rectangle((0,273,640,360),fill=(23,49,37))
        draw.text((16,280),f"PIP  /  VIRTUAL TOY CAMERA   {self.frame:06d}",fill=(238,240,211))
        draw.line((40,323,600,323),fill=(190,193,166),width=3)
        x=40+round(5.6*pos)
        draw.ellipse((x-12,311,x+12,335),fill=(255,165,33))
        out=VideoFrame.from_image(img);out.pts=self.frame*6000;out.time_base=Fraction(1,90000);self.frame+=1
        return out

async def close(rid):
    conn=peers.pop(rid,None)
    if conn: await conn.close()
def authorized(req):return hmac.compare_digest(req.headers.get("authorization",""),"Bearer "+key)
async def offer(req:Request):
    if not authorized(req):return Response(status_code=403)
    exp=int(req.headers["x-seat-deadline"]);seconds=exp/1000-time.time()
    if not 0<seconds<=60 or len(peers)>=8:return Response(status_code=409)
    raw=(await req.body()).decode()
    if len(raw)>32000 or raw.count("m=video ")!=1 or "m=audio " in raw or "m=application " in raw:return Response(status_code=422)
    # Drop external remote candidates. The browser can nominate the loopback candidate.
    lines=[s for s in raw.splitlines() if not s.startswith("a=candidate:") or (len(s.split())>5 and s.split()[4]=="127.0.0.1")]
    raw="\r\n".join(lines)+"\r\n"
    pc=RTCPeerConnection(RTCConfiguration(iceServers=[])); rid=str(uuid.uuid4());peers[rid]=pc
    try:
        @pc.on("connectionstatechange")
        async def state():
            if pc.connectionState in ("closed","failed"):await close(rid)
        await pc.setRemoteDescription(RTCSessionDescription(sdp=raw,type="offer"))
        pc.addTrack(RailVideo())
        await pc.setLocalDescription(await pc.createAnswer())
        if time.time()*1000>=exp:await close(rid);return Response(status_code=409)
        asyncio.get_running_loop().call_later(max(0,exp/1000-time.time()),lambda:asyncio.create_task(close(rid)))
        return Response(pc.localDescription.sdp,status_code=201,media_type="application/sdp",headers={"Location":"/rtc/"+rid})
    except Exception:
        await close(rid);return Response(status_code=422)
async def remove(req):
    if not authorized(req):return Response(status_code=403)
    await close(req.path_params["rid"]);return Response(status_code=204)
async def health(req): return Response(status_code=204 if authorized(req) else 403)
app=Starlette(routes=[Route("/health",health),Route("/rtc",offer,methods=["POST"]),Route("/rtc/{rid}",remove,methods=["DELETE"])])
