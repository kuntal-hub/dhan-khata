/**
 * Farmer account → Purchases: the period filter and the grouped view (same variety AND same rate
 * in the chosen period = one row; a grouped row opens a sheet of its purchases).
 */
import { expect, test, type Page } from "@playwright/test";
import {
  expectNoHorizontalScroll,
  istDate,
  loginFresh,
  openBrowser,
  pick,
  switchToEnglish,
  vis,
} from "./helpers";

const FARMER = "Grouping Farmer";

async function addPurchase(
  page: Page,
  o: { date: string; qtl: string; rate: string; first?: boolean },
) {
  await page.goto("/purchase/new");
  await expect(vis(page, "purchase-form")).toBeVisible();
  if (o.first) {
    await vis(page, "purchase-party").click();
    await vis(page, "purchase-party-search").fill(FARMER);
    await vis(page, "purchase-party-create").click();
    await vis(page, "new-party-save").click();
  } else {
    await pick(page, "purchase-party", FARMER);
  }
  await expect(vis(page, "purchase-party")).toContainText(FARMER);
  await vis(page, "purchase-date").fill(o.date);
  await pick(page, "purchase-variety", "Minikit");
  await vis(page, "purchase-weight-mode-MANUAL").click();
  await vis(page, "purchase-weight-manual").fill(o.qtl);
  await vis(page, "purchase-rate").fill(o.rate);
  await vis(page, "form-save").click();
  await expect(vis(page, "purchase-saved")).toBeVisible();
}

test("farmer purchases: period filter and grouped view", async () => {
  const { ctx, page } = await openBrowser();
  await page.setViewportSize({ width: 360, height: 740 });
  await loginFresh(page);
  await switchToEnglish(page);

  await addPurchase(page, { date: istDate(-3), qtl: "10", rate: "2000", first: true });
  await addPurchase(page, { date: istDate(-2), qtl: "5", rate: "2000" });
  await addPurchase(page, { date: istDate(-1), qtl: "4", rate: "2100" });
  await addPurchase(page, { date: istDate(-20), qtl: "6", rate: "2000" });

  await page.goto("/purchase?tab=farmers");
  await vis(page, "farmer-row").filter({ hasText: FARMER }).click();
  const list = () => vis(page, "farmer-purchases").locator(":scope > li");
  await expect(list()).toHaveCount(4);

  // Last 10 days only: the purchase 20 days ago is left out.
  await vis(page, "farmer-period-custom").click();
  await vis(page, "farmer-from").fill(istDate(-10));
  await expect(list()).toHaveCount(3);

  // Grouped: 10 + 5 qtl at ₹2,000 in one row; ₹2,100 stays apart.
  await vis(page, "farmer-grouped").click();
  await expect(list()).toHaveCount(2);
  const group = vis(page, "farmer-purchase-group");
  await expect(group).toHaveCount(1);
  await expect(group).toContainText("15");
  await expect(group).toContainText("30,000");
  await expectNoHorizontalScroll(page);

  // All time: the older ₹2,000 purchase joins the group.
  await vis(page, "farmer-period-all").click();
  await expect(list()).toHaveCount(2);
  await expect(vis(page, "farmer-purchase-group")).toContainText("42,000");

  // A grouped row opens its purchases; one of them opens the purchase.
  await vis(page, "farmer-purchase-group").click();
  const sheet = vis(page, "farmer-group-sheet");
  await expect(sheet.locator("li")).toHaveCount(3);
  await sheet.locator("li a").first().click();
  await expect(vis(page, "purchase-detail")).toBeVisible();
  await expect(page.getByTestId("farmer-group-sheet")).toHaveCount(0);
  await ctx.close();
});
