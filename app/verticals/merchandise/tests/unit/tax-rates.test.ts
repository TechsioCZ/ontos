// How Merchandise reads a company's VAT from its book of Tax rules (and from the migrated state until Tax takes over): the rate of a classification at an instant, the
// non-payer and undeclared regimes, the failures that make goods unsellable, the staff view of the rates, the
// 12-minute reuse of Tax's answer with a growing wait while Tax does not answer, and the shared rule other modules apply to the staff records response.
import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { GATEWAY_MODULE_NOT_INSTALLED_TYPE } from '@app/shared-contracts';
import { vatRateAt } from '@app/shared-contracts/cz-vat-classifications';
import { NodeCrypto } from '@effect/platform-node';
import {
  Array as EffectArray,
  ConfigProvider,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Logger,
  Option,
  Ref,
  Result,
  Scheduler,
  Schema,
} from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';

import { TaxRuleRevisionIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { baseGrossOf } from '../../shared/domain/unit-price.ts';
import {
  TaxRateSource,
  TaxRatesFailure,
  currentTaxRateBook,
  decideTaxRates,
  fetchTaxRateBook,
  knownTaxRateBook,
  pricesCompany,
  refreshedTaxRateBook,
  VatRateResolutionSchema,
  resolveVatRate,
  sellableRatesAt,
  TAX_CALL_TIMEOUT,
  TAX_CALLER_PAUSE,
  TAX_CALLER_PAUSES_MAX,
  TAX_NEGATIVE_FRESHNESS,
  TAX_REFRESH_TIMEOUT,
  shownTaxRates,
  readTaxRateBook,
  taxCallFailureOf,
  taxRateViews,
} from '../../src/services/tax-rates.ts';
import type { CompanyTaxRates, TaxRateBook, TaxRatePeriod } from '../../src/services/tax-rates.ts';
import { TEST_SINCE, TEST_TAX_BOOK, testTaxBook } from '../support/tax-fixtures.ts';

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = at('2026-11-12T10:00:00.000Z');
const revision = (id: string) => TaxRuleRevisionIdSchema.make(id);
const [NotSellable, Rate] = VatRateResolutionSchema.members;

/** The standard rate moving from 21 to 23 at UTC midnight of 2027-01-01, the reduced one unchanged. */
const RATE_CHANGE = at('2027-01-01T00:00:00.000Z');
const changingBook: TaxRateBook = {
  fingerprint: 'test:changing',
  periods: [
    {
      code: 'cz.vat.standard',
      effectiveFrom: TEST_SINCE,
      effectiveTo: RATE_CHANGE,
      ratePercent: '21',
      taxRuleRevisionId: revision('standard-21'),
    },
    {
      code: 'cz.vat.standard',
      effectiveFrom: RATE_CHANGE,
      ratePercent: '23',
      taxRuleRevisionId: revision('standard-23'),
    },
    { code: 'cz.vat.reduced', effectiveFrom: TEST_SINCE, ratePercent: '12', taxRuleRevisionId: revision('reduced-12') },
  ],
  regime: 'VAT_PAYER',
};

it('a VAT payer sells at the rate in force and names the rule revision it came from', () => {
  expect(resolveVatRate(TEST_TAX_BOOK, 'cz.vat.standard', NOW)).toEqual(
    Rate.make({ ratePercent: 21, taxRuleRevisionId: revision('revision-standard') }),
  );
  expect(resolveVatRate(TEST_TAX_BOOK, 'cz.vat.reduced', NOW)).toEqual(
    Rate.make({ ratePercent: 12, taxRuleRevisionId: revision('revision-reduced') }),
  );
});

it('periods are half-open and change at UTC midnight', () => {
  const lastMoment = at('2026-12-31T23:59:59.999Z');
  expect(resolveVatRate(changingBook, 'cz.vat.standard', lastMoment)).toMatchObject({ ratePercent: 21 });
  expect(resolveVatRate(changingBook, 'cz.vat.standard', RATE_CHANGE)).toMatchObject({
    ratePercent: 23,
    taxRuleRevisionId: revision('standard-23'),
  });
  // Midnight in Prague (UTC+1 in winter) is still the old year in UTC: the old rate applies.
  expect(resolveVatRate(changingBook, 'cz.vat.standard', at('2026-12-31T23:30:00.000Z'))).toMatchObject({
    ratePercent: 21,
  });
  expect(sellableRatesAt(changingBook, RATE_CHANGE)).toEqual({ 'cz.vat.reduced': 12, 'cz.vat.standard': 23 });
});

it('a non-payer sells every classification at 0 % without a rule revision', () => {
  const nonPayer = testTaxBook({}, 'NON_PAYER');
  expect(resolveVatRate(nonPayer, 'cz.vat.standard', NOW)).toEqual(Rate.make({ ratePercent: 0 }));
  expect(resolveVatRate(nonPayer, 'cz.vat.reduced', NOW)).toEqual(Rate.make({ ratePercent: 0 }));
  expect(sellableRatesAt(nonPayer, NOW)).toEqual({ 'cz.vat.reduced': 0, 'cz.vat.standard': 0 });
  expect(taxRateViews(nonPayer, NOW)).toEqual([]);
});

it('fails closed: no regime, a missing rule, two rules at once or a fractional rate sell nothing', () => {
  expect(resolveVatRate(testTaxBook(undefined, 'NOT_DECLARED'), 'cz.vat.standard', NOW)).toEqual(
    NotSellable.make({ reason: 'REGIME_NOT_DECLARED' }),
  );
  const standardOnly = testTaxBook({ standard: '21' });
  expect(resolveVatRate(standardOnly, 'cz.vat.reduced', NOW)).toEqual(NotSellable.make({ reason: 'NO_RULE' }));
  expect(sellableRatesAt(standardOnly, NOW)).toEqual({ 'cz.vat.standard': 21 });
  // Before the first rule took effect there is no rate either.
  expect(resolveVatRate(TEST_TAX_BOOK, 'cz.vat.standard', at('1999-12-31T23:59:59.999Z'))).toEqual(
    NotSellable.make({ reason: 'NO_RULE' }),
  );
  const overlapping: TaxRatePeriod = {
    code: 'cz.vat.standard',
    effectiveFrom: at('2026-01-01T00:00:00.000Z'),
    ratePercent: '20',
    taxRuleRevisionId: revision('standard-20'),
  };
  expect(
    resolveVatRate({ ...TEST_TAX_BOOK, periods: [...TEST_TAX_BOOK.periods, overlapping] }, 'cz.vat.standard', NOW),
  ).toEqual(NotSellable.make({ reason: 'RULE_CONFLICT' }));
  expect(resolveVatRate(testTaxBook({ standard: '21.5' }), 'cz.vat.standard', NOW)).toEqual(
    NotSellable.make({ reason: 'NOT_INTEGER' }),
  );
});

it('staff see the current and scheduled rates of a payer, ended ones dropped, standard first', () => {
  expect(taxRateViews(changingBook, NOW)).toEqual([
    { code: 'cz.vat.standard', effectiveFrom: TEST_SINCE, effectiveTo: RATE_CHANGE, ratePercent: 21 },
    { code: 'cz.vat.standard', effectiveFrom: RATE_CHANGE, ratePercent: 23 },
    { code: 'cz.vat.reduced', effectiveFrom: TEST_SINCE, ratePercent: 12 },
  ]);
  expect(taxRateViews(changingBook, at('2027-03-01T00:00:00.000Z'))).toEqual([
    { code: 'cz.vat.standard', effectiveFrom: RATE_CHANGE, ratePercent: 23 },
    { code: 'cz.vat.reduced', effectiveFrom: TEST_SINCE, ratePercent: 12 },
  ]);
});

it('other modules apply the same rule to the staff response', () => {
  const views = taxRateViews(changingBook, NOW);
  const payer = { sellerVatRegime: Option.some('VAT_PAYER' as const), taxRates: views };
  expect(vatRateAt(payer, 'cz.vat.standard', NOW)).toBe(21);
  expect(vatRateAt(payer, 'cz.vat.standard', RATE_CHANGE)).toBe(23);
  expect(vatRateAt(payer, 'cz.vat.reduced', NOW)).toBe(12);
  expect(vatRateAt(payer, undefined, NOW)).toBeUndefined();
  expect(
    vatRateAt({ sellerVatRegime: Option.some('VAT_PAYER'), taxRates: [] }, 'cz.vat.standard', NOW),
  ).toBeUndefined();
  expect(vatRateAt({ sellerVatRegime: Option.some('NON_PAYER'), taxRates: [] }, 'cz.vat.reduced', NOW)).toBe(0);
  expect(vatRateAt({ sellerVatRegime: Option.none(), taxRates: views }, 'cz.vat.standard', NOW)).toBeUndefined();
  expect(vatRateAt({}, 'cz.vat.standard', NOW)).toBeUndefined();
});

it('a stored gross price is the price; it is derived from the net only when nothing is stored', () => {
  // As on stage: off by one, off by a lot, and 0 beside a net price. A rate never moves any of them.
  expect(baseGrossOf({ grossPriceMinor: 1211 }, 1000, 21)).toBe(1211);
  expect(baseGrossOf({ grossPriceMinor: 1_062_380 }, 1_878_000, 21)).toBe(1_062_380);
  expect(baseGrossOf({ grossPriceMinor: 0 }, 500, 21)).toBe(0);
  // The gross entered with the net is the price below the first break, whatever a tier says (a tier at the
  // minimum is charged as that tier); with nothing stored the net gets VAT at the rate given.
  expect(
    baseGrossOf(
      { grossPriceMinor: 999, priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 1000, priceMinor: 1210 }] },
      1000,
      21,
    ),
  ).toBe(999);
  expect(baseGrossOf({}, 49_000, 12)).toBe(54_880);
  // A classification without a rule has no rate: nothing stored, no price, never one at 0 %.
  const noRule = sellableRatesAt(testTaxBook({}), NOW)['cz.vat.standard'];
  expect(baseGrossOf({}, 49_000, noRule)).toBeUndefined();
});

