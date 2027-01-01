import assert from 'node:assert/strict';
import { test } from 'node:test';
import { removeDraft, savesActiveCart } from '../lib/draft-carts.ts';

const name = 'AKROS-E2E-draft';
/**
 * @param {string} id
 * @param {string} cartName
 * @param {number} [stock]
 */
const cart = (id, cartName, stock = 1) => ({ id, name: cartName, cart: { lines: [{ stock }], version: 3 } });
const account = () => ({
  activeCartId: 'draft',
  carts: [cart('default', 'Výchozí košík'), cart('draft', name), cart('own', 'Moje')],
});
/** @param {ReturnType<typeof account>} collection */
const body = (collection) => JSON.stringify({ command: { collection }, expectedRevision: 1 });

test('only the save that makes the named cart active is the creation of the draft', () => {
  assert.equal(savesActiveCart(body(account()), name), true);
  // The page storing fresh prices of the cart that was active before.
  assert.equal(savesActiveCart(body({ activeCartId: 'own', carts: [cart('own', 'Moje')] }), name), false);
  assert.equal(savesActiveCart(body({ ...account(), activeCartId: 'own' }), name), false);
  assert.equal(savesActiveCart(undefined, name), false);
});

/**
 * The account carts behind `fetch`, compared and set by revision like the shop does.
 * @param {import('node:test').TestContext} t
 * @param {(state: { collection: ReturnType<typeof account>; revision: number }, save: number) => void} beforeSave
 */
const serve = (t, beforeSave) => {
  const state = { collection: account(), revision: 7, saves: 0 };
  t.mock.method(globalThis, 'fetch', async (/** @type {string} */ _url, /** @type {RequestInit} */ init) => {
    if (init.method !== 'POST')
      return Response.json({ ...structuredClone(state), customerAccountId: 'customer', marketId: 'market' });
    state.saves += 1;
    beforeSave(state, state.saves);
    const { command, expectedRevision } = JSON.parse(String(init.body));
    if (expectedRevision !== state.revision) return Response.json({}, { status: 409 });
    state.collection = command.collection;
    state.revision += 1;
    return Response.json({ revision: state.revision });
  });
  return state;
};

test('a save of the page during the removal is kept, and only the draft goes', async (t) => {
  const state = serve(t, (current, save) => {
    if (save > 1) return;
    current.collection.carts[2] = cart('own', 'Moje', 9);
    current.revision += 1;
  });
  assert.equal(await removeDraft({ name, original: 'own' }), 200);
  assert.equal(state.saves, 2);
  assert.deepEqual(state.collection, {
    activeCartId: 'own',
    carts: [cart('default', 'Výchozí košík'), cart('own', 'Moje', 9)],
  });
});

test('a cart the customer selected meanwhile stays selected', async (t) => {
  const state = serve(t, (current, save) => {
    if (save > 1) return;
    current.collection.activeCartId = 'default';
    current.revision += 1;
  });
  assert.equal(await removeDraft({ name, original: 'own' }), 200);
  assert.equal(state.collection.activeCartId, 'default');
});

test('a conflict that does not end is reported and removes nothing', async (t) => {
  const state = serve(t, (current) => {
    current.revision += 1;
  });
  assert.equal(await removeDraft({ name, original: 'own' }), 409);
  assert.equal(state.saves, 5);
  assert.deepEqual(state.collection, account());
});

test('any other refusal is reported at once, and an absent draft is an error', async (t) => {
  const fetched = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 503 }));
  assert.equal(await removeDraft({ name, original: 'own' }), 503);
  assert.equal(fetched.mock.callCount(), 1);
  fetched.mock.restore();
  const state = serve(t, () => {});
  await assert.rejects(removeDraft({ name: 'AKROS-E2E-other', original: 'own' }), /absent/u);
  assert.equal(state.saves, 0);
});

test('the removal runs in the page on its own', async (t) => {
  const state = serve(t, () => {});
  const inPage = new Function(`return (${removeDraft.toString()})(...arguments)`);
  assert.equal(await inPage({ name, original: 'own' }), 200);
  assert.equal(state.collection.carts.length, 2);
});
