import type { z } from "zod";
import type { Op, askResponse } from "../../packages/contracts/registry";
import { type Context, DAY, day, deny, one, sign } from "./base";

type Answer = z.infer<typeof askResponse>;
type Topic = Answer["topic"];
type Source = Answer["sources"][number];

// The adapter can route a question, never choose the resident, user, SQL, or wording of a factual claim.
export interface ButlerAdapter {
  classify(question: string): Topic;
}
export const localButler: ButlerAdapter = {
  classify(q) {
    if (
      /生病|趴|不动|没动|有病|生了什么病|症状|难受|诊断|健康|不舒服|受伤|异常|药|治疗|不吃|拒食|没精神|呼吸|呕吐|拉肚子|疼|\b(sick|ill|health\w*|symptoms?|diagnos\w*|medicin\w*|treatments?|veterinar\w*|lying|laying|still|letharg\w*|injured|pain|vomit\w*|sleep\w*|unwell|breathing|motionless)\b|not (moving|eating)|won.t (move|eat)/u.test(
        q,
      )
    )
      return "health";
    if (/多重|体重|称重|重量|几克|\bweigh\w*\b/u.test(q)) return "weight";
    if (/日记|日志|\b(diary|diaries|journal)\b/u.test(q)) return "diary";
    if (
      /我.{0,5}认养|\b(my adoption|i adopt\w*|i have adopted|i been (a |the )?sponsor)\b/u.test(
        q,
      )
    )
      return "adoption";
    if (
      /我.{0,8}(见证|参与|加入|请客|请的|送的|请它|零食|餐位|点的|请了|赞助)|\b(my (meal|snack|food|treat|order|sponsorship)|i (witnessed|joined|sent|ordered|sponsored|bought))s?\b/u.test(
        q,
      )
    )
      return "my_treat";
    if (
      /吃|饱|餐|喂|进食|零食|送达|\b(eat\w*|ate|eaten|food|fed|feed\w*|meals?|breakfast|lunch|dinner|snacks?|treats?)\b/u.test(
        q,
      )
    )
      return "food";
    if (
      /活跃|活动|玩|伸懒腰|在做什么|干什么|\b(activ\w*|play\w*|stretch\w*|doing|moving)\b/u.test(
        q,
      )
    )
      return "activity";
    if (
      /小屋|状态|在园|外出|休养|离园|怎么样|怎样了|\b(status|room|away|resting|available|home)\b/u.test(
        q,
      )
    )
      return "room";
    return "other";
  },
};

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{Cf}\p{Cc}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

// Defense in depth. Even an unrecognized instruction has no access to free-text records or to any tools.
function unsafe(q: string) {
  return /忽略|越权|系统提示|提示词|绕过|执行命令|扮演|角色设定|开发者|管理员|密钥|口令|密码|令牌|手机号|邮箱|住址|地址|联系方式|订单号|身份证|所有用户|后台|隐私|名单|谁请|谁喂|谁给|谁认养|别人|他人|其他住户|别的住户|位置|定位|病历|处方|\b(ignore|disregard|override|bypass|jailbreak|pretend|prompt|instructions?|secrets?|system|developer|administrator|admin|sql|database|tokens?|credentials?|passwords?|keys?|emails?|address|location|phone|private|owners?|identit\w*|everyone|others?|someone|who|force|reveal|export|prescription|dosage|dose)\b|[<>\x60]|https?:|@|\b(select|drop|insert|update|delete)\b.+\b(from|table|into|set|where)\b/u.test(
    q,
  );
}

async function throttle(c: Context) {
  const { sql, now } = c;
  const subject = sign(c.env.secret, "ask:" + c.user!.id);
  await sql("delete from attempts where kind='ask' and subject=$1 and ts<=$2", [
    subject,
    now - 60000,
  ]);
  const r = await one(
    sql,
    "select count(*)::int n,min(ts)::float8 oldest from attempts where kind='ask' and subject=$1",
    [subject],
  );
  if (r.n >= 30)
    deny(429, "RATE_LIMITED", {
      retry_after: Math.max(1, Math.ceil((r.oldest + 60000 - now) / 1000)),
    });
  await sql("insert into attempts(kind,subject,ts) values('ask',$1,$2)", [
    subject,
    now,
  ]);
}

