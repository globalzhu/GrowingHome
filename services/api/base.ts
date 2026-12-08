import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { SQL, Row } from "./db";
export const uuid = randomUUID,
  nonce = () => randomBytes(32).toString("base64url"),
  sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const sign = (key: string, s: string) =>
  createHmac("sha256", key).update(s).digest("hex");
export const equal = (a: string, b: string) =>
  a.length === b.length &&
  timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
export class Failure extends Error {
  constructor(
    public status: number,
    public code: string,
    public details: Row = {},
    public persist = false,
  ) {
    super(code);
  }
}
export function deny(status: number, code: string, details: Row = {}): never {
  throw new Failure(status, code, details);
}
export const day = (ms: number) => new Date(ms).toISOString().slice(0, 10),
  DAY = 86400000;
export interface Runtime {
  now: () => number;
  secret: string;
  staffKeys: Record<string, string>;
  mail: (email: string, subject: string, body: string) => Promise<void>;
  mediaBase: string;
  local: boolean;
  singleRoom?: boolean;
  fieldReceipts?: import("../worker/field-receipts").FieldReceipts;
  fleet?: import("./fleet-data").FleetTransport;
  rtc?: { origin: string; key: string };
  snapshot?: (
    pet: string,
    camera: string,
    frame: string,
    sticker: string,
    at: number,
  ) => Promise<string>;
  toy?: (
    p: Row,
    seat: Row,
    id: string,
    mode: string,
    now: number,
  ) => Promise<Row>;
  passkeys?: { rpID: string; origin: string };
  evidence?: (job: string, video: string) => Promise<string>;
}
export interface Context {
  sql: SQL;
  env: Runtime;
  now: number;
  body: any;
  params: Record<string, string>;
  query: Record<string, any>;
  headers: Record<string, string | undefined>;
  raw: string;
  ip: string;
  user?: Row;
  staff?: Row;
  cookie?: string;
}
export async function log(
  sql: SQL,
  actor: string,
  action: string,
  target: string,
  details: Row,
  now: number,
) {
  await sql("insert into audit values($1,$2,$3,$4,$5,$6)", [
    uuid(),
    actor,
    action,
    target,
    JSON.stringify(details),
    now,
  ]);
}
export { stageNotice as notice } from "./notifications";
export const ok = { ok: true };
export async function one(sql: SQL, q: string, a: any[] = []) {
  return (await sql(q, a))[0] ?? deny(404, "NOT_FOUND");
}
