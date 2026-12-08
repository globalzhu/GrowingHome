import type { Express } from "express";
import { z } from "zod";
import {
  DAY,
  day,
  deny,
  Failure,
  nonce,
  sha,
  sign,
  uuid,
  type Runtime,
} from "./base";
import type { Store, SQL } from "./db";
import { hash, verify } from "./password";

const credentials = z.strictObject({
  username: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_]{4,24}$/)
    .transform((s) => s.toLowerCase()),
  password: z.string().min(8).max(128),
});
const action = z.strictObject({
  group: z.string().regex(/^[a-z0-9-]{1,40}$/),
  kind: z.enum(["heart", "hello", "follow", "unfollow"]),
});
const digest = (token: string) => sha("gh-mobile-v1:" + token);
const groupQuery = `select g.id, g.species, g.clip, k.data#>>'{unit,age}' as age, (k.data#>>'{unit,count}')::int as count
 from gh_app_groups g join gh_unit_kits k on k.id=g.kit_id
 where k.data#>>'{unit,purpose}'='occupied' and k.data#>>'{unit,species}'=g.species`;

async function home(sql: SQL, uid: string, username: string, today: string) {
  const groups = await sql(
    `select g.*,
    exists(select 1 from gh_app_follows where group_id=g.id and user_id=$1) as following,
    (select count(distinct day)::int from gh_app_visits where group_id=g.id and user_id=$1) as days,
    (select count(*)::int from gh_app_visits where group_id=g.id and day=$2 and kind='heart') as hearts,
    exists(select 1 from gh_app_visits where group_id=g.id and day=$2 and kind='heart' and user_id=$1) as loved,
    exists(select 1 from gh_app_visits where group_id=g.id and day=$2 and kind='hello' and user_id=$1) as greeted
    from (${groupQuery}) g order by following desc, g.id`,
    [uid, today],
  );
  return { username, today, groups };
}

// Separate from staff cookies and the simulator. Public preview never uses a staff or user session.
export function mountMobile(app: Express, db: Store, env: Runtime) {
  app.use("/app/v1", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const route = req.method + " " + req.path;
      const now = env.now(),
        today = day(now + 8 * 3600000);
      if (route === "GET /feed") {
        res.json(await db.tx((sql) => home(sql, "", "", today)));
        return;
      }
      if (route === "POST /register" || route === "POST /login") {
        const { username, password } = credentials.parse(req.body);
        const register = route === "POST /register";
        const ip = sign(
          env.secret,
          "mobile:" + (req.headers["x-forwarded-for"] ?? req.ip),
        );
        const key = sign(env.secret, "account:" + username);
        // Commit rate accounting even when authentication fails.
        await db.tx(async (sql) => {
          await sql("delete from attempts where kind='mobile' and ts <= $1", [
            now - 600000,
          ]);
          const [n] = await sql(
            "select count(*)::int n from attempts where kind='mobile' and subject in ($1,$2)",
            [ip, key],
          );
          if (n.n >= 24) deny(429, "SLOW_DOWN");
          await sql(
            "insert into attempts(kind,subject,ts) values('mobile',$1,$3),('mobile',$2,$3)",
            [ip, key, now],
          );
        });
        const result = await db.tx(async (sql) => {
          let uid = uuid() as string;
          if (register) {
            if (
              password.toLowerCase() === username ||
              !/\d/.test(password) ||
              !/[a-zA-Z]/.test(password) ||
              /^(password|qwerty|abc123|123456|admin)\d*$/i.test(password)
            )
              deny(422, "WEAK_PASSWORD");
            if (
              (
                await sql("select 1 from gh_app_accounts where username=$1", [
                  username,
                ])
              ).length
            )
              deny(409, "TAKEN");
            await sql(
              "insert into users(id,nickname,password_hash,guest,created_ms) values($1,$2,$3,false,$4)",
              [uid, username, await hash(password), now],
            );
            await sql("insert into gh_app_accounts values($1,$2)", [
              username,
              uid,
            ]);
          } else {
            const [u] = await sql(
              `select u.id,u.password_hash from gh_app_accounts a join users u on a.user_id=u.id
              where a.username=$1 and u.deletion_ms is null and not exists(select 1 from customer_bans where user_id=u.id)`,
              [username],
            );
            if (!u || !(await verify(u.password_hash, password)))
              deny(401, "INVALID");
            uid = u.id;
          }
          const token = nonce(),
            until = now + 7 * DAY;
          await sql(
            "delete from sessions where user_id=$1 and refresh_until<=$2",
            [uid, now],
          );
          await sql(
            `insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until,device_label,last_active_ms)
            values($1,$2,$3,$4,$5,$5,'爱宠家 iOS',$6)`,
            [uuid(), uid, digest(token), sha(nonce()), until, now],
          );
          return { token, home: await home(sql, uid, username, today) };
        });
        res.json(result);
        return;
      }
      if (!["GET /home", "POST /interact", "POST /logout"].includes(route))
        deny(404, "NOT_FOUND");
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
        req.headers.authorization ?? "",
      )?.[1];
      if (!token) deny(401, "SIGN_IN");
      const result = await db.tx(async (sql) => {
        const [u] = await sql(
          `select s.id,s.user_id,a.username from sessions s join gh_app_accounts a on s.user_id=a.user_id
          join users u on u.id=s.user_id where s.access_hash=$1 and s.access_until>$2 and u.deletion_ms is null
          and not exists(select 1 from customer_bans where user_id=u.id)`,
          [digest(token), now],
        );
        if (!u) deny(401, "SIGN_IN");
        if (route === "POST /logout") {
          await sql("delete from sessions where id=$1", [u.id]);
          return { ok: true };
        }
        if (route === "POST /interact") {
          const { group, kind } = action.parse(req.body);
          if (!(await sql(groupQuery + " and g.id=$1", [group])).length)
            deny(404, "GROUP_CLOSED");
          if (kind === "follow" || kind === "unfollow") {
            await sql(
              kind === "follow"
                ? "insert into gh_app_follows values($1,$2) on conflict do nothing"
                : "delete from gh_app_follows where user_id=$1 and group_id=$2",
              [u.user_id, group],
            );
          } else
            await sql(
              "insert into gh_app_visits values($1,$2,$3,$4) on conflict do nothing",
              [u.user_id, group, today, kind],
            );
        }
        return home(sql, u.user_id, u.username, today);
      });
      res.json(result);
    } catch (e) {
      if (e instanceof Failure) res.status(e.status).json({ code: e.code });
      else if (e instanceof z.ZodError) res.status(422).json({ code: "INPUT" });
      else res.status(500).json({ code: "UNAVAILABLE" });
    }
  });
}
