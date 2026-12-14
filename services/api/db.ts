import { initializeEquipment } from "./equipment-seed";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
export type Row = Record<string, any>;
export type SQL = <T extends Row = Row>(
  q: string,
  args?: any[],
) => Promise<T[]>;
export interface Store {
  tx<T>(fn: (sql: SQL) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
export async function database(location?: string): Promise<Store> {
  const store = await openStore(location);
  try {
    await store.tx(initializeEquipment);
    return store;
  } catch (error) {
    await store.close();
    throw error;
  }
}
async function openStore(location?: string): Promise<Store> {
  const dir = fileURLToPath(new URL("./migrations/", import.meta.url));
  const migrations = readdirSync(dir)
    .filter((n) => n.endsWith(".sql") && (n !== "093_trial_examples.sql" || process.env.NODE_ENV !== "production"))
    .sort()
    .map((n) => readFileSync(dir + n, "utf8"));
  if (location?.startsWith("postgres")) {
    const pool = new pg.Pool({ connectionString: location });
    for (const migration of migrations) await pool.query(migration);
    return {
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          await c.query("SELECT pg_advisory_xact_lock(437701)");
          const r = await fn(async (q, a) => (await c.query(q, a)).rows);
          await c.query("COMMIT");
          return r;
        } catch (e) {
          await c.query("ROLLBACK");
          throw e;
        } finally {
          c.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const db = new PGlite(location);
  for (const migration of migrations) await db.exec(migration);
  return {
    tx: (fn) =>
      db.transaction(async (t) =>
        fn(
          async <T extends Row>(q: string, a?: any[]) =>
            (await t.query<T>(q, a)).rows,
        ),
      ),
    close: () => db.close(),
  };
}
