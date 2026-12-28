import { chromium } from "playwright-core";
const browser = await chromium.launch({ channel: "chrome" });
const origin = "http://127.0.0.1:3031";
for (const [size, viewport, touch] of [["desktop", { width: 1280, height: 800 }, false], ["phone", { width: 390, height: 844 }, true]]) {
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: 1, colorScheme: "dark" });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(size, "page error:", error.message));
  await page.goto(`${origin}/settings/updates`, { waitUntil: "load" });
  await page.waitForTimeout(5000);
  const consent = page.getByRole("button", { name: "No thanks" });
  if (await consent.count()) { await consent.first().click({ force: true }).catch(() => {}); await page.waitForTimeout(1000); }
  const status = page.locator(".settings-updates [role=status]");
  console.log(size, "panel:", await status.allInnerTexts(), JSON.stringify(await status.first().boundingBox()), "| buttons:", await page.locator(".settings-updates button").allInnerTexts());
  await page.screenshot({ path: `updates-${size}.png` });
  await page.goto(origin, { waitUntil: "load" });
  await page.waitForTimeout(4000);
  const label = page.getByRole("button", { name: /is available|Check for updates/ });
  if (!(await label.first().isVisible().catch(() => false))) {
    const toggles = page.locator('[data-sidebar=trigger], button[aria-label*="idebar"], button[aria-label*="menu" i]');
    console.log(size, "toggles:", await toggles.count());
    if (await toggles.count()) await toggles.first().click();
    await page.waitForTimeout(1500);
  }
  await page.screenshot({ path: `home-${size}.png` });
  for (const button of await label.all()) {
    console.log(size, "label:", await button.getAttribute("aria-label"), "visible:", await button.isVisible());
    if (await button.isVisible()) {
      await button.hover();
      await page.waitForTimeout(1200);
      await page.screenshot({ path: `sidebar-${size}.png` });
    }
  }
}
await browser.close();
