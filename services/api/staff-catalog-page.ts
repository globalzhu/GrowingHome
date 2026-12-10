import { deny, equal, sign, type Context } from "./base";
import type { Row } from "./db";

export function staffCatalogPage(c: Context, scope: string, query: string) {
  const identity = [c.staff!.token, scope, query];
  const seal = (value: string) =>
    sign(c.env.secret, JSON.stringify([...identity, value]));
  const raw = c.query.cursor;
  let rank: number | null = null;
  let id: string | null = null;
  if (raw !== undefined) {
    if (typeof raw !== "string" || raw.length > 600)
      deny(422, "INVALID_CURSOR");
    const [data, signature, extra] = raw.split(".");
    if (!signature || extra !== undefined || !equal(signature, seal(data)))
      deny(422, "INVALID_CURSOR");
    const pair = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Number.isSafeInteger(pair[0]) ||
      typeof pair[1] !== "string"
    )
      deny(422, "INVALID_CURSOR");
    [rank, id] = pair;
  }
  const size = 24;
  return {
    rank,
    id,
    size,
    next(rows: Row[]) {
      if (rows.length <= size) return null;
      const last = rows[size - 1];
      const data = Buffer.from(
        JSON.stringify([Number(last.rank), last.id]),
      ).toString("base64url");
      return data + "." + seal(data);
    },
  };
}

export function staffSearch(raw: unknown) {
  if (raw === undefined) return "";
  if (typeof raw !== "string" || raw.length > 100 || raw.includes("\0"))
    deny(422, "INVALID_QUERY");
  return raw.trim();
}

export function requireCatalogSection(c: Context) {
  if (
    c.query.section === undefined &&
    ["q", "cursor", "pet", "selected", "limit", "room"].some(
      (k) => c.query[k] !== undefined,
    )
  )
    deny(422, "INVALID_QUERY");
}
