"""Render a branded still from the selected segment of the actual local HLS feed."""
import base64
import io
import json
import subprocess
import sys
from datetime import datetime,timezone
from PIL import Image,ImageDraw
from media import FF, ROOT, font

def render(pet,camera,frame,sticker,at):
    if pet not in {"moss","clover","pip"} or camera not in {"wide","feeder"}:raise ValueError("Unknown camera")
    palette={"lavender":("#EAE3F8","#533F72"),"honey":("#FFE7AB","#6E4012"),"garden":("#E5F2DC","#234C33"),"pond":("#DAEFF5","#184B60"),"sunset":("#FFE8D7","#753C2B")}
    bg,ink=palette[frame]
    seq=at//2000;index=(at%2000)*12//1000
    source=ROOT/f"{pet}-{camera}-{seq%3}.ts"
    data=subprocess.run([FF,"-hide_banner","-loglevel","error","-i",str(source),"-vf",f"select=eq(n\\,{index})","-frames:v","1","-an","-f","image2pipe","-vcodec","png","pipe:1"],check=True,timeout=5,capture_output=True).stdout
    shot=Image.open(io.BytesIO(data)).convert("RGB").resize((480,270))
    card=Image.new("RGB",(512,358),bg);card.paste(shot,(16,16));d=ImageDraw.Draw(card)
    if sticker=="heart":
        d.ellipse((448,29,463,44),fill="#CE6270");d.ellipse((460,29,475,44),fill="#CE6270");d.polygon([(449,40),(474,40),(462,55)],fill="#CE6270")
    elif sticker=="leaf":
        d.ellipse((447,27,478,52),fill="#74AF76");d.line((448,53,475,32),fill="#355C3D",width=2)
    elif sticker=="star":
        d.polygon([(462,25),(467,36),(480,37),(470,45),(473,57),(462,51),(451,57),(454,45),(444,37),(457,36)],fill="#EBA729",outline="#864829")
    elif sticker=="flower":
        for x,y in [(462,31),(471,39),(468,49),(456,49),(453,39)]:
            d.ellipse((x-6,y-6,x+6,y+6),fill="#D47098")
        d.ellipse((457,36,467,46),fill="#F5CA4A")
    elif sticker!="none":raise ValueError("Unknown sticker")
    d.text((18,296),pet.title()+"  /  GrowingHome",fill=ink,font=font(22))
    stamp=datetime.fromtimestamp(at/1000,timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    d.text((18,331),stamp+"   SIMULATED HABITAT",fill=ink,font=font(12))
    out=io.BytesIO();card.save(out,"PNG");return out.getvalue()
if __name__=="__main__":
    r=json.load(sys.stdin)
    print(base64.b64encode(render(r["pet"],r["camera"],r["frame"],r["sticker"],r["at"])).decode())
