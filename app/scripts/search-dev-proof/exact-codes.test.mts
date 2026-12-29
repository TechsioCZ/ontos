import { Layer, Duration, Effect, Fiber, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { validateGtin } from '../../verticals/catalog/shared/domain/commercial-code.ts';
import {
  matchesExactCode,
  CodeCaseSchema,
  codeQuestions,
  exactCodesOf,
  judgeCodeAnswer,
  probeSkuOnly,
  blockSiblingChecks,
  runSiblingChecks,
  runCodeSpelling,
  runExactCodeChecks,
} from './exact-codes.mts';
import type { CodeCase } from './exact-codes.mts';
import type { Exchange, JsonBody, JsonValue } from './http.mts';
import { unknownRunCode, unpublishedCodes } from './leak.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The exact-code checks judged from answers DEV could give: only one hit of the run Product that keeps exactly the
 * code matches and the exact target its case requires passes; a duplicate Product, another Product claiming the run
 * code, a refusal or a malformed answer fails at once; anything else is asked again until the bound.
 */

const token = 'zkabcdefghij';
const productId = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const variantId = '9b1f2c84-5d1e-4b0a-9c55-0d3c0f6f7a21';
const otherId = '72bcd003-fcd5-4676-b1c8-8354cb322ad1';
const otherVariant = '435c5d01-e47d-47da-9c2c-c1393923a45b';
const packageId = '6062b373-37a2-4c50-a1fa-db60087590e6';
const target = { productId, variantId };
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const availableLink = { state: 'available', url: `https://shop.invalid/p/${productId}?variant=${variantId}` } as const;

const json = (status: number | null, body: JsonValue): Exchange => ({
  body: JSON.stringify(body),
  elapsedMs: 1,
  status,
});
const code = (kind: 'GTIN' | 'SKU', historical = false) => ({ code: kind, historical, kind: 'code' });
const title = { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' };
const exactVariant = { kind: 'variant', variantId };
const hit = (matches: JsonValue[], extra: Record<string, JsonValue> = {}, id = productId): JsonValue => ({
  link: unavailableLink,
  matches,
  name: 'Šroubovák nerezový alfazkabcdefghijca',
  productId: id,
  ...extra,
});
const answer = (route: GuestRoute, items: JsonValue[], status = 200): Exchange => {
  if (route === 'listing') {
    return json(status, { items, sort: 'RELEVANCE', state: 'results' });
  }
  if (route === 'full') {
    const ready = { items: [], state: 'ready' };
    return json(status, {
      categories: ready,
      content: ready,
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items },
      state: 'results',
    });
  }
  return json(status, { groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' });
};

const EXACT: CodeCase = 'exact-variant';
const CASES = CodeCaseSchema.literals;

/** The code matches each case must answer. */
const matchesOf = {
  [EXACT]: [code('GTIN')],
  grouped: [code('SKU'), code('GTIN')],
  historical: [code('SKU', true)],
  package: [code('GTIN')],
} satisfies Readonly<Record<CodeCase, JsonValue[]>>;

/** The exact target a case's passing hit carries. */
const exactOf = (kind: CodeCase): Record<string, JsonValue> => (kind === EXACT ? { exactTarget: exactVariant } : {});

/** The hit each case must answer, with any extra members. */
const passing = (kind: CodeCase, extra: Record<string, JsonValue> = {}) =>
  hit(matchesOf[kind], { ...exactOf(kind), ...extra });

const ROUTES = ['listing', 'full', 'suggestions'] as const;
const outcome = (route: GuestRoute, kind: CodeCase, items: JsonValue[], status = 200) =>
  judgeCodeAnswer(route, answer(route, items, status), target, kind).outcome;

it('derives four distinct run codes, the GTINs valid and in the restricted-circulation range', () => {
  const codes = exactCodesOf(token);
  expect(exactCodesOf(token)).toEqual(codes);
  expect(codes.historicalSku).toBe('ZKABCDEFGHIJ-OLD');
  for (const gtin of [codes.packageGtin, codes.sharedCode, codes.variantGtin]) {
    expect(validateGtin(gtin).status).toBe('VALID');
    expect(gtin).toMatch(/^20\d{11}$/u);
  }
  expect(new Set(Object.values(codes)).size).toBe(4);
  expect(exactCodesOf('zkjihgfedcba')).not.toEqual(codes);
  expect(codeQuestions(codes).map(({ kind, query }) => [kind, query])).toEqual([
    [EXACT, codes.variantGtin],
    ['historical', codes.historicalSku],
    ['package', codes.packageGtin],
    ['grouped', codes.sharedCode],
  ]);
});

it('passes each case only with its own code matches and exact target, on every route', () => {
  for (const route of ROUTES) {
    for (const kind of CASES) {
      expect(outcome(route, kind, [passing(kind)])).toBe('pass');
      // Text reasons may accompany the codes; they never replace them.
      expect(outcome(route, kind, [hit([...matchesOf[kind], title], exactOf(kind))])).toBe('pass');
    }
    // A Variant GTIN must name the run Variant, never none, another Variant or a package.
    expect(outcome(route, EXACT, [hit([code('GTIN')])])).toBe('wait');
    expect(
      outcome(route, EXACT, [hit([code('GTIN')], { exactTarget: { kind: 'variant', variantId: otherVariant } })]),
    ).toBe('wait');
    expect(
      outcome(route, EXACT, [hit([code('GTIN')], { exactTarget: { kind: 'package', packageId, variantId } })]),
    ).toBe('wait');
    expect(outcome(route, EXACT, [hit([code('SKU')], { exactTarget: exactVariant })])).toBe('wait');
    // A Historical SKU never preselects (no successor) and is never current.
    expect(outcome(route, 'historical', [hit([code('SKU', true)], { exactTarget: exactVariant })])).toBe('wait');
    expect(outcome(route, 'historical', [hit([code('SKU')])])).toBe('wait');
    expect(outcome(route, 'historical', [hit([code('SKU', true), code('SKU')])])).toBe('wait');
    // A package level is no selectable choice: neither the Variant nor a package is a target.
    expect(outcome(route, 'package', [hit([code('GTIN')], { exactTarget: exactVariant })])).toBe('wait');
    expect(
      outcome(route, 'package', [hit([code('GTIN')], { exactTarget: { kind: 'package', packageId, variantId } })]),
    ).toBe('wait');
    // Two Catalog targets of one Product: both matches kept on the one hit, and no choice made between them.
    expect(outcome(route, 'grouped', [hit([code('SKU')])])).toBe('wait');
    expect(outcome(route, 'grouped', [hit([code('GTIN')])])).toBe('wait');
    expect(outcome(route, 'grouped', [hit([code('SKU'), code('GTIN')], { exactTarget: exactVariant })])).toBe('wait');
    expect(outcome(route, 'grouped', [hit([code('SKU'), code('GTIN'), code('GTIN')])])).toBe('wait');
  }
});

it('requires current exact codes to lead, and lets ordinary code tiers rank anywhere', () => {
  for (const route of ROUTES) {
    const before = hit([title], {}, otherId);
    expect(outcome(route, EXACT, [before, passing(EXACT)])).toBe('wait');
    expect(outcome(route, 'grouped', [before, passing('grouped')])).toBe('wait');
    expect(outcome(route, 'historical', [before, passing('historical')])).toBe('pass');
    expect(outcome(route, 'package', [before, passing('package')])).toBe('pass');
  }
});

it('fails a Product answered twice, another Product claiming the run code, a refusal and a malformed answer', () => {
  for (const route of ROUTES) {
    for (const kind of CASES) {
      const item = passing(kind);
      expect(outcome(route, kind, [item, item])).toBe('fail');
      expect(outcome(route, kind, [item, hit([code('GTIN')], {}, otherId)])).toBe('fail');
      expect(outcome(route, kind, [item], 400)).toBe('fail');
      expect(outcome(route, kind, [passing(kind, { indexTotal: 3 })])).toBe('fail');
      expect(judgeCodeAnswer(route, json(200, { state: 'empty_query' }), target, kind).outcome).toBe('fail');
    }
  }
});

it('asks again while the run Product is not served, a 5xx answers or no answer arrives', () => {
  for (const route of ROUTES) {
    expect(outcome(route, 'package', [])).toBe('wait');
    expect(outcome(route, 'package', [hit([title], {}, otherId)])).toBe('wait');
    expect(judgeCodeAnswer(route, json(503, { code: 'SEARCH_UNAVAILABLE' }), target, 'package').outcome).toBe('wait');
    expect(judgeCodeAnswer(route, { body: '', elapsedMs: 1, status: null }, target, 'package').outcome).toBe('wait');
  }
});

/** The scripted Guest reader sends nothing; any HTTP request is a test failure. */
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

/** The question a code check sent: its text, whatever else it carries. */
const questionText = Schema.decodeUnknownSync(Schema.Struct({ query: Schema.String }));

const scriptedReader = (reply: (route: GuestRoute, query: string) => Exchange) => {
  const asked: { readonly body: JsonBody; readonly route: GuestRoute }[] = [];
  const read: GuestRead = (route, body) =>
    Effect.sync(() => {
      asked.push({ body, route });
      return reply(route, questionText(body).query);
    });
  return { asked, read };
};

const caseOf = (query: string): CodeCase => {
  const found = codeQuestions(exactCodesOf(token)).find((question) => question.query === query);
  if (found === undefined) {
    throw new Error(`Unexpected question ${query}`);
  }
  return found.kind;
};

it.effect('asks each code on every route, records one check each and hands on the exact-Variant hits', () =>
  Effect.gen(function* allServed() {
    const { asked, read } = scriptedReader((route, query) => {
      const kind = caseOf(query);
      const item = kind === EXACT ? passing(kind, { link: availableLink }) : passing(kind);
      return answer(route, [item]);
    });
    const links = yield* runExactCodeChecks(read, target, exactCodesOf(token), Duration.seconds(30)).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(Array.from({ length: 12 }, () => 'PASS'));
    expect(checks[0]?.step).toBe(`listing Variant GTIN "${exactCodesOf(token).variantGtin}"`);
    expect(checks[0]?.fields).toEqual({
      attempts: 1,
      codeMatches: 'GTIN:current',
      exactTarget: `variant:${variantId}`,
      hits: 1,
      position: 0,
    });
    expect(asked.map(({ route }) => route)).toEqual(
      Array.from({ length: 4 }, () => ['listing', 'full', 'suggestions']).flat(),
    );
    expect(asked[2]?.body).toEqual({ locale: 'cs', query: exactCodesOf(token).variantGtin });
    expect(links).toEqual(
      ['full search', 'suggestions'].map((source) => ({
        id: productId,
        kind: 'variant',
        link: availableLink,
        name: 'Šroubovák nerezový alfazkabcdefghijca',
        source,
        variantId,
      })),
    );
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a code the listing never serves as required at the bound and blocks its other routes', () =>
  Effect.gen(function* neverServed() {
    const codes = exactCodesOf(token);
    const { asked, read } = scriptedReader((route, query) => {
      const kind = caseOf(query);
      // The Historical SKU wrongly preselects the Variant: waiting cannot make that right, but it is asked again.
      return answer(route, [
        kind === 'historical' ? hit([code('SKU', true)], { exactTarget: exactVariant }) : passing(kind),
      ]);
    });
    const fiber = yield* runExactCodeChecks(read, target, codes, Duration.seconds(5)).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(10));
    expect((yield* Fiber.join(fiber)).map(({ kind, source }) => [kind, source])).toEqual([
      ['variant', 'full search'],
      ['variant', 'suggestions'],
    ]);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ step, verdict }) => [step.split(' "')[0], verdict])).toEqual([
      ['listing Variant GTIN', 'PASS'],
      ['full search Variant GTIN', 'PASS'],
      ['suggestions Variant GTIN', 'PASS'],
      ['listing Historical SKU', 'FAIL'],
      ['full search Historical SKU', 'BLOCKED'],
      ['suggestions Historical SKU', 'BLOCKED'],
      ['listing package-level GTIN', 'PASS'],
      ['full search package-level GTIN', 'PASS'],
      ['suggestions package-level GTIN', 'PASS'],
      ['listing SKU that is also a package GTIN', 'PASS'],
      ['full search SKU that is also a package GTIN', 'PASS'],
      ['suggestions SKU that is also a package GTIN', 'PASS'],
    ]);
    expect(checks[3]?.fields).toMatchObject({ attempts: 6, exactTarget: `variant:${variantId}` });
    expect(asked.filter(({ body }) => body['query'] === codes.historicalSku)).toHaveLength(6);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const other = '10000000-0000-4000-8000-000000000003';
// Every exactHit carries the address its storefront confirmed; none is confirmed here.
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const response = (route: GuestRoute, items: readonly unknown[]) => {
  if (route === 'listing') {
    return { items, sort: 'RELEVANCE', state: 'results' };
  }
  if (route === 'full') {
    return {
      categories: { state: 'disabled' },
      content: { state: 'disabled' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items },
      state: 'results',
    };
  }
  return {
    groups: [
      { group: 'CATEGORIES', items: [] },
      { group: 'PRODUCTS', items },
    ],
    state: 'suggestions',
  };
};

for (const route of ['listing', 'full', 'suggestions'] as const) {
  for (const codeKind of ['SKU', 'GTIN'] as const) {
    it(`${route} requires the first Product to disclose the assigned Variant and current ${codeKind}`, () => {
      const match = { code: codeKind, historical: false, kind: 'code' };
      const exactTarget = { kind: 'variant', variantId };
      const item = { link, matches: [match], name: 'Product', productId };
      const exactHit = { ...item, exactTarget };
      const passes = (items: readonly unknown[], status = 200) =>
        matchesExactCode(
          route,
          { body: JSON.stringify(response(route, items)), elapsedMs: 1, status },
          { productId, variantId },
          codeKind,
        );
      expect(passes([exactHit])).toBe(true);
      expect(passes([exactHit, exactHit])).toBe(false);
      expect(passes([exactHit, { ...exactHit, productId: other }, { ...exactHit, productId: other }])).toBe(false);
      expect(passes([{ ...exactHit, matches: [match, { ...match, code: codeKind === 'SKU' ? 'GTIN' : 'SKU' }] }])).toBe(
        false,
      );
      expect(passes([{ ...exactHit, productId: other }, exactHit])).toBe(false);
      expect(passes([{ ...exactHit, matches: [{ ...match, historical: true }] }])).toBe(false);
      expect(passes([{ ...exactHit, matches: [] }])).toBe(false);
      expect(passes([{ ...exactHit, matches: [{ ...match, code: codeKind === 'SKU' ? 'GTIN' : 'SKU' }] }])).toBe(false);
      expect(passes([{ ...exactHit, exactTarget: { ...exactTarget, variantId: other } }])).toBe(false);
      expect(passes([item])).toBe(false);
      expect(passes([{ ...exactHit, privateField: true }])).toBe(false);
      expect(passes([exactHit], 201)).toBe(false);
    });
  }
}

it.effect('requires a current SKU but never the ungranted identity, including in headers', () =>
  Effect.gen(function* skuOnly() {
    const current = hit([code('SKU')]);
    for (const item of [
      current,
      hit([code('SKU')], { exactTarget: exactVariant }),
      hit([code('SKU', true)]),
      hit([code('SKU')], { name: variantId }),
      undefined,
    ]) {
      const { read } = scriptedReader((route) => answer(route, [item ?? current]));
      yield* probeSkuOnly(read, 'TESTHX', item === undefined ? undefined : target, Duration.zero).pipe(
        Effect.provideService(HttpClient.HttpClient, noHttp),
      );
    }
    const { read } = scriptedReader((route) => ({ ...answer(route, [current]), headers: [['x-leak', variantId]] }));
    yield* probeSkuOnly(read, 'TESTHX', target, Duration.zero).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    for (const route of ROUTES) {
      expect(
        checks
          .filter(({ step }) => step === `${route} current SKU without Variant display`)
          .map(({ verdict }) => verdict),
      ).toEqual(['PASS', 'FAIL', 'FAIL', 'FAIL', 'BLOCKED', 'FAIL']);
    }
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const emptyCode = (route: GuestRoute): Exchange => {
  const ready = { items: [], state: 'ready' };
  if (route === 'listing') {
    return json(200, { items: [], sort: 'RELEVANCE', state: 'results', total: 0 });
  }
  if (route === 'full') {
    return json(200, {
      categories: ready,
      content: ready,
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items: [], total: 0 },
      state: 'results',
    });
  }
  return json(200, { groups: [], state: 'suggestions' });
};

it.effect('checks GTIN edits, internal SKU punctuation and normalization independently', () =>
  Effect.gen(function* spelling() {
    const codes = exactCodesOf(token);
    for (const wrong of [false, true]) {
      const { read } = scriptedReader((route, query) => {
        if (query === codes.variantGtin) {
          return answer(route, [passing(EXACT)]);
        }
        if (query === codes.historicalSku) {
          return answer(route, [passing('historical')]);
        }
        if (query.startsWith(' ')) {
          return wrong ? emptyCode(route) : answer(route, [passing('historical')]);
        }
        if (query !== codes.historicalSku.replace('-', '') && query !== `0${codes.historicalSku}`) {
          expect(validateGtin(query).status).toBe('VALID');
          expect(Object.values(codes)).not.toContain(query);
        }
        return wrong ? answer(route, [passing(EXACT)]) : emptyCode(route);
      });
      yield* runCodeSpelling(read, target, codes).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));
    }
    const checks = yield* (yield* ProofRecorder).checks;
    for (const route of ROUTES) {
      for (const label of [
        'near GTIN',
        'SKU missing hyphen',
        'SKU with an added leading zero',
        'trimmed case-folded SKU',
      ]) {
        expect(checks.filter(({ step }) => step === `${route} ${label}`).map(({ verdict }) => verdict)).toEqual([
          'PASS',
          'FAIL',
        ]);
      }
    }
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('compares both unpublished codes including headers only after a visible control', () =>
  Effect.gen(function* unpublished() {
    const codes = exactCodesOf(token);
    const unknown = unknownRunCode(codes);
    expect(validateGtin(unknown).status).toBe('VALID');
    expect(Object.values(codes)).not.toContain(unknown);
    for (const mode of ['safe', 'clock', 'header', 'hit', 'missing', 'unseeded']) {
      const { read } = scriptedReader((route, query) => {
        if (query === unknown) {
          return { ...emptyCode(route), headers: [['date', 'Sun, 20 Dec 2026 10:00:00 GMT']] };
        }
        if (mode === 'clock') {
          return { ...emptyCode(route), headers: [['Date', 'Sun, 20 Dec 2026 10:00:01 GMT']] };
        }
        if (mode === 'header') {
          return { ...emptyCode(route), headers: [['x-count', '1']] };
        }
        return mode === 'hit' ? answer(route, [passing(EXACT)]) : emptyCode(route);
      });
      yield* unpublishedCodes(
        read,
        new Set(mode === 'missing' ? [] : ROUTES),
        mode === 'unseeded' ? Option.none() : Option.some(codes),
        { ...target, marker: token },
      ).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));
    }
    const checks = yield* (yield* ProofRecorder).checks;
    for (const route of ROUTES) {
      for (const kind of ['variantGtin', 'sharedCode']) {
        expect(
          checks
            .filter(({ step }) => step === `${route} unpublished ${kind} equals unknown code`)
            .map(({ verdict }) => verdict),
        ).toEqual(['PASS', 'PASS', 'FAIL', 'FAIL', 'BLOCKED', 'BLOCKED']);
      }
    }
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('names what the axis stage lacks for every dependent check', () =>
  Effect.gen(function* blocked() {
    yield* blockSiblingChecks('the seeded split Product of the axis stage');
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks).toHaveLength(4);
    expect(checks.every((c) => c.verdict === 'BLOCKED' && c.expected?.includes('axis stage') === true)).toBe(true);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const crossWords = 'alfazkabcdefghijbd blue red';
const controlWords = 'alfazkabcdefghijbd green';
const SiblingFaultSchema = Schema.Literals(['control', 'hint', 'stale', 'unprepared']);
type SiblingFault = typeof SiblingFaultSchema.Type;
const AXIS_STEP = 'sibling axis words group once without a Variant hint';
const CURRENT_STEP = 'second Variant SKU opens its current exact link';
const STORED_STEP = 'stored link selects no Variant after retirement';
const RETIRED_STEP = 'retired SKU no longer offers an exact target';
const siblings = (fault?: SiblingFault) =>
  Effect.gen(function* exercise() {
    let retired = false;
    const wrong = fault === 'hint' || fault === 'stale';
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(availableLink.url);
      expect(request.headers.has('authorization')).toBe(false);
      const selected = retired ? otherVariant : variantId;
      return new Response(
        `<h1>Šroubovák nerezový alfazkabcdefghijca</h1><a href="?variant=${selected}" ${!retired || fault === 'stale' ? 'aria-current="true"' : ''}></a>`,
      );
    };
    const { read } = scriptedReader((route, query) => {
      if (query === crossWords) {
        return json(200, {
          items: [fault === 'hint' ? passing(EXACT) : hit([title])],
          sort: 'RELEVANCE',
          state: 'results',
          total: 1,
        });
      }
      if (query === controlWords) {
        return fault === 'control'
          ? json(200, { items: [hit([title])], sort: 'RELEVANCE', state: 'results', total: 1 })
          : emptyCode(route);
      }
      return retired && !wrong
        ? emptyCode(route)
        : answer(route, [hit([code('SKU')], { exactTarget: exactVariant, link: availableLink })]);
    });
    yield* runSiblingChecks(
      read,
      {
        ...target,
        controlWords,
        crossWords,
        firstVariantId: otherVariant,
        prepare: Effect.succeed(fault !== 'unprepared'),
        retireSecond: Effect.sync(() => {
          retired = true;
          return true;
        }),
        sku: 'TESTHX',
      },
      Duration.zero,
    ).pipe(
      Effect.provideContext(yield* Layer.build(FetchHttpClient.layer)),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    expect(retired).toBe(fault !== 'unprepared');
    return (yield* (yield* ProofRecorder).checks).map(({ step, verdict }) => [step, verdict]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
it.effect('reopens the stored link anonymously after retiring the second Variant', () =>
  Effect.gen(function* valid() {
    expect(yield* siblings()).toEqual([
      [AXIS_STEP, 'PASS'],
      [CURRENT_STEP, 'PASS'],
      [STORED_STEP, 'PASS'],
      [RETIRED_STEP, 'PASS'],
    ]);
  }),
);
it.effect('fails invented sibling hints, substituted selections and stale SKU links', () =>
  Effect.gen(function* invented() {
    expect(yield* siblings('hint')).toEqual([
      [AXIS_STEP, 'FAIL'],
      [CURRENT_STEP, 'PASS'],
      [STORED_STEP, 'PASS'],
      [RETIRED_STEP, 'FAIL'],
    ]);
    const stale = yield* siblings('stale');
    expect(stale.slice(2)).toEqual([
      [STORED_STEP, 'FAIL'],
      [RETIRED_STEP, 'FAIL'],
    ]);
  }),
);
it.effect('blocks the word check when the axis words do not narrow the run word', () =>
  Effect.gen(function* uncontrolled() {
    expect((yield* siblings('control'))[0]).toEqual([AXIS_STEP, 'BLOCKED']);
  }),
);
it.effect('blocks every sibling check when the second Variant got no SKU of its own', () =>
  Effect.gen(function* unprepared() {
    const checks = yield* siblings('unprepared');
    expect(checks).toHaveLength(4);
    expect(checks.every(([, verdict]) => verdict === 'BLOCKED')).toBe(true);
  }),
);
