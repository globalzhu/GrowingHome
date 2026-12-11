import assert from "node:assert/strict";
import type { Page } from "playwright-core";

// Called only by the localhost, UUID-scoped simulator fixture. All mutations use the PC UI.
export function publicationBrowser(page: Page, base: string, film: string) {
  const ids: Record<string, string> = {};
  const names = {
    video: "发布验收短片",
    album: "发布验收图集",
    live: "发布验收直播",
  };
  async function save(button: ReturnType<Page["getByRole"]>) {
    await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/admin/v1/mobile-trial" &&
          r.request().method() === "GET",
      ),
      button.click(),
    ]);
  }
  async function publicFeed() {
    const r = await page.request.get(base + "/app/v1/feed", {
      headers: { Host: "petgrowing.com" },
    });
    assert.equal(r.status(), 200);
    return (await r.json()).groups as {
      id: string;
      title: string;
      petId?: string;
      format: string;
    }[];
  }
  return async (step: string) => {
    if (step === "publish") {
      await page
        .locator(".trial-columns aside")
        .getByRole("button", { name: /剃刀龟/ })
        .click();
      for (const format of ["video", "album", "live"] as const) {
        const kind = { video: "视频", album: "图文", live: "直播" }[format];
        const form = page
          .locator("details")
          .filter({ has: page.getByText("添加作品", { exact: true }) });
        await form.locator("summary").click();
        assert.equal(await form.getByLabel("关联爱宠").inputValue(), "razor");
        await form.getByLabel("作品类型").selectOption(format);
        await form.getByLabel(kind + "标题").fill(names[format]);
        await form
          .getByLabel(kind + "介绍及素材署名")
          .fill("隔离测试作品，来自随包素材。");
        if (format === "video") {
          await form.getByLabel(/视频文件（MP4/).setInputFiles(film);
          await form.getByText("已选视频", { exact: true }).waitFor();
        } else if (format === "album") {
          await form.getByRole("button", { name: "添加一页" }).click();
          for (const [index, photo] of [
            "BloomPoster.jpg",
            "BloomDusk.jpg",
          ].entries()) {
            await form
              .getByLabel("上传第 " + (index + 1) + " 页图片", { exact: false })
              .setInputFiles("apps/ios/GrowingHome/" + photo);
            await form
              .getByLabel("第 " + (index + 1) + " 页插画")
              .getByRole("option", { name: "已上传图片" })
              .waitFor({ state: "attached" });
            await form
              .getByLabel("图说")
              .nth(index)
              .fill("联动图说" + (index + 1));
          }
        } else {
          await form.getByLabel("直播预告").fill("等待饲养单元推流");
        }
        await form.getByLabel("在手机展示").check();
        await save(form.getByRole("button", { name: "保存" + kind }));
        const card = (await publicFeed()).find(
          (c) => c.title === names[format],
        );
        assert.ok(card && card.petId === "razor" && card.format === format);
        ids[format] = card.id;
      }
    } else if (step === "edit" || step === "withdraw") {
      const original = step === "edit" ? names.album : names.album + "更新";
      const form = page
        .locator("details")
        .filter({ has: page.locator("summary", { hasText: original }) });
      if (!(await form.evaluate((el) => (el as HTMLDetailsElement).open)))
        await form.locator("summary").click();
      if (step === "edit")
        await form.getByLabel("图文标题").fill(names.album + "更新");
      else await form.getByLabel("在手机展示").uncheck();
      await save(form.getByRole("button", { name: "保存图文" }));
      const cards = await publicFeed();
      if (step === "edit")
        assert.equal(
          cards.find((c) => c.title === names.album + "更新")?.id,
          ids.album,
        );
      else {
        assert.ok(!cards.some((c) => c.id === ids.album));
        assert.ok(
          [ids.video, ids.live].every((id) => cards.some((c) => c.id === id)),
        );
      }
    } else throw Error("Unknown test step");
    return ids;
  };
}