const scopeOf = (tenantId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: randomUUID(),
    authContextRef: 'session:tax-rate-cache',
    authMethod: 'session',
    legalEntityId: randomUUID(),
    principalId: randomUUID(),
    tenantId,
  }),
  correlationId: 'tax-rate-cache',
});

/** A Tax that answers only when the test releases it, counting how often it was asked. */
const gatedSource = Effect.gen(function* gatedSource() {
  const calls = yield* Ref.make(0);
  const release = yield* Deferred.make<TaxRateBook>();
  const source = { read: () => Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(Deferred.await(release))) };
  return { calls, release, source };
});

it.effect('asks Tax once per company however many reads and writes want its answer at the same time', () =>
  Effect.gen(function* singleFlight() {
    const { calls, release, source } = yield* gatedSource;
    const company = scopeOf(randomUUID());
    const waiting = yield* Effect.forkChild(
      Effect.all([currentTaxRateBook(company), currentTaxRateBook(company), currentTaxRateBook(company)], {
        concurrency: 'unbounded',
      }).pipe(Effect.provideService(TaxRateSource, source)),
    );
    // Staff reads meanwhile join nothing and wait for nothing: they answer from the materialised rates.
    expect(yield* knownTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source))).toEqual({
      refused: false,
      waiting: false,
    });
    yield* Effect.yieldNow;
    expect(yield* Ref.get(calls)).toBe(1);
    yield* Deferred.succeed(release, TEST_TAX_BOOK);
    const fetched = { book: TEST_TAX_BOOK, fetchedAt: yield* DateTime.now };
    expect(yield* Fiber.join(waiting)).toEqual([fetched, fetched, fetched]);
    expect(yield* Ref.get(calls)).toBe(1);
  }),
);

it.effect('a write waits for Tax at most 3 seconds; the refresh still lands for the next caller', () =>
  Effect.gen(function* timeout() {
    const { calls, release, source } = yield* gatedSource;
    const company = scopeOf(randomUUID());
    const asked = yield* DateTime.now;
    const write = yield* Effect.forkChild(
      currentTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source), Effect.flip),
    );
    yield* TestClock.adjust('3 seconds');
    expect((yield* Fiber.join(write)).kind).toBe('UNAVAILABLE');
    yield* Deferred.succeed(release, TEST_TAX_BOOK);
    yield* Effect.yieldNow;
    expect(yield* knownTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source))).toEqual({
      // Tax answered for the instant it was asked about.
      fetched: { book: TEST_TAX_BOOK, fetchedAt: asked },
      refused: false,
      waiting: false,
    });
    expect(yield* Ref.get(calls)).toBe(1);
  }),
);

it.effect('reuses Tax answer for 12 minutes per company and refreshes it afterwards in the background', () =>
  Effect.gen(function* freshness() {
    // A day the test book prices the company: its answer is a full-window one.
    yield* TestClock.setTime(Date.parse('2026-11-13T13:30:00.000Z'));
    const calls = yield* Ref.make(0);
    const source = { read: () => Ref.update(calls, (count) => count + 1).pipe(Effect.as(TEST_TAX_BOOK)) };
    const company = scopeOf(randomUUID());
    const other = scopeOf(randomUUID());
    const write = (scope: OperationalScope) =>
      currentTaxRateBook(scope).pipe(Effect.provideService(TaxRateSource, source));
    const read = (scope: OperationalScope) =>
      knownTaxRateBook(scope).pipe(Effect.provideService(TaxRateSource, source));
    const answeredAt = yield* DateTime.now;
    expect(yield* write(company)).toEqual({ book: TEST_TAX_BOOK, fetchedAt: answeredAt });
    yield* TestClock.adjust('7 minutes');
    yield* write(company);
    // Within the window the answer keeps the time Tax gave it.
    expect(yield* read(company)).toMatchObject({ fetched: { book: TEST_TAX_BOOK, fetchedAt: answeredAt } });
    expect(yield* Ref.get(calls)).toBe(1);
    // Another company has its own entry.
    yield* write(other);
    expect(yield* Ref.get(calls)).toBe(2);
    // Past the window a read gets no answer from Tax (the stored rates serve) and starts one refresh.
    yield* TestClock.adjust('5 minutes');
    expect(yield* read(company)).toEqual({ refused: false, waiting: false });
    yield* Effect.yieldNow;
    expect(yield* Ref.get(calls)).toBe(3);
    expect(yield* read(company)).toMatchObject({ fetched: { fetchedAt: yield* DateTime.now } });
  }),
);

