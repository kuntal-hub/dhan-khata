/**
 * D61 + D62 in the browser, English, phone width (360 px):
 *  - settle a saved purchase from the party's advance on its page: the amount is proposed and can
 *    be lowered; the purchase due drops, the history shows "Advance settlement", the list shows
 *    the "Settled from advance" tag, nothing scrolls sideways;
 *  - a sale shows its expected profit while it is typed and the same profit on its page; a cost
 *    added from the profit card is linked to the sale and comes off its profit;
 *  - Dashboard → Profit renders offline-built figures with no sideways scroll.
 * Screenshots go to test-results/v2-profit/.
 */
import { expect, test } from "@playwright/test";
import {
  expectNoHorizontalScroll,
  loginFresh,
  openBrowser,
  pick,
  switchToEnglish,
  vis,
} from "./helpers";

const SHOTS = "test-results/v2-profit";
const FARMER = "Settle Farmer";
const BUYER = "Profit Buyer";

test("settle a purchase from the advance; sale profit preview, card, linked cost and the Profit tab", async () => {
  const { ctx, page } = await openBrowser();
  await page.setViewportSize({ width: 360, height: 740 });
  await loginFresh(page);
  await switchToEnglish(page);

  // An advance of ₹5,000 to the farmer (expense screen → farmer payment → advance).
  await page.goto("/expenses/new");
  await vis(page, "expense-cat-FARMER_PAYMENT").click();
  await vis(page, "farmer-pay-party").click();
  await vis(page, "farmer-pay-party-search").fill(FARMER);
  await vis(page, "farmer-pay-party-create").click();
  await vis(page, "new-party-save").click();
  await vis(page, "farmer-bill-advance").click();
  await vis(page, "farmer-pay-amount").fill("5000");
  await vis(page, "form-save").click();
  await expect(vis(page, "xp-farmer-payments")).toContainText(FARMER);

  // A purchase of ₹12,000 with "No": the form shows the advance available.
  await page.goto("/purchase/new");
  await expect(vis(page, "purchase-form")).toBeVisible();
  await pick(page, "purchase-party", FARMER);
  await expect(vis(page, "purchase-advance")).toBeVisible();
  await expect(vis(page, "purchase-advance-available")).toContainText("5,000");
  await pick(page, "purchase-variety", "IR-36");
  await vis(page, "purchase-weight-mode-MANUAL").click();
  await vis(page, "purchase-weight-manual").fill("6");
  await vis(page, "purchase-rate").fill("2000");
  await vis(page, "form-save").click();
  await expect(vis(page, "purchase-saved")).toBeVisible();
  await vis(page, "purchase-open-detail").click();
  await expect(vis(page, "detail-due")).toHaveAttribute("data-paise", "1200000");

  // Later, from the page: proposed 5,000, lowered to 3,000.
  await vis(page, "settle-advance-open").click();
  await expect(vis(page, "settle-advance")).toBeVisible();
  await expect(vis(page, "settle-amount")).toHaveValue("5000");
  await vis(page, "settle-amount").fill("3000");
  await vis(page, "settle-save").click();
  await expect(page.getByTestId("settle-advance")).toHaveCount(0);
  await expect(vis(page, "detail-due")).toHaveAttribute("data-paise", "900000");
  await expect(vis(page, "advance-settlement-row")).toHaveCount(1);
  await expect(vis(page, "advance-settlement-amount")).toHaveAttribute("data-paise", "300000");
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/en-360-purchase-settled.png`, fullPage: true });
  await page.goto("/purchase");
  await expect(
    vis(page, "purchase-advance-tag").filter({ hasText: "3,000" }).first(),
  ).toBeVisible();

  // A sale: the expected profit shows while typing; its page shows the same profit.
  await page.goto("/sales/new");
  await vis(page, "sale-party").click();
  await vis(page, "sale-party-search").fill(BUYER);
  await vis(page, "sale-party-create").click();
  await vis(page, "new-party-save").click();
  await pick(page, "sale-variety", "IR-36");
  await vis(page, "sale-weight-mode-MANUAL").click();
  await vis(page, "sale-weight-manual").fill("2");
  await vis(page, "sale-rate").fill("2500");
  await expect(vis(page, "profit-preview")).toBeVisible();
  const expected = await vis(page, "profit-preview")
    .locator('[data-testid="profit-amount"]')
    .getAttribute("data-paise");
  expect(expected).not.toBeNull();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/en-360-sale-preview.png`, fullPage: true });
  await vis(page, "form-save").click();
  await expect(vis(page, "sale-saved")).toBeVisible();
  await vis(page, "sale-open-detail").click();
  await expect(vis(page, "profit-card")).toBeVisible();
  await expect(vis(page, "profit-amount")).toHaveAttribute("data-paise", expected!);
  const saleUrl = page.url();

  // "+ Add a cost" opens the expense form linked to this sale; the cost comes off its profit.
  await vis(page, "profit-add-cost").click();
  await expect(vis(page, "expense-form")).toBeVisible();
  const saleId = new URL(saleUrl).searchParams.get("id")!;
  await expect(vis(page, "expense-deal")).toHaveValue(saleId);
  await vis(page, "expense-cat-TRANSPORT").click();
  await vis(page, "expense-title").fill("Truck to buyer");
  await vis(page, "expense-amount").fill("100");
  await vis(page, "form-save").click();
  await expect(vis(page, "expense-saved")).toBeVisible();
  await page.goto(saleUrl);
  await expect(vis(page, "profit-direct")).toContainText("100");
  await expect(vis(page, "profit-amount")).toHaveAttribute(
    "data-paise",
    (BigInt(expected!) - 10_000n).toString(),
  );
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/en-360-sale-profit.png`, fullPage: true });

  // Dashboard → Profit.
  await page.goto("/?tab=profit");
  await expect(vis(page, "profit-tab")).toBeVisible();
  await vis(page, "dash-range-month").click();
  await expect(vis(page, "profit-net")).toHaveAttribute("data-paise", /^-?\d+$/);
  await expect(vis(page, "profit-line-sales")).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/en-360-profit-tab.png`, fullPage: true });
  await ctx.close();
});
