// Offline only. Run as the service user under the same exclusive lock as the server.
import { PGlite } from "@electric-sql/pglite";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const root = "/var/lib/ghstaff";
const legacy = root + "/import/";
const old = JSON.parse(readFileSync(root + "/before.json", "utf8"));
assert.ok(old.equipment_plans.n >= 43 && old.audit && old.ledger);
assert.ok(statSync(root + "/postgres/PG_VERSION").isFile());
const db = new PGlite(root + "/postgres");
try {
  await db.transaction(async (tx) => {
    for (const [name, expected] of Object.entries(old)) {
      assert.match(name, /^\w+$/);
      const row = (
        await tx.query(
          `SELECT count(*)::integer n,md5(string_agg(md5(to_jsonb(t)::text),',' ORDER BY md5(to_jsonb(t)::text))) AS digest FROM "${name}" t`,
        )
      ).rows[0];
      assert.deepEqual(row, expected, "Mac data mismatch: " + name);
    }
    console.log(
      "Verified every row in",
      Object.keys(old).length,
      "source tables",
    );
    await tx.exec(`CREATE TABLE gh_hub_history (source text PRIMARY KEY, rows jsonb NOT NULL, qty int NOT NULL CHECK(jsonb_array_length(rows)=qty), digest text NOT NULL);
      CREATE FUNCTION gh_keep_hub_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Closed simulation archive'; END $$;
      CREATE TRIGGER keep_hub_history BEFORE UPDATE OR DELETE ON gh_hub_history FOR EACH ROW EXECUTE FUNCTION gh_keep_hub_history();`);
    const digest = (buf) => createHash("sha256").update(buf).digest("hex");
    async function insert(name, rows) {
      const data = JSON.stringify(rows, (_, v) =>
        typeof v === "bigint"
          ? v.toString()
          : v instanceof Uint8Array
            ? { base64: Buffer.from(v).toString("base64") }
            : v,
      );
      const result = await tx.query(
        "insert into gh_hub_history values($1,$2::jsonb,$3,$4) returning qty,rows",
        [name, data, rows.length, digest(data)],
      );
      assert.deepEqual(result.rows[0].rows, JSON.parse(data));
      console.log(name, rows.length);
    }
    for (const file of ["growinghome.db", "accounts.sqlite3"]) {
      const sqlite = new DatabaseSync(legacy + file, { readOnly: true });
      try {
        assert.equal(
          sqlite.prepare("pragma integrity_check").get().integrity_check,
          "ok",
        );
        for (const { name } of sqlite
          .prepare(
            "select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name",
          )
          .all()) {
          assert.match(name, /^\w+$/);
          if (file === "accounts.sqlite3" && name !== "members") continue;
          const rows = sqlite
            .prepare(
              name === "members"
                ? "select id,username,owner from members"
                : 'select * from "' + name + '"',
            )
            .all();
          assert.equal(
            rows.length,
            sqlite.prepare('select count(*) n from "' + name + '"').get().n,
          );
          await insert(name, rows);
        }
      } finally {
        sqlite.close();
      }
    }
    const images = readdirSync(legacy + "snapshots")
      .sort()
      .map((file) => {
        const data = readFileSync(legacy + "snapshots/" + file);
        return { file, sha256: digest(data), base64: data.toString("base64") };
      });
    await insert("snapshots", images);
    // Retain account, audit and business records. Imported browser sessions must not grant cloud access.
    await tx.exec(
      "update staff_sessions set expires=0; update sessions set access_until=0,refresh_until=0;",
    );
  });
} finally {
  await db.close();
}
