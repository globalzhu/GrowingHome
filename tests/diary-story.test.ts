import assert from "node:assert/strict";
import test from "node:test";
import { diaryStory } from "../services/api/diary-story";

const start = Date.UTC(2028, 1, 15);
const sample = {
  day: "2028-02-15",
  pet: "razor",
  name: "栗子和朋友们",
  species: "东部锦龟",
  motion: 0.08,
  times: [start, start + 2_000, start + 4_000],
};

test("keeper comic follows measured motion and Beijing capture time", () => {
  const story = diaryStory(sample);
  assert.deepEqual(diaryStory(sample), story);
  assert.equal(story.theme, "chill");
  assert.match(story.intro, /^栗子和朋友们 · 清晨小剧场/);
  assert.equal(diaryStory({ ...sample, motion: 0.12 }).theme, "suspense");
  assert.equal(diaryStory({ ...sample, motion: 0.39 }).theme, "suspense");
  const later = diaryStory({
    ...sample,
    times: [start, start + 4 * 3_600_000, start + 13 * 3_600_000],
    motion: 0.4,
  });
  assert.equal(later.theme, "sprint");
  assert.match(later.intro, /清晨到晚间/);
  const noon = start + 4 * 3_600_000;
  const short = diaryStory({
    ...sample,
    times: [noon - 1_000, noon, noon + 2_000],
  });
  assert.match(short.intro, /上午小剧场/);
});

function month(species: string, motions: number[], pet = sample.pet) {
  return Array.from({ length: 30 }, (_, i) => {
    const at = start + i * 86_400_000;
    return diaryStory({
      ...sample,
      day: new Date(at).toISOString().slice(0, 10),
      times: [at, at + 2_000, at + 4_000],
      species,
      pet,
      motion: motions[i % motions.length],
    });
  });
}

test("three brief beats and distinct scripts across a rolling month including leap day", () => {
  for (const species of ["东锦", "孔雀鱼", "兔"]) {
    for (const motions of [[0], [0.2], [1], [1, 0, 0.2, 1]]) {
      const stories = month(species, motions);
      assert.equal(new Set(stories.map((s) => s.title)).size, 30);
      assert.equal(new Set(stories.map((s) => s.captions[2])).size, 30);
      for (const { title, intro, captions } of stories) {
        assert.ok(title.length > 0 && title.length <= 10, title);
        assert.equal(captions.length, 3);
        assert.equal(new Set(captions).size, 3);
        for (const line of captions)
          assert.ok(line.length > 0 && line.length <= 10, line);
        assert.doesNotMatch(
          [title, intro, ...captions].join(""),
          /razor|进食|喂食|食欲|健康/,
        );
      }
    }
  }
});

test("species supply appropriate gags, with neutral scripts for other pets", () => {
  const scripts = (species: string, pet?: string) =>
    JSON.stringify(month(species, [0.3], pet));
  assert.equal(scripts("东锦"), scripts("Eastern painted turtle"));
  assert.match(scripts("剃刀龟"), /谁让咱有甲呢/);
  assert.match(scripts("锦鲤"), /鱼鳍/);
  assert.doesNotMatch(scripts("孔雀鱼"), /谁让咱有甲呢/);
  assert.doesNotMatch(scripts("兔"), /鱼鳍|龟|谁让咱有甲呢/);
  assert.notEqual(scripts("东锦", "painted-2"), scripts("东锦", "painted-3"));
});
