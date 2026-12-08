import { DAY, log } from "../api/base";
import type { Store, Row } from "../api/db";
import { finishVoice, voiceSafety } from "../api/voice";
import { accessory, accessoryCommand } from "../api/accessory";

export class VoiceWorker {
  private busy = false;
  constructor(
    private db: Store,
    private clock: () => number,
    private transcribe: (pcm: string, language: string) => Promise<string>,
    private play: (
      n: Row,
      p: Row,
      volume: number,
      now: number,
    ) => Promise<{ status: string; cause?: string }>,
    private fleet = false,
  ) {}
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.db.tx(async (sql) => {
        for (const n of await sql(
          "select n.* from voice_notes n join users u on n.user_id=u.id where n.state in ('approved','review','transcribing') and (n.created_ms<=$1 or u.deletion_ms is not null) limit 64",
          [this.clock() - DAY],
        ))
          await finishVoice(
            sql,
            n,
            "suppressed",
            "EXPIRED_OR_WITHDRAWN",
            this.clock(),
          );
        const [n] = await sql(
          "select n.* from voice_notes n join users u on u.id=n.user_id where state='approved' and u.deletion_ms is null and n.created_ms>$1 order by n.created_ms,n.id limit 1",
          [this.clock() - DAY],
        );
        if (!n) return;
        const now = this.clock(),
          [p] = await sql("select * from pets where id=$1", [n.pet]);
        let reason = voiceSafety(p, now);
        const speaker =
          this.fleet && !reason
            ? await accessory(sql, p.habitat, "speaker.play")
            : null;
        if (this.fleet && !reason && !speaker)
          reason = "CAPABILITY_UNAVAILABLE";
        const hourCap = Math.min(6, p.policy.voice_per_hour ?? 6),
          volume = Math.min(25, p.policy.voice_volume_percent ?? 20);
        const [recent] = await sql(
          "select count(*)::int n from voice_notes where pet=$1 and played_ms>$2",
          [n.pet, now - 3600000],
        );
        if (!reason && recent.n >= hourCap) reason = "VOICE_HOURLY_LIMIT";
        await log(
          sql,
          "worker",
          "welfare.voice",
          n.pet,
          { note: n.id, result: reason ?? "ALLOW", volume_percent: volume },
          now,
        );
        if (reason) {
          await finishVoice(sql, n, "suppressed", reason, now);
          return;
        }
        const send = () => this.play(n, p, volume, now);
        const ack: Row = speaker
          ? await accessoryCommand(sql, speaker, n.id, now, now + 15000, send)
          : await Promise.resolve()
              .then(send)
              .catch(() => ({ status: "timeout" }));
        if (ack.status !== "timeout") {
          await finishVoice(
            sql,
            n,
            ack.status === "played" ? "played" : "suppressed",
            ack.status === "played" ? null : (ack.cause ?? "DEVICE_VETO"),
            this.clock(),
          );
        } else {
          if (n.retries >= 2)
            await finishVoice(
              sql,
              n,
              "suppressed",
              "PLAYBACK_UNCONFIRMED",
              this.clock(),
            );
          else
            await sql("update voice_notes set retries=retries+1 where id=$1", [
              n.id,
            ]);
        }
      });
      const [n] = await this.db.tx((sql) =>
        sql(
          "select id,pcm,language from voice_notes where state='transcribing' order by created_ms limit 1",
        ),
      );
      if (n) {
        let transcript = "";
        try {
          transcript = (await this.transcribe(n.pcm, n.language))
            .trim()
            .slice(0, 600);
        } catch {
          /* Staff must listen and transcribe. */
        }
        await this.db.tx((sql) =>
          sql(
            "update voice_notes set state='review',transcript=$1,source=$2 where id=$3 and state='transcribing'",
            [transcript, transcript ? "offline-asr" : "manual-required", n.id],
          ),
        );
      }
    } finally {
      this.busy = false;
    }
  }
}
