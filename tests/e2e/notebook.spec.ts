/**
 * পুরনো বাকির খাতা / Due Notebook through the UI at phone width (requirement_v2 §12.9, D58):
 * reached from the "All sections" sheet (never the bottom bar), the info line, write down
 * "রহিম শেখ" ₹25,000 / ₹5,000 → ₹20,000; + ₹7,000 → ₹13,000; ₹14,000 refused; + ₹13,000 →
 * Settled (gone from Pending, shown under Settled); the total can't drop to ₹20,000; every
 * dashboard figure is exactly the same before and after. Screenshots: test-results/notebook/.
 */
import { expect, test, type Page } from "@playwright/test";
import { expectNoHorizontalScroll, loginFresh, openBrowser, switchToEnglish, vis } from "./helpers";

const SHOTS = "test-results/notebook";
const NAME = "রহিম শেখ";

async function dashboardFigures(page: Page): Promise<Record<string, string>> {
  await page.goto("/");
  await expect(vis(page, "overview-cards")).toBeVisible();
  const cards = page.locator('[data-testid^="m-"][data-value]:visible');
  await expect(cards.first()).toBeVisible();
  const out: Record<string, string> = {};
  for (const el of await cards.all()) {
    out[(await el.getAttribute("data-testid"))!] = (await el.getAttribute("data-value"))!;
  }
  return out;
}

async function payOn(page: Page, amount: string) {
  const row = vis(page, "nb-row").filter({ hasText: NAME });
  await row.getByTestId("nb-row-pay").click();
  await expect(vis(page, "nb-pay")).toBeVisible();
  await vis(page, "nb-pay-amount").fill(amount);
  await vis(page, "nb-pay-save").click();
}

const remaining = (page: Page) =>
  vis(page, "nb-row").filter({ hasText: NAME }).getByTestId("nb-row-remaining");

test("Due Notebook: write down, pay, settle — the books never move", async () => {
  const { ctx, page } = await openBrowser();
  await page.setViewportSize({ width: 360, height: 740 });
  await loginFresh(page);
  const before = await dashboardFigures(page);
  expect(Object.keys(before).length).toBeGreaterThan(3);

  // Reached through "All sections"; not on the bottom bar.
  await expect(page.getByTestId("tab-notebook")).toHaveCount(0);
  await vis(page, "tab-all").click();
  await vis(page, "all-notebook").click();
  await expect(vis(page, "section-notebook")).toBeVisible();
  await expect(vis(page, "nb-info")).toBeVisible();

  // 2. Write down রহিম শেখ: ₹25,000 total, ₹5,000 paid → ₹20,000 still to pay.
  await vis(page, "nb-new").click();
  await expect(vis(page, "nb-form")).toBeVisible();
  await vis(page, "nb-name").fill(NAME);
  await vis(page, "nb-total").fill("25000");
  await vis(page, "nb-paid").fill("5000");
  await expect(vis(page, "nb-remaining")).toHaveAttribute("data-value", "2000000");
  await vis(page, "form-save").click();
  await page.waitForURL(/\/notebook$/);
  await expect(remaining(page)).toHaveAttribute("data-value", "2000000");
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/bn-360-list.png`, fullPage: true });

  // 3. + ₹7,000 → ₹13,000; ₹14,000 refused; + ₹13,000 → ₹0, Settled.
  await payOn(page, "7000");
  await expect(vis(page, "nb-pay")).toBeHidden();
  await expect(remaining(page)).toHaveAttribute("data-value", "1300000");
  await payOn(page, "14000");
  await expect(vis(page, "nb-pay-error")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/bn-360-over.png` });
  await page.keyboard.press("Escape");
  await expect(vis(page, "nb-pay")).toBeHidden();
  await expect(remaining(page)).toHaveAttribute("data-value", "1300000");
  await payOn(page, "13000");
  await expect(vis(page, "nb-pay")).toBeHidden();
  // Settled rows leave the Pending list and show under Settled with the tag.
  await expect(vis(page, "nb-row").filter({ hasText: NAME })).toHaveCount(0);
  await vis(page, "nb-filter-settled").click();
  const settled = vis(page, "nb-row").filter({ hasText: NAME });
  await expect(settled.getByTestId("nb-settled")).toBeVisible();
  await expect(settled.getByTestId("nb-row-remaining")).toHaveAttribute("data-value", "0");
  await settled.getByTestId("nb-row-payments-toggle").click();
  await expect(settled.getByTestId("nb-payment")).toHaveCount(2);
  await page.screenshot({ path: `${SHOTS}/bn-360-settled.png`, fullPage: true });

  // 4. Total ₹20,000 is refused (₹25,000 already paid).
  await settled.getByTestId("nb-row-edit").click();
  await expect(vis(page, "nb-form")).toBeVisible();
  await vis(page, "nb-total").fill("20000");
  await expect(vis(page, "nb-form-over")).toBeVisible();
  await vis(page, "form-save").click();
  await expect(vis(page, "nb-form")).toBeVisible();
  // Put the value back (form no longer dirty, so leaving asks nothing).
  await vis(page, "nb-total").fill("25000");
  await expect(vis(page, "nb-form-over")).toHaveCount(0);
  await page.goto("/notebook");
  await vis(page, "nb-filter-all").click();
  await expect(
    vis(page, "nb-row").filter({ hasText: NAME }).getByTestId("nb-row-total"),
  ).toHaveAttribute("data-value", "2500000");

  // Search by name (Bengali or Latin letters).
  await vis(page, "nb-search").fill("rahim");
  await expect(vis(page, "nb-row")).toHaveCount(1);

  // 5. Every dashboard figure is unchanged.
  expect(await dashboardFigures(page)).toEqual(before);

  // English labels, still fits.
  await switchToEnglish(page);
  await page.goto("/notebook");
  await expect(vis(page, "nb-info")).toContainText("not added to cash");
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/en-360-list.png`, fullPage: true });

  // Delete (with confirmation), and the figures are still the same.
  await vis(page, "nb-filter-all").click();
  await vis(page, "nb-row").filter({ hasText: NAME }).getByTestId("nb-row-delete").click();
  await vis(page, "confirm-yes").click();
  await expect(vis(page, "nb-row").filter({ hasText: NAME })).toHaveCount(0);
  expect(await dashboardFigures(page)).toEqual(before);
  await ctx.close();
});
