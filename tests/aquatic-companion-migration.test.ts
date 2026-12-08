import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { database, type Store } from "../services/api/db";
import { one } from "../services/api/base";
import { seed } from "../services/api/welfare";
import { aquaticFixture } from "./aquatic-fixture";

test("legacy quoted fish authorization upgrades in place and survives a second cold start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gh-legacy-fish-"));
  const now = Date.parse("2027-02-01T15:59:00Z"),
    due = now + 60000;
  let db: Store | undefined;
  try {
    db = await database(dir);
    const plan = await db.tx(async (sql) => {
      await seed(sql, now);
      await aquaticFixture(sql, now);
      // Recreate precisely the two incompatible 087 names without maintaining
      // a fork of the rest of the migration or its safety rules.
      const { ddl } = await one(
        sql,
        "select pg_get_functiondef('gh_fish_meals(bigint)'::regprocedure) ddl",
      );
      const legacy = ddl.replace(
        /"?authorization_id"?\s+text\b/,
        '"authorization" text',
      );
      assert.notEqual(legacy, ddl);
      await sql("drop function gh_fish_meals(bigint)");
      await sql(legacy);
      await sql(
        'alter table aquatic_meal_reviews rename column authorization_id to "authorization"',
      );
      const meal = await one(
        sql,
        'select id,"authorization" from gh_fish_meals($1) where due_ms=$2',
        [now, due],
      );
      assert.equal(meal.authorization, "auth-a");
      await sql(
        "insert into users(id,nickname,guest,created_ms) values('legacy-fan','Fan',false,$1)",
        [now],
      );
      await sql(
        "insert into aquatic_watches(plan,user_id,pet,due_ms,joined_ms,simulation) values($1,'legacy-fan','moss',$2,$3,true)",
        [meal.id, due, now],
      );
      await sql(
        `insert into aquatic_meal_reviews(plan,pet,"authorization",due_ms,observed_ms,reviewed_ms,actor,evidence_ref,request_id,simulation)
        values($1,'moss',$2,$3,$3,$3,'keeper','legacy-proof','legacy-request',true)`,
        [meal.id, meal.authorization, due],
      );
      await sql(
        "insert into aquatic_receipt_links(token,plan,user_id) values('legacy-link',$1,'legacy-fan')",
        [meal.id],
      );
      return meal.id;
    });

    for (const phase of ["upgrade", "reopen"]) {
      await db.close();
      db = undefined;
      db = await database(dir);
      await db.tx(async (sql) => {
        assert.deepEqual(
          await sql(
            "select id,authorization_id from gh_fish_meals($1) where due_ms=$2",
            [now, due],
          ),
          [{ id: plan, authorization_id: "auth-a" }],
          phase,
        );
        assert.deepEqual(
          await sql(`select r.plan,r.authorization_id,r.actor,r.evidence_ref,r.request_id,l.token,l.user_id
          from aquatic_meal_reviews r left join aquatic_receipt_links l on l.plan=r.plan`),
          [
            {
              plan,
              authorization_id: "auth-a",
              actor: "keeper",
              evidence_ref: "legacy-proof",
              request_id: "legacy-request",
              token: "legacy-link",
              user_id: "legacy-fan",
            },
          ],
          phase,
        );
        assert.deepEqual(
          await sql(`select column_name from information_schema.columns
          where table_schema='public' and table_name='aquatic_meal_reviews' and column_name in ('authorization','authorization_id')`),
          [{ column_name: "authorization_id" }],
          phase,
        );
      });
      // Exercise both sides of the retained relationship. PostgreSQL's FK
      // violation rolls back its own transaction, leaving the next open clean.
      await assert.rejects(
        db.tx((sql) =>
          sql(
            "update aquatic_meal_reviews set authorization_id='missing' where plan=$1",
            [plan],
          ),
        ),
        { code: "23503" },
      );
      await assert.rejects(
        db.tx((sql) =>
          sql("delete from aquatic_meal_reviews where plan=$1", [plan]),
        ),
        { code: "23503" },
      );
    }
  } finally {
    try {
      await db?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
