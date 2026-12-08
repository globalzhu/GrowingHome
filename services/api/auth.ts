import { cancelStays } from "./stay-data";
import { cancelOpenVisits } from "./visits";
import { exportMealMessages } from "./meal-messages";
import { releaseRetail } from "./retail";
import { postRetailRefund } from "./retail-payments";
import { challengeIfEnabled, completeChallenge, factors } from "./two-factor";
import { passkeys } from "./passkeys";
import { eraseSupport, exportSupport } from "./ticket-data";
import * as argon2 from "./password";
import { randomInt } from "node:crypto";
import {
  Context,
  Failure,
  uuid,
  nonce,
  sign,
  sha,
  equal,
  deny,
  ok,
  DAY,
  one,
} from "./base";
import { refund } from "./orders";
import type { SQL } from "./db";
import type { Op } from "../../packages/contracts/registry";
const weak = new Set([
  "password",
  "password123",
  "12345678",
  "123456789",
  "qwerty123",
  "iloveyou",
  "letmein123",
]);
function checkPassword(p: string, email: string) {
  if (weak.has(p.toLowerCase()) || p.toLowerCase() === email)
    deny(422, "WEAK_PASSWORD");
}
function deviceInput(c: Context) {
  const raw = c.headers["x-device-token"];
  const digest =
    typeof raw === "string" && /^[A-Za-z0-9_-]{43}$/.test(raw) ? sha(raw) : "";
  const network = sign(c.env.secret, "device-network:" + c.ip);
  const label =
    (c.headers["x-device-name"] ?? "Unknown device")
      .replace(/[^a-zA-Z0-9 ._-]/g, "")
      .slice(0, 60)
      .trim() || "Unknown device";
  return { digest, network, label };
}
async function trusted(c: Context, uid: string) {
  const { digest, network } = deviceInput(c);
  if (!digest) return false;
  return (
    (
      await c.sql(
        "select digest from known_devices where user_id=$1 and digest=$2 and network_hash=$3 and seen_ms>$4",
        [uid, digest, network, c.now - 30 * DAY],
      )
    ).length > 0
  );
}
async function allowedAccount(c: Context, uid: string) {
  if (
    (await c.sql("select 1 from customer_bans where user_id=$1", [uid])).length
  )
    deny(403, "ACCOUNT_BANNED");
}
async function token(c: Context, uid: string, email?: string) {
  await allowedAccount(c, uid);
  const access = nonce(),
    refresh = nonce(),
    d = deviceInput(c);
  let device_token: string | undefined;
  let hash: string | null = null;
  if (email) {
    const known = await trusted(c, uid);
    if (known) hash = d.digest;
    else {
      device_token = nonce();
      hash = sha(device_token);
      if (d.digest)
        await c.sql(
          "delete from known_devices where user_id=$1 and digest=$2",
          [uid, d.digest],
        );
      await c.env.mail(
        email,
        "new-device-login",
        "New sign-in on " +
          d.label +
          ". Review your signed-in devices in GrowingHome.",
      );
    }
    await c.sql(
      "insert into known_devices values($1,$2,$3,$4) on conflict(user_id,digest) do update set network_hash=excluded.network_hash,seen_ms=excluded.seen_ms",
      [uid, hash, d.network, c.now],
    );
  }
  await c.sql(
    "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until,device_label,last_active_ms,device_hash) values($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [
      uuid(),
      uid,
      sha(access),
      sha(refresh),
      c.now + 900000,
      c.now + 30 * DAY,
      d.label,
      c.now,
      hash,
    ],
  );
  return {
    access_token: access,
    refresh_token: refresh,
    user_id: uid,
    device_token,
  };
}
async function forgetTrust(c: Context, uid: string) {
  await c.sql("delete from known_devices where user_id=$1", [uid]);
  await c.sql("delete from factor_challenges where user_id=$1", [uid]);
}
async function verify(c: Context, purpose: string, consume = true) {
  const { email, code } = c.body;
  const row = (
    await c.sql("select * from challenges where email=$1 and purpose=$2", [
      email,
      purpose,
    ])
  )[0];
  if (!row || Number(row.expires) <= c.now || row.fails >= 5)
    deny(401, "INVALID_CODE");
  if (
    !equal(row.digest, sign(c.env.secret, [email, purpose, code].join("|")))
  ) {
    await c.sql(
      "update challenges set fails=fails+1 where email=$1 and purpose=$2",
      [email, purpose],
    );
    throw new Failure(401, "INVALID_CODE", {}, true);
  }
  if (!consume) return;
  await c.sql("delete from challenges where email=$1 and purpose=$2", [
    email,
    purpose,
  ]);
}
export async function identify(c: Context) {
  const auth = c.headers.authorization;
  if (!auth) return;
  if (!auth.startsWith("Bearer ")) deny(401, "SESSION_EXPIRED");
  c.user = (
    await c.sql(
      "select u.*,s.id as session_id from sessions s join users u on u.id=s.user_id where s.access_hash=$1 and s.access_until>$2 and not exists(select 1 from customer_bans b where b.user_id=s.user_id)",
      [sha(auth.slice(7)), c.now],
    )
  )[0];
  if (!c.user) deny(401, "SESSION_EXPIRED");
  await c.sql(
    "update sessions set last_active_ms=$1 where id=$2 and last_active_ms<$3",
    [c.now, c.user.session_id, c.now - 60000],
  );
}
export async function auth(op: Op, c: Context) {
  const { sql, body: b, now } = c;
  const byKey = await passkeys(op, c, async (ctx, id, email) => {
    await allowedAccount(ctx, id);
    await challengeIfEnabled(ctx, id);
    return token(ctx, id, email);
  });
  if (byKey !== undefined) return byKey;
  const result = await factors(op, c);
  if (result !== undefined) return result;
  switch (op) {
    case "sendCode": {
      const counts = await sql(
        "select kind, count(*)::int as n,max(ts) as last from attempts where (kind='mail' and subject=$1 and ts>$3) or (kind='ip' and subject=$2 and ts>$4) group by kind",
        [b.email, c.ip, now - 3600000, now - DAY],
      );
      const m = counts.find((x) => x.kind === "mail"),
        i = counts.find((x) => x.kind === "ip");
      if ((m && (Number(m.last) + 60000 > now || m.n >= 5)) || (i && i.n >= 20))
        deny(429, "RATE_LIMITED", { retry_after: 60 });
      await sql("insert into attempts values ('mail',$1,$3),('ip',$2,$3)", [
        b.email,
        c.ip,
        now,
      ]);
      const [account] = await sql(
        "select exists(select 1 from customer_bans b where b.user_id=u.id) banned from users u where u.email=$1",
        [b.email],
      );
      const valid =
        b.purpose === "register" ? !account : !!account && !account.banned;
      if (
        b.purpose === "register" &&
        (
          await sql(
            "select user_id from email_changes where old_email=$1 and until_ms>$2 and rollback_hash is not null",
            [b.email, now],
          )
        ).length
      ) {
        await c.env.mail(
          b.email,
          "account-help",
          "This email is reserved for account recovery.",
        );
        return ok;
      }
      if (valid) {
        const code = randomInt(1000000).toString().padStart(6, "0");
        await sql(
          "insert into challenges values($1,$2,$3,$4,0) on conflict(email,purpose) do update set digest=excluded.digest,expires=excluded.expires,fails=0",
          [
            b.email,
            b.purpose,
            sign(c.env.secret, [b.email, b.purpose, code].join("|")),
            now + 600000,
          ],
        );
        await c.env.mail(b.email, b.purpose, code);
      } else
        await c.env.mail(
          b.email,
          "account-help",
          "Review your sign-in or registration options.",
        );
      return ok;
    }
    case "guest": {
      const uid = uuid();
      await sql(
        "insert into users(id,nickname,created_ms) values($1,'Guest',$2)",
        [uid, now],
      );
      return token(c, uid);
    }
    case "checkRegistrationCode": {
      if (!c.user?.guest) deny(409, "ALREADY_SIGNED_IN");
      // No new grant or reset. Registration still consumes this same challenge
      // in the transaction that upgrades the guest. All failures count together.
      await verify(c, "register", false);
      return ok;
    }
    case "register": {
      checkPassword(b.password, b.email);
      if (
        (
          await sql(
            "select user_id from email_changes where old_email=$1 and until_ms>$2 and rollback_hash is not null",
            [b.email, now],
          )
        ).length
      )
        deny(401, "INVALID_CODE");
      await verify(c, "register");
      if (c.user && !c.user.guest) deny(409, "ALREADY_SIGNED_IN");
      const uid = c.user?.id ?? uuid(),
        hash = await argon2.hash(b.password);
      await sql(
        "insert into users(id,email,password_hash,nickname,adult,guest,created_ms) values($1,$2,$3,$4,$5,false,$6) on conflict(id) do update set email=excluded.email,password_hash=excluded.password_hash,nickname=excluded.nickname,adult=excluded.adult,guest=false",
        [uid, b.email, hash, b.nickname, b.age >= 18, now],
      );
      await sql("delete from sessions where user_id=$1", [uid]);
      return token(c, uid, b.email);
    }
    case "factorLogin": {
      const uid = await completeChallenge(c);
      const u = await one(
        sql,
        "select email from users where id=$1 and guest=false",
        [uid],
      );
      return token(c, uid, u.email);
    }
    case "login":
    case "loginCode":
    case "reset": {
      const u = (await sql("select * from users where email=$1", [b.email]))[0];
      if (op === "login") {
        const subject = sign(c.env.secret, b.email);
        const n = (
          await sql(
            "select count(*)::int n from attempts where kind='password' and subject=$1 and ts>$2",
            [subject, now - 900000],
          )
        )[0].n;
        if (n >= 5) deny(429, "LOGIN_LOCKED", { retry_after: 900 });
        if (!u || !(await argon2.verify(u.password_hash, b.password))) {
          await sql("insert into attempts values('password',$1,$2)", [
            subject,
            now,
          ]);
          throw new Failure(401, "INVALID_CREDENTIALS", {}, true);
        }
        await allowedAccount(c, u.id);
        if (!(await trusted(c, u.id)) || b.code) {
          if (!b.code) deny(401, "EMAIL_CHALLENGE_REQUIRED");
          await verify(c, "login");
        }
        await sql("delete from attempts where kind='password' and subject=$1", [
          subject,
        ]);
      } else await verify(c, op === "reset" ? "reset" : "login");
      if (!u) deny(401, "INVALID_CREDENTIALS");
      await allowedAccount(c, u.id);
      if (op === "reset") {
        await forgetTrust(c, u.id);
        checkPassword(b.password, b.email);
        await sql("update users set password_hash=$1 where id=$2", [
          await argon2.hash(b.password),
          u.id,
        ]);
        await sql("delete from sessions where user_id=$1", [u.id]);
        await c.env.mail(
          b.email,
          "password-changed",
          "Your password has changed.",
        );
        return ok;
      }
      await challengeIfEnabled(c, u.id);
      return token(c, u.id, u.email);
    }
    case "refresh": {
      const access = nonce(),
        refresh = nonce();
      const row = (
        await sql(
          "update sessions set access_hash=$1,refresh_hash=$2,access_until=$3,refresh_until=$4,last_active_ms=$5 where refresh_hash=$6 and refresh_until>$5 and not exists(select 1 from customer_bans b where b.user_id=sessions.user_id) returning user_id",
          [
            sha(access),
            sha(refresh),
            now + 900000,
            now + 30 * DAY,
            now,
            sha(b.refresh_token),
          ],
        )
      )[0];
      if (!row) deny(401, "SESSION_EXPIRED");
      return {
        access_token: access,
        refresh_token: refresh,
        user_id: row.user_id,
      };
    }
    case "logout":
      await sql("delete from sessions where id=$1", [c.user!.session_id]);
      return ok;
    case "me":
      return {
        id: c.user!.id,
        email: c.user!.email,
        nickname: c.user!.nickname,
        guest: c.user!.guest,
        adult: c.user!.adult,
        settings: c.user!.settings,
      };
    case "profileEdit": {
      const u = c.user!,
        cnt = (
          await sql(
            "select count(*)::int n from profile_edits where user_id=$1 and ts>$2",
            [u.id, now - 30 * DAY],
          )
        )[0].n;
      if (cnt >= 3) deny(429, "NICKNAME_CHANGE_LIMIT");
      await sql("insert into profile_edits values($1,$2)", [u.id, now]);
      await sql("update users set nickname=$1 where id=$2", [b.nickname, u.id]);
      return ok;
    }
    case "settings":
      return c.user!.settings;
    case "changePassword": {
      const u = c.user!;
      if (!(await argon2.verify(u.password_hash, b.old_password)))
        deny(401, "INVALID_CREDENTIALS");
      await forgetTrust(c, u.id);
      checkPassword(b.password, u.email);
      await sql("update users set password_hash=$1 where id=$2", [
        await argon2.hash(b.password),
        u.id,
      ]);
      await sql("delete from sessions where user_id=$1 and id<>$2", [
        u.id,
        u.session_id,
      ]);
      await c.env.mail(u.email, "password-changed", "Password updated.");
      return ok;
    }
    case "emailStart": {
      const u = c.user!;
      if (!(await argon2.verify(u.password_hash, b.password)))
        deny(401, "INVALID_CREDENTIALS");
      if (b.email === u.email) deny(422, "SAME_EMAIL");
      const prior = (
        await sql("select * from email_changes where user_id=$1", [u.id])
      )[0];
      if (
        prior &&
        Number(prior.until_ms) > now &&
        (prior.rollback_hash || Number(prior.until_ms) - 540000 > now)
      )
        deny(429, "RATE_LIMITED", { retry_after: 60 });
      if ((await sql("select id from users where email=$1", [b.email])).length)
        return ok;
      const code = randomInt(1000000).toString().padStart(6, "0"),
        purpose = "change-" + u.id;
      await sql(
        "insert into challenges values($1,$2,$3,$4,0) on conflict(email,purpose) do update set digest=excluded.digest,expires=excluded.expires,fails=0",
        [
          b.email,
          purpose,
          sign(c.env.secret, [b.email, purpose, code].join("|")),
          now + 600000,
        ],
      );
      await sql(
        "insert into email_changes values($1,$2,$3,null,$4) on conflict(user_id) do update set old_email=excluded.old_email,new_email=excluded.new_email,rollback_hash=null,until_ms=excluded.until_ms",
        [u.id, u.email, b.email, now + 600000],
      );
      await c.env.mail(b.email, "email-change", code);
      return ok;
    }
    case "emailConfirm": {
      const u = c.user!,
        change = await one(
          sql,
          "select * from email_changes where user_id=$1 and new_email=$2 and rollback_hash is null and until_ms>$3",
          [u.id, b.email, now],
        );
      await verify(c, "change-" + u.id);
      await forgetTrust(c, u.id);
      const rollback = nonce();
      await sql(
        "update email_changes set rollback_hash=$1,until_ms=$2 where user_id=$3",
        [sha(rollback), now + 7 * DAY, u.id],
      );
      await sql("update users set email=$1 where id=$2", [b.email, u.id]);
      await sql("delete from sessions where user_id=$1 and id<>$2", [
        u.id,
        u.session_id,
      ]);
      await c.env.mail(change.old_email, "revert-email-change", rollback);
      return ok;
    }
    case "emailRevert": {
      const change = await one(
        sql,
        "delete from email_changes where rollback_hash=$1 and until_ms>$2 returning *",
        [sha(b.token), now],
      );
      await forgetTrust(c, change.user_id);
      await sql("update users set email=$1 where id=$2", [
        change.old_email,
        change.user_id,
      ]);
      await sql("delete from sessions where user_id=$1", [change.user_id]);
      return ok;
    }
    case "deletion": {
      const u = c.user!;
      if (!(await argon2.verify(u.password_hash, b.password)))
        deny(401, "INVALID_CREDENTIALS");
      if (u.deletion_ms) return ok;
      await cancelStays(sql, now, "ACCOUNT_DELETION", {
        owner: u.id,
        silent: true,
      });
      await cancelOpenVisits(sql, now, "account-deletion", u.id);
      for (const o of await sql(
        "select * from orders where user_id=$1 and state='paid'",
        [u.id],
      ))
        await refund(sql, o, now, "account-deletion");
      await sql(
        "update orders set state='cancelled' where user_id=$1 and state='pending'",
        [u.id],
      );
      for (const r of await sql(
        "select id from retail where owner_id=$1 and state='pending' order by id",
        [u.id],
      ))
        await releaseRetail(sql, r.id, now, "account-deletion");
      await sql("update users set deletion_ms=$1 where id=$2", [
        now + 14 * DAY,
        u.id,
      ]);
      await c.env.mail(
        u.email,
        "deletion-requested",
        "Deletion scheduled in 14 days. Sign in to withdraw.",
      );
      return ok;
    }
    case "undoDeletion":
      await sql(
        "update users set deletion_ms=null where id=$1 and deletion_ms>$2",
        [c.user!.id, now],
      );
      await sql(
        "delete from customer_reviews where user_id=$1 and exists(select 1 from users where id=$1 and deletion_ms is null)",
        [c.user!.id],
      );
      return ok;
    case "exportMe": {
      const u = c.user!;
      const data = {
        profile: { nickname: u.nickname, email: u.email, settings: u.settings },
        tickets: await exportSupport(sql, u.id, now),
        visits: await sql(
          `select a.id,a.slot,v.site_name,v.starts_ms::float8,v.price_minor,
        case when a.state='approved' and v.starts_ms+v.duration_minutes*60000::bigint<=$2 then 'expired' else a.state end state,
        t.rules_ms::float8,t.redeemed_ms::float8,t.cancelled_ms::float8,coalesce(f.amount_minor,0) refunded_minor
        from applications a join visit_slots v on v.id=a.slot join visit_tickets t on t.application=a.id
        left join visit_finance_entries f on f.order_id=a.id and f.kind='refund'
        where a.kind='visits' and a.owner_id=$1 order by a.ts,a.id`,
          [u.id, now],
        ),
        physical_orders: await sql(
          `select id,name,qty,cart_id,state,created_ms::float8,amount_minor,refunded_minor,
          shipped_ms::float8,delivered_ms::float8 from finance_retail_lines where owner_id=$1 order by created_ms,id`,
          [u.id],
        ),
        meal_messages: await exportMealMessages(sql, u.id),
        community: {
          garden_visible: u.garden_visible,
          votes: await sql(
            "select poll,choice,cast_ms from poll_votes where user_id=$1",
            [u.id],
          ),
          submissions: await sql(
            "select id,channel,pet,body,state,ts,photo_id,receipt_id from contributions where owner_id=$1 and state<>'removed'",
            [u.id],
          ),
          circles: await sql(
            "select pet,visibility from circle_preferences where user_id=$1",
            [u.id],
          ),
          following: await sql(
            "select other_id from follows where owner_id=$1",
            [u.id],
          ),
          blocked: await sql(
            "select author from hidden_authors where user_id=$1",
            [u.id],
          ),
          likes: await sql("select post from likes where owner_id=$1", [u.id]),
        },
        notification_preferences:
          (
            await sql(
              "select prefs from notification_preferences where user_id=$1",
              [u.id],
            )
          )[0]?.prefs ?? null,
        deliveries: await sql(
          "select n.kind,n.pet,n.ts,d.channel,d.state,d.reason,d.finished_ms from notification_deliveries d join notices n on n.id=d.notice_id where n.user_id=$1",
          [u.id],
        ),
        snapshots: await sql(
          "select id,pet,camera,frame,sticker,capture_ms from snapshots where user_id=$1",
          [u.id],
        ),
        orders: await sql(
          "select id,state,amount_minor,slot from orders where user_id=$1",
          [u.id],
        ),
        sleepovers: await sql(
          `select a.id,a.pet,a.state,a.ts::float8 created_ms,s.starts_ms::float8,s.ends_ms::float8,
          s.agreement_version,s.accepted_ms::float8,a.departure_ms::float8,s.returned_ms::float8,
          coalesce(f.amount_minor,0) paid_minor,coalesce(r.amount_minor,0) refunded_minor
          from applications a left join stay_plans s on s.application=a.id
          left join stay_finance_entries f on f.order_id=a.id and f.kind='payment'
          left join stay_finance_entries r on r.order_id=a.id and r.kind='refund'
          where a.kind='sleepovers' and a.owner_id=$1 order by a.ts,a.id`,
          [u.id],
        ),
        placements: await sql(
          "select a.pet,a.state,a.ts,r.guardian,r.reviewed_ms,r.completed_ms,r.reason from applications a left join placement_reviews r on r.application=a.id where a.kind='real_adoption' and a.owner_id=$1",
          [u.id],
        ),
        badges: await sql("select * from growth_badges where user_id=$1", [
          u.id,
        ]),
        completed_quests: await sql(
          "select day,completed_ms from growth_quest_days where user_id=$1",
          [u.id],
        ),
        celebrations: await sql(
          "select pet,day,treat,quests,level,points,days,hearts,seen from celebrations where user_id=$1",
          [u.id],
        ),
        anniversaries: await sql(
          "select pet,kind,day,source_day,years from anniversary_cards where user_id=$1",
          [u.id],
        ),
        adoption_history: await sql(
          "select ap.pet,ap.certificate,ap.started,ap.ended_ms,ap.end_reason,r.reason from adoption_periods ap left join adoption_releases r on r.certificate=ap.certificate where ap.user_id=$1",
          [u.id],
        ),
        meal_gifts: await sql(
          "select g.* from meal_gift_choices g join orders o on o.id=g.order_id where o.user_id=$1",
          [u.id],
        ),
        adoptions: await sql(
          "select pet,active,certificate from adoptions where user_id=$1",
          [u.id],
        ),
        bonds: await sql("select pet,points from bonds where user_id=$1", [
          u.id,
        ]),
        rewards: await sql(
          "select day,kind,value,hearts from chest_rewards where owner_id=$1",
          [u.id],
        ),
        heart_purchases: await sql(
          "select sku,cost,ts from heart_purchases where user_id=$1",
          [u.id],
        ),
        activity: await sql("select day,kind from activity where user_id=$1", [
          u.id,
        ]),
      };
      await c.env.mail(u.email, "account-export", JSON.stringify(data));
      return ok;
    }
    case "sessions": {
      const list = await sql(
        "select id,access_until,refresh_until,device_label,last_active_ms from sessions where user_id=$1 and refresh_until>$2 order by last_active_ms desc,id",
        [c.user!.id, now],
      );
      return {
        items: list.map((r) => ({
          ...r,
          current: r.id === c.user!.session_id,
          last_active_at: r.last_active_ms
            ? new Date(Number(r.last_active_ms)).toISOString()
            : null,
        })),
      };
    }
    case "revokeSession": {
      const removed = await one(
        sql,
        "delete from sessions where user_id=$1 and id=$2 returning device_hash",
        [c.user!.id, c.params.id],
      );
      if (removed.device_hash)
        await sql("delete from known_devices where user_id=$1 and digest=$2", [
          c.user!.id,
          removed.device_hash,
        ]);
      return ok;
    }
    case "revokeAll":
      await forgetTrust(c, c.user!.id);
      await sql("delete from sessions where user_id=$1", [c.user!.id]);
      return ok;
    case "updateSettings":
      await sql("update users set settings=settings || $1::jsonb where id=$2", [
        JSON.stringify(b),
        c.user!.id,
      ]);
      return ok;
  }
}

