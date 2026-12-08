import { child } from "./gateway";
import { DAY, uuid } from "../api/base";
import type { Store, SQL, Row } from "../api/db";

export type Signal = {
  pet: string;
  kind: "activity" | "stretch";
  score: number;
  digest: string;
};
export async function collectHighlights(
  sql: SQL,
  now: number,
  signals: Signal[] = [],
) {
  const sources = await sql(
    `select * from (
    select 'receipt:'||c.id as source,c.pet,'receipt' as kind,c.id as post_id,c.ts as captured_ms,1.0 as score
    from visible_contributions c join receipts r on r.id=c.receipt_id and r.kind='video'
    where c.channel='post' and r.media->>'landscape' is not null
    union all
    select 'meal:'||j.id,j.pet,'meal',null,j.served_ms,0.95 from jobs j
    where j.state='served' and j.served_ms between $1 and $2 and not exists(select 1 from manual_proofs m where m.job=j.id)
    union all
    select 'play:'||session_id,pet,'play',null,min(ts),0.9 from toy_commands
    where ack is not null and ts between $1 and $2 group by session_id,pet
  ) x where not exists(select 1 from highlight_clips h where h.source=x.source)
  order by captured_ms desc limit 32`,
    [now - DAY, now],
  );
  for (const s of signals)
    sources.push({
      ...s,
      post_id: null,
      captured_ms: now,
      source: [s.kind, s.pet, s.digest].join(":"),
    });
  for (const row of sources)
    await sql(
      `insert into highlight_clips(id,pet,source,kind,post_id,captured_ms,score)
    values($1,$2,$3,$4,$5,$6,$7) on conflict(source) do nothing`,
      [
        uuid(),
        row.pet,
        row.source,
        row.kind,
        row.post_id,
        row.captured_ms,
        row.score,
      ],
    );
}

export function highlightEncoder(python: string, dir: string) {
  const run = (input: object) =>
    child(
      python,
      ["services/worker/highlights.py"],
      JSON.stringify(input),
      { ...process.env, GH_MEDIA_DIR: dir },
      60000,
    );
  return {
    scan: async (): Promise<Signal[]> => JSON.parse(await run({ scan: true })),
    render: async (row: Row) => {
      await run({
        id: row.id,
        pet: row.pet,
        kind: row.kind,
        receipt: row.receipt_file,
      });
    },
  };
}

// Encoding has a separate clock and takes place outside the transaction so
// it cannot hold up emergency stops, toy control, or a due meal.
export class HighlightWorker {
  private busy = false;
  private scanned = false;
  constructor(
    private db: Store,
    private now: () => number,
    private encoder: ReturnType<typeof highlightEncoder>,
  ) {}
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = this.now();
      // The local camera is a single immutable six-second loop for each pet.
      const signals = this.scanned ? [] : await this.encoder.scan();
      const candidate = await this.db.tx(async (sql) => {
        await collectHighlights(sql, now, signals);
        return (
          await sql(
            `update highlight_clips set state='rendering',attempts=attempts+1,retry_ms=$2 where id=(
          select id from available_highlights where state in ('queued','rendering') and retry_ms<=$1
          order by captured_ms,id limit 1) returning *`,
            [now, now + 90000],
          )
        )[0];
      });
      this.scanned = true;
      if (!candidate) return;
      const row = await this.db.tx(
        async (sql) =>
          (
            await sql(
              "select id,pet,kind,receipt_file from available_highlights where id=$1",
              [candidate.id],
            )
          )[0],
      );
      if (!row) return;
      let status = "pending";
      try {
        await this.encoder.render(row);
      } catch {
        status = candidate.attempts >= 3 ? "failed" : "queued";
      }
      await this.db.tx((sql) =>
        sql(
          "update highlight_clips set state=$2,retry_ms=$3 where id=$1 and attempts=$4 and state='rendering'",
          [
            row.id,
            status,
            this.now() + 5000 * candidate.attempts,
            candidate.attempts,
          ],
        ),
      );
    } finally {
      this.busy = false;
    }
  }
}