it.effect('renews an answer in the background before it ends: every reader is served at once by one refresh', () =>
  Effect.gen(function* renewal() {
    yield* TestClock.setTime(Date.parse('2026-11-13T13:30:00.000Z'));
    const { calls, release, source } = yield* gatedSource;
    const company = scopeOf(randomUUID());
    const read = readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    const write = currentTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    const firstAt = yield* DateTime.now;
    const first = yield* Effect.forkChild(read);
    yield* Effect.yieldNow;
    yield* Deferred.succeed(release, TEST_TAX_BOOK);
    yield* Fiber.join(first);

    yield* TestClock.adjust('8 minutes');
    const renewedAt = yield* DateTime.now;
    const held = yield* Deferred.make<TaxRateBook>();
    const slow = { read: () => Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(Deferred.await(held))) };
    const slowRead = readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, slow));
    // Tax has not answered yet, and nobody waits for it: all get the answer that is still in its time.
    const served = yield* Effect.replicateEffect(slowRead, 5, { concurrency: 'unbounded' });
    expect(served.map(({ fetched }) => fetched?.fetchedAt)).toEqual(served.map(() => firstAt));
    expect((yield* write).fetchedAt).toEqual(firstAt);
    yield* Effect.yieldNow;
    expect(yield* Ref.get(calls)).toBe(2);
    yield* Deferred.succeed(held, TEST_TAX_BOOK);
    yield* Effect.yieldNow;
    expect((yield* slowRead).fetched?.fetchedAt).toEqual(renewedAt);
    // Past the end of the first answer the renewed one serves, still without asking.
    yield* TestClock.adjust('5 minutes');
    expect((yield* write).fetchedAt).toEqual(renewedAt);
    expect(yield* Ref.get(calls)).toBe(2);
  }),
);

it.effect('a failed renewal neither prolongs the answer nor keeps an order from asking Tax when it ends', () =>
  Effect.gen(function* failedRenewal() {
    yield* TestClock.setTime(Date.parse('2026-11-13T13:30:00.000Z'));
    const company = scopeOf(randomUUID());
    const calls = yield* Ref.make(0);
    const outcome = yield* Ref.make<Effect.Effect<TaxRateBook, TaxRatesFailure>>(Effect.succeed(TEST_TAX_BOOK));
    const source = {
      read: () => Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(Effect.flatten(Ref.get(outcome)))),
    };
    const read = readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    const write = currentTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    const { fetchedAt } = yield* write;
    yield* Ref.set(outcome, Effect.fail(new TaxRatesFailure({ kind: 'UNAVAILABLE' })));
    yield* TestClock.adjust('11 minutes');
    for (let index = 0; index < 5; index += 1) {
      expect((yield* read).fetched?.fetchedAt).toEqual(fetchedAt);
      yield* Effect.yieldNow;
    }
    // One failed renewal, not one per read.
    expect(yield* Ref.get(calls)).toBe(2);
    // At exactly 12 minutes the answer is over, and the order asks Tax itself although a renewal has just failed.
    yield* Ref.set(outcome, Effect.succeed(TEST_TAX_BOOK));
    yield* TestClock.adjust('1 minute');
    expect((yield* write).fetchedAt).toEqual(yield* DateTime.now);
    expect(yield* Ref.get(calls)).toBe(3);
  }),
);

it.effect('never hands over an answer older than 12 minutes, and drops it when Tax refuses the company', () =>
  Effect.gen(function* outage() {
    const outcome = yield* Ref.make<Effect.Effect<TaxRateBook, TaxRatesFailure>>(Effect.succeed(TEST_TAX_BOOK));
    const source = { read: () => Effect.flatten(Ref.get(outcome)) };
    const company = scopeOf(randomUUID());
    const write = currentTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source), Effect.result);
    const read = knownTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    yield* write;
    yield* TestClock.adjust('13 minutes');
    yield* Ref.set(outcome, Effect.fail(new TaxRatesFailure({ kind: 'UNAVAILABLE' })));
    // The refresh fails: the 13-minute-old answer is not Tax's answer any more.
    expect(Result.isFailure(yield* write)).toBe(true);
    expect(yield* read).toMatchObject({ refused: false, waiting: true });
    yield* Ref.set(outcome, Effect.fail(new TaxRatesFailure({ kind: 'REFUSED' })));
    yield* TestClock.adjust('1 minute');
    yield* write;
    expect(yield* read).toMatchObject({ refused: true, waiting: true });
  }),
);

it.effect('while Tax does not answer, reads and writes ask it at most once per wait, which grows to 12 minutes', () =>
  Effect.gen(function* backoff() {
    // A day the test book prices the company: its answer is a full-window one.
    yield* TestClock.setTime(Date.parse('2026-11-13T13:30:00.000Z'));
    const calls = yield* Ref.make(0);
    const outcome = yield* Ref.make<TaxRatesFailure['kind']>('UNAVAILABLE');
    const source = {
      read: () =>
        Ref.update(calls, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(outcome)),
          Effect.flatMap((kind) => Effect.fail(new TaxRatesFailure({ kind }))),
        ),
    };
    const company = scopeOf(randomUUID());
    const burst = Effect.all(
      [
        Effect.replicateEffect(knownTaxRateBook(company), 10),
        Effect.replicateEffect(currentTaxRateBook(company).pipe(Effect.result), 10),
      ],
      { concurrency: 1 },
    ).pipe(Effect.provideService(TaxRateSource, source), Effect.andThen(Effect.yieldNow));
    const callsAfter = (wait: Duration.Duration) =>
      TestClock.adjust(wait).pipe(Effect.andThen(burst), Effect.andThen(Ref.get(calls)));
    yield* burst;
    expect(yield* Ref.get(calls)).toBe(1);
    // Waits of 1, 2, 4, 8 and then 12 minutes: a burst just before each ends asks nothing, one right after asks once.
    const asked = [];
    for (const minutes of [1, 2, 4, 8, 12, 12]) {
      asked.push(yield* callsAfter(Duration.seconds(minutes * 60 - 1)), yield* callsAfter(Duration.seconds(1)));
    }
    expect(asked).toEqual([1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7]);
    // A company Tax is not installed for: asked again after the short negative window (a company that gets Tax
    // installed is picked up within a minute), writes refused at once meanwhile.
    yield* Ref.set(outcome, 'REFUSED');
    const other = scopeOf(randomUUID());
    const write = currentTaxRateBook(other).pipe(Effect.provideService(TaxRateSource, source), Effect.flip);
    yield* Ref.set(calls, 0);
    expect((yield* write).kind).toBe('REFUSED');
    expect([(yield* write).kind, yield* Ref.get(calls)]).toEqual(['REFUSED', 1]);
    yield* TestClock.adjust('59 seconds');
    yield* write;
    expect(yield* Ref.get(calls)).toBe(1);
    yield* TestClock.adjust('1 second');
    yield* write;
    expect(yield* Ref.get(calls)).toBe(2);
  }),
);

