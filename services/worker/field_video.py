"""Validate and normalize one short, silent, self-contained field recording."""
from fractions import Fraction
from io import BytesIO
import os
import signal
import stat
import struct
import sys

import av


MAX_BYTES = 64 * 1024 * 1024
MAX_AREA = 1920 * 1080
MAX_FRAMES = 60 * 60


def require(condition):
    if not condition:
        raise ValueError("invalid clip")


def u32(data, offset):
    return struct.unpack_from(">I", data, offset)[0]


def boxes(data):
    """Bounded ISO BMFF box walk. No scanning arbitrary media bytes for strings."""
    offset = 0
    result = {}
    for _ in range(256):
        if offset == len(data):
            return result
        size, kind = struct.unpack_from(">I4s", data, offset)
        header = 8
        if size == 1:
            size = struct.unpack_from(">Q", data, offset + 8)[0]
            header = 16
        require(header <= size <= len(data) - offset)
        start = offset + header
        offset += size
        result.setdefault(kind, []).append((start, data[start:offset]))
    raise ValueError("too many boxes")


def single(mapping, key):
    ((_, data),) = mapping[key]
    return data


def preflight(raw):
    # Do this before invoking a demuxer. No playlist, external data reference,
    # additional track, compressed movie header or fragmented input is accepted.
    top = boxes(memoryview(raw))
    require(next(iter(top)) == b"ftyp" and set(top) <= {b"ftyp", b"moov", b"mdat", b"free", b"skip", b"wide"})
    brand = single(top, b"ftyp")
    require(8 <= len(brand) <= 1024 and len(brand) % 4 == 0)
    require(bytes(brand[:4]) in {b"isom", b"iso2", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1"})
    ((start, media),) = top[b"mdat"]
    require(len(media) > 0)
    header = single(top, b"moov")
    require(len(header) <= 2 * 1024 * 1024)
    movie = boxes(header)
    require(not {b"cmov", b"mvex", b"rmra"} & set(movie))
    track = boxes(single(movie, b"trak"))
    mdia = boxes(single(track, b"mdia"))
    require(single(mdia, b"hdlr")[8:12] == b"vide")
    info = boxes(single(mdia, b"minf"))
    refs = single(boxes(single(info, b"dinf")), b"dref")
    require(refs[:8] == b"\x00" * 7 + b"\x01")
    # One self-contained URL entry (flag 1), with no location or alias bytes.
    require(refs[8:] == b"\x00\x00\x00\x0curl \x00\x00\x00\x01")
    tables = boxes(single(info, b"stbl"))
    desc = single(tables, b"stsd")
    require(u32(desc, 4) == 1)
    entries = boxes(desc[8:])
    require(set(entries) == {b"avc1"})
    sample = single(entries, b"avc1")
    require(len(sample) >= 78 and sample[6:8] == b"\x00\x01")
    width, height = struct.unpack_from(">HH", sample, 24)
    require(min(width, height) >= 32 and max(width, height) <= 1920 and width * height <= MAX_AREA)
    require(not (width % 2 or height % 2))
    sizes = single(tables, b"stsz")
    count = u32(sizes, 8)
    require(15 <= count <= MAX_FRAMES)
    require(len(sizes) == 12 + (0 if u32(sizes, 4) else 4 * count))
    require(width * height * count <= MAX_AREA * 1800)
    return start, start + len(media), width, height, count


class LimitedBuffer(BytesIO):
    def write(self, data):
        require(self.tell() + len(data) <= MAX_BYTES)
        return super().write(data)


def refuse_io(*args):
    raise ValueError("external input disabled")


def normalize(raw, expected):
    begin, end, width, height, count = preflight(raw)
    output = LimitedBuffer()
    with av.open(
        BytesIO(raw), format="mov", io_open=refuse_io,
        container_options={"protocol_whitelist": "none", "enable_drefs": "0",
                           "use_absolute_path": "0", "max_streams": "1"},
        options={"max_pixels": str(MAX_AREA), "err_detect": "explode+careful+bitstream+buffer"},
    ) as source:
        require(len(source.streams) == len(source.streams.video) == 1)
        stream = source.streams.video[0]
        require(stream.codec_context.name == "h264" and stream.frames == count)
        require(stream.start_time == 0 and stream.duration and source.duration)
        duration = stream.duration * stream.time_base
        require(3 <= duration <= 60)
        rate = Fraction(count, 1) / duration
        require(5 <= rate <= 60)
        tolerance = min(Fraction(1, 10), 1 / rate)
        require(abs(duration - expected) <= tolerance)
        require(abs(Fraction(source.duration, av.time_base) - duration) <= Fraction(1, 100))
        stream.thread_count = 2
        stream.codec_context.options = {"max_pixels": str(MAX_AREA), "err_detect": "explode+careful+bitstream+buffer"}
        with av.open(output, "w", format="mp4") as dest:
            target = dest.add_stream("libx264", rate=rate.limit_denominator(10000))
            target.width, target.height = width, height
            target.pix_fmt = "yuv420p"
            target.thread_count = 2
            target.options = {"preset": "veryfast", "crf": "21", "x264-params": "vbv-maxrate=5000:vbv-bufsize=5000"}
            packets = frames = 0
            previous = None
            previous_end = begin
            visible = False
            for packet in source.demux(stream):
                if packet.size:
                    packets += 1
                    require(packets <= count and not packet.is_corrupt)
                    require(packet.pos is not None and previous_end <= packet.pos < end)
                    previous_end = packet.pos + packet.size
                    require(previous_end <= end and packet.size <= 8 * 1024 * 1024)
                for frame in packet.decode():
                    require(frames < count and not frame.is_corrupt and frame.pts is not None)
                    require((frame.width, frame.height) == (width, height))
                    time = frame.pts * frame.time_base
                    require(abs(time * rate - frames) <= Fraction(1, 2))
                    if previous is not None:
                        require(Fraction(1, 2) <= (time - previous) * rate <= Fraction(3, 2))
                    else:
                        require(time == 0 and frame.key_frame)
                    previous = time
                    # Fresh planes drop source metadata, SEI and frame side data.
                    pixels = frame.to_ndarray(format="yuv420p")
                    if not visible:
                        y = pixels[:height]
                        visible = int(y.max()) - int(y.min()) >= 8
                    clean = av.VideoFrame.from_ndarray(pixels, format="yuv420p")
                    clean.pts, clean.time_base = frames, 1 / target.average_rate
                    for encoded in target.encode(clean):
                        dest.mux(encoded)
                    frames += 1
            require(packets == frames == count and visible)
            require(abs(previous + 1 / rate - expected) <= tolerance)
            for encoded in target.encode():
                dest.mux(encoded)
    require(0 < output.tell() <= MAX_BYTES)
    return output.getvalue()


def main(src, dst, duration):
    require(duration.isascii() and duration.isdecimal() and 3000 <= int(duration) <= 60000)
    signal.alarm(60)
    fd = os.open(src, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= MAX_BYTES)
        raw = f.read(MAX_BYTES + 1)
        require(len(raw) == info.st_size)
    sanitized = normalize(raw, Fraction(int(duration), 1000))
    signal.alarm(0)
    # Never truncate or replace an existing path, even if input == output.
    fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            require(f.write(sanitized) == len(sanitized))
    except BaseException:
        os.unlink(dst)
        raise


if __name__ == "__main__":
    # Native decoder diagnostics can contain attacker-controlled metadata.
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 2)
    try:
        main(*sys.argv[1:])
    except Exception:
        sys.exit(1)
