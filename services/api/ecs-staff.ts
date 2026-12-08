import { readFileSync, statSync } from "node:fs";
import { database } from "./db";
import { server } from "./server";

const root = "/var/lib/ghstaff";
const origin = "https://petgrowing.com";
const keyPath = "/etc/ghstaff/credentials.json";
if (
  process.env.NODE_ENV !== "production" ||
  process.getuid?.() === 0 ||
  statSync(keyPath).mode & 0o037 ||
  !statSync(root + "/postgres/PG_VERSION").isFile()
)
  throw Error(
    "Expected an unprivileged service, restricted credentials and a migrated database",
  );
const { secret, staff } = JSON.parse(readFileSync(keyPath, "utf8"));
if (
  ![secret, staff?.admin].every((v) => typeof v === "string" && v.length >= 32)
)
  throw Error("Invalid staff credentials");
const db = await database(root + "/postgres");
try {
  const app = await server(
    db,
    {
      local: false,
      singleRoom: true,
      now: Date.now,
      secret,
      staffKeys: { admin: staff.admin },
      mediaBase: origin + "/media",
      mail: async () => {
        throw Error("No outbound mail transport");
      },
    },
    root + "/media",
    { staffOrigin: origin, mobile: true },
  );
  await app.listen(4100, "127.0.0.1");
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    try {
      await app.close();
    } finally {
      await db.close();
    }
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.once(sig, () => void stop());
} catch (e) {
  await db.close();
  throw e;
}
