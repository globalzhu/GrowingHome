"""Relay a unit camera to its HTTPS ingest endpoint. Requires Python 3 and FFmpeg."""
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor, TimeoutError as FutureTimeout, wait
from contextlib import ExitStack, closing, contextmanager
from datetime import datetime, timedelta, timezone
import http.client
import argparse
import json
import os
from pathlib import Path
from typing import NamedTuple
import re
import select
import sys
import signal
import socket
import ssl
import stat
import struct
import subprocess
import tempfile
import threading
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


BEIJING = timezone(timedelta(hours=8))
AUDIO_KBPS = 80
PCM_SILENCE = bytes(640)  # 20 ms of mono s16le at 16 kHz
PCM_BATCH = 6  # At most 120 ms (3840 bytes) in a single pipe write.
# Raw PCM timestamps start at zero and advance by the number of samples.
# A slow video input can delay pipe reads. Using the read time as an audio
# timestamp makes async resampling insert silence, delaying the next read again.
PCM_INPUT = ["-f", "s16le", "-ar", "16000", "-ac", "1", "-probesize", "32",
             "-analyzeduration", "1", "-thread_queue_size", "2", "-i", "pipe:0"]
# Soften the broad 1–3 kHz hiss by at most 3 dB. Avoid a noise floor or
# gate: in a quiet tank even the wanted ambience can be below -45 dBFS.
TANK_DENOISE = "equalizer=f=1750:t=q:w=0.9:g=-3:r=f32"
# Narrow cuts for a stable 100 Hz hum and its first overtone. Keep the rest
# of the spectrum at its original level, including quiet sounds between peaks.
TANK_HUM = ("equalizer=f=100:t=q:w=18:g=-10:r=f32,"
            "equalizer=f=200:t=q:w=24:g=-8:r=f32")
# The steady background is strongest around 500–1500 Hz. Soften it and
# high-frequency hiss, then dip the typical noise level by up to 6 dB.
# Leave quiet passages and louder foreground sounds at unity on the curve.
TANK_NATURAL = ("highpass=f=65:r=f32," + TANK_HUM + ","
                "equalizer=f=900:t=q:w=0.95:g=-2:r=f32,"
                "treble=f=3200:t=q:w=0.5:g=-6:r=f32,"
                "compand=attacks=0.008:decays=0.2:soft-knee=3:volume=-50:"
                "points=-80/-80|-42/-42|-30/-36|-24/-30|-18/-18|0/0")
# Leave headroom for the lid before correcting the wide-angle 16:9 feed.
# For each dimension n = 60q+r, pad to 64q+r (even offsets for YUV420).
# The final scale recovers n exactly, including the smaller adaptive sizes.
# FFmpeg normalizes radii by half the diagonal. Adjust the moderate profile's
# -0.2975 / 0.0935 coefficients by (64/60)^2 and (64/60)^4 for this canvas.
TANK_LENS = ("pad=iw+4*floor(iw/60):ih+4*floor(ih/60):(ow-iw)/2:(oh-ih)/2,"
             "lenscorrection=k1=-0.33849:k2=0.12104:i=bilinear,"
             "scale=iw-4*floor(iw/64):ih-4*floor(ih/64):flags=bicubic,setsar=1")


def microphone_path(config):
    if config.get("audio") is not True or "esp32_audio_socket" not in config:
        return None
    path = config["esp32_audio_socket"]
    if (not isinstance(path, str) or not os.path.isabs(path) or "\0" in path
            or len(os.fsencode(path)) >= 104):
        raise ValueError("Expected an absolute ESP32 audio socket path under 104 bytes")
    return Path(path)


def bind_microphone(receiver, path):
    # A killed publisher can leave its inode behind. Never unlink a live peer,
    # a symlink, a regular file, or a socket belonging to another user.
    if os.path.lexists(path):
        old = path.lstat()
        if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.getuid():
            raise ValueError("Unexpected file at ESP32 audio socket path")
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as probe:
            try:
                probe.connect(str(path))
            except ConnectionRefusedError:
                if os.path.samestat(old, path.lstat()):
                    path.unlink()
            else:
                raise ValueError("ESP32 audio socket already in use")
    # Create the socket with mode 0600 before starting any publisher threads.
    previous = os.umask(0o177)
    try:
        receiver.bind(str(path))
    finally:
        os.umask(previous)


class PcmJoiner:
    """Keep 2 ms of lookahead to fade only the edges of known gaps."""
    edge = struct.Struct("<32h")
    fade_in = tuple(i / 31 for i in range(32))
    fade_out = fade_in[::-1]

    def __init__(self):
        self.tail = bytes(self.edge.size)
        self.previous = None

    def fade(self, pcm, gains):
        return self.edge.pack(*(round(x * gain) for x, gain in zip(self.edge.unpack_from(pcm), gains)))

    def render(self, packet):
        number, pcm = packet if packet is not None else (None, PCM_SILENCE)
        n = self.edge.size
        tail = self.tail
        if self.previous is None or number != self.previous + 1:
            if self.previous is not None:
                tail = self.fade(tail, self.fade_out)
            if number is not None:
                pcm = self.fade(pcm, self.fade_in) + pcm[n:]
        self.previous = number
        self.tail = pcm[-n:]
        return tail + pcm[:-n]


