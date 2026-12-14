import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
  LiveEncoder, masterPlaylist, readyWindow, type Source,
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