export async function expireAccounts(sql: SQL, now: number, onlyUser?: string) {
  for (const u of await sql(
    "select * from users where deletion_ms is not null and deletion_ms<=$1 and ($2::text is null or id=$2) for update",
    [now, onlyUser ?? null],
  )) {
    // During the recovery period the address can still be restored. At final
    // erasure it cannot. Close only paid, unshipped lines with a real posting.
    // An overlapping support request is superseded in the same transaction.
    for (const line of await sql(
      `select r.id from retail r
      join retail_snapshots s on s.retail_id=r.id and s.kind='physical'
      join retail_postings p on p.order_id=r.id and p.kind='payment' and p.amount_minor=r.amount
      where r.owner_id=$1 and r.state='paid' and r.refunded_minor<r.amount
        and not exists(select from shipments h where h.order_id=r.id)
      order by r.id for update of r`,
      [u.id],
    ))
      await postRetailRefund(sql, line.id, now, "account-erasure");
    await cancelStays(sql, now, "ACCOUNT_ERASURE", {
      owner: u.id,
      silent: true,
    });
    await cancelOpenVisits(sql, now, "account-erasure", u.id);
    await eraseSupport(sql, u.id, now);
    await sql(
      "delete from toy_commands where session_id in (select id from controls where user_id=$1)",
      [u.id],
    );
    for (const table of [
      "customer_bans",
      "customer_reviews",
      "customer_notes",
      "customer_revocations",
      "community_mutes",
      "notification_preferences",
      "spending_confirmations",
      "spending_days",
      "bond_events",
      "watch_tickets",
      "growth_badges",
      "growth_quest_days",
      "celebrations",
      "welcome_challenges",
      "heart_purchases",
      "member_cosmetics",
      "diary_reads",
      "voice_notes",
      "snapshots",
      "sessions",
      "known_devices",
      "user_factors",
      "passkeys",
      "passkey_requests",
      "adoptions",
      "activity",
      "profile_edits",
      "email_changes",
      "meal_witnesses",
      "share_links",
      "notices",
      "messages",
      "controls",
    ])
      await sql("delete from " + table + " where user_id=$1", [u.id]);
    await sql("update retail set address=null where owner_id=$1", [u.id]);
    for (const table of [
      "addresses",
      "reports",
      "likes",
      "awards",
      "cards",
      "chest_rewards",
    ])
      await sql("delete from " + table + " where owner_id=$1", [u.id]);
    await sql("update poll_votes set user_id=null where user_id=$1", [u.id]);
    await sql(
      "delete from meal_gift_choices where order_id in(select id from orders where user_id=$1)",
      [u.id],
    );
    await sql("delete from hidden_authors where user_id=$1 or author=$1", [
      u.id,
    ]);
    await sql("delete from follows where owner_id=$1 or other_id=$1", [u.id]);
    await sql(
      "update contributions set body='[removed]',state='removed',photo_id=null,receipt_id=null where owner_id=$1",
      [u.id],
    );
    await sql(
      "delete from checkins where application in(select id from applications where owner_id=$1)",
      [u.id],
    );
    await sql(
      `update stay_plans set phone=null,address=null,questionnaire=null,certificate=null,request_id=null,
       request_hash=null,accident_policy=null,liability_policy=null,video=false,reason=null
       where application in(select id from applications where kind='sleepovers' and owner_id=$1)`,
      [u.id],
    );
    // Erasing an account cannot detach a resident still away from the
    // keeper's return queue, or reset the resident's departure cooldown.
    // Free-form check-ins were removed above. Keep only anonymous handoffs.
    await sql(
      `delete from applications where owner_id=$1
      and not (kind='sleepovers' and (state in ('away','returned','completed') or departure_ms is not null))`,
      [u.id],
    );
    await sql(
      `update applications set household_checked=false,insured=false,deposit_checked=false
      where owner_id=$1 and kind='sleepovers'`,
      [u.id],
    );
    await sql("delete from event_outbox where channel=$1", ["user:" + u.id]);
    await sql("delete from attempts where kind='factor' and subject=$1", [
      u.id,
    ]);
    await sql("delete from challenges where email=$1", [u.email]);
    await sql("delete from attempts where kind='mail' and subject=$1", [
      u.email,
    ]);
    await sql(
      "update users set email=null,password_hash=null,nickname='Anonymous',garden_visible=false,guest=true,adult=false,identity_checked=false,settings='{}',deletion_ms=null where id=$1",
      [u.id],
    );
  }
}
