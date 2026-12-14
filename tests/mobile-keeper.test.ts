import assert from "node:assert/strict";
import test from "node:test";
import { uuid } from "../services/api/base";
import {
  answerQuestion,
  keeperHome,
  prepareQuestion,
  recordObservation,
} from "../services/api/pet-keeper";
import { searchTrialCatalogue } from "../services/api/trial-search";
import { garden } from "./companion-fixture";

test("unit keeper records individual observations and answers only for the named tank member", async (t) => {
  const f = await garden(t);
  const pet = "painted-1",
    owner = uuid(),
    members = ["小锦", "青团", "豆沙"];
  await f.rows("insert into gh_app_accounts values('member','a')");
  await f.rows("insert into gh_trial_profiles values($1,'a','member')", [
    owner,
  ]);
  await f.rows("update gh_trial_pets set adopter=$1 where id=$2", [owner, pet]);
  const observe = (
    member?: string,
    request = uuid(),
    value = "32",
    user = "a",
  ) =>
    f.db.tx((sql) =>
      recordObservation(
        sql,
        user,
        {
          pet,
          member,
          request,
          value,
          kind: "mass",
        },
        f.now,
      ),
    );
  // Legacy single-pet observations must not be attributed to any named member.
  await observe(undefined, uuid(), "98");
  await f.rows(
    "update gh_trial_pets set content=content || $1::jsonb where id=$2",
    [JSON.stringify({ name: "小东东们", members }), pet],
  );
  const search = await f.db.tx((sql) =>
    searchTrialCatalogue(sql, "a", f.env.secret, { q: "青团" }),
  );
  const account = search.pets.find((p) => p.id === pet);
  assert.ok(account);
  assert.deepEqual(account.members, members);
  assert.equal(account.count, 3);
  assert.equal(account.name, "小东东们");
  await assert.rejects(observe(), /MEMBER_REQUIRED/);
  await assert.rejects(observe("未登记"), /MEMBER_REQUIRED/);
  await assert.rejects(observe("小锦", uuid(), "32", "b"), /OWNER_REQUIRED/);
  const request = uuid();
  await observe("小锦", request);
  await observe("小锦", request);
  await assert.rejects(observe("青团", request), /REQUEST_CONFLICT/);
  f.advance(100);
  await observe("青团", uuid(), "41");
  await f.db.tx((sql) =>
    recordObservation(
      sql,
      "a",
      {
        pet,
        member: "豆沙",
        request: uuid(),
        kind: "meal",
        value: "观察到进食",
      },
      f.now,
    ),
  );
  const read = (user: string) =>
    f.db.tx((sql) => keeperHome(sql, f.env, pet, user, "session"));
  const home = await read("a");
  assert.deepEqual(home.members, members);
  assert.equal(home.memory.length, 4);
  assert.deepEqual((await read("b")).memory, []);
  const ask = async (question: string) => {
    const { job } = await f.db.tx((sql) =>
      prepareQuestion(
        sql,
        "a",
        {
          pet,
          request: uuid(),
          question,
        },
        f.now,
      ),
    );
    assert.ok(job);
    const result = await answerQuestion(f.db, { ...job, configured: false });
    return result.answer;
  };
  assert.match(await ask("小锦多重了？"), /小锦.*32 克/);
  assert.match(await ask("青团多重了？"), /青团.*41 克/);
  assert.doesNotMatch(await ask("豆沙多重了？"), /41|32|98/);
  assert.match(await ask("豆沙进食了吗？"), /豆沙.*观察到进食/);
  assert.doesNotMatch(await ask("小锦进食了吗？"), /观察到进食/);
});
