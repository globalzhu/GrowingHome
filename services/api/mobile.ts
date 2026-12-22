import {
  keeperHome,
  prepareQuestion,
  recordObservation,
  answerQuestion,
  mountKeeperFilms,
} from "./pet-keeper";
import { edgePoll, memberPower } from "./unit-power";
import { feederReport, memberFeeder } from "./unit-feeder";
import { DeviceWait } from "./device-wait";
import {startAnalysis, finishAnalysis, analyzeAssessment} from "./keeper-analysis";
import { mobilePlan } from "./keeper-plan";
import { mobileGrowth } from "./keeper-growth";
import { prepareDraft, draftAnswer, recheckDraft } from "./keeper-draft";
import { liveRoom } from "./unit-live";
import { liveDirectory, liveSocial } from "./live-social";
import type { Express } from "express";
import { z } from "zod";
import { trialInteraction } from "../../packages/contracts/mobile-trial";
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
import type { SQL, Store } from "./db";
import { hash, verify } from "./password";
import { mobilePassword } from "../../packages/contracts/mobile-account";
import { requireMobilePassword, updateMobileNickname, updateMobilePassword } from "./mobile-account";
import { avatarInput, prepareAvatar, readAvatar, saveAvatar } from "./mobile-avatar";

import { conversation, ensureProfile } from "./trial-people";
import { trialComments } from "./trial-comments";
import { trialAction, trialHome as home, inviteDigest } from "./mobile-trial";
import { searchTrialCatalogue } from "./trial-search";
import { publicationRevision, trialFeedPage, trialFeedPatch } from "./trial-feed-page";
const legacy = /^[a-z0-9_]{4,24}$/;
const email = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const phone = /^(?:\+[1-9][0-9]{7,14}|1[3-9][0-9]{9})$/;
const credentials = z.strictObject({
  username: z
    .string()
    .trim()
    .min(4)
    .max(254)
    .transform((s) => s.toLowerCase()),
  password: mobilePassword,
  invite: z.string().trim().max(32).optional(),
});
const digest = (token: string) => sha("gh-mobile-v1:" + token);

