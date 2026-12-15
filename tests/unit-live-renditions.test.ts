import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
  LiveEncoder, balancedWindow, continueTransport, masterPlaylist, readyWindow, sourceSize, type Source,
} from "../services/api/live-renditions";

function source(id: number): Source {
  const body = Buffer.alloc(3 * 188, id);
  body[0] = body[188] = body[376] = 0x47;
  return { body, seconds: 2 };
}

function encoded() {
  return {
    standard: { body: Buffer.alloc(120_000) },
    smooth: { body: Buffer.alloc(60_000) },
    resolutions: ["1280x720", "854x480", "640x360"],
  };
}

test("adjacent TS variants carry each PID counter without changing payloads or the prior segment", () => {
  const packet = (pid: number, flags: number) => {
    const ts = Buffer.alloc(188, 0x55);
    ts[0] = 0x47;
    ts.writeUInt16BE(pid | 0x4000, 1);
    ts[3] = flags;
    return ts;
  };
  const previous = Buffer.concat([packet(256, 0x1e), packet(257, 0x12), packet(256, 0x3f)]);
  const initial = Buffer.from(previous);
  const next = Buffer.concat([packet(256, 0x30), packet(257, 0x10), packet(256, 0x20),
    packet(256, 0x11), packet(257, 0x11), packet(50, 0x18)]);
  continueTransport(previous, next);
  assert.deepEqual(previous, initial);
  assert.deepEqual(next, Buffer.concat([packet(256, 0x30), packet(257, 0x13), packet(256, 0x20),
    packet(256, 0x11), packet(257, 0x14), packet(50, 0x18)]));
});

test("quality requests share one encoder and an expiring channel window", async () => {
  let now = 0, running = 0, peak = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: number[] = [];
  const encoder = new LiveEncoder(() => now, async (body) => {
    peak = Math.max(++running, peak);
    calls.push(body[1]);
    await gate;
    running--;
    return encoded();
  });
  const first = [1, 2, 3, 4, 5, 6, 7].map(source);
  const second = [10, 11].map(source);
  encoder.update("first", first, false);
  await tick();
  assert.deepEqual(calls, []);
  for (let i = 0; i < 50; i++) encoder.update("first", first, true);
  await tick();
  assert.deepEqual(calls, [5], "cold start at the most recent three fragments");
  encoder.update("second", second, true);
  encoder.update("first", [...first], true);
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(readyWindow(first), []);
  release();
  await tick();
  assert.equal(peak, 1);
  assert.deepEqual([...calls].sort((a, b) => a - b), [5, 6, 7, 10, 11]);
  assert.deepEqual(readyWindow(first), first.slice(-3));
  assert.deepEqual(readyWindow(second), second);

  now = 14000;
  encoder.update("first", first, true);
  now = 16000;
  first.push(source(8));
  second.push(source(12));
  encoder.update("second", second, false);
  encoder.update("first", first, false);
  assert.deepEqual(readyWindow(first), first.slice(-4, -1));
  await tick();
  assert.equal(calls.length, 6);
  assert.equal(calls.at(-1), 8, "only the renewed channel encodes new fragments");
  assert.deepEqual(readyWindow(first), first.slice(-4));
});

test("2K advertises a 720p step after two results and reverts to native 720p without duplication", async () => {
  const enabled: boolean[] = [];
  const encoder = new LiveEncoder(() => 0, async (body, withBalanced) => {
    enabled.push(!!withBalanced);
    if (body[1] < 4) return {
      ...encoded(),
      balanced: { body: Buffer.alloc(500_000) },
      resolutions: ["2304x1296", "854x480", "640x360", "1280x720"],
    };
    return encoded();
  });
  const items = [source(1), source(2)];
  assert.equal(sourceSize(items), undefined);
  encoder.update("channel", items, true);
  await tick();
  const first = readyWindow(items);
  assert.deepEqual(sourceSize(first), { sourceWidth: 2304, sourceHeight: 1296 });
  assert.deepEqual(balancedWindow(first), items);
  items.push(source(3), source(4));
  // The other channels may be encoding. Allow a bounded backlog without
  // removing the working ladder or under-reporting the 720p bandwidth.
  assert.deepEqual(readyWindow(items), first);
  const master = masterPlaylist(items, first);
  assert.match(master, /BANDWIDTH=2000000,RESOLUTION=1280x720\nbalanced\.m3u8\n/);
  assert.match(master, /RESOLUTION=2304x1296\nindex\.m3u8\n/);
  assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 4);
  items.push(source(5));
  assert.deepEqual(readyWindow(items), []);
  encoder.update("channel", items, false);
  await tick();
  assert.deepEqual(enabled, [true, true, true, true, false]);
  const after = readyWindow(items);
  assert.deepEqual(sourceSize(after), { sourceWidth: 1280, sourceHeight: 720 });
  assert.deepEqual(balancedWindow(after), []);
  assert.doesNotMatch(masterPlaylist(items, after), /balanced/);
  // No crossing a hole on returning to a larger source.
  const again = [...after, ...first];
  assert.deepEqual(balancedWindow(again.slice(0, -1)), []);
  assert.deepEqual(balancedWindow(again), first);
});

test("a slow channel drops stale work instead of delaying every new segment", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: number[] = [];
  const encoder = new LiveEncoder(() => 0, async (body) => {
    calls.push(body[1]);
    await gate;
    return encoded();
  });
  const items = [source(1), source(2)];
  encoder.update("channel", items, true);
  await tick();
  for (let i = 3; i <= 9; i++) {
    items.push(source(i));
    encoder.update("channel", items.slice(), false);
  }
  release();
  await tick();
  assert.deepEqual(calls, [1, 7, 8, 9]);
  assert.deepEqual(readyWindow(items), items.slice(-3));
});

test("failed transcodes never advertise holes or poison the original playlist", async () => {
  const calls: number[] = [];
  const encoder = new LiveEncoder(() => 0, async (body) => {
    calls.push(body[1]);
    if (body[1] === 2) throw Error("decoder failed");
    return encoded();
  });
  const items = [1, 2, 3].map(source);
  encoder.update("unit", items, true);
  await tick();
  assert.deepEqual(readyWindow(items), []);
  const fallback = masterPlaylist(items, []);
  assert.match(fallback, /\nindex\.m3u8\n/);
  assert.doesNotMatch(fallback, /standard|smooth/);
  items.push(source(4));
  encoder.update("unit", items, true);
  await tick();
  assert.deepEqual(calls, [1, 2, 3, 4]);
  const ready = readyWindow(items);
  assert.deepEqual(ready, items.slice(-2));
  const master = masterPlaylist(items, ready);
  assert.match(master, /RESOLUTION=1280x720\nindex\.m3u8\n/);
  assert.match(master, /RESOLUTION=854x480\nstandard\.m3u8\n/);
  assert.match(master, /RESOLUTION=640x360\nsmooth\.m3u8\n/);
});
