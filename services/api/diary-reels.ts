import { day, uuid } from "./base";
import type { SQL } from "./db";
import type { DiarySample } from "./diary-frames";
import { diaryStory } from "./diary-story";
import { continueTransport, validTransportStream } from "./live-renditions";

type Scene = Omit<DiarySample, "frames"> & { at: number[] };
export type DiaryReel = {
  id: string;
  day: string;
  durations: number[];
  scenes: Scene[] | null;
};

// Keep the same day boundary as the keeper's care records.
const beijing = (at: number) => at + 8 * 3_600_000;
export const diaryDay = (at: number) => day(beijing(at));
function period(at: number) {
  const hour = new Date(beijing(at)).getUTCHours();
  return hour < 11 ? 0 : hour < 16 ? 1 : 2;
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
// Each six-second shot consists of three adjacent TS fragments. When another
// shot arrives we keep only the photos needed for the new three-panel strip.
function panels(count: number) {
  if (count === 1) return [0, 1, 2];
  if (count === 2) return [1, 2, 4];
  return [1, 4, 7];
}

export function illustratedDiary(
  reel: DiaryReel,
  pet: { pet: string; name: string; species: string },
  base: string,
) {
  const { scenes, durations } = reel;
  if (!scenes) return;
  const ordinals = panels(scenes.length);
  const times = ordinals.map(i => scenes[Math.floor(i / 3)].at[i % 3]);
  const { captions, ...story } = diaryStory({
    ...pet, times, day: reel.day, motion: Math.max(...scenes.map(s => s.motion)),
  });
  const smallest = scenes.reduce((a, b) => a.width * a.height <= b.width * b.height ? a : b);
  const cuts = scenes.length === 1 ? [0, 1, 2] : scenes.length === 2 ? [0, 2, 3] : [0, 3, 6];
  return {
    ...story, width: smallest.width, height: smallest.height,
    frames: ordinals.map((ordinal, i) => ({
      path: base + ordinal + ".jpg", caption: captions[i], at: times[i],
      start: sum(durations.slice(0, cuts[i])),
    })),
  };
}

type Candidate = {
  kit: string;
  asset: string;
  pets: string[];
  parts: { at: number; seconds: number }[];
  silent: Buffer[];
  sample: DiarySample;
};

// Caller rechecks current camera and audience inside the same transaction.
// Only the newest time slot may change, and only if the footage improves.
// This keeps the id, any explicit hide, and the earlier shots intact.
export async function saveDiary(sql: SQL, input: Candidate) {
  const { kit, asset, pets, parts, silent, sample } = input;
  // SD can still provide the original silent reel, never an illustrated
  // episode or a replacement for an existing cut.
  const hd = Math.min(sample.width, sample.height) >= 720;
  const at = parts[0].at, date = diaryDay(at);
  if (parts.some(p => diaryDay(p.at) !== date)) return;
  const [previous] = await sql<DiaryReel & { visible: boolean; asset: string; pets: string[] }>(
    `select r.id,r.day,r.asset,r.visible,r.pets,r.durations,e.scenes
     from gh_keeper_reels r left join gh_keeper_edits e on e.reel=r.id
     where r.kit_id=$1 and r.day=$2 for update of r`, [kit, date],
  );
  if (previous && (!hd || !previous.visible || previous.asset !== asset ||
      previous.pets.length !== pets.length || previous.pets.some((id, i) => pets[i] !== id))) return;

  const scenes = previous?.scenes ?? [];
  const last = scenes.at(-1);
  if (last) {
    if (at <= last.at[0] || period(at) < period(last.at[0])) return;
    if (period(at) === period(last.at[0])) {
      // A small deadband avoids repeatedly rewriting essentially the same shot.
      if (sample.score < last.score + 3) return;
      scenes.pop();
    }
  }
  const offset = scenes.length * 3;
  const durations = (previous?.durations.slice(0, offset) ?? []).concat(parts.map(p => p.seconds));
  const first = scenes[0]?.at[0] ?? at;
  const id = previous?.id ?? uuid();
  if (previous) {
    await sql("update gh_keeper_reels set at_ms=$2,durations=$3 where id=$1", [id, first, durations]);
  } else {
    await sql(
      `insert into gh_keeper_reels(id,kit_id,asset,day,at_ms,pets,durations)
       values($1,$2,$3,$4,$5,$6,$7)`, [id, kit, asset, date, first, pets, durations],
    );
  }
  // HLS marks each camera clock change. Also keep MPEG-TS packet counters
  // continuous for demuxers that span the cut with a single input stream.
  let preceding: Buffer | undefined;
  if (offset) {
    const [tail] = await sql("select media from gh_keeper_segments where reel=$1 and ordinal=$2", [id, offset - 1]);
    preceding = Buffer.from(tail.media);
  }
  for (const [index, media] of silent.entries()) {
    if (preceding && validTransportStream(preceding) && validTransportStream(media))
      continueTransport(preceding, media);
    preceding = media;
    await sql(
      `insert into gh_keeper_segments values($1,$2,$3)
       on conflict(reel,ordinal) do update set media=excluded.media`,
      [id, offset + index, media],
    );
  }
  if (hd) {
    const { frames, ...quality } = sample;
    scenes.push({ ...quality, at: parts.map(p => p.at) });
    await sql(
      `insert into gh_keeper_edits values($1,$2,$3)
       on conflict(reel) do update set version=excluded.version,scenes=excluded.scenes`,
      [id, uuid(), JSON.stringify(scenes)],
    );
    const keep = panels(scenes.length);
    await sql("delete from gh_keeper_stills where reel=$1 and not (ordinal=any($2::int[]))", [id, keep]);
    for (const i of keep.filter(i => i >= offset)) {
      await sql(
        `insert into gh_keeper_stills values($1,$2,$3)
         on conflict(reel,ordinal) do update set jpeg=excluded.jpeg`, [id, i, frames[i - offset]],
      );
    }
  }
  await sql(
    `insert into gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
     select p,$2,'reel',$3,$4,$5,$6::jsonb from unnest($1::text[]) p
     on conflict(pet_id,kit_id,kind,source,slot) do update
     set observed_ms=excluded.observed_ms,detail=excluded.detail`,
    [pets, kit, asset, date, first, JSON.stringify({ seconds: sum(durations) })],
  );
  if (!previous)
    await sql(
      "delete from gh_keeper_reels where id in (select id from gh_keeper_reels where kit_id=$1 order by day desc offset 30)",
      [kit],
    );
}