it.effect('a caller interrupted while it starts the refresh never leaves one that nobody runs', () =>
  Effect.gen(function* interruptedLeader() {
    const source = { read: () => Effect.succeed(TEST_TAX_BOOK) };
    // The first caller may yield every few steps and is interrupted one turn later each time until it finishes first, so
    // the interruption lands at every point of starting the refresh. A leaked refresh keeps the second caller waiting
    // for nothing. The clock is the test's: how busy the machine is decides neither the wait nor the outcome.
    for (const budget of [2, 3, 4, 5]) {
      let interruptions = 0;
      for (let finished = false; !finished;) {
        const company = scopeOf(randomUUID());
        const first = yield* Effect.forkChild(
          currentTaxRateBook(company).pipe(
            Effect.provideService(TaxRateSource, source),
            Effect.provideService(Scheduler.MaxOpsBeforeYield, budget),
          ),
        );
        yield* Effect.replicateEffect(Effect.yieldNow, interruptions);
        finished = first.pollUnsafe() !== undefined;
        yield* Fiber.interrupt(first);
        const second = yield* Effect.forkChild(
          currentTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source), Effect.result),
        );
        yield* Effect.replicateEffect(Effect.yieldNow, 50);
        yield* TestClock.adjust(TAX_REFRESH_TIMEOUT);
        expect([budget, interruptions, Result.isSuccess(yield* Fiber.join(second))]).toEqual([
          budget,
          interruptions,
          true,
        ]);
        interruptions += 1;
      }
      // Fewer turns than this would mean the caller no longer yields while it starts the refresh.
      expect(interruptions).toBeGreaterThan(20);
    }
  }),
);

const MIGRATED: CompanyTaxRates = {
  book: {
    fingerprint: 'migration:cz.vat.standard=21;cz.vat.reduced=12',
    periods: [
      { code: 'cz.vat.standard', effectiveFrom: at('1970-01-01T00:00:00.000Z'), ratePercent: '21' },
      { code: 'cz.vat.reduced', effectiveFrom: at('1970-01-01T00:00:00.000Z'), ratePercent: '12' },
    ],
    regime: 'VAT_PAYER',
  },
  heldProductRates: { 'book-it': 10 },
  source: 'MIGRATION',
  syncedAt: at('2026-11-12T00:00:00.000Z'),
};
const CONFIRMED: CompanyTaxRates = { book: TEST_TAX_BOOK, source: 'TAX', syncedAt: NOW };
const confirmedMinutesAgo = (minutes: number): CompanyTaxRates => ({
  ...CONFIRMED,
  syncedAt: DateTime.subtract(NOW, { minutes }),
});

/** Tax's answer given at `fetchedAt` (by default now). */
const answered = (book: TaxRateBook, fetchedAt: DateTime.Utc = NOW) => ({
  fetched: { book, fetchedAt },
  refused: false,
});
const unreachable = { refused: false };
const refusedByTax = { refused: true };

it('the migrated state keeps selling until Tax prices the company, and holds BOOK-IT at its stored 10 %', () => {
  // Tax not installed, unreachable, or installed without a regime or without every rule yet: the stored rates serve.
  for (const answer of [
    unreachable,
    refusedByTax,
    answered(testTaxBook(undefined, 'NOT_DECLARED')),
    answered(testTaxBook({ standard: '21' })),
  ]) {
    expect(decideTaxRates(MIGRATED, answer, NOW)).toEqual({
      book: MIGRATED.book,
      changed: false,
      held: { 'book-it': 10 },
      usable: true,
    });
  }
  // The migrated periods name no Tax rule: lines sell at 21 / 12 % without a rule revision.
  expect(resolveVatRate(MIGRATED.book, 'cz.vat.reduced', NOW)).toEqual(Rate.make({ ratePercent: 12 }));
  // Tax's first answer that prices the company replaces it, held rates included.
  expect(decideTaxRates(MIGRATED, answered(TEST_TAX_BOOK), NOW)).toEqual({
    book: TEST_TAX_BOOK,
    changed: true,
    held: {},
    materialise: { book: TEST_TAX_BOOK, source: 'TAX', syncedAt: NOW },
    usable: true,
  });
  const nonPayer = testTaxBook({}, 'NON_PAYER');
  expect(decideTaxRates(MIGRATED, answered(nonPayer), NOW).materialise?.book).toBe(nonPayer);
});

it('once Tax is in charge its answer rules: a gap fails closed, an outage keeps a recently confirmed answer', () => {
  expect(decideTaxRates(confirmedMinutesAgo(5), answered(TEST_TAX_BOOK), NOW)).toEqual({
    book: TEST_TAX_BOOK,
    changed: false,
    held: {},
    materialise: CONFIRMED,
    usable: true,
  });
  const standardOnly = testTaxBook({ standard: '21' });
  const gap = decideTaxRates(confirmedMinutesAgo(5), answered(standardOnly), NOW);
  expect([gap.book, gap.changed, gap.materialise?.source]).toEqual([standardOnly, true, 'TAX']);
  expect(resolveVatRate(standardOnly, 'cz.vat.reduced', NOW)).toEqual(NotSellable.make({ reason: 'NO_RULE' }));
  // Tax unreachable: rates it confirmed within 24 hours still price new lines; older ones are shown, never used.
  const confirmedAt = (hoursAgo: number): CompanyTaxRates => ({
    ...CONFIRMED,
    syncedAt: DateTime.subtract(NOW, { hours: hoursAgo }),
  });
  expect(decideTaxRates(confirmedAt(23), unreachable, NOW)).toMatchObject({ book: TEST_TAX_BOOK, usable: true });
  expect(decideTaxRates(confirmedAt(25), unreachable, NOW)).toMatchObject({ book: TEST_TAX_BOOK, usable: false });
  // Tax refusing a company it was in charge of: nothing is sellable.
  expect(decideTaxRates(CONFIRMED, refusedByTax, NOW)).toEqual({ changed: false, held: {}, usable: false });
  // A company that never had rates takes whatever Tax answers.
  expect(decideTaxRates(undefined, answered(standardOnly), NOW).materialise?.book).toBe(standardOnly);
  expect(decideTaxRates(undefined, refusedByTax, NOW)).toEqual({ changed: false, held: {}, usable: false });
});

