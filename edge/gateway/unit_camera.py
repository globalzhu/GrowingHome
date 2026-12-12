"""Relay a unit camera to its HTTPS ingest endpoint. Requires Python 3 and FFmpeg."""
import argparse
import json
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time
from urllib import error, parse, request


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def ingest_endpoint(endpoint, fixture=None):
    endpoint = endpoint.rstrip("/")
    url = parse.urlsplit(endpoint)
    local_test = fixture and url.hostname == "127.0.0.1" and url.scheme == "http"
    if not (url.scheme == "https" or local_test) or url.query or url.fragment or url.username:
        raise ValueError("Invalid ingest endpoint")
    if not re.fullmatch(r"/app/v1/camera-ingest/[0-9a-f-]{36}", url.path):
        raise ValueError("Invalid unit channel")
    return endpoint


def water_label(config):
    try:
        value = json.loads(Path(config["water_state"]).read_text())
        age = time.time() - value["at"] / 1000
        if value["asset"] == config["water_asset"] and 0 <= age < 30 and -55 <= value["celsius"] <= 125:
            return f'水温  {value["celsius"]:.1f} °C'
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return "水温  等待探头"


def relay(config, fixture=None):
    endpoint = ingest_endpoint(config["endpoint"], fixture)
    headers = {"Authorization": "Bearer " + config["key"], "Content-Type": "video/mp2t"}
    client = request.build_opener(NoRedirect)
    if fixture:
        source = ["-re", "-stream_loop", "-1", "-i", str(Path(fixture).resolve())]
    else:
        camera = config["rtsp"]
        if parse.urlsplit(camera).scheme != "rtsp":
            raise ValueError("Expected local RTSP camera")
        source = ["-rtsp_transport", "tcp", "-timeout", "8000000", "-i", camera]
    with tempfile.TemporaryDirectory(prefix="unit-camera-") as root:
        audio = (["-map", "0:a:0?", "-c:a", "aac", "-ac", "1", "-ar", "48000", "-b:a", "80k"]
                 if config.get("audio") is True else ["-an"])
        filters = "fps=20,scale='min(1280,iw)':-2"
        label = Path(root, "water.txt")
        previous = None
        if config.get("water_state"):
            previous = water_label(config)
            label.write_text(previous)
            filters += ",drawtext=textfile=water.txt:reload=5:expansion=none:fontcolor=white:fontsize=28:x=16:y=h-th-16:box=1:boxcolor=black@0.65:boxborderw=7"
            if config.get("water_font"):
                font = Path(config["water_font"]).resolve(strict=True)
                Path(root, "overlay-font").symlink_to(font)
                filters += ":fontfile=overlay-font"
        args = [config.get("ffmpeg", "ffmpeg"), "-nostdin", "-loglevel", "error", *source,
                "-map", "0:v:0", *audio, "-vf", filters,
                "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast",
                "-tune", "zerolatency", "-threads", "2", "-g", "40", "-keyint_min", "40",
                "-sc_threshold", "0", "-maxrate", "1600k", "-bufsize", "3200k",
                "-f", "hls", "-hls_time", "2", "-hls_list_size", "5",
                "-hls_flags", "delete_segments+temp_file+omit_endlist",
                "-hls_start_number_source", "epoch_us", "-hls_segment_filename",
                "part-%d.ts", "live.m3u8"]
        # FFmpeg error output can contain camera credentials.
        proc = subprocess.Popen(args, cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            last = -1
            while proc.poll() is None:
                time.sleep(.3)
                if config.get("water_state"):
                    current = water_label(config)
                    if current != previous:
                        pending = label.with_suffix(".tmp")
                        pending.write_text(current)
                        pending.replace(label)
                        previous = current
                playlist = Path(root, "live.m3u8")
                if not playlist.exists():
                    continue
                parts = re.findall(r"#EXTINF:([\d.]+),[^\n]*\npart-(\d+)\.ts", playlist.read_text())
                for duration, seq in parts[-3:]:
                    if int(seq) <= last:
                        continue
                    try:
                        body = Path(root, "part-" + seq + ".ts").read_bytes()
                        put = request.Request(endpoint + "/" + seq + "?duration=" + duration,
                                              body, headers, method="PUT")
                        with client.open(put, timeout=5) as response:
                            if response.status != 204:
                                raise OSError("Ingest unavailable")
                        last = int(seq)
                        if last % 3 == 0:
                            frame = subprocess.run(
                                [args[0], "-loglevel", "error", "-i", "pipe:0", "-frames:v", "1",
                                 "-vf", "scale=480:-2", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
                                input=body, capture_output=True, timeout=4)
                            if frame.returncode == 0 and 0 < len(frame.stdout) <= 192000:
                                jpeg = request.Request(put.full_url, frame.stdout,
                                    {**headers, "Content-Type": "image/jpeg"}, method="PUT")
                                with client.open(jpeg, timeout=4):
                                    pass
                    except error.HTTPError as exc:
                        if exc.code in (401, 403):
                            raise PermissionError("单元已停播或推流密钥已更新") from None
                        break
                    except (OSError, subprocess.TimeoutExpired):
                        break
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    parser.add_argument("--fixture-file", help="isolated video fixture")
    args = parser.parse_args()
    if args.config.stat().st_mode & 0o077:
        parser.error("请将配置文件权限设为 600")
    config = json.loads(args.config.read_text())
    def terminate(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, terminate)
    try:
        while True:
            relay(config, args.fixture_file)
            time.sleep(2)
    except KeyboardInterrupt:
        pass
    except PermissionError:
        raise SystemExit("推流已停止，请核对后台配置。")
