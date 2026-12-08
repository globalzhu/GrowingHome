import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "../apps/site/app/.well-known/apple-app-site-association/route";
test("association file is scoped to the configured signed app and share paths", async () => {
  const original = process.env.GH_APP_ID;
  try {
    delete process.env.GH_APP_ID;
    assert.equal((await GET()).status, 404);
    process.env.GH_APP_ID = "missing-team";
    assert.equal((await GET()).status, 404);
    const id = "TEST123456.org.growinghome.fixture";
    process.env.GH_APP_ID = id;
    const response = await GET();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /application\/json/);
    assert.deepEqual(await response.json(), {
      applinks: {
        details: [{ appIDs: [id], components: [{ "/": "/share/*" }] }],
      },
      webcredentials: { apps: [id] },
    });
  } finally {
    if (original === undefined) delete process.env.GH_APP_ID;
    else process.env.GH_APP_ID = original;
  }
});
