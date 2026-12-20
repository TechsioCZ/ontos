import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';

for (const width of [1280, 390]) {
  test(`blog → shop → Back (${width}px)`, async (t) => {
    const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL });
    t.after(() => browser.close());
    const page = await browser.newPage({ baseURL: process.env.AKROS_URL, viewport: { width, height: 720 } });
    page.setDefaultTimeout(60000);
    const main = page.getByRole('main');
    const read = main.getByRole('link', { name: /Číst článek/ }).nth(4);
    const back = main.getByRole('link', { name: /Zpět na blog/ });
    const position = () => page.evaluate(() => scrollY);
    const restored = async (top) => {
      assert.ok(top > 0);
      t.diagnostic(`expected ${top}, observed ${await position()}`);
      await page.waitForFunction((y) => Math.abs(scrollY - y) <= 2, top, { timeout: 5000 });
    };
    await page.goto('/cs/blog?page=2', { waitUntil: 'domcontentloaded' });
    await read.scrollIntoViewIfNeeded();
    const listTop = await position();
    await read.click();
    await back.waitFor();
    const article = page.url();
    await page.evaluate(() => window.scrollTo({ top: 500, behavior: 'instant' }));
    const articleTop = await position();
    await main.getByRole('link', { name: 'Domů', exact: true }).evaluate((link) => link.click());
    await page.waitForURL('**/cs', { waitUntil: 'commit' });
    await page.goBack({ waitUntil: 'commit' });
    await back.waitFor();
    assert.equal(page.url(), article);
    await restored(articleTop);
    await page.goBack({ waitUntil: 'commit' });
    await read.waitFor();
    assert.equal(new URL(page.url()).search, '?page=2');
    await restored(listTop);
    await read.click();
    await back.click();
    await read.waitFor();
    assert.equal(new URL(page.url()).search, '?page=2');
    await restored(listTop);
  });
}
