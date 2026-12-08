import { recordGrowth } from "./growth";
import { Context, day, deny, one, uuid, ok, notice } from "./base";
import { safety } from "./welfare";
import { accessory } from "./accessory";
import type { Row, SQL } from "./db";
import type { Op } from "../../packages/contracts/registry";

// These triage signals help the moderator prioritize listening. Every recording
// still requires a human decision, including recordings without any signals.
export function voiceFlags(transcript: string) {
  const normalized = transcript.normalize("NFKC").toLowerCase();
  if (!normalized.trim()) return ["TRANSCRIPTION_REQUIRED"];
  const flags: string[] = [];
  if (
    /https?:|www\.|(?:\+?\d[ ()-]*){7}|手机号|电话号码|加我微信|phone number|call me at/.test(
      normalized,
    )
  )
    flags.push("CONTACT_INFORMATION");
  if (/kill yourself|shut up|去死|闭嘴/.test(normalized))
    flags.push("ABUSIVE_LANGUAGE");
  return flags;
}
export function voiceSafety(p: Row, now: number) {
  const reason = safety(p);
  if (reason) return reason;
  if (Number(p.interaction_pause_until) > now) return "STRESS_PAUSE";
  if (!["cat", "dog", "parrot"].includes(p.species))
    return "CAPABILITY_UNAVAILABLE";
  if (p.fault !== "none") return "RESIDENT_UNAVAILABLE";
  const h = new Date(now).getUTCHours(),
    { quiet_start: a, quiet_end: b } = p.policy;
  if (a !== b && (a < b ? h >= a && h < b : h >= a || h < b))
    return "QUIET_HOURS";
  return null;
}
export async function finishVoice(
  sql: SQL,
  n: Row,
  state: string,
  cause: string | null,
  now: number,
) {
  await sql(
    "update voice_notes set state=$2,cause=$3,played_ms=$4,pcm=null,transcript=null where id=$1",
    [n.id, state, cause, state === "played" ? now : null],
  );
  if (state === "played")
    await recordGrowth(sql, n.user_id, n.pet, "voice", now, n.id);
  await notice(sql, n.user_id, "voice." + state, n.id, now);
}
export async function voice(op: Op, c: Context) {
  const {
    sql,
    now,
    body: b,
    params: { id },
  } = c;
  if (op === "submitVoice") {
    const p = await one(sql, "select * from pets where id=$1", [id]),
      reason = voiceSafety(p, now);
    if (reason) deny(409, reason);
    if (p.policy.voice_per_hour === 0) deny(409, "VOICE_HOURLY_LIMIT");
    if (c.env.fleet && !(await accessory(sql, p.habitat, "speaker.play")))
      deny(409, "CAPABILITY_UNAVAILABLE");
    const bytes = Buffer.from(b.pcm16le, "base64");
    if (
      !bytes.length ||
      bytes.length % 2 ||
      bytes.length > 320000 ||
      bytes.toString("base64") !== b.pcm16le
    )
      deny(422, "INVALID_PCM");
    const note = uuid(),
      state = "transcribing",
      duration = Math.ceil(bytes.length / 32);
    if (
      !(
        await sql(
          "insert into voice_notes(id,user_id,pet,day,created_ms,state,language,duration_ms,pcm) values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(user_id,day) do nothing returning id",
          [
            note,
            c.user!.id,
            id,
            day(now),
            now,
            state,
            b.language,
            duration,
            b.pcm16le,
          ],
        )
      ).length
    )
      deny(429, "VOICE_DAILY_LIMIT", {
        retry_after: Math.ceil(
          (Date.parse(day(now) + "T00:00:00Z") + 86400000 - now) / 1000,
        ),
      });
    return { id: note, state, duration_ms: duration };
  }
  if (op === "myVoice")
    return {
      items: await sql(
        "select id,pet,state,cause,duration_ms,created_ms from voice_notes where user_id=$1 order by created_ms desc limit 50",
        [c.user!.id],
      ),
    };
  if (op === "voiceDesk")
    return {
      items: (
        await sql(
          "select id,pet,state,language,duration_ms,transcript,source from voice_notes where state='review' order by created_ms limit 50",
        )
      ).map((n) => ({ ...n, screening_flags: voiceFlags(n.transcript ?? "") })),
    };
  if (op === "voiceAudio")
    return one(
      sql,
      "select pcm as pcm16le from voice_notes where id=$1 and state='review'",
      [id],
    );
  if (op === "voiceReview") {
    const n = await one(sql, "select * from voice_notes where id=$1", [id]);
    if (n.state !== "review") deny(409, "NOT_IN_REVIEW");
    if (b.decision === "approve" && !b.transcript)
      deny(422, "TRANSCRIPT_REQUIRED");
    await sql("update voice_notes set reviewer=$2 where id=$1", [
      id,
      c.staff!.actor,
    ]);
    if (b.decision === "reject")
      await finishVoice(sql, n, "rejected", "MODERATION", now);
    else
      await sql(
        "update voice_notes set state='approved',transcript=$2,source=case when transcript=$2 then source else 'human' end where id=$1",
        [id, b.transcript],
      );
    return ok;
  }
}
