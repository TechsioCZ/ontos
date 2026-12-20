import { staffUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { Staff } from '../lib/staff.ts';

const next = { tags: ['akros-next'], timeout: 120_000 };
const modules = ['/cs/obsah/stranky', '/cs/prodej/feedy'];

test('e-shop staff can open pages and feeds', next, async ({ browser, screen }) => {
  await new Staff({ browser, screen }).signIn();
  for (const path of modules) {
    await browser.goto(`${staffUrl()}${path}`);
    await expect(browser.locator('[data-module-ready="true"] h1')).toBeVisible({ timeout: 30_000 });
    expect(await browser.evaluate(() => location.pathname)).toBe(path);
  }
});

test('dispatch staff are denied direct access to pages and feeds', next, async ({ browser, screen }) => {
  await new Staff({ browser, screen }).signIn('expedice@akros.demo');
  for (const path of modules) {
    await browser.goto(`${staffUrl()}${path}`);
    const denied = browser.locator('section[aria-live="polite"]:has([class~="icon-[mdi--lock-outline]"])');
    await expect(denied.getByRole('link')).toBeVisible({ timeout: 30_000 });
    expect(await browser.evaluate(() => location.pathname)).toBe(path);
    await expect(browser.locator('[data-module-ready]')).toHaveCount(0);
  }
});
