import { HttpClient } from 'effect/http';
import { Duration, Effect, Option, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontProductSearchRequestSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { AxisSeed } from './axis-seed.mts';
import { PEER_NEED } from './config.mts';
import type { Exchange, JsonBody, JsonValue } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import { CART_BASIS_READ_NEED } from './axis-seed.mts';
import { blockUnits, exerciseAxes, judgeMeasurementBucket, labels, rangeQuestion, sameAmount } from './units.mts';
import type { PeerReaders, PolicyObservation } from './units.mts';

/*
 * Catalog Variant Axes, descriptive attributes and Units as storefront filters (#1683, #1685, #1767, #1768), judged
 * from answers DEV could give: every named check passes for a well-behaved storefront, fails for its own wrong
 * behaviour, and is BLOCKED, naming what is missing, without its control, its restorable settings change or its peer.
 */

const attributeId = '44444444-4444-4444-8444-444444444444';
const cm = '55555555-5555-4555-8555-555555555555';
const mm = '66666666-6666-4666-8666-666666666666';
const productId = '2f6d0b64-4a4e-4e43-9a51-3c3f7a1d2b01';
const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const id = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;

const seed: AxisSeed = {
  attributes: { colour: id(3), distance: attributeId, finish: id(5), pattern: id(6), size: id(4) },
  descriptive: id(7),
  ruler: productId,
  split: { first: { revision: 2, variantId: id(12) }, productId: id(11), second: { revision: 2, variantId: id(13) } },
  trio: { first: id(8), second: id(9), third: id(10) },
  units: {
    cm,
    merchant: {
      revision: Ref.makeUnsafe(1),
      unitRef: { moduleId: 'commerce.catalog', resourceId: id(1), resourceType: 'commerce.catalog.unit', tenantId },
    },
    mm,
    unconverted: id(2),
  },
  words: { length: 'length', plain: 'plain', split: 'split', trio: 'trio' },
};

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const result = (ids: readonly string[], items: JsonValue[] = []): Exchange => ({
  body: encode({
    facets: { items, state: 'ready' },
    items: ids.map((key) => ({
      link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
      matches: [],
      name: 'Vrták',
      productId: key,
    })),
    sort: 'RELEVANCE',
    state: 'results',
    total: ids.length,
  }),
  elapsedMs: 1,
  status: 200,
});
const axis = (values: readonly { readonly amount: string; readonly count: number; readonly unitId: string }[]) => ({
  items: [
    {
      key: { attributeId, kind: 'attribute' },
      kind: 'values',
      values: values.map(({ amount, count, unitId }) => ({ count, value: { amount, kind: 'measurement', unitId } })),
    },
  ],
  state: 'ready',
});
const withFacets = (facets: JsonValue): Exchange => {
  const page = result([productId]);
  const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(page.body);
  return { ...page, body: encode({ ...body, facets }) };
};
const measure = (amount: string, unitId = cm, count = 1) => withFacets(axis([{ amount, count, unitId }]));
const group = (key: string, text: string, count = 1) => ({
  key: { attributeId: key, kind: 'attribute' },
  kind: 'values',
  values: [{ count, value: { kind: 'text', text } }],
});
const unavailable: Exchange = {
  body: encode({ code: 'SEARCH_UNAVAILABLE', retryable: true, status: 503 }),
  elapsedMs: 1,
  status: 503,
};

it.effect('finds one cm bucket counting its Product, whatever trailing zeros its amount spells', () =>
  Effect.sync(() => {
    const value = { amount: '25', attributeId, count: 1, unitId: cm };
    expect(judgeMeasurementBucket(measure('25.0'), value).verdict).toBe('PASS');
    expect(sameAmount('25.50', '25.5')).toBe(true);
    expect(sameAmount('250', '25')).toBe(false);
    // The same amount in another Unit is another value; a wrong count, unavailable facets or no answer fail.
    expect(judgeMeasurementBucket(measure('25', mm), value).verdict).toBe('FAIL');
    expect(judgeMeasurementBucket(measure('25', cm, 2), value).verdict).toBe('FAIL');
    expect(judgeMeasurementBucket(withFacets({ state: 'unavailable' }), value).verdict).toBe('FAIL');
    expect(judgeMeasurementBucket(unavailable, value).verdict).toBe('FAIL');
  }),
);

it.effect('asks a range in mm as a valid public Product search', () =>
  Effect.sync(() => {
    const question = rangeQuestion('alfazkabcdefghijeb', { attributeId, max: '250', min: '250', unitId: mm });
    expect(Schema.is(StorefrontProductSearchRequestSchema)(question)).toBe(true);
  }),
);

const split = [seed.split.productId];
const small = group(seed.attributes.size, 'M');
const large = group(seed.attributes.size, 'L');
/** The run storefront's answers, in the order the checks ask: nine axis questions, five ranges, two revised ranges. */
const answers = () => [
  result(split, [group(seed.attributes.colour, 'blue'), large]),
  result(split),
  result(split),
  result([]),
  result(split, [{ ...small, values: [...small.values, ...large.values] }]),
  result([seed.trio.first, seed.trio.second, seed.trio.third]),
  result([seed.trio.first], [small]),
  result([seed.trio.first], [group(seed.attributes.size, 'L', 2)]),
  result([seed.trio.first, seed.trio.second]),
  measure('127'),
  measure('127'),
  measure('127'),
  unavailable,
  measure('254'),
  measure('127'),
  result([]),
];
const described = result([seed.descriptive], [group(seed.attributes.finish, 'matte')]);
const observed: PolicyObservation = {
  blue: result(split),
  policy: 'BROAD_PRODUCT',
  restarted: true,
  split: result([]),
};
const scripted =
  (script: Exchange[]): GuestRead =>
  (_route, body: JsonBody) => {
    expect(Schema.is(StorefrontProductSearchRequestSchema)(body)).toBe(true);
    const answer = script.shift();
    return answer === undefined ? Effect.die('unexpected question') : Effect.succeed(answer);
  };
const peersOf = (storefront: Exchange[], tenant: Exchange[]): PeerReaders => ({
  storefront: Option.some(scripted(storefront)),
  tenant: Option.some(scripted(tenant)),
});

interface Scenario {
  readonly description?: Option.Option<Exchange>;
  readonly peers?: PeerReaders;
  readonly policy?: Option.Option<PolicyObservation>;
  readonly revised?: boolean;
  readonly script?: Exchange[];
}
const noHttp = HttpClient.make(() => Effect.die('unexpected HTTP'));
const exercise = (scenario: Scenario = {}) =>
  Effect.gen(function* scriptedRun() {
    yield* exerciseAxes({
      description: Effect.succeed(scenario.description ?? Option.some(described)),
      peers: scenario.peers ?? peersOf([result([]), result([])], [result([]), unavailable]),
      policy: Effect.succeed(scenario.policy ?? Option.some(observed)),
      read: scripted(scenario.script ?? answers()),
      revise: Effect.succeed(scenario.revised ?? true),
      seed,
      timeout: Duration.zero,
    });
    return yield* (yield* ProofRecorder).checks;
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, noHttp),
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
  );
const verdictOf = (checks: readonly { readonly step: string; readonly verdict: string }[], label: string) =>
  checks.find((c) => c.step === `units: ${label}`)?.verdict;

it.effect('passes every named check for a coherent storefront and both isolated peers', () =>
  Effect.gen(function* valid() {
    const checks = yield* exercise();
    expect(checks.filter((c) => c.verdict !== 'PASS')).toEqual([]);
    expect(checks.map((c) => c.step)).toEqual(expect.arrayContaining(Object.values(labels).map((l) => `units: ${l}`)));
    expect(checks).toHaveLength(Object.keys(labels).length);
  }),
);

const faults = [
  [0, labels.automatic, result(split)],
  [1, labels.blue, result([])],
  [2, labels.large, result([])],
  [3, labels.split, result(split)],
  [4, labels.distinct, result([...split, ...split])],
  [5, labels.population, result([seed.trio.first])],
  [6, labels.selected, result([seed.trio.first], [group(seed.attributes.size, 'M', 2)])],
  [7, labels.prospective, result([seed.trio.first], [large])],
  [8, labels.expanded, result([seed.trio.first, seed.trio.second, seed.trio.third])],
  [9, labels.bucket, measure('254')],
  [10, labels.millimetres, result([])],
  [11, labels.merchant, measure('254')],
  [12, labels.unknown, measure('127')],
  [13, labels.before, measure('127')],
  [14, labels.after, measure('254')],
  [15, labels.old, measure('127')],
] as const;
for (const [index, label, wrong] of faults) {
  it.effect(`fails "${label}" when the storefront answers it wrongly`, () =>
    Effect.gen(function* faulty() {
      const script = answers();
      script[index] = wrong;
      expect(verdictOf(yield* exercise({ script }), label)).toBe('FAIL');
    }),
  );
}

it.effect('fails the other-policy check when blue AND L finds the split Product under that policy', () =>
  Effect.gen(function* combined() {
    const checks = yield* exercise({ policy: Option.some({ ...observed, split: result(split) }) });
    expect(verdictOf(checks, labels.policy)).toBe('FAIL');
    expect(verdictOf(checks, labels.split)).toBe('PASS');
  }),
);

it.effect('fails the finish facet without its bucket and the pattern control once pattern makes a facet', () =>
  Effect.gen(function* descriptive() {
    const missing = yield* exercise({ description: Option.some(result([seed.descriptive])) });
    expect(verdictOf(missing, labels.description)).toBe('FAIL');
    const leaked = yield* exercise({
      description: Option.some(
        result([seed.descriptive], [group(seed.attributes.finish, 'matte'), group(seed.attributes.pattern, 'striped')]),
      ),
    });
    expect(verdictOf(leaked, labels.description)).toBe('PASS');
    expect(verdictOf(leaked, labels.hidden)).toBe('FAIL');
  }),
);

it.effect("fails a peer that serves a run axis Product, counts the run's cm Unit or answers it as its own", () =>
  Effect.gen(function* peers() {
    const listed = yield* exercise({ peers: peersOf([result(split), result([])], [result([]), unavailable]) });
    expect(verdictOf(listed, labels.storefrontProducts)).toBe('FAIL');
    const counted = yield* exercise({ peers: peersOf([result([]), measure('127')], [result([]), unavailable]) });
    expect(verdictOf(counted, labels.storefrontUnit)).toBe('FAIL');
    const accepted = yield* exercise({ peers: peersOf([result([]), result([])], [result([]), result([])]) });
    expect(verdictOf(accepted, labels.tenantUnit)).toBe('FAIL');
    const named = yield* exercise({
      peers: peersOf([result([]), result([])], [result([], [group(seed.attributes.colour, 'blue')]), unavailable]),
    });
    expect(verdictOf(named, labels.tenantProducts)).toBe('FAIL');
  }),
);

it.effect('blocks only the dependent checks without a settings change, a Unit revision or a peer', () =>
  Effect.gen(function* missing() {
    const checks = yield* exercise({
      description: Option.none(),
      peers: { storefront: Option.none(), tenant: Option.none() },
      policy: Option.none(),
      revised: false,
    });
    const blocked = checks.filter((c) => c.verdict === 'BLOCKED');
    expect(blocked.map((c) => c.step)).toEqual(
      [
        labels.policy,
        labels.description,
        labels.hidden,
        labels.after,
        labels.old,
        labels.storefrontProducts,
        labels.storefrontUnit,
        labels.tenantProducts,
        labels.tenantUnit,
      ].map((label) => `units: ${label}`),
    );
    expect(checks.find((c) => c.step === `units: ${labels.tenantUnit}`)?.expected).toBe(PEER_NEED.tenant);
    const unseen = yield* exercise({ policy: Option.some({ ...observed, restarted: false }) });
    expect(verdictOf(unseen, labels.policy)).toBe('BLOCKED');
    const uncontrolled = yield* exercise({ policy: Option.some({ ...observed, blue: result([]) }) });
    expect(verdictOf(uncontrolled, labels.policy)).toBe('BLOCKED');
  }),
);

it.effect('blocks a peer check whose control did not pass on the run storefront', () =>
  Effect.gen(function* uncontrolled() {
    const script = answers();
    script[0] = result(split);
    const checks = yield* exercise({ peers: peersOf([result([])], [unavailable]), script });
    expect(verdictOf(checks, labels.storefrontProducts)).toBe('BLOCKED');
    expect(verdictOf(checks, labels.tenantProducts)).toBe('BLOCKED');
    expect(verdictOf(checks, labels.tenantUnit)).toBe('PASS');
  }),
);

it.effect('reports every axis and unit check BLOCKED, and the DEV need once, without the Cart basis read', () =>
  Effect.gen(function* blocked() {
    yield* blockUnits(CART_BASIS_READ_NEED, CART_BASIS_READ_NEED);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    expect(checks).toHaveLength(Object.keys(labels).length);
    expect(checks.every((c) => c.verdict === 'BLOCKED' && c.expected === CART_BASIS_READ_NEED)).toBe(true);
    expect(yield* recorder.needsOnDev).toEqual([CART_BASIS_READ_NEED]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