it('the confirmation time is when Tax gave the answer, and an older answer never replaces a newer one', () => {
  // The same answer again moves the confirmation to when Tax gave it, not to when it was used.
  const givenAt = DateTime.subtract(NOW, { minutes: 3 });
  expect(decideTaxRates(confirmedMinutesAgo(13), answered(TEST_TAX_BOOK, givenAt), NOW)).toEqual({
    book: TEST_TAX_BOOK,
    changed: false,
    held: {},
    materialise: { book: TEST_TAX_BOOK, source: 'TAX', syncedAt: givenAt },
    usable: true,
  });
  // The stored state is already that answer, or a later one (another process stored it): nothing changes.
  expect(decideTaxRates(CONFIRMED, answered(TEST_TAX_BOOK), NOW)).toEqual({
    book: TEST_TAX_BOOK,
    changed: false,
    held: {},
    usable: true,
  });
  const standardOnly = testTaxBook({ standard: '21' });
  expect(decideTaxRates(CONFIRMED, answered(standardOnly, givenAt), NOW)).toEqual({
    book: TEST_TAX_BOOK,
    changed: false,
    held: {},
    usable: true,
  });
});

it('prices the company only with a non-payer regime or a usable rate for every classification', () => {
  expect(pricesCompany(TEST_TAX_BOOK, NOW)).toBe(true);
  expect(pricesCompany(testTaxBook({}, 'NON_PAYER'), NOW)).toBe(true);
  expect(pricesCompany(testTaxBook({ standard: '21' }), NOW)).toBe(false);
  expect(pricesCompany(testTaxBook(undefined, 'NOT_DECLARED'), NOW)).toBe(false);
});

/** The instant a Czech calendar day starts (Prague midnight), as Finance turns an issue date into Tax's instant. */
const pragueMidnight = (year: number, month: number, day: number) =>
  Option.getOrThrow(
    DateTime.makeZoned(
      { day, hour: 0, millisecond: 0, minute: 0, month, second: 0, year },
      { adjustForTimeZone: true, timeZone: 'Europe/Prague' },
    ).pipe(Option.map(DateTime.toUtc)),
  );
const ruleFrom = (start: DateTime.Utc, ratePercent: string): TaxRateBook => ({
  fingerprint: `test:from-${DateTime.formatIso(start)}`,
  periods: [
    {
      code: 'cz.vat.standard',
      effectiveFrom: TEST_SINCE,
      effectiveTo: start,
      ratePercent: '21',
      taxRuleRevisionId: revision('standard-21'),
    },
    { code: 'cz.vat.standard', effectiveFrom: start, ratePercent, taxRuleRevisionId: revision('standard-new') },
  ],
  regime: 'VAT_PAYER',
});

it('a rule starting at Prague midnight applies from that Czech day, in winter and across a DST change', () => {
  // 1 January 2027 (CET, UTC+1): the day starts at 23:00 UTC the evening before.
  const newYear = pragueMidnight(2027, 1, 1);
  expect(DateTime.formatIso(newYear)).toBe('2026-12-31T23:00:00.000Z');
  const winter = ruleFrom(newYear, '23');
  expect(resolveVatRate(winter, 'cz.vat.standard', DateTime.subtract(newYear, { milliseconds: 1 }))).toMatchObject({
    ratePercent: 21,
  });
  expect(resolveVatRate(winter, 'cz.vat.standard', newYear)).toMatchObject({ ratePercent: 23 });
  // 29 March 2027, the day after clocks go forward (CEST, UTC+2): the day starts at 22:00 UTC.
  const afterSwitch = pragueMidnight(2027, 3, 29);
  expect(DateTime.formatIso(afterSwitch)).toBe('2027-03-28T22:00:00.000Z');
  const summer = ruleFrom(afterSwitch, '23');
  // 23:30 UTC on 28 March is already 29 March in Prague: the new rate; an hour earlier it is still 28 March.
  expect(resolveVatRate(summer, 'cz.vat.standard', at('2027-03-28T23:30:00.000Z'))).toMatchObject({ ratePercent: 23 });
  expect(resolveVatRate(summer, 'cz.vat.standard', at('2027-03-28T21:30:00.000Z'))).toMatchObject({ ratePercent: 21 });
  // A whole Czech day of 23 hours (28 March) keeps the old rate up to its last millisecond.
  expect(resolveVatRate(summer, 'cz.vat.standard', DateTime.subtract(afterSwitch, { milliseconds: 1 }))).toMatchObject({
    ratePercent: 21,
  });
});

it("a staff read shows one whole state: the stored one, the one it stored, or Tax's while nothing is stored", () => {
  const newer = testTaxBook({ reduced: '12', standard: '23' });
  const takeover = decideTaxRates(MIGRATED, answered(newer), NOW);
  // Stored by this read: the new state, with its own source and confirmation time.
  expect(shownTaxRates(MIGRATED, takeover, true)).toEqual({ book: newer, source: 'TAX', syncedAt: NOW });
  // Storing skipped (a write holds the company): the stored state, never Tax's rates beside the stored source.
  expect(shownTaxRates(MIGRATED, takeover, false)).toBe(MIGRATED);
  // Nothing stored at all (no head row yet): Tax's answer, stated as Tax's with the time Tax gave it.
  expect(shownTaxRates(undefined, decideTaxRates(undefined, answered(newer), NOW), false)).toEqual({
    book: newer,
    source: 'TAX',
    syncedAt: NOW,
  });
  // No answer: the stored state; Tax refusing a company it was in charge of: nothing.
  expect(shownTaxRates(CONFIRMED, decideTaxRates(CONFIRMED, unreachable, NOW), false)).toBe(CONFIRMED);
  expect(shownTaxRates(CONFIRMED, decideTaxRates(CONFIRMED, refusedByTax, NOW), false)).toBeUndefined();
});

/** A refusal of the call as the Shell or Tax answers it (problem details). */
const problem = (tag: string, status: number, type: string) => ({
  _tag: tag,
  detail: 'Refused',
  status,
  title: 'Refused',
  type,
});

it('only the Shell saying Tax is not installed for the tenant reads as not installed; a refused caller is no outage, the rest is', () => {
  expect(taxCallFailureOf(problem('GatewayForbiddenProblem', 403, GATEWAY_MODULE_NOT_INSTALLED_TYPE))).toMatchObject({
    kind: 'REFUSED',
  });
  // A retired or wrong module credential, another release, a requester not admitted, and Tax installed but suspended,
  // quarantined, inactive or archived for the tenant (`audience_module_not_active`): the Shell's plain 403, an outage.
  expect(
    taxCallFailureOf(problem('GatewayForbiddenProblem', 403, 'https://ontos.dev/problems/gateway-forbidden')),
  ).toMatchObject({
    kind: 'UNAVAILABLE',
    refusal: 'GatewayForbiddenProblem 403 https://ontos.dev/problems/gateway-forbidden',
  });
  // A missing module credential: the Shell asks for authentication.
  expect(
    taxCallFailureOf(problem('GatewayAuthenticationRequiredProblem', 401, 'https://ontos.dev/problems/auth')),
  ).toMatchObject({
    kind: 'UNAVAILABLE',
    refusal: 'GatewayAuthenticationRequiredProblem 401 https://ontos.dev/problems/auth',
  });
  // Tax itself not admitting the caller, on any of the three reads: about the caller, never an outage.
  for (const tag of [
    'ApplicableTaxRuleSetForbiddenProblem',
    'SellerVatRegimeAtInstantForbiddenProblem',
    'TaxRuleHistoryForbiddenProblem',
  ]) {
    expect(taxCallFailureOf(problem(tag, 403, 'about:blank'))).toMatchObject({
      kind: 'CALLER',
      refusal: `${tag} 403 about:blank`,
    });
  }
  // Tax not finding what was asked, not accepting the Shell's context or failing itself: an outage.
  for (const failed of [
    problem('TaxRuleHistoryNotFoundProblem', 404, 'about:blank'),
    problem('ApplicableTaxRuleSetAuthenticationProblem', 401, 'about:blank'),
    problem('ApplicableTaxRuleSetUnavailableProblem', 503, 'about:blank'),
  ]) {
    expect(taxCallFailureOf(failed).kind).toBe('UNAVAILABLE');
  }
  // No module credential configured at all, or no answer: an outage without a refusal.
  expect(taxCallFailureOf(new Error('Gateway delegation transport is unavailable'))).toEqual(
    expect.objectContaining({ kind: 'UNAVAILABLE' }),
  );
  expect(taxCallFailureOf(new Error('timeout')).refusal).toBeUndefined();
});

