import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftName, isOldDraft, withoutOldDrafts } from '../lib/draft-name.ts';

const now = Date.UTC(2026, 11, 31, 6);
/** @param {number} count */
const minutes = (count) => count * 60_000;
const token = '0123abcdef';
/**
 * @param {string} id
 * @param {string} name
 */
const cart = (id, name) => ({ id, name, cart: { lines: [], version: 3 } });

test('a draft is old after an hour, not before', () => {
  assert.equal(isOldDraft(draftName(token, now - minutes(61)), now), true);
  assert.equal(isOldDraft(draftName(token, now - minutes(60)), now), false);
  assert.equal(isOldDraft(draftName(token, now), now), false);
  assert.equal(isOldDraft(draftName(token, now + minutes(61)), now), false);
});

test('a draft from before names carried a time is old', () => {
  assert.equal(isOldDraft(`AKROS-E2E-${token}`, now), true);
});

test('a name that is not exactly one of ours is never old', () => {
  const old = draftName(token, now - minutes(600));
  for (const name of [
    'Výchozí košík',
    'Komisní košík',
    'AKROS-E2E-',
    'AKROS-E2E-nákup',
    `${old} 2`,
    ` ${old}`,
    `x${old}`,
    old.toLowerCase(),
    `AKROS-E2E-${token} TEST`,
    `AKROS-E2E-${token.toUpperCase()}`,
  ])
    assert.equal(isOldDraft(name, now), false, name);
});

test('only old drafts go; order, contents and the active cart stay', () => {
  const fresh = draftName(token, now - minutes(5));
  const collection = {
    activeCartId: 'b',
    carts: [cart('default', 'Výchozí košík'), cart('old', `AKROS-E2E-${token}`), cart('b', 'Moje'), cart('new', fresh)],
    lastGuestMerge: 'kept',
  };
  const [first, , own, running] = collection.carts;
  assert.deepEqual(withoutOldDrafts(collection, now), { ...collection, carts: [first, own, running] });
  assert.equal(withoutOldDrafts({ ...collection, activeCartId: 'old' }, now)?.activeCartId, 'default');
});

test('an account without old drafts is not saved, and the last cart is never removed', () => {
  assert.equal(withoutOldDrafts({ activeCartId: 'a', carts: [cart('a', 'Moje')] }, now), null);
  assert.throws(() => withoutOldDrafts({ activeCartId: 'a', carts: [cart('a', `AKROS-E2E-${token}`)] }, now));
});
