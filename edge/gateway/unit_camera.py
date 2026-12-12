"""Relay a unit camera to its HTTPS ingest endpoint. Requires Python 3 and FFmpeg."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import argparse
import json
from pathlib import Path
import re
import sys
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


class SegmentUpload:
    def __init__(self, endpoint, key, direct):
        self.endpoint = endpoint
        self.key = key
        self.opener = request.build_opener(NoRedirect)
        url = parse.urlsplit(endpoint)
        self.path = url.path
        self.connection = None
        if direct:
            cls = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
            self.connection = cls(url.hostname, url.port, timeout=5)

    def put(self, suffix, body, media_type):
        headers = {"Authorization": "Bearer " + self.key, "Content-Type": media_type}
        if self.connection is None:
            req = request.Request(self.endpoint + suffix, body, headers, method="PUT")
            try:
                with self.opener.open(req, timeout=5) as response:
                    status = response.status
            except error.HTTPError as exc:
                status = exc.code
                exc.close()
        else:
            try:
                self.connection.request("PUT", self.path + suffix, body, headers)
                response = self.connection.getresponse()
                response.read()
                status = response.status
            except (OSError, http.client.HTTPException):
                self.close()
                raise OSError("Upload connection interrupted") from None
        if status in (401, 403):
            raise PermissionError("Unit authorization expired")
        if status != 204:
            raise OSError("Ingest unavailable")

    def close(self):
        if self.connection:
            self.connection.close()


def send_snapshot(ffmpeg, uploader, suffix, body):
    try:
        frame = subprocess.run(
            [ffmpeg, "-loglevel", "error", "-i", "pipe:0", "-frames:v", "1",
             "-vf", "scale=480:-2", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
            input=body, capture_output=True, timeout=4)
        if frame.returncode == 0 and 0 < len(frame.stdout) <= 192000:
            uploader.put(suffix, frame.stdout, "image/jpeg")
    except (OSError, subprocess.TimeoutExpired):
        # The video publisher checks channel authorization on every segment.
        pass


def relay(config, fixture=None):
    endpoint = ingest_endpoint(config["endpoint"], fixture)
    direct = bool(fixture or config.get("direct_ingest"))
    video = SegmentUpload(endpoint, config["key"], direct)
    snapshots = SegmentUpload(endpoint, config["key"], direct)
    bitrate = int(config.get("max_video_kbps", 1600))
    if not 128 <= bitrate <= 1600:
        raise ValueError("Expected video bitrate ceiling between 128 and 1600 kbps")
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
                "-sc_threshold", "0", "-maxrate", f"{bitrate}k", "-bufsize", f"{bitrate * 2}k",
                "-f", "hls", "-hls_time", "2", "-hls_list_size", "9",
                "-hls_flags", "delete_segments+temp_file+omit_endlist",
                "-hls_start_number_source", "epoch_us", "-hls_segment_filename",
                "part-%d.ts", "live.m3u8"]
        # FFmpeg error output can contain camera credentials.
        proc = subprocess.Popen(args, cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        worker = ThreadPoolExecutor(max_workers=1)
        snapshot = None
        last_report = time.monotonic()
        sent = skipped = retries = 0
        max_gap = 0.0
        last_ack = None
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
                for duration, seq in (parts[-2:] if last < 0 else parts):
                    if int(seq) <= last:
                        continue
                    try:
                        body = Path(root, "part-" + seq + ".ts").read_bytes()
                        suffix = "/" + seq + "?duration=" + duration
                        video.put(suffix, body, "video/mp2t")
                        now = time.monotonic()
                        if last_ack is not None:
                            max_gap = max(max_gap, now - last_ack)
                            skipped += int(seq) - last - 1
                        last_ack = now
                        last = int(seq)
                        sent += 1
                        if last % 3 == 0 and (snapshot is None or snapshot.done()):
                            snapshot = worker.submit(send_snapshot, args[0], snapshots, suffix, body)
                        if now - last_report >= 30:
                            print(f"video segments={sent} skipped={skipped} retries={retries} max_ack_gap={max_gap:.1f}s", file=sys.stderr, flush=True)
                            sent = skipped = retries = 0
                            max_gap = 0.0
                            last_report = now
                    except PermissionError:
                        raise
                    except OSError:
                        retries += 1
                        break
        finally:
            worker.shutdown(wait=True, cancel_futures=True)
            video.close()
            snapshots.close()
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
