"""Render three licensed portrait shorts from the source files in docs/trial-shorts.md.
Usage: python trial-shorts.py SOURCE_DIR OUTPUT_DIR (Pillow + ffmpeg on PATH or FFMPEG).
"""
from pathlib import Path
import hashlib, json, os, shutil, subprocess, sys
from montage_audio import score_tail
from PIL import Image, ImageDraw, ImageFont

src, out = (Path(s).resolve() for s in sys.argv[1:])
out.mkdir(exist_ok=True, parents=True)
ff = os.getenv("FFMPEG") or shutil.which("ffmpeg")
if not ff:
    raise SystemExit("Set FFMPEG to an ffmpeg executable")
font_path = os.getenv("GH_CJK_FONT", "/System/Library/Fonts/Hiragino Sans GB.ttc")
W, H = 720, 1280
def ffmpeg(*args):
    subprocess.run([ff, "-hide_banner","-nostdin","-loglevel","error","-y", *map(str,args)],check=True)
def label(name, text, credits):
    im=Image.new("RGBA",(W,H))
    d=ImageDraw.Draw(im)
    font=ImageFont.truetype(font_path,21)
    bounds=d.textbbox((0,0),text,font=font)
    d.rounded_rectangle((28,161,54+bounds[2],201),11,fill=(9,18,19,115))
    d.text((40,180),text,font=font,anchor="lm",fill=(255,255,248,244))
    im.save(out/(name+"-label.png"))
    im=Image.new("RGBA",(W,H));d=ImageDraw.Draw(im)
    f=ImageFont.truetype(font_path,18)
    d.rounded_rectangle((28,218,604,235+31*len(credits)),12,fill=(10,17,19,176))
    for i,row in enumerate(credits):d.text((41,228+i*31),row,font=f,fill="white")
    im.save(out/(name+"-credits.png"))
def part(name,source,seconds,start,cropx,title,credits):
    label(name,title,credits)
    is_image=source.suffix.lower()==".jpg"
    opts=["-loop","1","-framerate","25"] if is_image else ["-ss",str(start)]
    if is_image:
        # Preserve the whole shell. The surrounding background is derived from the same photo.
        base=("[0:v]split[bg][fg];[bg]scale=720:1280:force_original_aspect_ratio=increase,"
              "crop=720:1280,boxblur=30:3,eq=brightness=-0.12[back];"
              "[fg]scale=720:-2[front];[back][front]overlay=(W-w)/2:(H-h)/2[base]")
    else:
        base=f"[0:v]scale=1920:1080,crop=608:1080:{cropx}:0,scale={W}:{H}[base]"
    graph=(base+";[base][1:v]overlay=0:0[tagged];[tagged][2:v]overlay=0:0:enable='gte(t,"+
           str(max(0,seconds-1.9))+")',setsar=1,fps=25,format=yuv420p[v]")
    ffmpeg(*opts,"-i",source,"-i",out/(name+"-label.png"),"-i",out/(name+"-credits.png"),
           "-filter_complex_threads","2","-filter_complex",graph,"-map","[v]","-an","-t",seconds,
           "-c:v","libx264","-threads","3","-preset","veryfast","-crf","22","-maxrate","2.4M",
           "-bufsize","4M","-profile:v","main","-level","3.1","-g","25","-movflags","+faststart",
           "-metadata","comment="+" | ".join(credits),out/(name+".mp4"))
credits_t=["Courtney Celley / USFWS · CC BY 2.0","节选、竖裁、原声 · creativecommons.org/licenses/by/2.0"]
credits_g=["The Nature Box · CC BY 4.0","节选、竖裁、静音 · creativecommons.org/licenses/by/4.0"]
def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()
expected = json.loads(Path(__file__).with_name("trial-shorts-sources.json").read_text())
for name, value in expected.items():
    if digest(src/name)!=value["sha256"]:
        raise SystemExit("Unexpected source checksum for "+name)
part("pond",src/"painted.webm",11,6,378,"锦龟  ·  野外实拍",credits_t)
part("fin",src/"guppy.webm",12,15.9,190,"孔雀鱼  ·  水族箱实拍",credits_g)
part("intro-pond",src/"painted.webm",4.8,0.35,378,"水族观察  /  锦龟实拍",credits_t)
part("intro-fin",src/"guppy.webm",4.6,23.1,245,"水族观察  /  孔雀鱼实拍",credits_g)
part("intro-razor",src/"razor.jpg",2.8,0,0,"水族观察  /  剃刀龟图鉴照片",
     ["Vassil · CC0 1.0","照片取自 Wikimedia Commons，由爱宠家排版"])
parts=["intro-pond","intro-fin","intro-razor"]
(out/"concat.txt").write_text("".join(f"file '{n}.mp4'\n" for n in parts))
ffmpeg("-f","concat","-safe","1","-i",out/"concat.txt","-c","copy","-movflags","+faststart",
       "-metadata","comment=Wildlife field-guide montage. Individual credits in picture. See docs/trial-shorts.md.",out/"neighbors.mp4")
# Only the painted-turtle recording contains audible samples in these edits.
# Score the remaining two shots after restoring the field recording.
for name, start, field_seconds, duration in [("pond", 6, 11, 11), ("neighbors", .35, 4.8, 12.2)]:
    video = out / (name + ".mp4")
    voiced = out / (name + "-sound.mp4")
    ffmpeg("-i", video, "-ss", start, "-t", field_seconds, "-i", src/"painted.webm",
           "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "96k",
           "-af", "volume=19dB,apad", "-t", duration, "-movflags", "+faststart", voiced)
    voiced.replace(video)
score_tail(ff, out/"neighbors.mp4", out/"neighbors-scored.mp4")
(out/"neighbors-scored.mp4").replace(out/"neighbors.mp4")
for name in ("neighbors","pond","fin"):
    p=out/(name+".mp4")
    if not 16000 < p.stat().st_size <= 7*1024**2: raise ValueError("Invalid encoded size")
    ffmpeg("-i",p,"-map","0:v:0","-f","null","-")
    ffmpeg("-ss","0.15","-i",p,"-frames:v","1","-q:v","2",out/(name+"-poster.jpg"))
    print(name,p.stat().st_size,digest(p))
