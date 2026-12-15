import { z } from "zod";
import { keeperAssessment } from "../../packages/contracts/keeper-plan";
import { deny, log, sha, type Context, type Runtime } from "./base";
import type { SQL } from "./db";
import {
  prepareAssessment,
  verifyAssessment,
  analyzeAssessment,
} from "./keeper-assessment";
import {
  access,
  adminPlan,
  mobileAccess,
  mobilePlan,
  petID,
} from "./keeper-plan";

export { analyzeAssessment };
export type AnalysisJob = Awaited<ReturnType<typeof prepareAssessment>>;

async function authorized(
  sql: SQL,
  pet: string,
  kit: string,
  user: string,
  now: number,
) {
  const membership = await mobileAccess(sql, user, pet);
  if (!membership || membership.kit !== kit) deny(403, "FORBIDDEN");
  const ctx = await access(sql, kit, membership.viewer, now);
  if (!ctx.canAssess) deny(403, "FORBIDDEN");
  return ctx;
}
export async function startAnalysis(
  sql: SQL,
  user: string,
  raw: unknown,
  env: Runtime,
) {
  const { pet, kit, revision } = z
    .strictObject({
      pet: petID,
      kit: z.uuid(),
      revision: z.int().nonnegative(),
    })
    .parse(raw);
  const now = env.now();
  if ((await authorized(sql, pet, kit, user, now)).revision !== revision)
    deny(409, "CONFLICT");
  return prepareAssessment(sql, kit, pet, user, now, env);
}

export async function startStaffAnalysis(c: Context) {
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const job = await prepareAssessment(
    c.sql,
    c.params.id,
    null,
    "admin",
    c.now,
    c.env,
  );
  if (job.revision !== c.body.revision) deny(409, "CONFLICT");
  return job;
}
async function storeObservation(
  sql: SQL,
  job: AnalysisJob,
  raw: unknown,
  now: number,
) {
  await verifyAssessment(sql, job, now);
  const assessment = keeperAssessment.parse(raw);
  const rows = await sql(
    `insert into gh_keeper_assessments(kit_id,pet_id,at_ms,revision,scope,binding,data)
   values($1,$2,$3,$4,$5,$6,$7) on conflict(kit_id) do update set
   pet_id=excluded.pet_id,at_ms=excluded.at_ms,revision=excluded.revision,scope=excluded.scope,
   binding=excluded.binding,data=excluded.data where gh_keeper_assessments.at_ms<excluded.at_ms returning kit_id`,
    [
      job.kit,
      job.pet,
      job.now,
      job.revision,
      job.scope,
      job.fingerprint,
      JSON.stringify(assessment),
    ],
  );
  if (!rows.length) deny(409, "CONFLICT");
  if (job.pet)
    await sql(
      `insert into gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
    values($1,$2,'assessment','小比兜',$3,$4,$5) on conflict do nothing`,
      [
        job.pet,
        job.kit,
        String(job.now),
        job.now,
        JSON.stringify({
          health: assessment.health,
          mood: assessment.mood,
          confidence: assessment.confidence,
        }),
      ],
    );
  await log(
    sql,
    job.user,
    "keeper_assess",
    job.kit,
    { revision: job.revision, hasImage: assessment.hasImage },
    now,
  );
}
export async function finishAnalysis(
  sql: SQL,
  user: string,
  job: AnalysisJob,
  result: unknown,
  now: number,
) {
  if (!job.pet || user !== job.user) deny(403, "FORBIDDEN");
  await authorized(sql, job.pet, job.kit, user, now);
  await storeObservation(sql, job, result, now);
  return mobilePlan(sql, user, { pet: job.pet }, now);
}
export async function finishStaffAnalysis(
  sql: SQL,
  c: Context,
  job: AnalysisJob,
  result: unknown,
) {
  const now = c.env.now();
  const token = c.headers.cookie
    ?.split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith("gh_staff="))
    ?.slice(9);
  if (
    !token ||
    !(
      await sql(
        "select 1 from staff_sessions where token=$1 and expires>$2 and actor='admin' and csrf=$3",
        [sha(token), now, c.staff?.csrf],
      )
    ).length
  )
    deny(401, "STAFF_LOGIN_REQUIRED");
  await storeObservation(sql, job, result, now);
  return adminPlan("keeperPlanRead", { ...c, sql, now });
}
