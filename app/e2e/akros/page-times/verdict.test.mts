import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { headlines, htmlOf, markdownOf } from './report.ts';
import type { CategoryMiss, HomeMiss } from './clock.ts';
import { visit as open } from './clock.ts';
import type { Sample } from './verdict.ts';
import {
  asksDocumentEnd,
  asksParts,
  AUDIENCES,
  importState,
  notMeasured,
  notShown,
  pagePasses,
  roundsOf,
  rowsOf,
} from './verdict.ts';

test('a slow first round still reaches cart and checkout before any extra rounds, without losing visits', () => {
  for (const audience of ['guest', 'customer', 'company'] as const) {
    for (const rounds of [1, 3, 5]) {
      const { first, withGoods, remaining } = pagePasses(audience, rounds);
      assert.deepEqual(withGoods.pages, ['cart', 'checkout']);
      const visits = [first, withGoods, remaining].flatMap(({ pages, fromRound, untilRound }) =>
        Array.from({ length: untilRound - fromRound }, (_, i) =>
          pages.map((page) => `${page}:${fromRound + i}`),
        ).flat(),
      );
      const pages = AUDIENCES[audience].pages;
      assert.deepEqual(
        visits.slice(0, pages.length),
        pages.map((page) => `${page}:0`),
      );
      assert.deepEqual(
        visits.toSorted(),
        pages.flatMap((page) => Array.from({ length: rounds }, (_, i) => `${page}:${i}`)).toSorted(),
      );
    }
  }
});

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
  rounds: 3,
  rows: rowsOf('guest', guest(product)),
  unmeasured: ['customer' as const],
});

test('the middle visit decides, exactly at the owner’s limit', () => {
  assert.equal(productRow([2_000, 2_000, 9_000])?.verdict, 'outlier');
  assert.equal(productRow([2_001, 2_001, 100])?.verdict, 'slow');
  assert.equal(productRow([1_500, 1_900, 2_000])?.verdict, 'ok');
});

void test('one slow visit warns without failing coverage', () => {
  assert.deepEqual(notMeasured(rowsOf('guest', guest([5_100, 1_200, 1_300]))), []);
  assert.match(headlines(summary([5_100, 1_200, 1_300])).join(' '), /WARNING: .*1 more with a single slow visit/u);
  assert.match(
    markdownOf(summary([5_100, 1_200, 1_300])),
    /5\.10 s\* \/ 1\.20 s \/ 1\.30 s\*.*single visit above 2 s/u,
  );
});

void test('a slow median warns without failing coverage or content', () => {
  const result = summary([5_100, 5_000, 1_300]);
  const lines = headlines(result);
  assert.equal(lines[0], 'Functional result: PASS: 28 passed, 0 failed');
  assert.equal(lines[1], 'Page times: WARNING: 1 of 24 medians above 2 s');
  assert.deepEqual(notShown(result.rows), []);
  assert.deepEqual(notMeasured(result.rows), []);
  assert.match(htmlOf(result), /<tr class="slow">.*⚠️ ABOVE 2 s/u);
});

void test('missing content is a functional failure, not a slow visit', () => {
  assert.equal(notShown(rowsOf('guest', guest([null, 1_000, 1_000]))).length, 1);
  assert.equal(productRow([null, 1_000, 1_000])?.verdict, 'not-shown');
  assert.equal(productRow([null, null, 1_000])?.verdict, 'not-shown');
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

void test('a slow page cannot mask a missing price or a missing measurement', () => {
  const samples = lostHome().filter(({ page }) => page !== 'cart');
  const rows = rowsOf(
    'guest',
    samples.map((sample) => (sample.page === 'product' ? { ...sample, shownMs: 2_001 } : sample)),
  );
  const lines = headlines({ ...summary([]), rows, functional: { passed: 27, failed: 1 } });
  assert.equal(notMeasured(rows).length, 4);
  assert.equal(notShown(rows).length, 1);
  assert.ok(lines.includes('Page times: WARNING: 4 of 19 medians above 2 s'));
  assert.ok(lines.includes('Page content: FAIL: 1 not shown'));
  assert.ok(lines.includes('Page coverage: FAIL: 4 not measured'));
});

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
    assert.equal(rows.find(({ samples }) => samples.some(({ shownMs }) => shownMs === null))?.verdict, 'not-shown');
    assert.deepEqual(notMeasured(rows), []);
  }
});

/** The guest's desktop category, repeat visit, never shown in its last round. */
const lostCategory = (miss?: CategoryMiss) =>
  rowsOf(
    'guest',
    guest([1000, 1000, 1000]).map((sample): Sample =>
      sample.page === 'category' && sample.layout === 'desktop' && sample.visit === 'repeat' && sample.round === 2
        ? { ...sample, shownMs: null, ...(miss && { miss }) }
        : sample,
    ),
  );

