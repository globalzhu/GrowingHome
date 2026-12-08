import assert from "node:assert/strict";
import type { Page, Locator } from "playwright-core";

const pinned = new Set(["工作概览", "小屋与设备", "今日照护", "设备台账"]);
const label = (tab: string) => (tab === "小屋" ? "住户动态" : tab);
const nav = (page: Page) =>
  page.getByRole("navigation", { name: "工作台功能", exact: true });
const button = (scope: Page | Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });

async function picker(page: Page) {
  await button(page, "搜索工作台功能").click();
  const dialog = page.getByRole("dialog", {
    name: "全部工作台功能",
    exact: true,
  });
  await dialog.waitFor();
  return dialog;
}

// Return the control before clicking so the caller can start its API response assertion first.
export async function workspaceTarget(page: Page, tab: string) {
  return button(pinned.has(tab) ? nav(page) : await picker(page), label(tab));
}

export async function openWorkspace(page: Page, tab: string) {
  await (await workspaceTarget(page, tab)).click();
  await page
    .getByRole("heading", { level: 1, name: label(tab), exact: true })
    .waitFor();
}

// Hidden groups on the rail cannot establish that an action is forbidden.
// Check the full role-filtered menu, including entries outside the current group.
export async function workspaceOptions(
  page: Page,
  hidden: string[] = [],
  visible: string[] = [],
) {
  for (const tab of hidden)
    assert.equal(await button(nav(page), tab).count(), 0, tab);
  const dialog = await picker(page);
  try {
    assert.doesNotMatch(
      await dialog.innerText(),
      /餐位商品|费用总览|商品管理|赞助|月卡|心愿|寄语审核|探访日|周末小住|功能开关|餐表与授权/,
    );
    for (const tab of hidden) {
      assert.equal(await button(dialog, label(tab)).count(), 0, tab);
    }
    for (const tab of visible) await button(dialog, label(tab)).waitFor();
  } finally {
    await button(dialog, "关闭功能菜单").click();
    await dialog.waitFor({ state: "hidden" });
  }
}

export async function workspaceLanding(
  page: Page,
  role: string,
  override?: string,
) {
  const expected =
    override ??
    (
      {
        admin: "工作概览",
        finance: "养殖经营",
        keeper: "今日照护",
        vet: "今日照护",
        operations: "小屋与设备",
        support: "客服工单",
      } as Record<string, string>
    )[role];
  assert.ok(expected, role);
  await page
    .getByRole("heading", { level: 1, name: label(expected), exact: true })
    .waitFor();
  await nav(page)
    .getByRole("button", { name: expected, exact: true, pressed: true })
    .waitFor();
  await workspaceOptions(page, [], [expected]);
}

export async function assertActiveRail(page: Page) {
  await nav(page).getByRole("button", { pressed: true }).waitFor();
  await page.waitForFunction(() => {
    const rail = document.querySelector('nav.gh-nav[aria-label="工作台功能"]');
    const current = rail?.querySelector('button[aria-pressed="true"]');
    if (!rail || !current) return false;
    const box = current.getBoundingClientRect(),
      bounds = rail.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      box.left >= Math.max(bounds.left, 0) - 1 &&
      box.right <= Math.min(bounds.right, window.innerWidth) + 1 &&
      box.top >= Math.max(bounds.top, 0) - 1 &&
      box.bottom <= Math.min(bounds.bottom, window.innerHeight) + 1
    );
  });
}