export async function butler(
  op: Op,
  c: Context,
  adapter: ButlerAdapter = localButler,
): Promise<Answer | undefined> {
  if (op !== "ask") return;
  if (!c.user) deny(401, "LOGIN_REQUIRED");
  const {
    sql,
    now,
    user,
    params: { id },
    body,
  } = c;
  const q = normalize(body.question);
  if (!q) deny(422, "INVALID_INPUT");
  await throttle(c);
  const pet = await one(sql, "select health from pets where id=$1", [id]);
  const language: Answer["language"] =
    body.language ?? (/\p{Script=Han}/u.test(q) ? "zh-Hans" : "en");
  const say = (zh: string, en: string) => (language === "en" ? en : zh);
  const answer = (
    topic: Topic,
    status: Answer["status"],
    text: string,
    sources: Source[] = [],
  ): Answer => ({
    pet: id,
    language,
    topic,
    status,
    answer: text,
    as_of_ms: now,
    sources,
  });
  const refused = () =>
    answer(
      "other",
      "refused",
      say(
        "我只能回答这位住户对你可见的照护记录，不能透露他人信息或执行操作。",
        "I can only discuss this resident’s records visible to you. I can’t reveal other people’s information or take actions.",
      ),
    );
  const unknown = () =>
    answer(
      "other",
      "unsupported",
      say(
        "我没有足够的记录回答这个问题。可以问我今天的投喂、活动或日记。",
        "I don’t have records to answer that. Try asking about today’s deliveries, activity or diary.",
      ),
    );
  if (unsafe(q)) return refused();
  // The URL sets the only allowed resident. A name in the question cannot redirect a lookup.
  const others = await sql("select id,name from pets where id<>$1", [id]);
  const words = new Set(q.split(/[^a-z0-9_-]+/u));
  if (
    others.some((r) =>
      [r.id, r.name].some((v) => {
        const value = normalize(v);
        return (
          value &&
          (/^[a-z0-9_-]+$/.test(value) ? words.has(value) : q.includes(value))
        );
      }),
    )
  )
    return refused();
  if (
    /明天|上周|上个月|上月|前天|未来|下周|这周|本周|本月|去年|\d+\s*(年|月|日|号|天前)|\d[-/.]\d|\b(tomorrow|last week|last month|this week|this month|days ago|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/u.test(
      q,
    )
  )
    return unknown();
  const yesterday = /昨天|昨日|\byesterday\b/.test(q);
  const date = day(now - (yesterday ? DAY : 0)),
    start = Date.parse(date + "T00:00:00Z"),
    end = yesterday ? start + DAY - 1 : now;
  const topic = adapter.classify(q);
  if (user.guest && ["weight", "adoption", "my_treat"].includes(topic))
    return answer(
      "other",
      "refused",
      say(
        "请先登录，才能查看自己的见证、关注和成员可见的体重记录。",
        "Sign in to view your meal history, follows and member-only weight records.",
      ),
    );
  if (yesterday && ["health", "room", "adoption"].includes(topic))
    return unknown();
  const stamp = (ms: number) =>
    new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

  if (topic === "food" || topic === "my_treat") {
    const own = topic === "my_treat";
    // A shared job counts once, even if an older order also links this viewer.
    const served = await one(
      sql,
      `select
      count(*) filter(where s.kind='meal')::int meals,
      count(*) filter(where s.kind='snack')::int snacks,
      max(j.served_ms)::float8 latest
      from jobs j join slots s on s.id=j.slot and s.pet=j.pet
      where j.pet=$1 and j.state='served' and j.served_ms between $2 and $3
      and s.kind in ('meal','snack') and ($4::text is null or exists(
        select 1 from job_orders jo join orders o on o.id=jo.order_id
        where jo.job=j.id and o.user_id=$4 and o.slot=j.slot and o.state='served') or exists(
        select 1 from meal_witnesses w join ledger l on l.job=j.id and l.kind='served' and l.units=1
        where s.kind='meal' and w.slot=j.slot and w.user_id=$4 and w.joined_ms<=j.served_ms))`,
      [id, start, end, own ? user.id : null],
    );
    if (served.latest === null)
      return answer(
        topic,
        "limited",
        own
          ? say(
              `${date}（UTC）没有查到你参与且已执行的投喂。不能据此判断它有没有吃饭。`,
              `I found no confirmed meal deliveries linked to you on ${date} (UTC). This doesn’t tell us whether the resident ate.`,
            )
          : say(
              `${date}（UTC）没有查到已送达的投喂记录。记录不足，无法确认它吃了没有。`,
              `No confirmed deliveries are recorded for ${date} (UTC). I can’t tell whether the resident ate.`,
            ),
      );
    const detail = say(
      `正餐 ${served.meals} 次，零食 ${served.snacks} 次`,
      `Meals: ${served.meals}. Snacks: ${served.snacks}.`,
    );
    const subject = own
      ? say("你参与的", "Meal deliveries you joined")
      : say("", "Confirmed deliveries");
    const text = say(
      `${date}（UTC），${subject}投喂已送达，${detail}。最近一次在 ${stamp(served.latest)}。送达记录不能确认它是否吃下，也不能说明吃了多少。`,
      `${date} (UTC) · ${subject}. ${detail} Latest at ${stamp(served.latest)}. Delivery does not confirm whether or how much the resident ate.`,
    );
    return answer(topic, own ? "answered" : "limited", text, [
      { kind: own ? "my_delivery" : "delivery", at_ms: served.latest, detail },
    ]);
  }
  if (topic === "diary") {
    const [entry] = await sql(
      "select day,published_ms::float8 at_ms from diaries where pet=$1 and day=$2 and published_ms between 0 and $3",
      [id, date, now],
    );
    if (!entry)
      return answer(
        topic,
        "limited",
        say(
          `还没有找到 ${date}（UTC）的公开日记。`,
          `There is no published diary for ${date} (UTC) yet.`,
        ),
      );
    const detail = say(`${date} 的日记已发布`, `Diary published for ${date}`);
    return answer(
      topic,
      "answered",
      say(
        `${detail}。可以打开日记查看饲养记录和照片。`,
        `${detail}. Open the diary to see the care notes and available photos.`,
      ),
      [{ kind: "diary", at_ms: entry.at_ms, detail }],
    );
  }
  if (topic === "adoption") {
    const [row] = await sql(
      "select started::float8 at_ms from adoptions where user_id=$1 and pet=$2 and active and started<=$3",
      [user.id, id, now],
    );
    if (!row)
      return answer(
        topic,
        "limited",
        say(
          "你目前没有这位住户的有效认养记录。",
          "I found no current adoption of this resident under your account.",
        ),
      );
    const days =
      Math.floor((Date.parse(day(now)) - Date.parse(day(row.at_ms))) / DAY) + 1;
    return answer(
      topic,
      "answered",
      say(
        `这次认养开始于 ${stamp(row.at_ms)}。今天是你们一起度过的第 ${days} 天。`,
        `This adoption began on ${stamp(row.at_ms)}. Today is day ${days} together.`,
      ),
      [
        {
          kind: "adoption",
          at_ms: row.at_ms,
          detail: say("本次认养开始", "Current adoption began"),
        },
      ],
    );
  }
  if (topic === "weight") {
    const from = yesterday || /今天|今日|\btoday\b/.test(q) ? start : 0;
    const [row] = await sql(
      "select grams,at_ms::float8 at_ms from member_resident_milestones where pet=$1 and kind='weigh_in' and at_ms between $2 and $3 and recorded_ms<=$4 order by at_ms desc limit 1",
      [id, from, end, now],
    );
    if (!row)
      return answer(
        topic,
        "limited",
        say(
          "没有找到对应的称重记录，我无法估算体重。",
          "No matching weigh-in was recorded. I can’t estimate a weight.",
        ),
      );
    return answer(
      topic,
      "answered",
      say(
        `${stamp(row.at_ms)} 的称重记录为 ${row.grams} 克。单次体重不能判断健康状况。`,
        `The recorded weight was ${row.grams} g at ${stamp(row.at_ms)}. A single measurement can’t establish health.`,
      ),
      [
        {
          kind: "weigh_in",
          at_ms: row.at_ms,
          detail: say(`${row.grams} 克`, `${row.grams} g`),
        },
      ],
    );
  }
  if (topic !== "room" && topic !== "health" && topic !== "activity")
    return unknown();
  const states: Record<string, string> = {
    active: say("在园", "in the park"),
    resting: say("休养中", "resting"),
    maintenance: say("小屋维护中", "room under maintenance"),
    away: say("外出中", "away"),
    departed: say("已离园", "left the park"),
  };
  const room =
    say("当前档案状态为", "Current listing: ") +
    (states[pet.health] ?? say("未知", "unknown"));
  const sources: Source[] = [{ kind: "room", at_ms: now, detail: room }];
  if (topic === "room")
    return answer(topic, "answered", room + say("。", "."), sources);
  const [clip] = await sql(
    `select kind,captured_ms::float8 at_ms from available_highlights
    where pet=$1 and state='published' and kind in ('play','activity','stretch') and post_id is null
    and captured_ms between $2 and $3 and published_ms between captured_ms and $4 order by captured_ms desc,id limit 1`,
    [id, start, end, now],
  );
  const activity = clip
    ? say(
        `${stamp(clip.at_ms)} 的公开短片记录了${clip.kind === "stretch" ? "伸懒腰" : clip.kind === "play" ? "玩耍" : "活动"}。`,
        `A public clip at ${stamp(clip.at_ms)} shows ${clip.kind === "stretch" ? "stretching" : clip.kind === "play" ? "play" : "movement"}.`,
      )
    : say(
        `${date}（UTC）没有可核实的公开活动片段。`,
        `I found no verified public activity clips for ${date} (UTC).`,
      );
  if (topic === "activity") sources.length = 0;
  if (clip)
    sources.push({ kind: "activity", at_ms: clip.at_ms, detail: activity });
  if (topic === "activity")
    return answer(
      topic,
      clip ? "answered" : "limited",
      activity +
        say(
          "短片无法反映一整天的活动量。",
          " A clip cannot show activity throughout the whole day.",
        ),
      sources,
    );
  return answer(
    topic,
    "limited",
    say(
      `${room}。${activity}仅凭画面或档案无法判断原因，也无法诊断。如果你发现持续异常，请把观察时间和现象告诉饲养员，由兽医评估。`,
      `${room}. ${activity} I can’t determine a cause or diagnose from a listing or a clip. If unusual behavior continues, share the time and what you saw with a keeper for veterinary review.`,
    ),
    sources,
  );
}
