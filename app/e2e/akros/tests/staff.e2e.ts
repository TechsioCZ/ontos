import { staffUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { Staff } from '../lib/staff.ts';

const next = { tags: ['akros-next'], timeout: 120_000 };
const modules = [
  { path: '/cs/obsah/stranky', title: 'Stránky' },
  { path: '/cs/prodej/feedy', title: 'Feedy' },
];

test('e-shop staff can open pages and feeds', next, async ({ browser, screen }) => {
  await new Staff({ browser, screen }).signIn();
  for (const { path, title } of modules) {
    await browser.goto(`${staffUrl()}${path}`);
    await expect(screen.getByRole('heading', title)).toBeVisible({ timeout: 30_000 });
  }
});

test('dispatch staff are denied direct access to pages and feeds', next, async ({ browser, screen }) => {
  await new Staff({ browser, screen }).signIn('expedice@akros.demo');
  for (const { path, title } of modules) {
    await browser.goto(`${staffUrl()}${path}`);
    await expect(screen.getByText('Tato agenda není přístupná')).toBeVisible({ timeout: 30_000 });
    expect(await screen.getByRole('heading', title).count()).toBe(0);
  }
});