it.effect(
  'a refresh that dies counts as an attempt without an answer: waiters get unavailable, the wait is recorded',
  () =>
    Effect.gen(function* defect() {
      const calls = yield* Ref.make(0);
      const source = {
        read: () => Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(Effect.die('Tax client bug'))),
      };
      const company = scopeOf(randomUUID());
      const write = currentTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source), Effect.flip);
      expect((yield* write).kind).toBe('UNAVAILABLE');
      // The wait after it runs: the next write fails at once without asking Tax again.
      expect((yield* write).kind).toBe('UNAVAILABLE');
      expect(yield* Ref.get(calls)).toBe(1);
      yield* TestClock.adjust('1 minute');
      yield* write;
      expect(yield* Ref.get(calls)).toBe(2);
    }),
);

it.effect('an explicit sync that fails during an outage leaves the automatic wait as it was', () =>
  Effect.gen(function* explicitSync() {
    const calls = yield* Ref.make(0);
    const source = {
      read: () =>
        Ref.update(calls, (count) => count + 1).pipe(
          Effect.andThen(Effect.fail(new TaxRatesFailure({ kind: 'UNAVAILABLE' }))),
        ),
    };
    const company = scopeOf(randomUUID());
    const read = knownTaxRateBook(company).pipe(
      Effect.provideService(TaxRateSource, source),
      Effect.andThen(Effect.yieldNow),
    );
    yield* read;
    // The automatic attempt failed: the next one is due a minute later.
    yield* TestClock.adjust('30 seconds');
    yield* refreshedTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source), Effect.result);
    expect(yield* Ref.get(calls)).toBe(2);
    yield* TestClock.adjust('30 seconds');
    yield* read;
    expect(yield* Ref.get(calls)).toBe(3);
  }),
);

it('a stored confirmation time ahead of the clock never keeps a newer answer of Tax out', () => {
  const ahead: CompanyTaxRates = { ...CONFIRMED, syncedAt: DateTime.add(NOW, { hours: 2 }) };
  const newer = testTaxBook({ reduced: '12', standard: '23' });
  expect(decideTaxRates(ahead, answered(newer), NOW)).toMatchObject({
    book: newer,
    changed: true,
    materialise: { book: newer, source: 'TAX', syncedAt: NOW },
  });
});

it.effect('the confirmation time is the instant Tax was asked, not when its slow answer arrived', () =>
  Effect.gen(function* askedAt() {
    const { release, source } = yield* gatedSource;
    const company = scopeOf(randomUUID());
    const asked = yield* DateTime.now;
    const sync = yield* Effect.forkChild(
      refreshedTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source)),
    );
    yield* Effect.yieldNow;
    yield* TestClock.adjust('2 seconds');
    yield* Deferred.succeed(release, TEST_TAX_BOOK);
    expect(yield* Fiber.join(sync)).toEqual({ book: TEST_TAX_BOOK, fetchedAt: asked });
  }),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('a module that holds no module credential reads as an outage that names it, before any request', () =>
    Effect.gen(function* noModuleKey() {
      const failure = yield* fetchTaxRateBook(scopeOf(randomUUID())).pipe(
        Effect.flip,
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ONTOS_SHELL_GATEWAY_BASE_URL: 'http://shell.test/api' }),
        ),
        Effect.provideService(FetchHttpClient.Fetch, () => Promise.reject(new Error('No request may be sent'))),
      );
      expect([failure.kind, failure.refusal]).toEqual([
        'UNAVAILABLE',
        'GatewayDelegationSourceError: No module credential of merchandise in this process: the host has not handed one over',
      ]);
    }),
  );
});

it.effect('the first staff read after Tax is set up takes its answer over itself, without a second read', () =>
  Effect.gen(function* staffReadSyncs() {
    yield* TestClock.setTime(Date.parse('2026-11-13T13:30:00.000Z'));
    const company = scopeOf(randomUUID());
    let asked = 0;
    const source = {
      read: () =>
        Effect.sync(() => {
          asked += 1;
          return TEST_TAX_BOOK;
        }),
    };
    // As stage after the seed: no answer in this process yet. A burst of staff reads, nothing read afterwards.
    const reads = yield* Effect.all([readTaxRateBook(company), readTaxRateBook(company), readTaxRateBook(company)], {
      concurrency: 'unbounded',
    }).pipe(Effect.provideService(TaxRateSource, source));
    for (const read of reads) {
      expect(read.fetched?.book).toBe(TEST_TAX_BOOK);
    }
    // One call to Tax for the company, shared by every read that wanted it.
    expect(asked).toBe(1);
    // So the read's own decision takes Tax over from the migrated state (and the store writes it on the head).
    const migrated: CompanyTaxRates = {
      book: testTaxBook({ reduced: '12', standard: '21' }),
      heldProductRates: { 'book-it': 10 },
      source: 'MIGRATION',
      syncedAt: DateTime.makeUnsafe(0),
    };
    const decision = decideTaxRates(
      migrated,
      { fetched: EffectArray.getUnsafe(reads, 0).fetched, refused: false },
      yield* DateTime.now,
    );
    expect(decision.materialise?.source).toBe('TAX');
    // A held product is held no more: BOOK-IT is labelled at the reduced rate (12 %), its stored gross unchanged.
    expect(decision.held).toEqual({});
    // Before this change a staff read only started the refresh and served the stored rates.
    expect(
      (yield* knownTaxRateBook(scopeOf(randomUUID())).pipe(Effect.provideService(TaxRateSource, source))).fetched,
    ).toBeUndefined();
  }),
);

it.effect('a staff read waits a few seconds at most: without an answer it serves the stored rates', () =>
  Effect.gen(function* staffReadBounded() {
    const { release, source } = yield* gatedSource;
    const company = scopeOf(randomUUID());
    const read = yield* Effect.forkChild(readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source)));
    yield* TestClock.adjust('3 seconds');
    expect((yield* Fiber.join(read)).fetched).toBeUndefined();
    yield* Deferred.succeed(release, TEST_TAX_BOOK);
  }),
);

