import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { headlines, htmlOf, markdownOf } from './report.ts';
import type { HomeMiss } from './clock.ts';
import { visit as open } from './clock.ts';
import type { Sample } from './verdict.ts';
import { asksDocumentEnd, AUDIENCES, importState, notShown, roundsOf, rowsOf, tooSlow } from './verdict.ts';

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

const ADDRESS = 'https://shop.test/cs/vyhledavani?q=tajne-slovo';
interface FakePage {
  /** Milliseconds after the navigation began; 0 is the browser's own word for not yet, null a page without the entry. */
  end: number | null;
  /** Where the page is by now, when it moved without a new document. */
  href?: string;
  requests?: readonly string[];
  shown: number | null;
}

/** The clock's own reading code on a made-up page: no browser, the browser's timing entries as they would be. */
const readFake = async (page: FakePage, withDocumentEnd = true) => {
  const began = performance.now();
  const navigation = { name: ADDRESS, responseEnd: page.end ? began + page.end : 0, responseStart: began + 200 };
  const resources = (page.requests ?? []).map((name) => ({ decodedBodySize: 10, name, transferSize: 10 }));
  const akrosPageClock = {
    settled: page.shown !== null,
    shownAt: page.shown === null ? null : performance.timeOrigin + began + page.shown,
  };
  const globals = {
    document: { readyState: 'complete' },
    location: { href: page.href ?? ADDRESS },
    window: { akrosPageClock },
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  const read = mock.method(performance, 'getEntriesByType', (type: string) =>
    type === 'navigation' ? (page.end === null ? [] : [navigation]) : resources,
  );
  const calls: string[] = [];
  try {
    const visited = await open(
      {
        evaluate: async (work, timeoutMs) => {
          calls.push('evaluate');
          return await work(timeoutMs);
        },
        goto: async () => {
          calls.push('goto');
        },
      },
      ADDRESS,
      300,
      withDocumentEnd,
    );
    return { calls, reads: read.mock.callCount(), visited };
  } finally {
    read.mock.restore();
    for (const name of Object.keys(globals)) {
      Reflect.deleteProperty(globalThis, name);
    }
  }
};
/** The two clocks of a computer may differ by a moment. */
const isNear = (ms: number | null | undefined, expected: number) =>
  assert.ok(Math.abs((ms ?? Infinity) - expected) < 60, `${String(ms)} ms, expected about ${expected}`);

void test('the end of the document stands beside the other times, whichever came first', async () => {
  const shownLast = await readFake({ end: 250, shown: 900 });
  isNear(shownLast.visited.firstByteMs, 200);
  isNear(shownLast.visited.documentEndMs, 250);
  isNear(shownLast.visited.shownMs, 900);

  const endedLast = await readFake({ end: 950, shown: 300 });
  isNear(endedLast.visited.firstByteMs, 200);
  isNear(endedLast.visited.documentEndMs, 950);
  isNear(endedLast.visited.shownMs, 300);
});

void test('the end of the document is unknown when it has none or the page moved on', async () => {
  const endless = await readFake({ end: 0, shown: 300 });
  assert.equal(endless.visited.documentEndMs, null);
  isNear(endless.visited.shownMs, 300);

  const moved = await readFake({ end: 250, href: 'https://shop.test/cs/jinam', shown: 300 });
  assert.equal(moved.visited.documentEndMs, null);
  isNear(moved.visited.shownMs, 300);
});

void test('a response still arriving is told from one without a time, and an older one is never 0', async () => {
  const unfinished = await readFake({ end: 0, shown: 300 });
  assert.deepEqual([unfinished.visited.documentEndMs, unfinished.visited.documentUnfinished], [null, true]);
  for (const page of [
    { end: null, shown: 300 },
    { end: -40, shown: 300 },
    { end: 0, href: 'https://shop.test/cs/jinam', shown: 300 },
  ]) {
    const { visited } = await readFake(page);
    assert.equal(visited.documentEndMs, null);
    assert.ok(!('documentUnfinished' in visited));
    isNear(visited.shownMs, 300);
  }
  // Ended only after the content was there: the plain time, not "unfinished".
  const ended = await readFake({ end: 950, shown: 300 });
  isNear(ended.visited.documentEndMs, 950);
  assert.ok(!('documentUnfinished' in ended.visited));
});

/** The same page read without the new time and with it. */
const assertSameVisit = async (shown: number | null) => {
  const page = { end: 250, requests: ['https://shop.test/a.js', `${ADDRESS}&_rsc=1`], shown };
  const plain = await readFake(page, false);
  const timed = await readFake(page);
  assert.deepEqual(Object.keys(plain.visited).toSorted(), ['firstByteMs', 'requests', 'shownMs']);
  assert.equal(plain.visited.requests, 3);
  assert.equal(timed.visited.requests, 3);
  assert.deepEqual([timed.calls, timed.reads], [plain.calls, plain.reads]);
  assert.equal(plain.visited.shownMs === null, shown === null);
  assert.equal(timed.visited.shownMs === null, shown === null);
  assert.doesNotMatch(JSON.stringify(timed.visited), /shop|tajne|rsc/u);
};

void test('a visit asks the browser for nothing more and keeps its failure', async () => {
  await assertSameVisit(300);
  await assertSameVisit(null);
});

const listVisit = (times: Pick<Sample, 'documentEndMs' | 'shownMs'>, round: number): Sample => ({
  audience: 'customer',
  firstByteMs: 200,
  layout: 'mobile',
  openedFirst: false,
  page: 'search',
  requests: 3,
  round,
  visit: 'repeat',
  ...times,
});

void test('a list fetched again meanwhile changes no time, and the report draws nothing from the order', async () => {
  // The browser lists a request only once it has ended, so one under way cannot be told from none.
  const underWay = await readFake({ end: 250, shown: 900 });
  const ended = await readFake({ end: 250, requests: [`${ADDRESS}&_rsc=1`], shown: 900 });
  isNear(underWay.visited.documentEndMs, 250);
  isNear(ended.visited.documentEndMs, 250);

  const times = [
    { documentEndMs: 4900, shownMs: 900 },
    { documentEndMs: 250, shownMs: 5000 },
    { documentEndMs: null, shownMs: null },
  ];
  const rows = rowsOf('customer', times.map(listVisit));
  const text = markdownOf({ ...summary([1, 1, 1]), rows });
  const lists = text.slice(text.indexOf('### Document times'));
  assert.ok(
    lists.includes(
      '| mobile | repeat | 0.20 s / 0.20 s / 0.20 s | 4.90 s / 0.25 s / unknown | 0.90 s / 5.00 s / not shown |',
    ),
  );
  assert.doesNotMatch(lists, /browser|server|network|before|after|because|late/iu);

  // The same visits without the new time: every word and verdict there was stays.
  const bare = rowsOf(
    'customer',
    times.map(({ shownMs }, round) => listVisit({ shownMs }, round)),
  );
  const before = markdownOf({ ...summary([1, 1, 1]), rows: bare });
  assert.equal(text.slice(0, text.indexOf('###')), before.slice(0, before.indexOf('###')));
  assert.equal(htmlOf({ ...summary([1, 1, 1]), rows }), htmlOf({ ...summary([1, 1, 1]), rows: bare }));
  assert.deepEqual([tooSlow(rows), notShown(rows)], [tooSlow(bare), notShown(bare)]);
});

void test('a signed-in product and cart show the end of their document and keep every verdict', async () => {
  const pages = [
    { end: 1450, shown: 2770 },
    { end: 0, shown: 900 },
    { end: null, shown: 4680 },
  ];
  const rowsWith = async (withDocumentEnd: boolean) => {
    const samples: Sample[] = [];
    for (const page of ['product', 'cart'] as const)
      for (const visit of ['first', 'repeat'] as const)
        for (const [round, fake] of pages.entries()) {
          const { visited } = await readFake(fake, withDocumentEnd);
          // The two readings differ by the computer's own moments; the verdicts must not.
          samples.push({ ...listVisit({ shownMs: fake.shown }, round), ...visited, page, shownMs: fake.shown, visit });
        }
    return rowsOf('customer', samples);
  };
  const before = await rowsWith(false);
  const after = await rowsWith(true);
  assert.deepEqual(judgedOf(after), judgedOf(before));
  assert.equal(
    htmlOf({ ...summary([1, 1, 1]), rows: after }).length,
    htmlOf({ ...summary([1, 1, 1]), rows: before }).length,
  );
  const text = markdownOf({ ...summary([1, 1, 1]), rows: after });
  const times = text.slice(text.indexOf('### Document times'));
  for (const label of ['Product: price', 'Cart: confirmed total'])
    for (const visit of ['first', 'repeat'])
      assert.match(
        times,
        new RegExp(
          `\\| ${label} \\| mobile \\| ${visit} \\| .* \\| 1\\.4\\d s / unfinished / unknown \\| 2\\.77 s / 0\\.90 s / 4\\.68 s \\|`,
          'u',
        ),
      );
  assert.doesNotMatch(times, /shop\.test|tajne|0\.00 s/u);
});

void test('only signed-in products, carts and repeated lists and a guest’s first home have the plain times', () => {
  const asked = (['guest', 'customer', 'company'] as const).flatMap((audience) =>
    AUDIENCES[audience].pages.flatMap((page) =>
      (['first', 'repeat'] as const)
        .filter((visit) => asksDocumentEnd({ audience, page, visit }))
        .map((visit) => `${audience} ${page} ${visit}`),
    ),
  );
  assert.deepEqual(asked, [
    'guest home first',
    'customer category repeat',
    'customer product first',
    'customer product repeat',
    'customer search repeat',
    'customer cart first',
    'customer cart repeat',
    'company category repeat',
    'company product first',
    'company product repeat',
    'company search repeat',
    'company cart first',
    'company cart repeat',
  ]);
  const otherPages = guest([1, 1, 1]).filter(({ page }) => page !== 'home');
  assert.doesNotMatch(markdownOf({ ...summary([1, 1, 1]), rows: rowsOf('guest', otherPages) }), /Document times/u);
});

/** A guest's homes: the first visits read from made-up pages, every other visit as `guest` has it. */
const guestHomes = async (withDocumentEnd: boolean) => {
  const late = await readFake({ end: 1450, shown: 2770 }, withDocumentEnd);
  const early = await readFake({ end: 2450, shown: 900 }, withDocumentEnd);
  const lost = await readFake({ end: 0, shown: null }, withDocumentEnd);
  const moved = await readFake({ end: 800, href: 'https://shop.test/cs/jinam', shown: 2060 }, withDocumentEnd);
  const read = { desktop: [late, early, lost], mobile: [moved, late, early] };
  const samples = guest([1, 1, 1]).map((sample) =>
    sample.page === 'home' && sample.visit === 'first'
      ? { ...sample, ...read[sample.layout][sample.round]?.visited }
      : sample,
  );
  const visits = [late, early, lost, moved];
  return { asked: visits.map(({ calls, reads }) => ({ calls, reads })), rows: rowsOf('guest', samples), visits };
};
const judgedOf = (rows: ReturnType<typeof rowsOf>) => ({
  notShown: notShown(rows),
  requests: rows.map(({ requests }) => requests),
  tooSlow: tooSlow(rows).length,
  verdicts: rows.map(({ verdict }) => verdict),
});

void test('a guest’s first home gains the end of its document and nothing else changes', async () => {
  const before = await guestHomes(false);
  const after = await guestHomes(true);
  const [late, early, lost, moved] = after.visits.map(({ visited }) => visited.documentEndMs);
  isNear(late, 1450);
  isNear(early, 2450);
  assert.deepEqual([lost, moved], [null, null]);

  assert.deepEqual(after.asked, before.asked);
  assert.deepEqual(judgedOf(after.rows), judgedOf(before.rows));
  assert.equal(notShown(after.rows).length, 1);
  assert.equal(tooSlow(after.rows).length, 2);

  const text = markdownOf({ ...summary([1, 1, 1]), rows: after.rows });
  const times = text.slice(text.indexOf('### Document times'));
  assert.match(times, /\| desktop \| first \| .* \| 1\.4\d s \/ 2\.4\d s \/ unfinished \| .* \/ not shown \|/u);
  assert.match(times, /\| mobile \| first \| .* \| unknown \/ 1\.4\d s \/ 2\.4\d s \|/u);
  assert.doesNotMatch(times, /shop\.test|tajne|jinam|browser|server|network|because/iu);
});
