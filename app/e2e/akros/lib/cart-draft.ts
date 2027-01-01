import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { cartsOf } from './carts-answer.ts';
import { removeDraft, savesActiveCart } from './draft-carts.ts';
import { draftName } from './draft-name.ts';
import type { Shop } from './shop.ts';

/** Only touch our own draft. The active choice is shared by all sessions of the test account. */
export async function withDraft(shop: Shop, browser: Browser, token: string, run: (name: string) => Promise<void>) {
  const name = draftName(token);
  // Observe the actual snapshot used to hydrate the selector, not a second, possibly newer revision.
  const [snapshot] = await Promise.all([
    browser.waitForResponse({ method: 'GET', url: /\/api\/ontos\/carts$/u }, { timeout: 30_000 }),
    shop.open('/cs/kosik'),
  ]);
  expect(snapshot.status, 'read the original account cart').toBe(200);
  const { collection } = cartsOf(snapshot.headers['content-type'], await snapshot.text());
  const original = collection?.activeCartId ?? 'default';
  const selector = browser.locator('body').getByRole('region', 'Vaše košíky');
  await selector.waitFor({ timeout: 30_000 });
  await selector.getByRole('button', 'Přidat košík').click();
  const field = browser.locator('#new-cart-name');
  await field.fill(name);
  // The page also saves fresh prices of the cart that was active before; only this save creates the draft.
  const saved = browser.waitForResponse(
    ({ request }) =>
      request.method === 'POST' && /\/api\/ontos\/carts$/u.test(request.url) && savesActiveCart(request.postData, name),
    { timeout: 30_000 },
  );
  const failures: unknown[] = [];
  try {
    await field.press('Enter');
    expect((await saved).status, 'create the test cart').toBe(200);
    const active = await browser.evaluate(async (name: string) => {
      const response = await fetch('/api/ontos/carts', { headers: { 'x-akros-market-locale': 'cs' } });
      if (!response.ok) throw new Error(`Cannot verify the test cart: HTTP ${response.status}`);
      const { collection } = await response.json();
      return collection?.carts.some(
        (cart: { id: string; name: string }) => cart.id === collection.activeCartId && cart.name === name,
      );
    }, name);
    expect(active, 'only exercise the named draft after the server selected it').toBe(true);
    await run(name);
  } catch (error) {
    failures.push(error);
  }
  // A shop that cannot remove the cart is a failure of this test. The next run's setup/old-drafts.e2e.ts removes it.
  try {
    const removed = await browser.evaluate(removeDraft, { name, original });
    expect(removed, 'remove only the test cart').toBe(200);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, failures.map(String).join('\nCleanup: '));
}