it.effect("a session that ended mid-call is the caller's refusal: no outage, no wait for the company", () =>
  Effect.gen(function* callerRefused() {
    const company = scopeOf(randomUUID());
    let answer: Effect.Effect<TaxRateBook, TaxRatesFailure> = Effect.fail(
      taxCallFailureOf({ _tag: 'GatewayForbiddenProblem', reason: 'subject_authentication_ended', status: 403 }),
    );
    const source = { read: () => answer };
    const refused = yield* readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    expect([refused.fetched, refused.waiting, refused.refused]).toEqual([undefined, false, false]);
    // The next caller asks Tax again at once (no back-off), and gets the company's answer.
    yield* Effect.yieldNow;
    answer = Effect.succeed(TEST_TAX_BOOK);
    const other: OperationalScope = { ...company, principalId: scopeOf(company.tenantId).principalId };
    const next = yield* readTaxRateBook(other).pipe(Effect.provideService(TaxRateSource, source));
    expect(next.fetched?.book).toBe(TEST_TAX_BOOK);
    // Tax unreachable is an outage: the company waits before the next attempt.
    const offline = scopeOf(randomUUID());
    const down = { read: () => Effect.fail(new TaxRatesFailure({ kind: 'UNAVAILABLE' })) };
    yield* readTaxRateBook(offline).pipe(Effect.provideService(TaxRateSource, down));
    expect((yield* knownTaxRateBook(offline).pipe(Effect.provideService(TaxRateSource, down))).waiting).toBe(true);
  }),
);

/** Two callers of one company, and a Tax that refuses the first one for a missing permission and answers the other. */
const refusedAndAdmitted = Effect.gen(function* refusedAndAdmitted() {
  const refused = scopeOf(randomUUID());
  const admitted: OperationalScope = { ...refused, principalId: scopeOf(refused.tenantId).principalId };
  const asked = yield* Ref.make<readonly string[]>([]);
  const release = yield* Deferred.make<true>();
  const source = {
    read: (scope: OperationalScope) =>
      Ref.update(asked, (callers) => [...callers, scope.principalId]).pipe(
        Effect.andThen(
          scope.principalId === refused.principalId
            ? Deferred.await(release).pipe(
                Effect.andThen(
                  Effect.fail(taxCallFailureOf(problem('ApplicableTaxRuleSetForbiddenProblem', 403, 'about:blank'))),
                ),
              )
            : Effect.succeed(TEST_TAX_BOOK),
        ),
      ),
  };
  return { admitted, asked, refused, release, source };
});

it.effect("a caller whose assertion ran out on the way does not stop the company's next caller from asking", () =>
  Effect.gen(function* expiredThenAdmitted() {
    const expired = scopeOf(randomUUID());
    const admitted: OperationalScope = { ...expired, principalId: scopeOf(expired.tenantId).principalId };
    const source = {
      read: (scope: OperationalScope) =>
        scope.principalId === expired.principalId
          ? Effect.fail(
              taxCallFailureOf({
                ...problem('GatewayAuthenticationRequiredProblem', 401, 'https://ontos.dev/problems/auth'),
                reason: 'subject_authentication_ended',
              }),
            )
          : Effect.succeed(TEST_TAX_BOOK),
    };
    const failure = yield* currentTaxRateBook(expired).pipe(Effect.provideService(TaxRateSource, source), Effect.flip);
    expect(failure.kind).toBe('CALLER');
    const order = yield* currentTaxRateBook(admitted).pipe(Effect.provideService(TaxRateSource, source));
    expect(order.book).toBe(TEST_TAX_BOOK);
  }),
);

it.effect('a caller Tax refuses does not stop the next caller of the company from asking', () =>
  Effect.gen(function* refusedThenAdmitted() {
    const { admitted, refused, release, source } = yield* refusedAndAdmitted;
    yield* Deferred.succeed(release, true);
    const failure = yield* currentTaxRateBook(refused).pipe(Effect.provideService(TaxRateSource, source), Effect.flip);
    expect(failure.kind).toBe('CALLER');
    const order = yield* currentTaxRateBook(admitted).pipe(Effect.provideService(TaxRateSource, source));
    expect(order.book).toBe(TEST_TAX_BOOK);
  }),
);

it.effect(
  "a caller waiting on a refresh Tax refuses for another caller asks with its own right; the refused one's own do not",
  () =>
    Effect.gen(function* joinedRefusal() {
      for (const read of [
        (scope: OperationalScope) => currentTaxRateBook(scope).pipe(Effect.map(({ book }) => book)),
        (scope: OperationalScope) => readTaxRateBook(scope).pipe(Effect.map(({ fetched }) => fetched?.book)),
      ]) {
        const { admitted, asked, refused, release, source } = yield* refusedAndAdmitted;
        const waiting = yield* Effect.forkChild(
          Effect.all(
            [Effect.result(currentTaxRateBook(refused)), Effect.result(currentTaxRateBook(refused)), read(admitted)],
            { concurrency: 'unbounded' },
          ).pipe(Effect.provideService(TaxRateSource, source)),
        );
        yield* TestClock.adjust('1 second');
        expect(yield* Ref.get(asked)).toEqual([refused.principalId]);
        yield* Deferred.succeed(release, true);
        const [first, second, book] = yield* Fiber.join(waiting);
        expect([Result.isFailure(first), Result.isFailure(second)]).toEqual([true, true]);
        expect(book).toBe(TEST_TAX_BOOK);
        expect(yield* Ref.get(asked)).toEqual([refused.principalId, admitted.principalId]);
      }
    }),
);

it.effect(
  'a refused caller gets its refusal back without asking Tax until its pause ends; another caller asks at once',
  () =>
    Effect.gen(function* callerPause() {
      const { admitted, asked, refused, release, source } = yield* refusedAndAdmitted;
      yield* Deferred.succeed(release, true);
      const attempt = currentTaxRateBook(refused).pipe(Effect.provideService(TaxRateSource, source), Effect.flip);
      const first = yield* attempt;
      yield* TestClock.adjust(Duration.subtract(TAX_CALLER_PAUSE, Duration.seconds(1)));
      // No path of the same caller reaches Tax: a write, a read, a background refresh or a sync asked for by hand.
      expect(yield* attempt).toMatchObject({ kind: 'CALLER', refusal: first.refusal });
      yield* Effect.all([
        readTaxRateBook(refused),
        knownTaxRateBook(refused),
        Effect.flip(refreshedTaxRateBook(refused)),
      ]).pipe(Effect.provideService(TaxRateSource, source));
      yield* Effect.yieldNow;
      expect(yield* Ref.get(asked)).toEqual([refused.principalId]);
      yield* TestClock.adjust('1 second');
      yield* attempt;
      expect(yield* Ref.get(asked)).toEqual([refused.principalId, refused.principalId]);
      const order = yield* currentTaxRateBook(admitted).pipe(Effect.provideService(TaxRateSource, source));
      expect(order.book).toBe(TEST_TAX_BOOK);
      expect(yield* Ref.get(asked)).toEqual([refused.principalId, refused.principalId, admitted.principalId]);
    }),
);