// Separate from staff cookies and the simulator. Public preview never uses a staff or user session.
export function mountMobile(app: Express, db: Store, env: Runtime, devices = new DeviceWait()) {
  mountKeeperFilms(app, db, env);
  app.use("/app/v1", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const route = req.method + " " + req.path;
      const windowed = req.get("X-GH-Catalog") === "window-v1";
      const { limit, after } = req.query;
      const now = env.now(),
        today = day(now + 8 * 3600000);
      if (route === "POST /power-edge" || route === "POST /feeder-edge") {
        const device = route === "POST /power-edge" ? "power" : "feeder";
        let waiting: Promise<string | undefined> | undefined;
        const idle = (kit: string) => {
          if (req.get("X-GH-Edge-Wait") === "1") waiting = devices.idle(device, kit, res);
        };
        const receipts: [string, string][] = [];
        const result = await db.tx(async sql => device === "power"
          ? edgePoll(sql, req.headers.authorization, req.body, env.now(), {
              idle, settled: (id, status) => receipts.push([id, status]),
            })
          : feederReport(sql, req.headers.authorization, req.body, env.now(), idle));
        for (const [id, status] of receipts) devices.settle(id, status);
        // A wake-up is only a request for a fresh sample. Never dispatch
        // from a held response or reuse an earlier device/safety check.
        if (waiting && await waiting) res.set("X-GH-Edge-Wake", "1");
        res.json(result);
        return;
      }
      if (route === "GET /publication") {
        const revision = await db.tx(publicationRevision);
        res.json({ revision });
        return;
      }
      if (route === "GET /feed") {
        res.json(await db.tx(async (sql) => {
          const page = limit !== undefined || after !== undefined || windowed
            ? await trialFeedPage(sql, limit, after) : undefined;
          return home(sql, "", "", today, page);
        }));
        return;
      }
      if (route === "POST /register" || route === "POST /login") {
        const {
          username: input,
          password,
          invite,
        } = credentials.parse(req.body);
        const register = route === "POST /register";
        const contact = email.test(input) || phone.test(input);
        if (!(contact || (!register && legacy.test(input)))) deny(422, "INPUT");
        const username = /^1[3-9][0-9]{9}$/.test(input) ? "+86" + input : input;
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
            requireMobilePassword(username, password);
            if (
              (
                await sql(
                  "select 1 from gh_app_accounts where username in ($1,$2)",
                  [
                    username,
                    username.startsWith("+86") ? username.slice(3) : username,
                  ],
                )
              ).length
            )
              deny(409, "TAKEN");
            const redeemed =
              invite &&
              (await sql(
                "update gh_trial_invites set remaining=0,used_ms=$2 where digest=$1 and expires_ms>$2 and remaining=1 and used_ms is null and disabled_ms is null returning digest",
                [inviteDigest(invite), env.now()],
              ));
            if (!redeemed?.length) deny(422, "INVITE");
            await sql(
              "insert into users(id,nickname,password_hash,guest,created_ms) values($1,$2,$3,false,$4)",
              [uid, "内测用户", await hash(password), now],
            );
            await sql("insert into gh_app_accounts values($1,$2)", [
              username,
              uid,
            ]);
          } else {
            const accounts = await sql(
              `select u.id,u.password_hash from gh_app_accounts a join users u on a.user_id=u.id
              where a.username in ($1,$2) and u.deletion_ms is null and not exists(select 1 from customer_bans where user_id=u.id)`,
              [username, input],
            );
            let found = false;
            for (const u of accounts) {
              if (await verify(u.password_hash, password)) {
                uid = u.id;
                found = true;
                break;
              }
            }
            if (!found) deny(401, "INVALID");
          }
          await ensureProfile(sql, uid);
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
          const page = windowed ? await trialFeedPage(sql, undefined, undefined) : undefined;
          return { token, home: await home(sql, uid, username, today, page) };
        });
        res.json(result);
        return;
      }
      const photo = /^GET \/account\/avatar\/([0-9a-f-]{36})$/i.exec(route)?.[1];
      if (
        !photo && ![
          "GET /home",
          "GET /unit-power",
          "POST /unit-power/switch",
          "POST /unit-power/feeder",
          "GET /search",
          "GET /keeper",
          "GET /keeper/plan",
          "GET /keeper/growth",
          "POST /keeper/plan",
          "POST /keeper/plan/draft",
          "POST /keeper/plan/assess",
          "POST /keeper/ask",
          "POST /keeper/observe",
          "GET /live",
          "GET /live-directory",
          "POST /live-social",
          "POST /chat",
          "POST /send",
          "POST /interact",
          "GET /comments",
          "POST /comments",
          "POST /comments/delete",
          "POST /comments/report",
          "POST /read",
          "POST /account/nickname",
          "POST /account/avatar",
          "POST /account/password",
          "POST /logout",
        ].includes(route)
      )
        deny(404, "NOT_FOUND");
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
        req.headers.authorization ?? "",
      )?.[1];
      if (!token) deny(401, "SIGN_IN");
      let question:
        | NonNullable<Awaited<ReturnType<typeof prepareQuestion>>["job"]>
        | undefined;
      const identify = async (sql: SQL) => {
        const [u] = await sql<{ id: string; user_id: string; username: string }>(
          `select s.id,s.user_id,a.username from sessions s join gh_app_accounts a on s.user_id=a.user_id
          join users u on u.id=s.user_id where s.access_hash=$1 and s.access_until>$2 and u.deletion_ms is null
          and not exists(select 1 from customer_bans where user_id=u.id)`,
          [digest(token), env.now()],
        );
        if (!u) deny(401, "SIGN_IN");
        return u;
      };
      if (route === "POST /unit-power/switch" || route === "POST /unit-power/feeder") {
        const device = route === "POST /unit-power/switch" ? "power" : "feeder";
        let receipt: Promise<string | undefined> | undefined;
        const result = await db.tx(async sql => {
          const u = await identify(sql);
          if (device === "feeder") return memberFeeder(sql, u.user_id, env.now(), req.body, req.query);
          const reply = await memberPower(sql, u.user_id, env.now(), req.body, req.query);
          if ("status" in reply && ["queued", "sent"].includes(reply.status) &&
              req.get("X-GH-Switch-Wait") === "1") receipt = devices.receipt(reply.id, res);
          return reply;
        });
        if (device === "feeder" || ("status" in result && result.status === "queued"))
          devices.wake(device, req.body.kit);
        const status = receipt && await receipt;
        res.json(status ? { ...result, status } : result);
        return;
      }
      if (route === "POST /keeper/plan/assess") {
        const job = await db.tx(async sql => startAnalysis(sql,(await identify(sql)).user_id,req.body,env));
        const answer = await analyzeAssessment(job);
        res.json(await db.tx(async sql => finishAnalysis(sql,(await identify(sql)).user_id,job,answer,env.now())));
        return;
      }
      if (route === "POST /keeper/plan/draft") {
        const draft = await db.tx(async sql =>
          prepareDraft(sql, (await identify(sql)).user_id, req.body, env.now()));
        const result = await draftAnswer(draft);
        await db.tx(async sql =>
          recheckDraft(sql, (await identify(sql)).user_id, draft, env.now()));
        res.json(result);
        return;
      }
      // Authenticate before processing a photo. Decode outside the shared
      // database transaction, then recheck the session before replacing it.
      const avatar = route === "POST /account/avatar"
        ? await prepareAvatar(await db.tx(async sql =>
            avatarInput(sql, (await identify(sql)).user_id, req.body, now, env.secret)))
        : undefined;
      const result = await db.tx(async (sql) => {
        const u = await identify(sql);
        if (avatar) return saveAvatar(sql, u.user_id, avatar);
        if (photo) return readAvatar(sql, u.user_id, photo);
        if (route === "POST /account/nickname")
          return updateMobileNickname(sql, u.user_id, req.body);
        if (route === "POST /account/password")
          return updateMobilePassword(sql, u, req.body, now, env.secret);
        if (route === "GET /unit-power")
          return memberPower(sql, u.user_id, env.now(), undefined, req.query);
        if (route === "GET /search") return searchTrialCatalogue(sql, u.user_id, env.secret, req.query);
        if (route === "GET /keeper/growth")
          return mobileGrowth(sql, u.user_id, req.query, env.now());
        if (route === "GET /keeper/plan" || route === "POST /keeper/plan")
          return mobilePlan(sql, u.user_id, req.method === "GET" ? req.query : req.body, env.now(), req.method === "POST");
        if (route === "GET /keeper")
          return keeperHome(
            sql,
            env,
            req.query.pet,
            u.user_id,
            u.id,
            req.query.before,
          );
        if (route === "POST /keeper/observe")
          return recordObservation(sql, u.user_id, req.body, now);
        if (route === "POST /keeper/ask") {
          const pending = await prepareQuestion(sql, u.user_id, req.body, now);
          question = pending.job;
          return pending.job ? null : pending;
        }
        if (route === "GET /live-directory") return liveDirectory(sql, env, u.user_id);
        if (route === "POST /live-social")
          return liveSocial(sql, env, u, req.body);
        if (route === "GET /live")
          return liveRoom(
            sql,
            env,
            z.string().max(40).parse(req.query.pet),
            u.id,
          );
        if (route === "POST /logout") {
          await sql("delete from sessions where id=$1", [u.id]);
          return { ok: true };
        }
        if (route === "POST /chat" || route === "POST /send")
          return conversation(
            sql,
            u.user_id,
            req.body,
            route === "POST /send",
            now,
          );
        if (req.path.startsWith("/comments"))
          return trialComments(sql, u.user_id, now, route, req.method === "GET" ? req.query : req.body);
        if (route === "POST /interact") {
          const { group, kind, request } = trialInteraction.parse(req.body);
          await trialAction(sql, u.user_id, group, kind, request, today, now);
        }
        if (route === "POST /read") {
          const { id } = z.strictObject({ id: z.uuid() }).parse(req.body);
          await sql(
            "update gh_trial_messages set seen=true where user_id=$1 and id=$2",
            [u.user_id, id],
          );
        }
        const selection = windowed && route !== "GET /home"
          ? await trialFeedPatch(sql, route === "POST /interact" ? req.body.group : undefined, req.body?.kind)
          : windowed || limit !== undefined || after !== undefined
            ? await trialFeedPage(sql, limit, after) : undefined;
        return home(sql, u.user_id, u.username, today, selection);
      });
      if (result instanceof Failure) throw result;
      if (Buffer.isBuffer(result)) {
        res.set("X-Content-Type-Options", "nosniff").type("image/jpeg").send(result);
        return;
      }
      res.json(question ? await answerQuestion(db, question) : result);
    } catch (e) {
      if (e instanceof Failure) res.status(e.status).json({ code: e.code });
      else if (e instanceof z.ZodError) res.status(422).json({ code: "INPUT" });
      else res.status(500).json({ code: "UNAVAILABLE" });
    }
  });
}