class Microphone:
    def __init__(self, receiver, stdin, writer, *, smooth_gaps=False):
        self.receiver, self.stdin, self.writer = receiver, stdin, writer
        self.joiner = PcmJoiner() if smooth_gaps else None
        self.stop = threading.Event()
        self.worker = threading.Thread(target=self.feed, name="esp32-audio")
        self.counts = self.reported = (0, 0, 0, 0)

    def report(self):
        current = self.counts
        frames, active, received, busy = (n - old for n, old in zip(current, self.reported))
        self.reported = current
        return (f" esp32_frames={frames} esp32_active={active}"
                f" esp32_received={received} esp32_busy={busy}")

    def feed(self):
        # Absorb short serial bursts without letting old audio accumulate.
        # RTSP setup and segment uploads can block independently of this clock.
        packets = deque(maxlen=PCM_BATCH)
        pending = []
        deadline = time.monotonic()
        frames = active = received = busy = 0
        while not self.stop.wait(max(0, deadline - time.monotonic())):
            now = time.monotonic()
            expired = now - deadline >= .06
            if expired:
                packets.clear()
                pending.clear()
                deadline = now
            deadline += .02
            for _ in range(32):
                try:
                    packet = self.receiver.recv(len(PCM_SILENCE) + 1)
                except BlockingIOError:
                    break
                if len(packet) == len(PCM_SILENCE):
                    received += 1
                    if not expired:
                        # Local sequence numbers expose queue drops at the
                        # eventual write, even across a multi-frame batch.
                        packets.append((received, packet))
            frame = packets.popleft() if packets else None
            # Keep already due ticks (including genuine gaps) separate from
            # future USB packets. Catch up on a short stall with one bounded
            # write. After a long RTSP stall resume at the current tick.
            if select.select([self.stdin], [], [], 0)[0]:
                busy += 1
                if len(pending) < PCM_BATCH:
                    pending.append(frame)
                self.counts = frames, active, received, busy
                continue
            if len(pending) == PCM_BATCH:
                pending.clear()
            pending.append(frame)
            if self.joiner:
                data = b"".join(self.joiner.render(part) for part in pending)
            else:
                data = b"".join(part[1] if part else PCM_SILENCE for part in pending)
            if os.write(self.writer, data) != len(data):
                return
            for part in pending:
                if part is not None:
                    pcm = part[1]
                    frames += 1
                    active += pcm != pcm[:2] * (len(pcm) // 2)
            pending.clear()
            self.counts = frames, active, received, busy


@contextmanager
def microphone(config):
    path = microphone_path(config)
    if path is None:
        yield None
        return
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as receiver:
        receiver.setblocking(False)
        bind_microphone(receiver, path)
        identity = path.lstat()
        try:
            with ExitStack() as cleanup:
                stdin, writer = os.pipe()
                cleanup.callback(os.close, stdin)
                cleanup.callback(os.close, writer)
                os.set_blocking(writer, False)
                mic = Microphone(receiver, stdin, writer, smooth_gaps=config.get("esp32_denoise") == "natural")
                mic.worker.start()
                cleanup.callback(mic.worker.join)
                cleanup.callback(mic.stop.set)
                yield mic
        finally:
            try:
                if os.path.samestat(identity, path.lstat()):
                    path.unlink()
            except FileNotFoundError:
                pass


def water_label(config):
    try:
        value = json.loads(Path(config["water_state"]).read_text())
        at = value["at"] / 1000
        celsius = value["celsius"]
        if (value["asset"] == config["water_asset"] and 0 <= time.time() - at < 30
                and -55 <= celsius <= 125 and celsius != 85):
            # Stamp the sample itself. Video playback can lag the live reading.
            sampled = datetime.fromtimestamp(at, BEIJING)
            return f"水温  {celsius:.1f} °C  采于 {sampled:%H:%M:%S}"
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return "水温  等待探头"


class InterfaceHTTPSConnection(http.client.HTTPSConnection):
    """Prefer one macOS interface for this HTTPS origin only."""

    def __init__(self, host, port, interface):
        super().__init__(host, port, timeout=5)
        self.interface = interface
        self.via_interface = False
        self.retry_at = 0.0

    def bound_socket(self, address, timeout, source_address):
        index = socket.if_nametoindex(self.interface)
        deadline = time.monotonic() + min(2, timeout / 2)
        for family, kind, proto, _, peer in socket.getaddrinfo(*address, type=socket.SOCK_STREAM):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            # Darwin IP_BOUND_IF and IPV6_BOUND_IF are absent in CPython.
            if family == socket.AF_INET:
                level, option = socket.IPPROTO_IP, 25
            elif family == socket.AF_INET6:
                level, option = socket.IPPROTO_IPV6, 125
            else:
                continue
            sock = socket.socket(family, kind, proto)
            try:
                sock.setsockopt(level, option, index)
                if source_address:
                    sock.bind(source_address)
                sock.settimeout(remaining)
                sock.connect(peer)
                sock.settimeout(max(.01, deadline - time.monotonic()))
                return sock
            except OSError:
                sock.close()
        raise OSError("Preferred interface unavailable")

    def connect(self):
        self.via_interface = False
        if time.monotonic() >= self.retry_at:
            # Supply only the TCP socket. HTTPSConnection still verifies the
            # configured origin with its ordinary TLS context and hostname.
            default = self._create_connection
            try:
                self._create_connection = self.bound_socket
                super().connect()
                self.sock.settimeout(self.timeout)
                self.via_interface = True
                return
            except ssl.SSLError:
                raise
            except OSError:
                if self.sock is not None:
                    self.sock.close()
                    self.sock = None
                self.retry_at = time.monotonic() + 60
            finally:
                self._create_connection = default
        # No request bytes have been sent. Keep the existing route as backup.
        super().connect()

    def request(self, *args, **kwargs):
        if self.sock is not None and not self.via_interface and time.monotonic() >= self.retry_at:
            self.close()
        super().request(*args, **kwargs)


class SegmentUpload:
    def __init__(self, endpoint, key, direct, *, interface=None):
        self.endpoint = endpoint
        self.key = key
        self.opener = request.build_opener(NoRedirect)
        url = parse.urlsplit(endpoint)
        self.path = url.path
        self.connection = None
        if interface is not None:
            if (not direct or url.scheme != "https" or sys.platform != "darwin"
                    or not isinstance(interface, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,15}", interface)):
                raise ValueError("ingest_interface requires a macOS interface and direct HTTPS ingest")
            self.connection = InterfaceHTTPSConnection(url.hostname, url.port, interface)
        elif direct:
            cls = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
            self.connection = cls(url.hostname, url.port, timeout=5)

    @property
    def connected(self):
        return self.connection is not None and self.connection.sock is not None

    def prepare(self):
        # TLS only. No credentials or video until this slot owns a PUT.
        try:
            self.connection.timeout = 5
            self.connection.connect()
        except (OSError, http.client.HTTPException):
            self.close()
        return self

    def put(self, suffix, body, media_type, *, timeout=5, release=None):
        headers = {"Authorization": "Bearer " + self.key, "Content-Type": media_type}
        if self.connection is None:
            if release is not None:
                raise ValueError("Staging requires a direct connection")
            req = request.Request(self.endpoint + suffix, body, headers, method="PUT")
            try:
                with self.opener.open(req, timeout=timeout) as response:
                    status = response.status
            except error.HTTPError as exc:
                status = exc.code
                exc.close()
            except error.URLError as exc:
                if isinstance(exc.reason, (socket.timeout, TimeoutError)):
                    raise TimeoutError("Upload timed out") from None
                raise
        else:
            try:
                if self.connection.timeout != timeout:
                    self.connection.timeout = timeout
                    if self.connection.sock is not None:
                        self.connection.sock.settimeout(timeout)
                if release is None:
                    self.connection.request("PUT", self.path + suffix, body, headers)
                else:
                    # The ingest route checks Content-Length and only publishes
                    # complete bodies. Do not finish before the previous ACK.
                    headers["Content-Length"] = str(len(body))
                    self.connection.request("PUT", self.path + suffix, memoryview(body)[:-1], headers)
                    if not release.result(timeout=6):
                        raise ConnectionAbortedError()
                    self.connection.send(body[-1:])
                response = self.connection.getresponse()
                status = response.status
                if status in (401, 403):
                    # A stalled error body must not turn denial into a retry.
                    response.close()
                    self.close()
                else:
                    response.read()
            except (socket.timeout, TimeoutError, FutureTimeout):
                self.close()
                raise TimeoutError("Upload timed out") from None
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


def make_uploader(config, fixture):
    endpoint = ingest_endpoint(config["endpoint"], fixture)
    if not fixture and "ingest_interface" in config:
        return SegmentUpload(endpoint, config["key"], config.get("direct_ingest") is True,
                             interface=config["ingest_interface"])
    return SegmentUpload(endpoint, config["key"], bool(fixture or config.get("direct_ingest")))


class StagedSegment(NamedTuple):
    uploader: SegmentUpload
    suffix: str
    body: bytes
    started: float
    release: Future
    job: Future


# At most three seconds of lookahead. Only one body can finish at a time.
UPLOAD_SLOTS = 4


class OrderedVideo:
    """Pre-send contiguous bodies, authorizing only the head to finish."""

    def __init__(self, first, second, playlist, seconds=2, *extra):
        self.connections = (first, second, *extra)
        self.active = first
        self.available = deque(self.connections[1:])
        self.playlist = playlist
        self.offset = 0
        self.seconds = seconds
        self.worker = ThreadPoolExecutor(max_workers=len(self.connections))
        self.pending = deque()
        self.cancelled = []
        self.serial = 1  # Require one successful PUT before overlapping.
        self.window = 1
        self.limit = len(self.connections)
        self.started = 0.0
        self.preparing = None
        self.prepare_spare()  # Overlap the first handshake with encoder startup.

    def prepare_spare(self):
        # One idle slot from the existing pool. Leave room to stage a
        # successor even if the handshake takes longer than the first PUT.
        if (self.seconds == 1 and self.preparing is None and len(self.available) >= 2
                and isinstance(self.available[0].connection, http.client.HTTPSConnection)
                and not any(u.connected for u in self.available)):
            self.preparing = self.worker.submit(self.available.popleft().prepare)

    def reuse_spare(self):
        if self.preparing is not None and self.preparing.done():
            spare = self.preparing.result()
            self.preparing = None
            if spare.connected:
                self.available.appendleft(spare)
            else:
                self.available.append(spare)
        # A cold TLS handshake alone can exceed the 1.5 s retry budget.
        if not self.pending and not self.active.connected:
            ready = next((u for u in self.available if u.connected), None)
            if ready is not None:
                self.available.remove(ready)
                self.available.append(self.active)
                self.active = ready

    def discard(self):
        while self.pending:
            part = self.pending.popleft()
            part.release.set_result(False)
            self.cancelled.append(part)

    def switch(self, playlist):
        self.discard()
        self.window = self.serial = 1
        self.playlist = playlist
        # Aligned encoders share the same local sequence and PTS. Leave
        # one unused wire number to signal a decoder change to the server.
        self.offset += 1

    def close(self):
        self.discard()
        self.worker.shutdown()
        for connection in self.connections:
            connection.close()

    def put(self, suffix, body, kind, *, timeout=5):
        self.started = time.monotonic()
        try:
            if self.pending and (self.pending[0].suffix != suffix or self.pending[0].body != body):
                self.discard()
            # A cancelled worker may still be writing. Do not reuse its
            # connection until it has seen the gate and closed the socket.
            for part in self.cancelled.copy():
                if part.job.done():
                    self.cancelled.remove(part)
                    self.available.append(part.uploader)
            self.reuse_spare()
            if self.pending:
                part = self.pending.popleft()
                self.available.appendleft(self.active)
                self.active = part.uploader
                self.started, job = part.started, part.job
                part.release.set_result(True)
            elif self.serial or timeout != 5 or not self.available:
                if timeout == 5:
                    self.prepare_spare()
                if self.serial == 4 and timeout == 5:
                    timeout = 8
                self.active.put(suffix, body, kind, timeout=timeout)
                self.serial = max(0, self.serial - 1)
                self.window = min(2, self.limit)
                return
            else:
                job = self.worker.submit(self.active.put, suffix, body, kind)
            self.stage_next(job, int(suffix[1:].split("?")[0]) - self.offset)
            job.result()
            self.window = min(self.limit, self.window + 1)
        except OSError:
            self.discard()
            self.serial = 1 if self.seconds == 1 else 4
            raise

    def stage_next(self, job, seq):
        # Only read files atomically published by FFmpeg. A backlog beyond
        # the catch-up window must go through the normal live-edge selection.
        window = min(self.window, self.limit)
        while self.available and len(self.pending) < window - 1 and not wait([job], timeout=.05).done:
            try:
                last = seq + len(self.pending)
                segment = next_segment(self.playlist.read_text(), last, self.seconds)
                if not segment or segment[1] != last + 1:
                    continue
                duration, number = segment
                body = self.playlist.with_name(f"part-{number}.ts").read_bytes()
            except (OSError, UnicodeError):
                return  # Optional staging must not invalidate the active PUT.
            if not body or job.done():
                return
            suffix = f"/{number + self.offset}?duration={duration}"
            gate = Future()
            start = time.monotonic()
            uploader = self.available.popleft()
            task = self.worker.submit(uploader.put, suffix, body, "video/mp2t", release=gate)
            self.pending.append(StagedSegment(uploader, suffix, body, start, gate, task))


def send_snapshot(ffmpeg, uploader, suffix, body):
    try:
        frame = subprocess.run(
            [ffmpeg, "-loglevel", "error", "-threads", "1", "-i", "pipe:0", "-frames:v", "1",
             "-filter_threads", "1", "-vf", "scale=480:-2", "-f", "image2pipe",
             "-c:v", "mjpeg", "-threads", "1", "pipe:1"],
            input=body, capture_output=True, timeout=4)
        if frame.returncode == 0 and 0 < len(frame.stdout) <= 192000:
            uploader.put(suffix, frame.stdout, "image/jpeg")
    except (OSError, subprocess.TimeoutExpired):
        # The video publisher checks channel authorization on every segment.
        pass


@contextmanager
def snapshot_sender(config, fixture):
    # One in-flight image per channel, even across encoder restarts. Only
    # shutdown waits for the last image before closing its upload connection.
    with closing(make_uploader(config, fixture)) as uploader, ThreadPoolExecutor(max_workers=1) as worker:
        pending = None

        def submit(suffix, body):
            nonlocal pending
            if pending is None or pending.done():
                pending = worker.submit(send_snapshot, config.get("ffmpeg", "ffmpeg"), uploader, suffix, body)

        yield submit


def segment_seconds(config):
    short = config.get("short_segments", False)
    if type(short) is not bool:
        raise ValueError("Expected short_segments to be a boolean")
    return 1 if short else 2


def audio_kbps(config):
    if config.get("audio") is not True:
        return 0
    # This microphone supplies 16 kHz mono. At the two lowest rungs share
    # its savings between the picture and a smaller overall upload.
    if (config.get("adaptive_video") is True and int(config.get("max_video_kbps", 1600)) <= 280
            and microphone_path(config)):
        return 48
    return AUDIO_KBPS


def profile_kbps(config):
    return int(config.get("max_video_kbps", 1600)) + audio_kbps(config)


def video_filters(config, overlay):
    width = int(config.get("max_video_width", 1280))
    # Avoid duplicating frames from e.g. 15 fps cameras. The fallback covers
    # sources without a usable nominal rate. Keep the existing 20 fps ceiling.
    # Resolve the actual camera dimensions on connection, including substreams.
    # Never enlarge an HD source just because a higher ceiling was requested.
    filters = ("fps='if(between(source_fps,5,20),source_fps,20)',"
               f"scale='min({width},iw)':'min(1296,ih)':force_original_aspect_ratio=decrease:"
               "force_divisible_by=2:flags=lanczos")
    enhancement = config.get("video_enhancement", False)
    if enhancement == "natural":
        # Suppress small fluctuations before stretching the edges. Use
        # auto-variance AQ to retain moving texture within the same VBV cap.
        filters += ",hqdn3d=2:2:3:3"
    elif enhancement is not False:
        raise ValueError("Expected video_enhancement to be false or 'natural'")
    lens = config.get("lens_correction", False)
    if lens == "moderate":
        filters += "," + TANK_LENS
    elif lens is not False:
        raise ValueError("Expected lens_correction to be false or 'moderate'")
    return filters + overlay


def encoding_args(config, overlay="", *, track=None, start=None):
    seconds = segment_seconds(config)
    bitrate = int(config.get("max_video_kbps", 1600))
    width = int(config.get("max_video_width", 1280))
    if not 128 <= bitrate <= 5200:
        raise ValueError("Expected video bitrate ceiling between 128 and 5200 kbps")
    if not 320 <= width <= 2304 or width % 2:
        raise ValueError("Expected an even video width between 320 and 2304")
    audio = ["-an"]
    if config.get("audio") is True:
        # An explicitly selected microphone never falls back to camera audio.
        if microphone_path(config):
            audio = ["-map", "1:a:0"]
            if config.get("esp32_denoise") is True:
                audio += ["-af", TANK_DENOISE]
            elif config.get("esp32_denoise") == "hum":
                audio += ["-af", TANK_HUM]
            elif config.get("esp32_denoise") == "natural":
                audio += ["-af", TANK_NATURAL]
        else:
            audio = ["-map", "0:a:0?"]
        audio += ["-c:a", "aac", "-ac", "1", "-ar", "48000", "-b:a", f"{audio_kbps(config)}k"]
    quality = ["-aq-mode", "2"] if config.get("video_enhancement") == "natural" else []
    numbering = ["-hls_start_number_source", "epoch_us"]
    directory = ""
    if track is not None:
        video = ["-map", f"[v{track}]"]
        numbering = ["-start_number", str(start)]
        directory = f"{track}/"
    else:
        video = ["-map", "0:v:0", "-filter_threads", "2", "-vf", video_filters(config, overlay)]
    # Bound keyframe bursts for uploads. CRF allows the much
    # cheaper static scenes to stay well below the ceiling without padding.
    capped = config.get("adaptive_video") is True or width > 1280 or bitrate > 3200
    buffer = bitrate * 3 // 5 if capped else bitrate * 2
    # Give each periodic IDR room without filling the VBV on startup.
    low_rate = config.get("adaptive_video") is True and width <= 854 and bitrate <= 280
    compact = track is not None and width <= 1280 and bitrate <= 650
    params = []
    if low_rate or compact:
        buffer = bitrate
        params.append("vbv-init=0.3" if compact and bitrate > 144 else "vbv-init=0.5")
    if track is not None:
        # With no lookahead, the first picture of every one-second GOP can
        # lose most of its detail. Budget for the following frames on every
        # aligned output. Keep B-frames off and all IDRs on the same clock.
        params.extend(["rc-lookahead=6", "mbtree=1"])
    if params:
        quality += ["-x264-params", ":".join(params)]
    # Time-based IDRs keep boundaries independent of source fps. Retain
    # eight seconds locally so a late PUT can still be followed in order.
    return [*video, *audio,
            "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "medium" if low_rate or compact else "veryfast", *quality,
            "-tune", "zerolatency", "-threads", "2", "-g", str(20 * seconds), "-sc_threshold", "0",
            "-force_key_frames", f"expr:gte(t,n_forced*{seconds})", "-forced-idr", "1",
            "-crf", "22" if bitrate <= 1600 or capped else "20",
            "-maxrate", f"{bitrate}k", "-bufsize", f"{buffer}k",
            "-f", "hls", "-hls_time", str(seconds), "-hls_list_size", str(8 // seconds),
            "-hls_flags", "delete_segments+temp_file+omit_endlist",
            *numbering, "-hls_segment_filename", directory + "part-%d.ts", directory + "live.m3u8"]


def aligned_encoding_args(profiles, overlay, root):
    # One camera, one clock and one expensive full-resolution filter chain.
    # Every muxer starts at the same sequence and cuts at the same IDRs.
    widths = {}
    for i, profile in enumerate(profiles):
        widths.setdefault(int(profile.get("max_video_width", 1280)), []).append(f"[v{i}]")
        (root / str(i)).mkdir()
    branches = "".join(f"[w{w}]" for w in widths)
    graph = [f"[0:v:0]{video_filters(profiles[0], overlay)},split={len(widths)}{branches}"]
    for width, outputs in widths.items():
        # Keep the water label and tank geometry identical on every branch.
        shrink = "" if width == max(widths) else f"scale='min(iw,{width})':-2:flags=bicubic,"
        graph.append(f"[w{width}]{shrink}split={len(outputs)}" + "".join(outputs))
    args = ["-filter_complex_threads", "4", "-filter_complex", ";".join(graph)]
    start = time.time_ns() // 1000
    for i, profile in enumerate(profiles):
        args.extend(encoding_args(profile, track=i, start=start))
    return args


def next_segment(playlist, last, seconds=2):
    # Recheck after every blocking PUT. Preserve consecutive segments during
    # short stalls, but never replay an entire stale playlist after an outage.
    parts = re.findall(r"#EXTINF:([\d.]+),[^\n]*\npart-(\d+)\.ts", playlist)
    # Catch up six seconds if still contiguous after one delayed PUT.
    # On startup or after a gap, send at most the freshest four seconds.
    if last >= 0:
        for duration, seq in parts[-(6 // seconds):]:
            if int(seq) == last + 1:
                return duration, last + 1
    return next(((duration, int(seq)) for duration, seq in parts[-(4 // seconds):] if int(seq) > last), None)


class AdaptiveVideo:
    """Prefer the best sustainable picture, switching only at closed boundaries."""
    def __init__(self, config):
        width = int(config.get("max_video_width", 1280))
        kbps = int(config.get("max_video_kbps", 1600))
        self.backup_rtsp = None
        self.on_backup = False
        self.aligned = config.get("direct_ingest") is True and segment_seconds(config) == 1
        self.base_primary_wait = 45 if self.aligned else 20
        self.primary_wait = self.base_primary_wait
        self.probing_primary = False
        if config.get("fallback_stream"):
            camera = parse.urlsplit(config.get("rtsp", ""))
            if config["fallback_stream"] != "stream2" or camera.path != "/stream1":
                raise ValueError("Expected stream2 fallback from /stream1")
            self.backup_rtsp = camera._replace(path="/stream2").geturl()
        self.profiles = [config]
        previous = dict(config, max_video_width=width, max_video_kbps=kbps)
        # A link with high per-request overhead can still sustain the full
        # picture. Halve the request rate before reducing resolution, and
        # recover the picture before trying short fragments again.
        if not self.aligned and segment_seconds(config) == 1:
            previous["short_segments"] = False
            self.profiles.append(previous)
        # A slow uplink does not mean the local camera is slow. Downsample
        # stream1 locally; a small stream2 would cap every reduced profile.
        self.first_reduced = len(self.profiles)
        floor = 144 if microphone_path(config) else 128
        ladder = ((1280, 650), (1280, 280), (854, floor)) if self.aligned else (
            (1280, 1300), (1280, 560), (854, 280), (854, floor))
        for limit, rate in ladder:
            candidate = dict(previous, max_video_width=min(width, limit), max_video_kbps=min(kbps, rate))
            if candidate != previous:
                self.profiles.append(candidate)
                previous = candidate
        self.level = 0
        # Track each destination independently across encoder restarts.
        # Each aligned switch forces a decoder boundary, even at the same
        # resolution. Wait out a short burst of bandwidth before switching.
        self.base_cooldowns = [30 if self.aligned else 20 if i < self.first_reduced else 10
                               for i in range(len(self.profiles) - 1)]
        self.cooldowns = self.base_cooldowns.copy()
        self.probe_from = None
        self.shared_limit = False
        self.reset()

    @property
    def current(self):
        profile = self.profiles[self.level]
        return dict(profile, rtsp=self.backup_rtsp) if self.on_backup else profile

    def source_interrupted(self):
        if not self.backup_rtsp:
            return False
        self.probing_primary = False
        if self.on_backup:
            # Reopen a working stream2 after a LAN outage. If it only
            # produces a handful of fragments, let serve try stream1.
            if self.source_stable < 8:
                return False
            self.reset()
            print("video reopening backup source", file=sys.stderr, flush=True)
            return True
        self.on_backup = True
        self.level = min(len(self.profiles) - 1, max(self.level, self.first_reduced))
        self.probe_from = None
        self.reset()
        print("video source interrupted; using backup", file=sys.stderr, flush=True)
        return True

    def reset(self, *, keep_source=False):
        self.pressure = 0.0
        self.retried = False
        self.lag = 0.0
        self.first_ack = None
        if not keep_source:
            self.source_stable = 0.0
        self.stable = 0.0
        self.load = None
        self.previous_upload = None
        self.clear_seconds = 0.0

    def lower(self, reason, *, target=None):
        level = self.level + 1 if target is None else target
        if not self.level < level < len(self.profiles):
            return False
        if self.probe_from is not None:
            self.cooldowns[self.level] = min(120, self.cooldowns[self.level] * 2)
            if self.aligned:
                # Undo a failed multi-rung jump in one decoder change. A
                # prolonged outage can still force a lower emergency rate.
                level = max(level, self.probe_from)
                retry = self.probe_from - 1
                self.cooldowns[retry] = max(60, self.cooldowns[retry])
            self.probe_from = None
        self.level = level
        # At the smallest rate there is no cheaper body to switch to.
        # A serial backlog on a high-RTT path would never clear on its own.
        if self.level == len(self.profiles) - 1:
            self.shared_limit = False
        self.reset()
        print(f"video fallback: {reason}; limit={self.current['max_video_kbps']}k",
              file=sys.stderr, flush=True)
        return True

    def error(self, elapsed=0):
        self.retried = True
        if self.aligned:
            # The next smaller fragment is already available on this clock.
            # Don't drop all the way to emergency for one lost ACK.
            if elapsed < 4:
                return False
            target = len(self.profiles) - 1 if elapsed >= 9 else None
            return self.lower("prolonged upload failure", target=target)
        # Count time since the first failed PUT, including retry delays. A
        # short reconnect can stay at full quality. After four seconds
        # leave time to reopen RTSP before the channel expires at 18 seconds.
        return elapsed >= 4 and self.lower("prolonged upload failure", target=len(self.profiles) - 1)

    def recovery_level(self, projected):
        step = self.level - 1
        if self.aligned:
            # A short speed burst still influences the smoothed load after
            # it ends. Require headroom on the latest ACK as well.
            while step and self.cooldowns[step - 1] == self.base_cooldowns[step - 1]:
                growth = profile_kbps(self.profiles[step - 1]) / profile_kbps(self.profiles[self.level - 1])
                if max(self.load, projected) * growth >= .55:
                    break
                step -= 1
            return step
        # Legacy profiles have two rates at the lowest picture size. Avoid
        # a camera reconnect when the larger size has 40% headroom.
        higher = step - 1
        if (higher >= self.first_reduced
                and self.current["max_video_width"] == self.profiles[step]["max_video_width"]
                and self.profiles[higher]["max_video_width"] > self.current["max_video_width"]
                and self.cooldowns[higher:self.level] == self.base_cooldowns[higher:self.level]):
            growth = profile_kbps(self.profiles[higher]) / profile_kbps(self.profiles[step])
            if self.load * growth < .6:
                return higher
        return step

    def ack(self, now, seconds, upload, gap, skipped):
        self.probing_primary = False
        # Waiting for a camera or a lost ACK is not time spent receiving
        # smooth video. Don't abandon a working fallback during a burst of
        # catch-up uploads, or forget failed probes after a shaky restart.
        if self.retried or skipped or gap > max(3, 2 * seconds):
            self.source_stable = 0.0
        elif self.first_ack is not None:
            self.source_stable += min(gap, seconds)
        # A slow encoder can fall behind even when every PUT is fast. Compare
        # elapsed wall time to published media time, allowing small clock skew.
        self.lag = max(0.0, self.lag + gap - seconds * (1 + skipped) * 1.03)
        # Direct one-second senders can have several bodies in flight. A
        # two-second PUT with one ACK per second is still real-time video.
        slots = UPLOAD_SLOTS if self.aligned else 1
        slow = upload > seconds * slots * .85 or gap > seconds * 1.6 or self.lag > 3
        # When adding one concurrent body nearly doubles the PUT time and
        # ACKs fall behind, the connections are competing for the same link.
        # Stop adding traffic before the six-second catch-up window closes.
        competing = (self.aligned and self.previous_upload is not None and self.previous_upload > 1.1 and gap > 2.4
                     and upload > 2.4 and upload > self.previous_upload * 1.5)
        self.previous_upload = upload
        # Use media seconds for both pressure and recovery. Halving the
        # segment duration must not also halve the tolerance for jitter.
        cost = 2 if skipped else 1 if slow or self.retried else -1
        self.pressure = min(8.0, max(0.0, self.pressure + cost * seconds))
        if competing or (self.aligned and self.pressure >= 2 and self.lag > 2.25 and upload > 3.4):
            self.pressure = max(4, self.pressure)
            self.shared_limit = self.level < len(self.profiles) - 1
        if self.aligned and (self.retried or skipped or gap > 3):
            # A real interruption invalidates the pre-outage upgrade credit.
            # Ordinary ACK jitter only debits a little progress below.
            self.stable = 0.0
        self.retried = False
        if self.pressure >= (4 if self.aligned else 8):
            if self.lower("sustained capture or upload delay"):
                return True
            # Already at the floor. Keep the pressure signal but assess
            # fresh lag so an old outage cannot delay upgrades indefinitely.
            self.lag = 0.0
        if self.first_ack is None:
            self.first_ack = now
        # Probe the primary even if the uplink can only sustain the lowest
        # bitrate. Keep that rate until stream1 itself has been measured.
        if self.on_backup and self.source_stable >= self.primary_wait:
            self.on_backup = False
            self.probing_primary = True
            self.probe_from = None
            # Each probe closes a working stream. Repeated failures need
            # longer than a brief window of smooth low-bandwidth traffic.
            self.primary_wait = min(600 if self.aligned else 120, self.primary_wait * 2)
            self.reset()
            print("video retrying primary source", file=sys.stderr, flush=True)
            return True
        if not self.on_backup and self.source_stable >= 90:
            self.primary_wait = self.base_primary_wait
        healthy = not self.pressure and self.lag <= 1
        if self.shared_limit:
            # A past outage must not disable parallel uploads indefinitely.
            self.clear_seconds = self.clear_seconds + min(seconds, gap) if healthy else 0.0
            if self.clear_seconds >= 90:
                self.shared_limit = False
        promote = False
        # An aligned promotion can improve the outgoing picture from
        # stream2 without opening another camera connection.
        if self.level and (not self.on_backup or (self.aligned and self.level > self.first_reduced)):
            # Reserve up to 200 ms of fixed request time. Include changes
            # in the audio budget when projecting the next upload.
            target = self.profiles[self.level - 1]
            factor = profile_kbps(target) / profile_kbps(self.current)
            fixed = min(upload, .2)
            next_seconds = segment_seconds(target)
            # Reserve capacity for the next ACK and bursts. After contention,
            # require headroom even at the measured single-connection rate.
            capacity = 1 if self.shared_limit else min(2, slots)
            projected = (fixed / next_seconds + (upload - fixed) * factor / seconds) / capacity
            weight = .8 ** (seconds / 2)
            self.load = projected if self.load is None else weight * self.load + (1 - weight) * projected
            # Accumulate confirmed media time. An isolated spike costs a
            # little progress without restarting a long recovery window.
            if healthy and self.load < .75:
                self.stable += min(gap, seconds)
            elif self.aligned and healthy and not self.shared_limit and upload <= 2.75 * seconds:
                # On a long path the per-body time may be mostly latency.
                # Sustained in-order delivery with a spare slot earns a
                # slower probe. A failed probe still doubles the cooldown.
                divisor = 2 if self.level == len(self.profiles) - 1 else 3
                self.stable += min(gap, seconds) / divisor
            elif (healthy and self.load < .95 and upload <= .55 * seconds
                  and next_seconds == segment_seconds(self.current)):
                # Fixed overhead can dominate a small fragment. Allow a
                # slower probe after sustained spare time on this profile.
                self.stable += min(gap, seconds) / 4
            else:
                self.stable = max(0.0, self.stable - 2 * seconds)
            promote = self.stable >= self.cooldowns[self.level - 1]
        trial_seconds = 60 if self.aligned else 30
        if self.probe_from is not None and (promote or (healthy and now - self.first_ack >= trial_seconds)):
            self.cooldowns[self.level] = self.base_cooldowns[self.level]
            self.probe_from = None
        if promote:
            self.probe_from = self.level
            self.level = self.recovery_level(projected)
            if self.on_backup:
                self.level = max(self.first_reduced, self.level)
            self.shared_limit = False
            self.reset(keep_source=self.on_backup)
            print(f"video stable; limit={self.current.get('max_video_kbps', 1600)}k", file=sys.stderr, flush=True)
            return True
        return False


def stop_encoder(proc, grace=3):
    proc.terminate()
    try:
        proc.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def relay(config, fixture=None, adaptive=None, snapshots=None):
    seconds = segment_seconds(config)
    aligned = adaptive is not None and adaptive.aligned
    track_interface = bool(config.get("ingest_interface") and not fixture)
    video = make_uploader(config, fixture)
    failover = not fixture and aligned and bool(adaptive.backup_rtsp)
    # A failed primary probe must leave enough of the server's 18 s
    # freshness window to verify and reopen the last working stream.
    startup_limit = 7 if failover and adaptive.probing_primary else 20
    stall_limit = 7 if failover else 10
    if fixture:
        source = ["-re", "-stream_loop", "-1", "-i", str(Path(fixture).resolve())]
    else:
        camera = config["rtsp"]
        if parse.urlsplit(camera).scheme != "rtsp":
            raise ValueError("Expected local RTSP camera")
        source = ["-rtsp_transport", "tcp", "-timeout", "8000000"]
        if config.get("audio") is not True or microphone_path(config):
            # A silent or missing camera audio track can hold up probing
            # even when the only audio we map comes from the ESP32.
            source += ["-allowed_media_types", "video", "-analyzeduration", "500000", "-probesize", "512000"]
        source += ["-i", camera]
    with tempfile.TemporaryDirectory(prefix="unit-camera-") as root, ExitStack() as cleanup:
        if snapshots is None:
            snapshots = cleanup.enter_context(snapshot_sender(config, fixture))
        mic = cleanup.enter_context(microphone(config))
        overlay = ""
        label = Path(root, "water.txt")
        previous = None
        if config.get("water_state"):
            previous = water_label(config)
            label.write_text(previous)
            overlay = ",drawtext=textfile=water.txt:reload=5:expansion=none:fontcolor=white:fontsize='max(16,h/26)':x=h/45:y=h-th-h/45:box=1:boxcolor=black@0.65:boxborderw=7"
            if config.get("water_font"):
                font = Path(config["water_font"]).resolve(strict=True)
                Path(root, "overlay-font").symlink_to(font)
                overlay += ":fontfile=overlay-font"
        outputs = (aligned_encoding_args(adaptive.profiles, overlay, Path(root)) if aligned
                   else encoding_args(config, overlay))
        args = [config.get("ffmpeg", "ffmpeg"), "-nostdin", "-loglevel", "error",
                "-threads", "2", *source, *(PCM_INPUT if mic else []), *outputs]
        # FFmpeg error output can contain camera credentials.
        proc = subprocess.Popen(args, cwd=root, stdin=mic.stdin if mic else None,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cleanup.callback(stop_encoder, proc, .5 if failover else 3)
        last_report = time.monotonic()
        sent = skipped = retries = sent_bytes = interface_segments = 0
        max_gap = max_upload = media_seconds = 0.0
        last_ack = None
        previous_starvation = None
        failure_start = None
        try:
            last = -1
            playlist = Path(root, "live.m3u8")
            if aligned:
                playlist = Path(root, str(adaptive.level), "live.m3u8")
                extra = [make_uploader(config, fixture) for _ in range(UPLOAD_SLOTS - 2)]
                video = OrderedVideo(video, make_uploader(config, fixture), playlist, seconds, *extra)
            elif (adaptive and config.get("direct_ingest") is True and seconds == 2
                    and int(config.get("max_video_kbps", 1600)) <= 144):
                video = OrderedVideo(video, make_uploader(config, fixture), playlist, seconds)
            manifest = ""
            last_change = last_report
            retry_delay = .25
            next_label = last_report + .5
            level = adaptive.level if aligned else None
            while proc.poll() is None:
                if aligned and level != adaptive.level:
                    level = adaptive.level
                    config = adaptive.current
                    playlist = Path(root, str(level), "live.m3u8")
                    video.switch(playlist)
                    manifest = ""
                if mic and not mic.worker.is_alive():
                    print("ESP32 audio pipe stopped; restarting capture", file=sys.stderr, flush=True)
                    return
                now = time.monotonic()
                if config.get("water_state") and now >= next_label:
                    next_label = now + .5
                    current = water_label(config)
                    if current != previous:
                        pending = label.with_suffix(".tmp")
                        pending.write_text(current)
                        pending.replace(label)
                        previous = current
                try:
                    updated = playlist.read_text()
                except FileNotFoundError:
                    updated = ""
                if updated and updated != manifest:
                    manifest, last_change = updated, now
                elif now - last_change >= (stall_limit if manifest else startup_limit):
                    # Allow a longer cold start. Once live, leave time to
                    # reopen RTSP before the server expires the channel at 18s.
                    print("video stalled; restarting capture", file=sys.stderr, flush=True)
                    return
                segment = next_segment(manifest, last, seconds)
                if segment is None:
                    # Two separate waits for new camera frames, not a slow
                    # PUT. Lowering the outgoing bitrate cannot relieve this
                    # load on the camera LAN. Keep an isolated pause on RTSP.
                    if (failover and not adaptive.on_backup and last_ack is not None
                            and failure_start is None and now - last_ack >= 2.5
                            and previous_starvation != last_ack):
                        if previous_starvation is not None and last_ack - previous_starvation <= 20:
                            print("video primary repeatedly stalled; reopening source", file=sys.stderr, flush=True)
                            return
                        previous_starvation = last_ack
                    time.sleep(.1)
                    continue
                duration, seq = segment
                started = now
                try:
                    body = playlist.with_name(f"part-{seq}.ts").read_bytes()
                    wire_seq = seq + video.offset if aligned else seq
                    suffix = f"/{wire_seq}?duration={duration}"
                    if aligned:
                        # Keep one body on a saturated shared link until
                        # caught up. Allow a second for normal RTT overlap.
                        video.limit = UPLOAD_SLOTS
                        if adaptive.shared_limit:
                            video.limit = 1 if next_segment(manifest, seq, seconds) else 2
                    try:
                        video.put(suffix, body, "video/mp2t")
                    except (socket.timeout, TimeoutError):
                        # A lost acknowledgement on an otherwise healthy link
                        # need not restart RTSP and every subsequent quality step.
                        # The server accepts the same sequence again. Reconnect
                        # once, leaving room for fallback before the 18 s expiry.
                        if (not adaptive or adaptive.pressure or failure_start is not None
                                or last_ack is None or seq != last + 1 or time.monotonic() - last_ack > 8):
                            raise
                        retries += 1
                        video.put(suffix, body, "video/mp2t", timeout=1.5)
                except PermissionError:
                    raise
                except OSError:
                    retries += 1
                    if failure_start is None:
                        failure_start = started
                    if adaptive and adaptive.error(time.monotonic() - failure_start):
                        if not aligned:
                            return True
                        # A timed-out PUT may have been published. Do not
                        # replay its timestamp under the new wire number.
                        if last_ack is not None:
                            skipped += seq - last
                        last = seq
                        retry_delay = .25
                        continue
                    time.sleep(retry_delay)
                    # A PUT may already have spent five seconds timing out.
                    # Bound additional backoff to two seconds in either mode.
                    retry_delay = min(2, retry_delay * 2)
                    continue
                retry_delay = .25
                failure_start = None
                now = time.monotonic()
                # Count the overlapping part too. A short final ACK alone
                # is not evidence that the uplink can handle a higher rate.
                if isinstance(video, OrderedVideo):
                    started = min(started, video.started)
                upload = now - started
                gap = now - last_ack if last_ack is not None else 0
                missing = seq - last - 1 if last_ack is not None else 0
                if adaptive:
                    backup = adaptive.on_backup
                    # Preserve the full outage in diagnostics. Its duration
                    # has already informed the previous profile's downgrade.
                    sample_gap = 0 if aligned and adaptive.first_ack is None else gap
                    if adaptive.ack(now, float(duration), upload, sample_gap, missing):
                        if not aligned or backup != adaptive.on_backup:
                            return True
                max_gap = max(max_gap, gap)
                max_upload = max(max_upload, upload)
                skipped += missing
                sent_bytes += len(body)
                media_seconds += float(duration)
                last_ack = now
                last = seq
                sent += 1
                if track_interface:
                    sender = video.active if isinstance(video, OrderedVideo) else video
                    interface_segments += int(sender.connection.via_interface)
                if wire_seq % (6 // seconds) == 0:
                    snapshots(suffix, body)
                if now - last_report >= 30:
                    kbps = 8 * sent_bytes / max(1, media_seconds) / 1000
                    route = f" interface_segments={interface_segments}" if track_interface else ""
                    print(f"video segments={sent} skipped={skipped} retries={retries} max_ack_gap={max_gap:.1f}s"
                          f" max_put={max_upload:.2f}s avg_ts_kbps={kbps:.0f} width_limit={config.get('max_video_width', 1280)}"
                          f" video_limit_kbps={config.get('max_video_kbps', 1600)} backup={int(bool(adaptive and adaptive.on_backup))}"
                          f" segment_seconds={seconds}{route}"
                          f"{mic.report() if mic else ''}",
                          file=sys.stderr, flush=True)
                    sent = skipped = retries = sent_bytes = interface_segments = 0
                    max_gap = max_upload = media_seconds = 0.0
                    last_report = now
        finally:
            video.close()


def verified_camera(config, profile_change):
    # An old lease can now belong to another device. With a pinned identity
    # never give FFmpeg credentials until we have a matching local address.
    if profile_change and config["camera_identity"]:
        # An upload stall can coincide with an address change. Reuse the last
        # verified endpoint only while the same hardware still owns it.
        try:
            from unit_lan import camera_address_current
            if camera_address_current(config) is True:
                return config["rtsp"]
        except Exception:
            pass  # Fall through to full discovery without logging SDK details.
    delay = 2
    while True:
        try:
            from unit_lan import rediscover_camera
            rtsp = rediscover_camera(config) if config["camera_identity"] else None
        except Exception:
            # Discovery and import errors can contain addresses or secrets.
            rtsp = None
        if rtsp:
            return rtsp
        if delay == 2:
            print("camera identity unconfirmed; waiting to reconnect", file=sys.stderr, flush=True)
        time.sleep(delay)
        delay = min(30, delay * 2)


def serve(config, fixture=None):
    adaptive = AdaptiveVideo(config) if config.get("adaptive_video") is True else None
    bound = not fixture and "camera_identity" in config
    profile_change = False
    backoff = 2
    with snapshot_sender(config, fixture) as snapshots:
        while True:
            if bound:
                rtsp = verified_camera(config, profile_change)
                if rtsp != config["rtsp"]:
                    config = dict(config, rtsp=rtsp)
                    adaptive = AdaptiveVideo(config) if adaptive else None
                    print("paired camera address changed; reopening source", file=sys.stderr, flush=True)
            started = time.monotonic()
            if adaptive:
                adaptive.reset()
            # On a profile change, close the previous RTSP connection before
            # starting the next one; epoch-based HLS sequences mark a discontinuity.
            profile_change = relay(adaptive.current if adaptive else config, fixture, adaptive, snapshots)
            if profile_change:
                backoff = 2
                continue
            if adaptive and adaptive.source_interrupted():
                continue
            if time.monotonic() - started >= 45:
                backoff = 2
            time.sleep(backoff)
            if adaptive or bound:
                backoff = min(30, backoff * 2)
            if adaptive:
                # No ACK can trigger a primary probe if the backup is also
                # down. Reopen stream1 after backoff at the last bitrate.
                adaptive.on_backup = False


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
        serve(config, args.fixture_file)
    except KeyboardInterrupt:
        pass
    except PermissionError:
        raise SystemExit("推流已停止，请核对后台配置。")
