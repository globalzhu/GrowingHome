import { spawn } from "node:child_process";
import { sign } from "../api/base";
import type { Row } from "../api/db";
export type Dispatch = (
  job: Row,
  pet: Row,
  slot: Row,
  now: number,
) => Promise<{
  status: string;
  cause?: string;
  units?: number;
  grams?: number;
}>;
export async function child(
  python: string,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
) {
  return new Promise<string>((resolve, reject) => {
    const p = spawn(python, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "",
      err = "";
    const t = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
    p.stdin.on("error", () => {});
    p.on("close", (code) => {
      clearTimeout(t);
      if (code === 0) resolve(out);
      else reject(new Error(err.slice(-500) || "Child process failed"));
    });
    p.stdin.end(input);
  });
}
export function simulator(
  python: string,
  journal: string,
  key: string,
): Dispatch {
  return async (j, p, s, now) => {
    const raw = JSON.stringify({
      command_id: j.id,
      pet: p.id,
      capability: s.kind === "meal" ? "feed.dispense" : "treat.toss",
      params: s.grams == null ? { units: 1 } : { units: 1, grams: s.grams },
      expires_at: now + 15000,
    });
    const ack = JSON.parse(
      await child(
        python,
        ["edge/gateway/adapter.py"],
        JSON.stringify({
          envelope: {
            payload: Buffer.from(raw).toString("base64"),
            sig: sign(key, raw),
          },
          fault: p.fault,
        }),
        { ...process.env, GH_GATEWAY_KEY: key, GH_GATEWAY_JOURNAL: journal },
        3500,
      ),
    );
    if (
      ack.status === "served" &&
      (ack.units !== 1 || ack.grams !== (s.grams ?? undefined))
    )
      return { status: "uncertain", cause: "portion-mismatch" };
    return ack;
  };
}

export function speaker(python: string, journal: string, key: string) {
  return async (n: Row, p: Row, volume: number, now: number) => {
    const raw = JSON.stringify({
      command_id: n.id,
      pet: p.id,
      capability: "speaker.play",
      expires_at: now + 15000,
      params: { pcm16le: n.pcm, volume_percent: volume },
    });
    return JSON.parse(
      await child(
        python,
        ["edge/gateway/adapter.py"],
        JSON.stringify({
          envelope: {
            payload: Buffer.from(raw).toString("base64"),
            sig: sign(key, raw),
          },
          fault: p.fault,
        }),
        { ...process.env, GH_GATEWAY_KEY: key, GH_GATEWAY_JOURNAL: journal },
        3500,
      ),
    );
  };
}

export function toy(python: string, journal: string, key: string) {
  return async (p: Row, seat: Row, id: string, mode: string, now: number) => {
    const raw = JSON.stringify({
      command_id: id,
      pet: p.id,
      capability: "toy.play",
      expires_at: Math.min(Number(seat.deadline_ms), now + 2500),
      params: {
        mode,
        seat: seat.id,
        lease: Number(seat.queue_seq),
        started_ms: Number(seat.started_ms),
        deadline_ms: Number(seat.deadline_ms),
      },
    });
    return JSON.parse(
      await child(
        python,
        ["edge/gateway/adapter.py"],
        JSON.stringify({
          envelope: {
            payload: Buffer.from(raw).toString("base64"),
            sig: sign(key, raw),
          },
          fault: p.fault,
        }),
        { ...process.env, GH_GATEWAY_KEY: key, GH_GATEWAY_JOURNAL: journal },
        3500,
      ),
    );
  };
}
