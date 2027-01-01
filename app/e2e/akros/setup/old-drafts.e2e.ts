import { withoutOldDrafts } from '../lib/draft-name.ts';
import { required } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';

/**
 * A test removes its own draft when it ends. When the shop is too slow or unavailable at that moment, the removal fails
 * too, the test says so, and the cart stays. An account may hold 30 carts, so they are removed here, before other tests.
 * This is a test of its own: a failed cleanup is reported, and the others still run and give their own result.
 */
test('old draft carts of this suite are removed from the shared account', async ({ shop, browser }) => {
  // The width can be read only once a page is open.
  await browser.goto('about:blank');
  test.skip(await browser.evaluate(() => innerWidth < 768), 'both targets share the account; desktop cleans it once');
  const { status } = await shop.signIn(required('AKROS_CUSTOMER_EMAIL'), required('AKROS_CUSTOMER_PASSWORD'));
  expect(status, 'sign-in of a verified customer').toBe(200);
  await shop.waitForReturningAccount();

  const readCarts = async () => {
    const answer = await browser.evaluate(async () => {
      const response = await fetch('/api/ontos/carts', { headers: { 'x-akros-market-locale': 'cs' } });
      return { status: response.status, text: await response.text() };
    });
    expect(answer.status, 'read the account carts').toBe(200);
    return JSON.parse(answer.text);
  };
  const { collection, customerAccountId, marketId, revision } = await readCarts();
  const kept = collection ? withoutOldDrafts(collection) : null;
  if (!kept) return;

  // The save the shop itself sends when a customer deletes a cart. The revision refuses it if the carts changed since.
  const saved = await browser.evaluate(
    async (body: string) =>
      (
        await fetch('/api/ontos/carts', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-akros-market-locale': 'cs' },
          body,
        })
      ).status,
    JSON.stringify({
      command: { _tag: 'SaveCustomerCarts', collection: kept, customerAccountId, marketId },
      expectedRevision: revision,
    }),
  );
  expect(saved, 'remove the old draft carts').toBe(200);
  const idsOf = ({ carts }: { carts: { id: string }[] }) => carts.map(({ id }) => id);
  expect(idsOf((await readCarts()).collection), 'every other cart is still there').toEqual(idsOf(kept));
  console.log(`Removed ${collection.carts.length - kept.carts.length} old draft carts of this suite`);
});
