"""Generate a labelled moving local habitat and clip the same feed for receipts."""
from pathlib import Path
import json, math, os, re, subprocess, sys
import imageio_ffmpeg
from PIL import Image, ImageDraw, ImageFont

ROOT=Path(os.environ.get("GH_MEDIA_DIR",".local/media"))
ROOT.mkdir(parents=True,exist_ok=True)
FF=imageio_ffmpeg.get_ffmpeg_exe()
def ff(*args): subprocess.run([FF,"-hide_banner","-loglevel","error","-y",*map(str,args)],check=True)
def font(n):
    for f in ["/System/Library/Fonts/Supplemental/Arial Unicode.ttf","/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]:
        if Path(f).exists(): return ImageFont.truetype(f,n)
    return ImageFont.load_default(size=n)
def frame(pet,i,close=False):
    im=Image.new("RGB",(480,270),"#e5f4eb" if pet=="clover" else "#daf1f0")
    d=ImageDraw.Draw(im)
    for x,y,r in [(30,20,60),(130,0,40),(450,18,64),(370,12,39)]:
        d.ellipse((x-r,y-r,x+r,y+r),fill="#c4ddac")
    ground="#87bb96" if pet=="clover" else "#82c5c4"
    d.ellipse((-80,154,580,338),fill=ground)
    x=221+int(18*math.sin(i*math.pi/36));y=177+int(2*math.cos(i*math.pi/18))
    if pet=="moss":
        for dx in [-40,32]: d.ellipse((x+dx-9,y+7,x+dx+13,y+21),fill="#406c52")
        d.ellipse((x+27,y-19,x+69,y+12),fill="#a5c478")
        d.pieslice((x-58,y-52,x+53,y+46),180,360,fill="#507d55")
        d.arc((x-34,y-46,x+27,y+35),180,352,fill="#8fb578",width=4)
        d.ellipse((x+54,y-9,x+58,y-5),fill="#253831")
    elif pet=="pip":
        d.ellipse((x-52,y-27,x+36,y+18),fill="#ce9560")
        d.ellipse((x+9,y-52,x+60,y-5),fill="#d8a873")
        d.ellipse((x+6,y-53,x+24,y-15),fill="#77503b")
        d.ellipse((x+47,y-36,x+52,y-31),fill="#312923")
        d.ellipse((x+53,y-23,x+65,y-15),fill="#483a32")
        d.line((x-46,y-17,x-68,y-43),fill="#bf895a",width=10)
    else:
        d.ellipse((x-43,y-35,x+34,y+19),fill="#f1ddc4")
        for dx in [14,31]:d.ellipse((x+dx,y-78,x+dx+14,y-29),fill="#f0d2bb")
        d.ellipse((x+8,y-45,x+58,y+2),fill="#f6e4d0")
        d.ellipse((x+44,y-27,x+48,y-23),fill="#3d3731")
        d.ellipse((x-55,y-20,x-30,y+5),fill="#fff3df")
    if close: im=im.crop((105,82,389,242)).resize((480,270))
    d=ImageDraw.Draw(im);d.rounded_rectangle((12,12,176,40),radius=12,fill="#fff7e8")
    d.text((22,18),"GrowingHome  /  DEMO",font=font(14),fill="#344a40")
    return im
def fixture():
    for pet in ["moss","clover","pip"]:
        frame(pet,0).save(ROOT/f"poster-{pet}.png")
        for view in ["wide","feeder"]:
            out=ROOT/f"{pet}-{view}.mp4"
            if out.exists() and out.stat().st_size>1000:continue
            proc=subprocess.Popen([FF,"-hide_banner","-loglevel","error","-y","-f","rawvideo","-pix_fmt","rgb24","-s","480x270","-r","12","-i","-","-c:v","libx264","-pix_fmt","yuv420p","-movflags","+faststart",str(out)],stdin=subprocess.PIPE)
            for i in range(72):proc.stdin.write(frame(pet,i,view=="feeder").tobytes())
            proc.stdin.close()
            if proc.wait():raise RuntimeError("Fixture encode failed")
    for pet in ["moss","clover","pip"]:
        for view in ["wide","feeder"]:
            name=f"{pet}-{view}"
            if all((ROOT/f"{name}-{i}.ts").exists() for i in range(3)):continue
            ff("-i",ROOT/(name+".mp4"),"-an","-c:v","libx264","-g",24,"-keyint_min",24,"-sc_threshold",0,
               "-f","hls","-hls_time",2,"-hls_list_size",0,"-hls_segment_filename",ROOT/(name+"-%d.ts"),ROOT/(name+"-fixture.m3u8"))
def clip(job,pet,names,source=None):
    title=Image.new("RGBA",(480,64),(30,55,43,225));d=ImageDraw.Draw(title)
    d.text((12,6),"GROWINGHOME   /   SIMULATED RECEIPT",font=font(13),fill="#c6e1b7")
    d.text((12,27)," + ".join(names)[:72],font=font(18),fill="white")
    banner=ROOT/(job+"-banner.png");title.save(banner)
    media={}
    for layout in ["landscape","portrait"]:
        filt="[0:v][1:v]overlay=0:H-h" if layout=="landscape" else "[0:v]scale=360:202,pad=360:640:0:216:color=0xf7f4e9[a];[1:v]scale=360:48[b];[a][b]overlay=0:430"
        path=ROOT/(job+"-"+layout+".mp4")
        ff("-stream_loop","-1","-i",ROOT/(source or (pet+"-feeder.mp4")),"-i",banner,"-filter_complex",filt,"-t",24,"-an","-c:v","libx264","-pix_fmt","yuv420p","-map_metadata","-1","-movflags","+faststart",path)
        media[layout]=path.name
    banner.unlink(missing_ok=True)
    print(json.dumps({"kind":"video","media":media}))
if __name__=="__main__":
    if sys.argv[1]=="fixtures":fixture()
    elif sys.argv[1]=="evidence":
        import base64,tempfile
        data=json.load(sys.stdin)
        with tempfile.NamedTemporaryFile(dir=ROOT,suffix=".mp4") as source:
            if not re.fullmatch(r"[a-zA-Z0-9_-]{1,180}", data["job"]):
                raise ValueError("Invalid task id")
            source.write(base64.b64decode(data["video"],validate=True));source.flush()
            target=ROOT/(data["job"]+"-evidence.mp4")
            # Require a complete 30-second feeding record. Unboxing has no minimum
            # beyond being playable. Keep only the decoded, silent video track.
            with tempfile.NamedTemporaryFile(dir=ROOT,suffix=".mp4") as clean:
                ff("-protocol_whitelist","file,pipe","-f","mov","-i",source.name,"-t",30,
                   "-map","0:v:0","-an","-sn","-dn","-vf","scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2",
                   "-map_metadata","-1","-map_chapters","-1","-pix_fmt","yuv420p","-c:v","libx264","-movflags","+faststart",clean.name)
                frames, seconds = imageio_ffmpeg.count_frames_and_secs(clean.name)
                if frames < 2 or (not data["job"].startswith("wish-") and seconds < 29.95):
                    raise ValueError("Insufficient evidence duration")
                # Keep the validated copy only. Temporary files disappear on error.
                import shutil
                shutil.copyfile(clean.name, target)
            print(target.name)
    else:
        b=json.load(sys.stdin);clip(b["job"],b["pet"],b["names"],b.get("source"))