void test('a category that was not shown says why in one closed word, and no verdict follows it', () => {
  for (const [reason, words] of [
    ['no-ready-cards', 'no cards in a ready list'],
    ['price-not-visible', 'a price absent, empty or hidden'],
    ['no-price', 'no card has a price'],
    ['not-stable', 'prices not yet there for long enough'],
    ['unknown', 'unknown'],
    [undefined, 'unknown'],
  ] as const) {
    const rows = lostCategory(reason && { reason });
    assert.deepEqual(notShown(rows), [`Category: prices, desktop, repeat visit (${words})`]);
    assert.ok(markdownOf({ ...summary([1, 1, 1]), rows }).includes(`1.00 s / not shown* (${words}) |`));
    assert.deepEqual(notMeasured(rows), []);
    assert.deepEqual(
      rows.map(({ medianMs, verdict }) => [medianMs, verdict]),
      lostCategory().map(({ medianMs, verdict }) => [medianMs, verdict]),
    );
  }
});

test('a shown home and every other page read as before', () => {
  assert.deepEqual(notShown(rowsOf('guest', guest([null, 1_000, 1_000]))), ['Product: price, desktop, first visit']);
  assert.match(markdownOf(summary([null, 1_000, 1_000])), /\| not shown\* \/ 1\.00 s \/ 1\.00 s\* \|/u);
  assert.doesNotMatch(markdownOf(summary([1_000, 1_000, 1_000])), /unknown:|cards/u);
});

test('a page nobody measured never passes', () => {
  assert.equal(notMeasured(rowsOf('customer', [])).length, 32);
  const partial = summary([]);
  assert.deepEqual(notMeasured(partial.rows), ['Product: price, desktop, first visit']);
  assert.ok(headlines(partial).includes('Page coverage: FAIL: 1 not measured'));
  assert.ok(headlines({ ...summary([1, 1, 1]), rows: [] }).includes('Page times: NOT MEASURED'));
  assert.ok(headlines(summary([1, 1, 1])).includes('Signed in (B2C): not measured in this run'));
});

const headOf = (samples: readonly Sample[]) =>
  headlines({ ...summary([1, 1, 1]), rows: rowsOf('guest', samples), unmeasured: [] });

void test('a run that was cut short says how many visits it rests on, and no verdict follows it', () => {
  const all = guest([1000, 1000, 1000]);
  const complete = headOf(all);
  assert.doesNotMatch(complete.join('\n'), /visits measured/u);
  const cut = all.filter(({ round }) => round === 0);
  assert.deepEqual(headOf(cut), [...complete, 'Guest: only 24 of 72 visits measured']);
  assert.deepEqual(notMeasured(rowsOf('guest', cut)), []);
});

test('settings are refused rather than guessed', () => {
  assert.equal(importState(undefined), 'unknown');
  assert.equal(importState('yes'), 'yes');
  assert.throws(() => importState('maybe'));
  assert.equal(roundsOf(undefined), 3);
  for (const rounds of ['0', '2', 'x']) assert.throws(() => roundsOf(rounds));
});

const ORIGIN = 'https://shop.test';
const ADDRESS = 'https://shop.test/cs/vyhledavani?q=tajne-slovo';
interface FakePage {
  /** Path and end of an answer; the status is 200 unless it says otherwise, null a browser that does not tell it. */
  answers?: readonly { end: number; from?: number; path: string; status?: number | null }[];
  /** Milliseconds after the navigation began; 0 is the browser's own word for not yet, null a page without the entry. */
  end: number | null;
  /** Where the page is by now, when it moved without a new document. */
  href?: string;
  kind?: 'cart' | 'home' | 'product';
  /** Requests for the page's own address: start, end, status and who made them (the page's script unless said). */
  own?: readonly {
    by?: string;
    end: number;
    /** The first byte; 0 is the browser's own word for withheld. */
    first?: number;
    from: number;
    interim?: number;
    sent?: number;
    status?: number | null;
    suffix?: string;
  }[];
  /** null: the browser lists paints and has none; undefined: it does not list them. */
  paint?: number | null;
  requests?: readonly string[];
  shown: number | null;
  /** Another price is on screen since `seen`, until the page's own has stayed for long enough; null: it never does. */
  unsettled?: { seen: number; until: number | null };
}

/** One after the other: every reading puts its own page in the place of the browser's globals. */
const inTurn = async <Item, Result>(
  items: readonly Item[],
  run: (item: Item, index: number) => Promise<Result>,
  index = 0,
): Promise<Result[]> => {
  const [item] = items.slice(index, index + 1);
  if (item === undefined) {
    return [];
  }
  const result = await run(item, index);
  return [result, ...(await inTurn(items, run, index + 1))];
};

