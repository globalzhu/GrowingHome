import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { sha, DAY } from "../services/api/base";
import { child } from "../services/worker/gateway";
test("instant photos preserve the selected HLS frame, stay private and survive a lost response", async (t) => {
  const db = await database(),
    dir = await mkdtemp(join(tmpdir(), "gh-photos-")),
    py = ".tools/py312/bin/python";
  const env = { ...process.env, GH_MEDIA_DIR: dir };
  const now = Date.parse("2026-12-11T09:00:01Z"),
    at = now - 5750;
  await child(py, ["services/worker/media.py", "fixtures"], "", env, 120000);
  let renders = 0;
  const app = await server(
    db,
    {
      local: true,
      now: () => now,
      secret: "photo-qa",
      staffKeys: {},
      mediaBase: "http://test/media",
      mail: async () => {},
      snapshot: async (pet, camera, frame, sticker, at) => {
        renders++;
        return (
          await child(
            py,
            ["services/worker/snapshot.py"],
            JSON.stringify({ pet, camera, frame, sticker, at }),
            env,
            8000,
          )
        ).trim();
      },
    },
    dir,
  );
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await db.tx(async (sql) => {
    for (const id of ["alice", "bob", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [id, id === "guest", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + DAY],
      );
    }
  });
  async function call(user: string, path: string, b?: any, key = "same-photo") {
    const r = await fetch(host + path, {
      method: b ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + user,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: b ? JSON.stringify(b) : undefined,
    });
    return {
      s: r.status,
      v: await r.json(),
      cache: r.headers.get("cache-control"),
    };
  }
  const b = { camera: "feeder", frame: "garden", sticker: "heart", at_ms: at },
    path = "/api/v1/pets/pip/snapshots";
  assert.equal((await call("guest", path, b)).s, 403);
  const first = await call("alice", path, b);
  assert.equal(first.s, 200);
  assert.equal(first.v.capture_ms, at);
  assert.equal((await call("alice", path, b)).v.id, first.v.id);
  assert.equal(renders, 1);
  assert.equal(
    (await call("alice", path, { ...b, sticker: "leaf" })).v.error.code,
    "IDEMPOTENCY_CONFLICT",
  );
  const img = "/api/v1/me/snapshots/" + first.v.id;
  assert.equal((await call("bob", img)).s, 404);
  assert.equal((await call("bob", "/api/v1/me/snapshots")).v.items.length, 0);
  assert.equal(
    (await call("alice", "/api/v1/me/snapshots")).v.items[0].pet,
    "pip",
  );
  const result = await call("alice", img);
  assert.match(result.cache!, /no-store/);
  const check = await child(
    py,
    [
      "-c",
      `
import base64,io,json,sys,subprocess,os
import imageio_ffmpeg
from PIL import Image,ImageChops
r=json.load(sys.stdin);img=Image.open(io.BytesIO(base64.b64decode(r["png"])))
assert img.size==(512,358) and not img.getexif()
at=r["at"]
raw=subprocess.check_output([imageio_ffmpeg.get_ffmpeg_exe(),"-loglevel","error","-i",os.path.join(os.environ["GH_MEDIA_DIR"],"pip-feeder-"+str((at//2000)%3)+".ts"),"-an","-f","rawvideo","-pix_fmt","rgb24","pipe:1"])
index=(at%2000)*12//1000;size=480*270*3;ref=Image.frombytes("RGB",(480,270),raw[index*size:(index+1)*size])
assert ImageChops.difference(img.crop((16,80,496,286)),ref.crop((0,64,480,270))).getbbox() is None
assert img.getpixel((462,42))==(206,98,112) and img.getpixel((0,0))==(229,242,220)
assert len(img.crop((16,294,300,323)).getcolors(512*358))>10
print("matched decoded camera pixels, printed title, heart and frame; no EXIF")
`,
    ],
    JSON.stringify({ png: result.v.png_base64, at }),
    env,
    8000,
  );
  assert.match(check, /matched/);
  assert.equal(
    (await call("alice", path, { ...b, at_ms: now - DAY }, "stale")).v.error
      .code,
    "FRAME_EXPIRED",
  );
  const playback = await call("alice", "/api/v1/habitats/orchard/playback");
  const cam = playback.v.cameras.find((v: any) => v.camera === "feeder");
  const link = new URL(cam.url);
  const hls = await (await fetch(host + link.pathname + link.search)).text();
  assert.match(hls, /#EXT-X-PROGRAM-DATE-TIME:/);
  await db.tx((sql) => sql("update pets set health='resting' where id='pip'"));
  assert.equal(
    (await call("alice", path, b, "new")).v.error.code,
    "STREAM_OFFLINE",
  );
  await db.tx((sql) =>
    sql(
      "insert into snapshots(id,user_id,pet,camera,frame,sticker,capture_ms,created_ms,idem,image) select ('00000000-0000-0000-0000-'||lpad(n::text,12,'0')),'alice','pip','wide','garden','leaf',$1,$1,n::text,'fixture' from generate_series(1,30) n",
      [now - 1],
    ),
  );
  const page1 = await call("alice", "/api/v1/me/snapshots");
  assert.equal(page1.v.items.length, 30);
  assert.ok(page1.v.next_cursor);
  const page2 = await call(
    "alice",
    "/api/v1/me/snapshots?cursor=" + encodeURIComponent(page1.v.next_cursor),
  );
  assert.equal(page2.v.items.length, 1);
  assert.equal(page2.v.next_cursor, null);
  assert.equal(
    new Set([...page1.v.items, ...page2.v.items].map((x) => x.id)).size,
    31,
  );
  const remove = async (user: string) =>
    (
      await fetch(host + img, {
        method: "DELETE",
        headers: { authorization: "Bearer " + user },
      })
    ).status;
  assert.equal(await remove("bob"), 404);
  assert.equal(await remove("alice"), 200);
  assert.equal((await call("alice", img)).s, 404);
});