it.effect('remembers a fixed number of refused callers: the oldest one is dropped and may ask again', () =>
  Effect.gen(function* boundedPauses() {
    const { asked, refused, release, source } = yield* refusedAndAdmitted;
    yield* Deferred.succeed(release, true);
    const attempt = (sessionNumber: number) =>
      currentTaxRateBook({ ...refused, authContextRef: `session:${String(sessionNumber)}` }).pipe(
        Effect.provideService(TaxRateSource, source),
        Effect.flip,
      );
    yield* Effect.forEach(EffectArray.range(0, TAX_CALLER_PAUSES_MAX), attempt, { concurrency: 1, discard: true });
    const filled = TAX_CALLER_PAUSES_MAX + 1;
    expect(yield* Ref.get(asked)).toHaveLength(filled);
    yield* attempt(1);
    expect(yield* Ref.get(asked)).toHaveLength(filled);
    yield* attempt(0);
    expect(yield* Ref.get(asked)).toHaveLength(filled + 1);
  }),
);

const { delegatedByPrincipalId, trustedStorefrontId } = TrustedPrincipalContextSchema.fields;
const agentOf = Schema.decodeUnknownSync(delegatedByPrincipalId)(randomUUID());
const storefront = Schema.decodeUnknownSync(trustedStorefrontId)('shop');

it.effect('a refused service account, workload or storefront is an error in the log, a refused person a warning', () =>
  Effect.gen(function* refusalLevels() {
    const levelOf = Effect.fn('levelOf')(function* levelOf(subject: Partial<OperationalScope>) {
      const { refused, release, source } = yield* refusedAndAdmitted;
      yield* Deferred.succeed(release, true);
      const scope: OperationalScope = { ...refused, ...subject };
      const lines: { readonly level: string; readonly text: string }[] = [];
      const capture = Logger.make((options) => {
        lines.push({ level: options.logLevel, text: JSON.stringify(Logger.formatStructured.log(options)) });
      });
      yield* currentTaxRateBook(scope).pipe(
        Effect.provideService(TaxRateSource, source),
        Effect.provideService(Logger.CurrentLoggers, new Set([capture])),
        Effect.flip,
      );
      // Neither line names the caller.
      for (const { text } of lines) {
        expect(text).not.toContain(scope.principalId);
        expect(text).not.toContain(scope.authContextRef);
      }
      return lines.map(({ level }) => level);
    });
    expect(yield* levelOf({ authMethod: 'session' })).toEqual(['Warn']);
    // A signed-in customer of a storefront is a person too.
    expect(yield* levelOf({ authMethod: 'session', trustedStorefrontId: storefront })).toEqual(['Warn']);
    expect(yield* levelOf({ authMethod: 'oauth_connection' })).toEqual(['Warn']);
    expect(yield* levelOf({ authMethod: 'oauth_connection', delegatedByPrincipalId: agentOf })).toEqual(['Error']);
    expect(yield* levelOf({ authMethod: 'api_key' })).toEqual(['Error']);
    expect(yield* levelOf({ authMethod: 'api_key', trustedStorefrontId: storefront })).toEqual(['Error']);
    expect(yield* levelOf({ authMethod: 'system' })).toEqual(['Error']);
  }),
);

it.effect('one expired token does not pause the shop: its next call asks Tax at once, and the log has a warning', () =>
  Effect.gen(function* expiredShopToken() {
    const shop: OperationalScope = {
      ...scopeOf(randomUUID()),
      authMethod: 'api_key',
      trustedStorefrontId: storefront,
    };
    const calls = yield* Ref.make(0);
    const source = {
      read: () =>
        Ref.updateAndGet(calls, (count) => count + 1).pipe(
          Effect.flatMap((call) =>
            call === 1
              ? Effect.fail(
                  taxCallFailureOf({
                    ...problem('GatewayAuthenticationRequiredProblem', 401, 'https://ontos.dev/problems/auth'),
                    reason: 'subject_authentication_ended',
                  }),
                )
              : Effect.succeed(TEST_TAX_BOOK),
          ),
        ),
    };
    const levels: string[] = [];
    const capture = Logger.make(({ logLevel }) => {
      levels.push(logLevel);
    });
    const failure = yield* currentTaxRateBook(shop).pipe(
      Effect.provideService(TaxRateSource, source),
      Effect.provideService(Logger.CurrentLoggers, new Set([capture])),
      Effect.flip,
    );
    expect(failure).toMatchObject({ kind: 'CALLER', refusal: 'subject_authentication_ended' });
    expect(levels).toEqual(['Warn']);
    const next = yield* currentTaxRateBook(shop).pipe(Effect.provideService(TaxRateSource, source));
    expect(next.book).toBe(TEST_TAX_BOOK);
    expect(yield* Ref.get(calls)).toBe(2);
  }),
);

it.effect('an answer that does not price the company is used one minute, one that does twelve', () =>
  Effect.gen(function* negativeFreshness() {
    yield* TestClock.setTime(Date.parse('2026-11-13T13:30:00.000Z'));
    const company = scopeOf(randomUUID());
    let book = testTaxBook(undefined, 'NOT_DECLARED');
    let asked = 0;
    const source = {
      read: () =>
        Effect.sync(() => {
          asked += 1;
          return book;
        }),
    };
    yield* readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    // The company is set up in Tax: a minute later the next staff read sees it.
    book = TEST_TAX_BOOK;
    yield* TestClock.adjust(TAX_NEGATIVE_FRESHNESS);
    const after = yield* readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    expect([after.fetched?.book, asked]).toEqual([TEST_TAX_BOOK, 2]);
    // A pricing answer is kept much longer: seven minutes later Tax is not asked again.
    yield* TestClock.adjust('7 minutes');
    yield* readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, source));
    expect(asked).toBe(2);
  }),
);

it.effect(
  'a Tax that never answers: the first staff read waits 3 s, later ones do not, and the hang starts the back-off',
  () =>
    Effect.gen(function* hungTax() {
      const company = scopeOf(randomUUID());
      let asked = 0;
      const hung = {
        read: () =>
          Effect.sync(() => {
            asked += 1;
          }).pipe(Effect.andThen(Effect.never)),
      };
      const read = readTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, hung));
      // The first read waits its 3 seconds and serves the stored rates.
      const first = yield* Effect.forkChild(read);
      yield* TestClock.adjust('3 seconds');
      expect((yield* Fiber.join(first)).fetched).toBeUndefined();
      // Reads right after it do not wait on the same hung call again.
      for (let index = 0; index < 3; index += 1) {
        const next = yield* Effect.forkChild(read);
        yield* Effect.yieldNow;
        expect(next.pollUnsafe()).toBeDefined();
      }
      // At its own time limit the call ends as an outage: the company's back-off starts, nobody waits during it.
      yield* TestClock.adjust(TAX_CALL_TIMEOUT);
      yield* Effect.yieldNow;
      expect((yield* knownTaxRateBook(company).pipe(Effect.provideService(TaxRateSource, hung))).waiting).toBe(true);
      expect(asked).toBe(1);
    }),
);
