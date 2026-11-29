/**
 * D57: an owner made by the operator signs in with the shared password and must choose their own
 * before the app opens; then sets the PIN and lands in their OWN business only. Next sign-in
 * (with the new password) goes straight in. Screenshots in test-results/d57-first-login/.
 */
import { expect, test } from "@playwright/test";
import { NEW_OWNER, PIN, expectNoHorizontalScroll, openBrowser } from "./helpers";

const SHOTS = "test-results/d57-first-login";
const OWN_PASSWORD = "my-own-pass-1";

test("first login: choose your own password, then PIN, then only your business", async () => {
  const { ctx, page } = await openBrowser();
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/");
  await page.waitForURL(/\/login/);
  // No sign-up on the login page.
  await expect(page.getByTestId("go-register")).toHaveCount(0);
  await page.locator("#phone").fill(NEW_OWNER.phone);
  await page.locator("#password").fill(NEW_OWNER.password);
  await page.getByTestId("login-submit").click();

  await page.waitForURL(/\/change-password/);
  await expect(page.getByTestId("change-password")).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/bn-360-change-password.png`, fullPage: true });

  // The shared password is refused as the new one.
  await page.locator("#cp-next").fill(NEW_OWNER.password);
  await page.locator("#cp-again").fill(NEW_OWNER.password);
  await page.getByTestId("cp-submit").click();
  await expect(page.getByTestId("change-password").getByRole("alert")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/bn-360-same-password.png`, fullPage: true });

  await page.locator("#cp-next").fill(OWN_PASSWORD);
  await page.locator("#cp-again").fill(OWN_PASSWORD);
  await page.getByTestId("cp-submit").click();
  await page.waitForURL(/\/unlock/);
  await page.locator("#pin").fill(PIN);
  await page.locator("#pin2").fill(PIN);
  await page.getByTestId("pin-submit").click();
  await expect(page.getByTestId("sync-badge")).toBeVisible({ timeout: 60_000 });
  // The first Gola the operator's script made for this owner (isolation itself: multi-owner tests).
  await expect(page.getByTestId("godown-switcher")).toContainText("Rampur");

  // Sign out and back in with the new password: no password prompt any more.
  await page.getByTestId("user-menu").click();
  await page.getByTestId("menu-logout").click();
  await page.waitForURL(/\/login/);
  await page.locator("#phone").fill(NEW_OWNER.phone);
  await page.locator("#password").fill(OWN_PASSWORD);
  await page.getByTestId("login-submit").click();
  await page.waitForURL(/\/unlock/);
  await ctx.close();
});
