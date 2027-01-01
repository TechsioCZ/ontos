import assert from 'node:assert/strict';
import { test } from 'node:test';
import { headlines, htmlOf, markdownOf } from './report.ts';
import type { HomeMiss } from './clock.ts';
import type { Sample } from './verdict.ts';
import { AUDIENCES, importState, notShown, roundsOf, rowsOf, tooSlow } from './verdict.ts';

/** Every guest page in every layout and visit at one second, except product, desktop, first visit. */
const guest = (product: (number | null)[]): Sample[] =>
  AUDIENCES.guest.pages.flatMap((page) =>
    (['desktop', 'mobile'] as const).flatMap((layout) =>
      (['first', 'repeat'] as const).flatMap((visit) =>
        (page === 'product' && layout === 'desktop' && visit === 'first' ? product : [1_000, 1_000, 1_000]).map(
          (shownMs, round): Sample => ({
            audience: 'guest',
            page,
            layout,
            visit,
            round,
            openedFirst: round % 2 === 0,
            shownMs,
            firstByteMs: 200,
            requests: 40,
          }),
        ),
      ),
    ),
  );
const productRow = (product: (number | null)[]) =>
  rowsOf('guest', guest(product)).find(
    ({ layout, page, visit }) => page === 'product' && layout === 'desktop' && visit === 'first',
  );
const summary = (product: (number | null)[]) => ({
  functional: { failed: 0, passed: 28 },
  importRunning: 'unknown' as const,
  rows: rowsOf('guest', guest(product)),
  unmeasured: ['customer' as const],
});

test('the middle visit decides, exactly at the owner’s limit', () => {
  assert.equal(productRow([2_000, 2_000, 9_000])?.verdict, 'outlier');
  assert.equal(productRow([2_001, 2_001, 100])?.verdict, 'slow');
  assert.equal(productRow([1_500, 1_900, 2_000])?.verdict, 'ok');
});

test('one slow visit is marked but does not fail the time rule', () => {
  assert.deepEqual(tooSlow(rowsOf('guest', guest([5_100, 1_200, 1_300]))), []);
  assert.match(
    markdownOf(summary([5_100, 1_200, 1_300])),
    /5\.10 s\* \/ 1\.20 s \/ 1\.30 s\*.*single visit above 2 s/u,
  );
});

test('a slow page fails the time and leaves the functional result alone', () => {
  const lines = headlines(summary([5_100, 5_000, 1_300]));
  assert.equal(lines[0], 'Functional result: PASS: 28 passed, 0 failed');
  assert.equal(lines[1], 'Page times: FAIL: 1 of 24 above 2 s or not measured');
  assert.deepEqual(notShown(rowsOf('guest', guest([5_100, 5_000, 1_300]))), []);
  assert.match(htmlOf(summary([5_100, 5_000, 1_300])), /<tr class="slow">.*ABOVE 2 s/u);
});

test('content that never appeared is a functional failure and counts as the slowest visit', () => {
  assert.equal(notShown(rowsOf('guest', guest([null, 1_000, 1_000]))).length, 1);
  assert.equal(productRow([null, 1_000, 1_000])?.verdict, 'outlier');
  assert.equal(productRow([null, null, 1_000])?.verdict, 'slow');
});

/** The guest's mobile home, repeat visit, never shown in its first round. */
const lostHome = (miss?: HomeMiss) =>
  guest([1_000, 1_000, 1_000]).map((sample): Sample =>
    sample.page === 'home' && sample.layout === 'mobile' && sample.visit === 'repeat' && sample.round === 0
      ? { ...sample, shownMs: null, ...(miss && { miss }) }
      : sample,
  );
const counts = { cards: 16, hidden: 0, priced: 0, replaced: 0, unavailable: 0, waiting: 0 };
const HOME = 'Home: prices of the featured products, mobile, repeat visit';

test('a home that was not shown says why, in closed words and counts', () => {
  for (const [miss, reason] of [
    [
      { ...counts, cards: 0, reason: 'no-cards' },
      'no cards: 0 cards, 0 priced, 0 unavailable, 0 hidden, 0 waiting, 0 replaced',
    ],
    [
      { ...counts, reason: 'price-unavailable', unavailable: 16 },
      'prices unavailable: 16 cards, 0 priced, 16 unavailable, 0 hidden, 0 waiting, 0 replaced',
    ],
    [undefined, 'unknown'],
  ] as const) {
    const rows = rowsOf('guest', lostHome(miss));
    assert.deepEqual(notShown(rows), [`${HOME} (${reason})`]);
    assert.ok(markdownOf({ ...summary([1, 1, 1]), rows }).includes(`not shown* (${reason}) / 1.00 s / 1.00 s*`));
    assert.ok(htmlOf({ ...summary([1, 1, 1]), rows }).includes(`not shown* (${reason})`));
    assert.equal(rows.find(({ samples }) => samples.some(({ shownMs }) => shownMs === null))?.verdict, 'outlier');
    assert.deepEqual(tooSlow(rows), []);
  }
});

test('a shown home and every other page read as before', () => {
  assert.deepEqual(notShown(rowsOf('guest', guest([null, 1_000, 1_000]))), ['Product: price, desktop, first visit']);
  assert.match(markdownOf(summary([null, 1_000, 1_000])), /\| not shown\* \/ 1\.00 s \/ 1\.00 s\* \|/u);
  assert.doesNotMatch(markdownOf(summary([1_000, 1_000, 1_000])), /unknown:|cards/u);
});

test('a page nobody measured never passes', () => {
  assert.equal(tooSlow(rowsOf('customer', [])).length, 32);
  assert.ok(headlines({ ...summary([1, 1, 1]), rows: [] }).includes('Page times: NOT MEASURED'));
  assert.ok(headlines(summary([1, 1, 1])).includes('Signed in (B2C): not measured in this run'));
});

test('settings are refused rather than guessed', () => {
  assert.equal(importState(undefined), 'unknown');
  assert.equal(importState('yes'), 'yes');
  assert.throws(() => importState('maybe'));
  assert.equal(roundsOf(undefined), 3);
  for (const rounds of ['0', '2', 'x']) assert.throws(() => roundsOf(rounds));
});