const resourcesOf = (page: FakePage, began: number) => {
  const resources: Record<string, number | string>[] = [
    ...(page.requests ?? []).map((name) => ({ decodedBodySize: 10, name, transferSize: 10 })),
    ...(page.answers ?? []).map(({ end, from, path, status = 200 }) => ({
      decodedBodySize: 10,
      name: `${ORIGIN}${path}`,
      responseEnd: end === 0 ? 0 : began + end,
      ...(from !== undefined && { startTime: from === 0 ? 0 : began + from }),
      ...(status !== null && { responseStatus: status }),
      transferSize: 10,
    })),
  ];
  for (const { by = 'fetch', end, first = 0, from, interim, sent = from, status = 200, suffix = '' } of page.own ??
    []) {
    resources.push({
      decodedBodySize: 10,
      initiatorType: by,
      name: `${ADDRESS}${suffix}`,
      requestStart: sent === 0 ? 0 : began + sent,
      responseEnd: end === 0 ? 0 : began + end,
      responseStart: first === 0 ? 0 : began + first,
      startTime: began + from,
      ...(interim !== undefined && { firstInterimResponseStart: interim === 0 ? 0 : began + interim }),
      ...(status !== null && { responseStatus: status }),
      transferSize: 10,
    });
  }
  return resources;
};

/** The clock's own reading code on a made-up page: no browser, the browser's timing entries as they would be. */
let isReading = false;
const readFake = async (page: FakePage, withDocumentEnd = true, withParts = false) => {
  // It stands in for the browser's own globals, which two readings at a time would leave changed.
  assert.ok(!isReading, 'one reading at a time');
  // The made-up page and the visit share one clock, so a computer that stalls between them moves no time. Every look at
  // it takes 50 ms, so a wait for something that never comes still ends.
  const { timeOrigin } = performance;
  const began = 1000;
  let at = began;
  const look = () => {
    const now = at;
    at += 50;
    return now;
  };
  const navigation = { name: ADDRESS, responseEnd: page.end ? began + page.end : 0, responseStart: began + 200 };
  const resources = resourcesOf(page, began);
  const { paint = null } = page;
  const paints = paint === null ? [] : [{ name: 'first-contentful-paint', startTime: began + paint }];
  const akrosPageClock = {
    kind: page.kind,
    get settled() {
      const { until } = page.unsettled ?? { until: 0 };
      return page.shown !== null && until !== null && at - began >= until;
    },
    get shownAt() {
      const shown = this.settled ? page.shown : (page.unsettled?.seen ?? null);
      return shown === null ? null : timeOrigin + began + shown;
    },
  };
  const globals = {
    document: { readyState: 'complete' },
    location: { href: page.href ?? ADDRESS },
    PerformanceObserver: { supportedEntryTypes: page.paint === undefined ? [] : ['paint'] },
    window: { akrosPageClock },
  };
  const { PerformanceObserver: realObserver } = globalThis;
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  const lists = new Map<string, readonly object[]>([
    ['navigation', page.end === null ? [] : [navigation]],
    ['paint', paints],
    ['resource', resources],
  ]);
  const read = mock.method(performance, 'getEntriesByType', (type: string) => lists.get(type));
  const now = mock.method(performance, 'now', look);
  const date = mock.method(Date, 'now', () => timeOrigin + look());
  const calls: string[] = [];
  isReading = true;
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
      withParts,
    );
    return { calls, reads: read.mock.callCount(), visited };
  } finally {
    date.mock.restore();
    now.mock.restore();
    read.mock.restore();
    for (const name of Object.keys(globals)) {
      Reflect.deleteProperty(globalThis, name);
    }
    globalThis.PerformanceObserver = realObserver;
    isReading = false;
  }
};
/** The two clocks of a computer may differ by a moment. */
const isNear = (ms: number | null | undefined, expected: number) =>
  assert.ok(Math.abs((ms ?? Infinity) - expected) < 60, `${String(ms)} ms, expected about ${expected}`);

void test('a price that has not stayed yet is neither a time nor the end of the wait', async () => {
  // Just before the visit gives up after 300 ms, so only one that waits finds it.
  const settling = await readFake({ end: 90, shown: 120, unsettled: { seen: 20, until: 290 } });
  isNear(settling.visited.shownMs, 120);
  const restless = await readFake({ end: 90, shown: 120, unsettled: { seen: 20, until: null } });
  assert.equal(restless.visited.shownMs, null);
  // It would stay in the end, but long after the visit had to give up.
  const late = await readFake({ end: 90, shown: 120, unsettled: { seen: 20, until: 600 } });
  assert.equal(late.visited.shownMs, null);
});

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
  assert.deepEqual([notMeasured(rows), notShown(rows)], [notMeasured(bare), notShown(bare)]);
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

