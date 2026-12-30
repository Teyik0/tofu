import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { application } from "../tests/helpers/app";

await mkdir("shots", { recursive: true });
await using app = await application();
const { url } = await app.start();
const browser = await chromium.launch();
for (const [name, width] of [["phone", 390], ["tablet", 700]] as const) {
  const context = await browser.newContext({ colorScheme: "dark", viewport: { width, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await page.goto(`${url}/settings/connections`);
  const open = page.getByRole("button", { name: "Connect Sonarr or Radarr" });
  await open.waitFor();
  await page.waitForTimeout(1500);
  const later = page.getByRole("button", { name: "No thanks" });
  if (await later.isVisible()) await later.click();
  await page.locator('section[aria-labelledby="devices-title"]').screenshot({ path: `shots/${name}-devices.png` });
  await open.click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `shots/${name}-form.png` });
  const dialog = page.getByRole("dialog");
  const title = () => dialog.getByRole("heading").first();
  await dialog.getByRole("button", { name: /^(Create|Connect)/ }).last().click();
  await dialog.getByText("Connection ready").waitFor();
  const focused = await title().evaluate((heading) => heading === document.activeElement);
  if (!focused) throw new Error("The new title has no focus");
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  await page.waitForTimeout(500);
  if (!(await dialog.getByText("Connection ready").isVisible())) throw new Error("The password was lost");
  console.log(`${name}: focus moved, Escape and an outside click keep the password`);
  await dialog.getByRole("button", { name: /^(Done|Close)$/ }).last().click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("Does not expire").first().waitFor();
  await page.locator('section[aria-labelledby="devices-title"]').screenshot({ path: `shots/${name}-listed.png` });
  await context.close();
}
await browser.close();