void test('only signed-in homes, products, carts and repeated lists and a guest’s first home have the plain times', () => {
  const asked = (['guest', 'customer', 'company'] as const).flatMap((audience) =>
    AUDIENCES[audience].pages.flatMap((page) =>
      (['first', 'repeat'] as const)
        .filter((visit) => asksDocumentEnd({ audience, page, visit }))
        .map((visit) => `${audience} ${page} ${visit}`),
    ),
  );
  assert.deepEqual(asked, [
    'guest home first',
    'customer home first',
    'customer home repeat',
    'customer category repeat',
    'customer product first',
    'customer product repeat',
    'customer search repeat',
    'customer cart first',
    'customer cart repeat',
    'company home first',
    'company home repeat',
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
  notMeasured: notMeasured(rows).length,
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
  assert.equal(notMeasured(after.rows).length, 0);
  assert.equal(after.rows.filter(({ verdict }) => verdict === 'slow').length, 1);

  const text = markdownOf({ ...summary([1, 1, 1]), rows: after.rows });
  const times = text.slice(text.indexOf('### Document times'));
  assert.match(times, /\| desktop \| first \| .* \| 1\.4\d s \/ 2\.4\d s \/ unfinished \| .* \/ not shown \|/u);
  assert.match(times, /\| mobile \| first \| .* \| unknown \/ 1\.4\d s \/ 2\.4\d s \|/u);
  assert.doesNotMatch(times, /shop\.test|tajne|jinam|browser|server|network|because/iu);
});

const partsOf = (rows: ReturnType<typeof rowsOf>) => {
  const text = markdownOf({ ...summary([1, 1, 1]), rows });
  return text.slice(text.search(/### (?:Home|Product|Cart) parts/u));
};
const ACCOUNT = '/api/ontos/account';
const CARTS = '/api/ontos/carts';
const CHECK = '/api/ontos/cart';
const NOTHING = { ended: 0, failed: 0, firstMs: null, lastMs: null, startMs: null, unclear: 0 };

void test('a cart tells a late sign-in answer from late carts and from totals asked for again', async () => {
  const cartOf = async (answers: FakePage['answers']) => {
    const { visited } = await readFake({ answers, end: 250, kind: 'cart', shown: 900 }, false, true);
    const { cartAnswers = null } = visited;
    assert.ok(cartAnswers !== null && cartAnswers !== 'incomplete');
    isNear(visited.shownMs, 900);
    return cartAnswers;
  };
  const lateAccount = await cartOf([
    { end: 400, path: CARTS },
    { end: 3900, path: ACCOUNT },
  ]);
  isNear(lateAccount.account.lastMs, 3900);
  isNear(lateAccount.carts.lastMs, 400);
  assert.deepEqual(lateAccount.checks, NOTHING);

  const lateCarts = await cartOf([
    { end: 300, path: ACCOUNT },
    { end: 4400, path: `${CARTS}?x=1` },
  ]);
  isNear(lateCarts.account.lastMs, 300);
  isNear(lateCarts.carts.lastMs, 4400);

  const again = await cartOf([
    { end: 300, path: ACCOUNT },
    { end: 900, path: CARTS },
    { end: 1500, path: CHECK },
    { end: 3800, path: CHECK },
    { end: 700, path: `${ACCOUNT}/profile` },
    { end: 800, path: `${CHECK}/import` },
  ]);
  assert.deepEqual([again.account.ended, again.carts.ended, again.checks.ended], [1, 1, 2]);
  isNear(again.checks.firstMs, 1500);
  isNear(again.checks.lastMs, 3800);
});

const startsOf = async (answers: FakePage['answers'], more: Partial<FakePage> = {}) => {
  const { visited } = await readFake({ answers, end: 250, kind: 'cart', shown: 900, ...more }, false, true);
  const { cartAnswers = null } = visited;
  assert.ok(cartAnswers !== null && cartAnswers !== 'incomplete');
  return cartAnswers;
};

void test('a cart tells requests that overlap from one sent after the other, and no other start', async () => {
  const overlapping = await startsOf([
    { end: 840, from: 300, path: ACCOUNT },
    { end: 1400, from: 310, path: CARTS },
  ]);
  isNear(overlapping.account.startMs, 300);
  isNear(overlapping.carts.startMs, 310);
  const sequential = await startsOf([
    { end: 840, from: 300, path: ACCOUNT },
    { end: 1400, from: 860, path: CARTS },
  ]);
  isNear(sequential.carts.startMs, 860);
  // The ends alone cannot tell the two apart.
  isNear(overlapping.carts.lastMs, 1400);
  isNear(sequential.carts.lastMs, 1400);

  const one = { end: 840, from: 300, path: CARTS };
  const refused = [
    [one, { end: 1400, from: 900, path: CARTS }],
    [one, { ...one, status: 503 }],
    [{ ...one, status: 401 }],
    [{ ...one, status: null }],
    [{ ...one, end: 0 }],
    [{ ...one, from: 0 }],
    [{ ...one, from: 900 }],
    [{ ...one, from: -40 }],
    [{ end: 840, path: CARTS }],
  ];
  const starts = await inTurn(refused, async (answers) => {
    const { carts } = await startsOf(answers);
    return carts.startMs;
  });
  assert.deepEqual(
    starts,
    refused.map(() => null),
  );
  const moved = await startsOf([one], { href: `${ORIGIN}/cs/jinam` });
  assert.equal(moved.carts.startMs, null);
  isNear(moved.carts.lastMs, 840);
});

void test('a cart part that failed, has no end or no status is never a time', async () => {
  const { visited } = await readFake(
    {
      answers: [
        { end: 300, path: ACCOUNT, status: 503 },
        { end: 350, path: ACCOUNT, status: 0 },
        { end: 0, path: CARTS },
        { end: 400, path: CHECK, status: null },
        { end: -40, path: CHECK },
      ],
      end: 250,
      kind: 'cart',
      shown: 900,
    },
    false,
    true,
  );
  assert.deepEqual(visited.cartAnswers, {
    account: { ...NOTHING, failed: 2 },
    carts: { ...NOTHING, unclear: 1 },
    checks: { ...NOTHING, ended: 1, unclear: 1 },
  });
  const full = await readFake(
    { answers: Array.from({ length: 5000 }, () => ({ end: 300, path: CHECK })), end: 250, kind: 'cart', shown: 900 },
    false,
    true,
  );
  assert.equal(full.visited.cartAnswers, 'incomplete');
  const unreadable = await readFake(
    { answers: [{ end: 300, path: CHECK }], end: 250, href: 'nowhere', kind: 'cart', shown: 900 },
    false,
    true,
  );
  assert.equal(unreadable.visited.cartAnswers, null);
  isNear(unreadable.visited.shownMs, 900);
});

const paintOf = async (paint?: number | null) => {
  const { visited } = await readFake({ end: 250, kind: 'home', paint, shown: 900 }, false, true);
  return visited.firstPaintMs;
};

void test('the first paint of a home is a time, none or unsupported, never 0', async () => {
  const painted = await paintOf(600);
  assert.ok(painted !== undefined && painted !== 'none' && painted !== 'unsupported');
  isNear(painted, 600);
  assert.equal(await paintOf(null), 'none');
  assert.equal(await paintOf(), 'unsupported');
  assert.equal(await paintOf(-40), null);
});

void test('a signed-in home tells its document’s end and first paint apart from its prices, and no verdict follows', async () => {
  const fakes: FakePage[] = [
    { end: 7400, kind: 'home', paint: 600, shown: 7630 },
    { end: 0, kind: 'home', paint: null, shown: 2040 },
    { end: 800, href: 'https://shop.test/cs/jinam', kind: 'home', shown: null },
  ];
  const visitsWith = async (split: boolean) => await inTurn(fakes, async (fake) => await readFake(fake, split, split));
  const rowsWith = (visits: Awaited<ReturnType<typeof visitsWith>>) =>
    rowsOf(
      'customer',
      visits.flatMap(({ visited }, round) =>
        (['first', 'repeat'] as const).map((visit): Sample => {
          const shownMs = fakes[round]?.shown ?? null;
          // The two readings differ by the computer's own moments; the verdicts must not.
          return { ...listVisit({ shownMs }, round), ...visited, firstByteMs: 200, page: 'home', shownMs, visit };
        }),
      ),
    );
  const plain = await visitsWith(false);
  const split = await visitsWith(true);
  const askedOf = (visits: typeof plain) => visits.map(({ calls, reads }) => ({ calls, reads }));
  assert.deepEqual(askedOf(split), askedOf(plain));
  const before = rowsWith(plain);
  const after = rowsWith(split);
  assert.deepEqual(judgedOf(after), judgedOf(before));
  const wordsOf = (rows: typeof after) => markdownOf({ ...summary([1, 1, 1]), rows });
  assert.equal(wordsOf(after).split('### Document times')[0], wordsOf(before).split('### Document times')[0]);
  assert.equal(htmlOf({ ...summary([1, 1, 1]), rows: after }), htmlOf({ ...summary([1, 1, 1]), rows: before }));
  for (const visit of ['first', 'repeat']) {
    const shown = String.raw`7\.63 s / 2\.04 s / not shown \|`;
    const named = String.raw`\| Home: prices of the featured products \| mobile \| ${visit}`;
    assert.match(wordsOf(after), new RegExp(`${named} .* \\| 7\\.4\\d s / unfinished / unknown \\| ${shown}`, 'u'));
    const painted = String.raw`\| mobile \| ${visit} \| 0\.6\d s / none / unsupported \| ${shown}`;
    assert.match(partsOf(after), new RegExp(painted, 'u'));
  }
  assert.doesNotMatch(partsOf(after), /shop\.test|tajne|jinam|request|0\.00 s/u);
  assert.match(partsOf(before), /unknown \/ unknown \/ unknown/u);
});

void test('the parts are asked for with nothing more, and only where they belong', async () => {
  const page: FakePage = { answers: [{ end: 300, path: CHECK }], end: 250, kind: 'cart', shown: 900 };
  const plain = await readFake(page, false);
  const timed = await readFake(page, false, true);
  assert.deepEqual([timed.calls, timed.reads], [plain.calls, plain.reads]);
  assert.deepEqual(Object.keys(plain.visited).toSorted(), ['firstByteMs', 'requests', 'shownMs']);
  assert.equal(timed.visited.requests, plain.visited.requests);
  assert.doesNotMatch(JSON.stringify(timed.visited), /shop|api|ontos/u);
  const asked = (['guest', 'customer', 'company'] as const).flatMap((audience) =>
    AUDIENCES[audience].pages
      .filter((name) => asksParts({ audience, page: name }))
      .map((name) => `${audience} ${name}`),
  );
  assert.deepEqual(asked, [
    'guest home',
    'customer home',
    'customer product',
    'customer cart',
    'company home',
    'company product',
    'company cart',
  ]);
});

void test('the report shows the parts and keeps every other word and verdict', async () => {
  const fakes: FakePage[] = [
    {
      answers: [
        { end: 300, from: 210, path: CARTS },
        { end: 3900, from: 220, path: ACCOUNT },
      ],
      end: 250,
      kind: 'cart',
      shown: 4460,
    },
    {
      answers: [
        { end: 300, path: ACCOUNT },
        { end: 900, path: CARTS },
        { end: 1500, path: CHECK },
        { end: 3800, path: CHECK },
      ],
      end: 250,
      kind: 'cart',
      shown: 3940,
    },
    {
      answers: [
        { end: 300, path: ACCOUNT, status: 503 },
        { end: 0, path: CARTS },
      ],
      end: 250,
      kind: 'cart',
      shown: null,
    },
  ];
  const samplesWith = async (withParts: boolean) => {
    const samples = await inTurn(fakes, async (fake, round): Promise<Sample> => {
      const { visited } = await readFake(fake, true, withParts);
      const { cartAnswers } = visited;
      return { ...listVisit({ documentEndMs: 250, shownMs: fake.shown }, round), cartAnswers, page: 'cart' };
    });
    return rowsOf('customer', samples);
  };
  const before = await samplesWith(false);
  const after = await samplesWith(true);
  assert.deepEqual(judgedOf(after), judgedOf(before));
  const wordsOf = (rows: ReturnType<typeof rowsOf>) => markdownOf({ ...summary([1, 1, 1]), rows });
  assert.equal(wordsOf(after).split('### Cart parts')[0], wordsOf(before).split('### Cart parts')[0]);
  assert.equal(htmlOf({ ...summary([1, 1, 1]), rows: after }), htmlOf({ ...summary([1, 1, 1]), rows: before }));
  const line =
    partsOf(after)
      .split('\n')
      .find((text) => text.includes('| mobile | repeat |')) ?? '';
  const cells = line.split(' | ').map((cell) => cell.replaceAll(/(?<tenth>\d\.\d)\d s/gu, '$<tenth> s'));
  assert.deepEqual(cells.slice(3, 9), [
    '0.2 s / unknown / unknown',
    '3.9 s / 0.3 s / none listed, 1 failed',
    '0.2 s / unknown / unknown',
    '0.3 s / 0.9 s / none listed, 1 unclear',
    'unknown / unknown / unknown',
    'none listed / 2× 1.5 s to 3.8 s / none listed',
  ]);
  assert.doesNotMatch(partsOf(after), /shop\.test|api|ontos|0\.00 s/u);
  assert.match(partsOf(before), /unknown \/ unknown \/ unknown/u);
  assert.match(partsOf(after), /one listed does not prove that only one was\. Not the time the server took\./u);
});

const LATE_START = { end: 250, kind: 'product', own: [{ end: 4000, from: 3500 }], shown: 4050 } as const;
const SLOW_REPLY = { end: 250, kind: 'product', own: [{ end: 4000, from: 300 }], shown: 4050 } as const;
const LATE_DISPLAY = { end: 250, kind: 'product', own: [{ end: 900, from: 300 }], shown: 4050 } as const;
const callOf = async (page: FakePage) => {
  const { visited } = await readFake(page, false, true);
  isNear(visited.shownMs, page.shown ?? 0);
  return visited.pricingCall;
};
const readableCallOf = async (page: FakePage) => {
  const call = (await callOf(page)) ?? null;
  assert.ok(call !== null && call !== 'incomplete');
  return call;
};

void test('a product tells a late price request from a slow reply and from a late display', async () => {
  const cases = [
    [LATE_START, 3500, 4000],
    [SLOW_REPLY, 300, 4000],
    [LATE_DISPLAY, 300, 900],
  ] as const;
  await inTurn(cases, async ([page, from, end]) => {
    const call = await readableCallOf(page);
    assert.deepEqual([call.listed, call.failed, call.unclear], [1, 0, 0]);
    isNear(call.startMs, from);
    isNear(call.endMs, end);
  });
});

void test('only the page’s own price request counts', async () => {
  const other = [
    { end: 700, from: 100, suffix: '&_rsc=1' },
    { by: 'img', end: 700, from: 100 },
    { end: 700, from: 100, suffix: '/jiny' },
  ];
  const none = { endMs: null, failed: 0, firstByteMs: null, listed: 0, startMs: null, unclear: 0 };
  assert.deepEqual(await callOf({ end: 250, kind: 'product', own: other, shown: 900 }), none);
  const call = await readableCallOf({
    end: 250,
    kind: 'product',
    own: [...other, { end: 800, from: 300, suffix: '#x' }],
    shown: 900,
  });
  assert.equal(call.listed, 1);
  isNear(call.startMs, 300);
});

void test('a missing, repeated, failed, unclear or stale price request has no time', async () => {
  const without = { endMs: null, firstByteMs: null, startMs: null };
  const cases = [
    [undefined, { failed: 0, listed: 0, unclear: 0 }],
    [
      [
        { end: 800, from: 300 },
        { end: 1600, from: 900 },
      ],
      { failed: 0, listed: 2, unclear: 0 },
    ],
    [
      [
        { end: 800, from: 300, status: 503 },
        { end: 1600, from: 900 },
      ],
      { failed: 1, listed: 2, unclear: 0 },
    ],
    [[{ end: 800, from: 300, status: 500 }], { failed: 1, listed: 1, unclear: 0 }],
    [[{ end: 800, from: 300, status: 0 }], { failed: 1, listed: 1, unclear: 0 }],
    [[{ end: 800, from: 300, status: null }], { failed: 0, listed: 1, unclear: 1 }],
    [[{ end: 0, from: 300 }], { failed: 0, listed: 1, unclear: 1 }],
    [[{ end: 800, from: -40 }], { failed: 0, listed: 1, unclear: 0 }],
    [[{ end: 300, from: 800 }], { failed: 0, listed: 1, unclear: 0 }],
  ] as const;
  await inTurn(cases, async ([asked, expected]) => {
    const call = await callOf({ end: 250, kind: 'product', own: asked, shown: 900 });
    assert.deepEqual(call, { ...expected, ...without });
  });
  const own = [{ end: 800, from: 300 }];
  assert.equal(await callOf({ end: 250, href: `${ORIGIN}/cs/jinam`, kind: 'product', own, shown: 900 }), null);
  assert.equal(await callOf({ end: null, kind: 'product', own, shown: 900 }), null);
  const full = Array.from({ length: 5000 }, () => ({ end: 800, from: 300 }));
  assert.equal(await callOf({ end: 250, kind: 'product', own: full, shown: 900 }), 'incomplete');
});

void test('the report shows the price request and keeps every other word and verdict', async () => {
  const fakes: FakePage[] = [
    LATE_START,
    SLOW_REPLY,
    {
      end: 250,
      kind: 'product',
      own: [
        { end: 800, from: 300 },
        { end: 1600, from: 900 },
      ],
      shown: 1650,
    },
    { end: 250, kind: 'product', own: [{ end: 800, from: 300, status: 503 }], shown: null },
    { end: 250, kind: 'product', shown: 900 },
  ];
  const rowsWith = async (withParts: boolean) => {
    const samples = await inTurn(fakes, async (fake, round): Promise<Sample> => {
      const { reads, visited } = await readFake(fake, true, withParts);
      assert.equal(reads, 2);
      assert.doesNotMatch(JSON.stringify(visited), /shop|tajne|fetch|http/u);
      const { pricingCall } = visited;
      return { ...listVisit({ documentEndMs: 250, shownMs: fake.shown }, round), page: 'product', pricingCall };
    });
    return rowsOf('customer', samples);
  };
  const before = await rowsWith(false);
  const after = await rowsWith(true);
  assert.deepEqual(judgedOf(after), judgedOf(before));
  const wordsOf = (rows: ReturnType<typeof rowsOf>) => markdownOf({ ...summary([1, 1, 1]), rows });
  assert.equal(wordsOf(after).split('### Product parts')[0], wordsOf(before).split('### Product parts')[0]);
  assert.equal(htmlOf({ ...summary([1, 1, 1]), rows: after }), htmlOf({ ...summary([1, 1, 1]), rows: before }));
  const line =
    partsOf(after)
      .split('\n')
      .find((text) => text.includes('| mobile | repeat |')) ?? '';
  const cells = line.split(' | ').map((cell) => cell.replaceAll(/(?<tenth>\d\.\d)\d s/gu, '$<tenth> s'));
  assert.deepEqual(cells.slice(3, 6), [
    '3.5 s / 0.3 s / ambiguous, 2 listed / failed / none listed',
    'unknown / unknown / ambiguous, 2 listed / failed / none listed',
    '4.0 s / 4.0 s / ambiguous, 2 listed / failed / none listed',
  ]);
  assert.doesNotMatch(partsOf(after), /shop\.test|tajne|0\.00 s/u);
  assert.match(
    partsOf(after),
    /one listed does not prove that only one was\. Start to end is not the time the server took for the prices, and the first byte of the reply does not say that a price was in it\./u,
  );
});

/** The same request from 300 to 4000 ms, told apart by its first byte alone. */
const replyOf = async (times: Partial<NonNullable<FakePage['own']>[number]>) => {
  const own = [{ end: 4000, from: 300, ...times }];
  const call = (await callOf({ end: 250, kind: 'product', own, shown: 1050 })) ?? null;
  assert.ok(call !== null && call !== 'incomplete');
  return call;
};

void test('the first byte tells a reply that began late from one that went on for long', async () => {
  const [late, long] = await inTurn([3900, 700], async (first) => await replyOf({ first }));
  assert.ok(late !== undefined && long !== undefined);
  isNear(late.firstByteMs, 3900);
  isNear(long.firstByteMs, 700);
  for (const call of [late, long]) {
    isNear(call.startMs, 300);
    isNear(call.endMs, 4000);
    assert.deepEqual([call.listed, call.failed, call.unclear], [1, 0, 0]);
  }
});

void test('a first byte that is withheld, out of order or only interim is no time, and the request keeps its own', async () => {
  // The document's own first byte is known in every one of these pages, and never stands in.
  const odd = [{}, { first: 200 }, { first: 4100 }, { first: 700, sent: 0 }, { first: 700, sent: 900 }];
  await inTurn([...odd, { first: 700, interim: 700 }], async (times) => {
    const call = await replyOf(times);
    assert.equal(call.firstByteMs, null);
    isNear(call.startMs, 300);
    isNear(call.endMs, 4000);
  });
  const told = await replyOf({ first: 700, interim: 0 });
  isNear(told.firstByteMs, 700);
});

void test('no first byte without a single good request of this navigation', async () => {
  const good = { end: 4000, first: 700, from: 300 };
  const pages = [
    [good, good],
    [{ ...good, status: 500 }],
    [{ ...good, status: null }],
    [{ ...good, end: 0 }],
    [{ ...good, from: -40 }],
    [],
  ];
  await inTurn(pages, async (own) => {
    const call = (await callOf({ end: 250, kind: 'product', own, shown: 1050 })) ?? null;
    assert.ok(call !== null && call !== 'incomplete');
    assert.deepEqual([call.firstByteMs, call.startMs, call.endMs], [null, null, null]);
  });
});

const repliesWith = async (firsts: readonly number[]) => {
  const samples = await inTurn(firsts, async (first, round): Promise<Sample> => {
    const pricingCall = await replyOf({ first });
    return { ...listVisit({ shownMs: 1050 }, round), page: 'product', pricingCall };
  });
  return rowsOf('customer', samples);
};

void test('the report tells the first byte apart and no verdict follows it', async () => {
  const told = await repliesWith([3900, 700, 0]);
  const withheld = await repliesWith([0, 0, 0]);
  assert.deepEqual(judgedOf(told), judgedOf(withheld));
  assert.match(partsOf(told), /\| 0\.3\d s .* \| 3\.9\d s \/ 0\.7\d s \/ unknown \| 4\.0\d s/u);
  assert.match(partsOf(withheld), /\| unknown \/ unknown \/ unknown \| 4\.0\d s/u);
  assert.equal(htmlOf({ ...summary([1, 1, 1]), rows: told }), htmlOf({ ...summary([1, 1, 1]), rows: withheld }));
});
