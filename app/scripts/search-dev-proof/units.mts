import { Duration, Effect, Option, Ref, Schema } from 'effect';

import type { StaffSession } from '../search-local/session.mts';
import { ensureAxisFixture } from './axis-fixture.mts';
import {
  CART_BASIS_READ_NEED,
  CART_SELECTIONS_NEED,
  addedVariant,
  axisStateOf,
  cleanAxisRun,
  emptyPopulation,
  prepareSiblingSku,
  readImpactBasis,
  retireAxisVariant,
  reviseMerchant,
  seedAxes,
} from './axis-seed.mts';
import type { AxisRun, AxisSeed } from './axis-seed.mts';
import { PEER_NEED, isolationPeer } from './config.mts';
import type { PeerScope } from './config.mts';
import { blockSiblingChecks, runSiblingChecks } from './exact-codes.mts';
import type { Exchange, JsonBody } from './http.mts';
import { classifyAnswer, newTally, Outcome } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { judgeRestart } from './paging.mts';
import { check, needOnDev, record } from './report.mts';
import { ownerStep, refusalFields, STOREFRONT_LOCALE } from './seed.mts';
import { liveSettingsOwner, readSettingsBaseline, runSettingsChange, saveLayer } from './settings.mts';
import type { Expected, SettingsInput } from './settings.mts';
import { judged, judgeListing, listingOf, passOrFail, recordSettled, settle, wordQuestion } from './settle.mts';
import type { Judgement } from './settle.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader } from './storefront.mts';
import { FacetSelectionKeySchema } from '../../verticals/commerce-search/shared/configuration/policy.ts';

/*
 * Catalog Variant Axes, descriptive attributes and Units as storefront filters (#1683, #1685, #1686, #1692, #1767,
 * #1768). The run seeds once (`axis-seed.mts`, on the fixed fixture of `axis-fixture.mts`), asks every question below
 * as a Guest of the registered storefront, hands the split Product to the exact-code sibling checks
 * (`exact-codes.mts`), and removes what it seeded in its cleanup, also after a failure or an interruption:
 *
 * - the split Product (Variants blue-M and red-L) matches blue and L alone but never blue AND L, under the active
 *   Variant policy and under the other one (a restored settings change); M OR L counts it once;
 * - the trio red-M, red-L, blue-M: red AND M returns the first, and adding L predicts and returns two Products;
 * - an axisless Product: once the storefront opts in both its `finish` (guest FACET) and its `pattern` (guest DISPLAY
 *   only), `finish` becomes a facet and `pattern` never does;
 * - a ruler of 127 and 254 cm: one cm bucket, found by 1270 mm and by a merchant Unit worth 2.54 cm (revised to
 *   1.27 cm), while a Unit without conversion is refused;
 * - a peer storefront and a peer Tenant (`--isolation-client`) serve none of the run's axis Products and never read
 *   the run's cm Unit as theirs.
 */
const PHASE = 'storefront';

/** A decimal without the trailing zeros of its fraction, nor a bare point. */
const canonicalAmount = (amount: string) => {
  if (!amount.includes('.')) {
    return amount;
  }
  let end = amount.length;
  while (amount[end - 1] === '0') {
    end -= 1;
  }
  return amount.slice(0, amount[end - 1] === '.' ? end - 1 : end);
};

/** Two decimals stating the same amount, whatever trailing zeros either spells. */
export const sameAmount = (left: string, right: string) => canonicalAmount(left) === canonicalAmount(right);

/** One measured axis value as Catalog published it: its attribute, Unit and amount, and the Products it should count. */
export interface MeasuredValue {
  readonly amount: string;
  readonly attributeId: string;
  readonly count: number;
  readonly unitId: string;
}

/** The attribute's facet group in a ready answer has exactly one bucket for the value, counting the expected Products. */
export const judgeMeasurementBucket = (answer: Exchange, value: MeasuredValue): Judgement =>
  Option.match(listingOf(answer), {
    onNone: () => judged('FAIL', { problem: 'no strict HTTP 200 listing' }),
    onSome: (page) => {
      if (page.facets?.state !== 'ready') {
        return judged('FAIL', { facets: page.facets?.state ?? 'none' });
      }
      const groups = page.facets.items.filter(
        (facet) =>
          facet.kind === 'values' && facet.key.kind === 'attribute' && facet.key.attributeId === value.attributeId,
      );
      const buckets = groups.flatMap((facet) =>
        facet.kind === 'values'
          ? facet.values.filter(
              (bucket) =>
                bucket.value.kind === 'measurement' &&
                bucket.value.unitId === value.unitId &&
                sameAmount(bucket.value.amount, value.amount),
            )
          : [],
      );
      return passOrFail(groups.length === 1 && buckets.length === 1 && buckets[0]?.count === value.count, {
        buckets: buckets.length,
        count: buckets[0]?.count ?? null,
        groups: groups.length,
      });
    },
  });

/** A browse of the run word narrowed to a range of the attribute in one Unit, inclusive at both bounds. */
export const rangeQuestion = (
  query: string,
  range: { readonly attributeId: string; readonly max: string; readonly min: string; readonly unitId: string },
): JsonBody => ({
  facets: true,
  filters: {
    attributes: [{ attributeId: range.attributeId, range: { max: range.max, min: range.min, unitId: range.unitId } }],
  },
  limit: 24,
  locale: STOREFRONT_LOCALE,
  query,
});

export const labels = {
  after: '100 revised merchant units find 127 cm',
  automatic: 'eligible colour and size axes appear automatically',
  before: '100 merchant units initially find 254 cm',
  blue: 'blue alone finds the split Product',
  bucket: 'cm bucket counts the measured Product once',
  description: 'axisless Product exposes its opted-in finish',
  distinct: 'M OR L counts the split Product once',
  expanded: 'red AND (M OR L) returns exactly P1 and P2',
  hidden: 'opted-in DISPLAY-only pattern makes no facet or count',
  large: 'L alone finds the split Product',
  merchant: '50 merchant units find 127 cm',
  millimetres: '1270 mm finds the 127 cm Variant',
  old: '50 revised merchant units no longer match',
  policy: 'blue AND L stays apart under the other Variant policy',
  population: 'all three prospective controls are visible',
  prospective: 'adding L to red M predicts two Products',
  selected: 'red AND M returns P1 and counts M once',
  split: 'blue AND L cannot combine different Variants',
  storefrontProducts: 'storefront peer serves no run axis Product',
  storefrontUnit: "storefront peer counts nothing in the run's cm Unit",
  tenantProducts: 'tenant peer serves no run axis Product',
  tenantUnit: "tenant peer refuses the run's cm Unit like an unknown Unit",
  unknown: 'no conversion refuses the merchant range',
};
type Name = keyof typeof labels;
const step = (name: Name) => `units: ${labels[name]}`;

/** Every axis and unit check BLOCKED, naming what is missing; a DEV need also goes to `needsOnDev`. */
export const blockUnits = (expected: string, need?: string) =>
  Effect.gen(function* blocked() {
    for (const label of Object.values(labels)) {
      yield* record(check(PHASE, `units: ${label}`, 'BLOCKED', { expected }));
    }
    if (need !== undefined) {
      yield* needOnDev(need);
    }
  });

const values = (attributeId: string, ...texts: string[]) => ({
  attributeId,
  values: texts.map((text) => ({ kind: 'text', text })),
});
const filtered = (query: string, ...attributes: ReturnType<typeof values>[]) => ({
  ...wordQuestion(STOREFRONT_LOCALE, query),
  filters: { attributes },
});
const bucketCount = (answer: Exchange, id: string, text: string, count: number) => {
  const page = listingOf(answer);
  if (Option.isNone(page) || page.value.facets?.state !== 'ready') {
    return false;
  }
  const matches = page.value.facets.items.flatMap((group) =>
    group.kind === 'values' && group.key.kind === 'attribute' && group.key.attributeId === id
      ? group.values.filter((bucket) => bucket.value.kind === 'text' && bucket.value.text === text)
      : [],
  );
  return matches.length === 1 && matches[0]?.count === count;
};
/** A ready facet answer with no attribute group but the allowed one. */
const onlyAttribute = (answer: Exchange, allowed: string) => {
  const page = listingOf(answer);
  return (
    Option.isSome(page) &&
    page.value.facets?.state === 'ready' &&
    page.value.facets.items.every((group) => group.key.kind !== 'attribute' || group.key.attributeId === allowed)
  );
};
interface Question {
  readonly body: JsonBody;
  readonly judge: (answer: Exchange) => Judgement;
  readonly name: Name;
  readonly requires: readonly Name[];
}
const question = (
  name: Name,
  body: JsonBody,
  productIds: readonly string[],
  requires: readonly Name[] = [],
  extra?: (answer: Exchange) => boolean,
): Question => ({
  body,
  judge: (answer) => {
    const result = judgeListing(answer, { productIds });
    if (result.verdict !== 'PASS' || extra === undefined) {
      return result;
    }
    return passOrFail(extra(answer), result.fields);
  },
  name,
  requires,
});
const red = 'red';
const blue = 'blue';
const medium = 'M';
const large = 'L';
/** The run word of the split Product narrowed to colour blue and size L: the two values of different Variants. */
export const crossVariantQuestion = (seed: AxisSeed) =>
  filtered(seed.words.split, values(seed.attributes.colour, blue), values(seed.attributes.size, large));
export const blueQuestion = (seed: AxisSeed) => filtered(seed.words.split, values(seed.attributes.colour, blue));
const axisQuestions = (seed: AxisSeed): Question[] => {
  const { attributes, trio, words } = seed;
  const witness = [seed.split.productId];
  const colour = (value: string) => values(attributes.colour, value);
  const size = (...items: string[]) => values(attributes.size, ...items);
  const selected = filtered(words.trio, colour(red), size(medium));
  return [
    question(
      'automatic',
      wordQuestion(STOREFRONT_LOCALE, words.split),
      witness,
      [],
      (a) => bucketCount(a, attributes.colour, blue, 1) && bucketCount(a, attributes.size, large, 1),
    ),
    question('blue', blueQuestion(seed), witness),
    question('large', filtered(words.split, size(large)), witness),
    question('split', crossVariantQuestion(seed), [], ['blue', 'large']),
    question(
      'distinct',
      filtered(words.split, size(medium, large)),
      witness,
      [],
      (a) => bucketCount(a, attributes.size, medium, 1) && bucketCount(a, attributes.size, large, 1),
    ),
    question('population', wordQuestion(STOREFRONT_LOCALE, words.trio), [trio.first, trio.second, trio.third]),
    question('selected', selected, [trio.first], ['population'], (a) => bucketCount(a, attributes.size, medium, 1)),
    question('prospective', selected, [trio.first], ['selected'], (a) => bucketCount(a, attributes.size, large, 2)),
    question(
      'expanded',
      filtered(words.trio, colour(red), size(medium, large)),
      [trio.first, trio.second],
      ['population'],
    ),
  ];
};
/** A refusal like the one an unconverted Unit gets: a declared 503 `SEARCH_UNAVAILABLE`. */
const refusedLikeUnknown = (answer: Exchange) => {
  const classified = classifyAnswer('listing', answer);
  return passOrFail(
    answer.status === 503 &&
      classified.outcome === Outcome.Unavailable &&
      classified.fields['code'] === 'SEARCH_UNAVAILABLE',
    { status: answer.status },
  );
};
const ranges = (seed: AxisSeed) => {
  const { attributes, units, words } = seed;
  const attributeId = attributes.distance;
  const range = (unitId: string, amount: string) =>
    rangeQuestion(words.length, { attributeId, max: amount, min: amount, unitId });
  const merchant = units.merchant.unitRef.resourceId;
  const has = (amount: string) => (answer: Exchange) =>
    judgeMeasurementBucket(answer, { amount, attributeId, count: 1, unitId: units.cm }).verdict === 'PASS';
  const unknown: Question = {
    body: range(units.unconverted, '50'),
    judge: refusedLikeUnknown,
    name: 'unknown',
    requires: ['merchant'],
  };
  return {
    initial: [
      question('bucket', wordQuestion(STOREFRONT_LOCALE, words.length), [seed.ruler], [], has('127')),
      question('millimetres', range(units.mm, '1270'), [seed.ruler], [], has('127')),
      question('merchant', range(merchant, '50'), [seed.ruler], [], has('127')),
      unknown,
      question('before', range(merchant, '100'), [seed.ruler], [], has('254')),
    ],
    revised: [
      question('after', range(merchant, '100'), [seed.ruler], ['before'], has('127')),
      question('old', range(merchant, '50'), [], ['merchant', 'after']),
    ],
  };
};

/** What the split questions answered while the other Variant policy was active. */
export interface PolicyObservation {
  readonly blue: Exchange;
  readonly policy: string;
  /** A cursor issued before the change restarted after it: the storefront serves the new policy. */
  readonly restarted: boolean;
  readonly split: Exchange;
}

/** E-FACET-LOGIC under the other policy: blue alone still finds the split Product, blue AND L still none. */
export const judgePolicy = (seed: AxisSeed, observed: Option.Option<PolicyObservation>): Judgement => {
  if (Option.isNone(observed)) {
    return judged('BLOCKED', { problem: 'no activated, restorable change of the storefront Variant policy' });
  }
  const { policy, restarted } = observed.value;
  if (!restarted) {
    return judged('BLOCKED', {
      policy,
      problem: 'no cursor of the earlier policy restarted, so the change was not seen',
    });
  }
  if (judgeListing(observed.value.blue, { productIds: [seed.split.productId] }).verdict !== 'PASS') {
    return judged('BLOCKED', { policy, problem: 'blue alone did not find the split Product under that policy' });
  }
  const split = judgeListing(observed.value.split, { productIds: [] });
  return passOrFail(split.verdict === 'PASS', { ...split.fields, policy });
};

interface PeerCheck {
  /** The run storefront's check whose PASS shows what the peer must not show. */
  readonly control: Name;
  readonly judge: (answer: Exchange) => Judgement;
  readonly name: Name;
  readonly question: JsonBody;
  readonly scope: PeerScope;
}

/** One question to one peer: BLOCKED without that peer or without the run storefront's control. */
const askPeer = (seed: AxisSeed, peers: PeerReaders, passed: ReadonlySet<Name>, peerCheck: PeerCheck) =>
  Effect.gen(function* peerAnswer() {
    const { control, judge, name, scope } = peerCheck;
    const peer = peers[scope];
    if (Option.isNone(peer)) {
      yield* record(check(PHASE, step(name), 'BLOCKED', { expected: PEER_NEED[scope] }));
      return;
    }
    if (!passed.has(control) || !passed.has('bucket')) {
      yield* record(check(PHASE, step(name), 'BLOCKED', { expected: `${labels[control]} on the run storefront` }));
      return;
    }
    const answer = yield* peer.value('listing', peerCheck.question);
    const judgement = judge(answer);
    const hidden = [seed.split.productId, seed.ruler, seed.attributes.colour, seed.attributes.size];
    const leaked = hidden.filter((id) => answer.body.includes(id)).length;
    yield* record(
      check(PHASE, step(name), judgement.verdict === 'PASS' && leaked === 0 ? 'PASS' : 'FAIL', {
        expected: 'nothing of the run storefront in the peer answer',
        fields: { ...judgement.fields, leaked },
      }),
    );
  });

const nothingListed = (answer: Exchange) => judgeListing(answer, { productIds: [] });

/** The run's axis Products and its cm Unit asked of the peer storefront and the peer Tenant. */
const peerChecks = (seed: AxisSeed, peers: PeerReaders, passed: ReadonlySet<Name>) =>
  Effect.gen(function* peerAnswers() {
    const products = wordQuestion(STOREFRONT_LOCALE, seed.words.split);
    const unit = rangeQuestion(seed.words.length, {
      attributeId: seed.attributes.distance,
      max: '127',
      min: '127',
      unitId: seed.units.cm,
    });
    const checks: readonly PeerCheck[] = [
      {
        control: 'automatic',
        judge: nothingListed,
        name: 'storefrontProducts',
        question: products,
        scope: 'storefront',
      },
      { control: 'bucket', judge: nothingListed, name: 'storefrontUnit', question: unit, scope: 'storefront' },
      { control: 'automatic', judge: nothingListed, name: 'tenantProducts', question: products, scope: 'tenant' },
      { control: 'unknown', judge: refusedLikeUnknown, name: 'tenantUnit', question: unit, scope: 'tenant' },
    ];
    for (const peerCheck of checks) {
      yield* askPeer(seed, peers, passed, peerCheck);
    }
  });

const descriptionChecks = (seed: AxisSeed, snapshot: Option.Option<Exchange>) =>
  Effect.gen(function* describe() {
    const { finish, pattern } = seed.attributes;
    const plain = wordQuestion(STOREFRONT_LOCALE, seed.words.plain);
    const offered = (a: Exchange) => bucketCount(a, finish, 'matte', 1);
    const checks = [
      question('description', plain, [seed.descriptive], [], offered),
      question(
        'hidden',
        plain,
        [seed.descriptive],
        [],
        (a) => offered(a) && onlyAttribute(a, finish) && !a.body.includes(pattern) && !a.body.includes('striped'),
      ),
    ];
    for (const q of checks) {
      if (Option.isNone(snapshot)) {
        yield* record(
          check(PHASE, step(q.name), 'BLOCKED', {
            expected: 'an activated, restorable storefront layer opting in the run finish and pattern',
          }),
        );
        continue;
      }
      const result = q.judge(snapshot.value);
      yield* record(check(PHASE, step(q.name), result.verdict, { fields: result.fields }));
    }
  });

export type PeerReaders = Readonly<Record<PeerScope, Option.Option<GuestRead>>>;

/** The questions and judges of one seeded run; the owner changes come in as effects, so a scripted DEV can drive it. */
export interface AxisExercise<R, S, T> {
  /** The live answer while the storefront opts in both run descriptive attributes, if that change was made. */
  readonly description: Effect.Effect<Option.Option<Exchange>, never, S>;
  readonly peers: PeerReaders;
  /** The split questions under the other Variant policy, if that change was made and restored. */
  readonly policy: Effect.Effect<Option.Option<PolicyObservation>, never, T>;
  readonly read: GuestRead;
  /** Whether Catalog revised the merchant Unit. */
  readonly revise: Effect.Effect<boolean, never, R>;
  readonly seed: AxisSeed;
  readonly timeout: Duration.Duration;
}

const missingControl = (q: Question, passed: ReadonlySet<Name>) => q.requires.find((key) => !passed.has(key));

export const exerciseAxes = <R, S, T>(input: AxisExercise<R, S, T>) =>
  Effect.gen(function* exercise() {
    const { read, seed, timeout } = input;
    const passed = new Set<Name>();
    const tally = newTally();
    const run = (q: Question, available: boolean) =>
      Effect.gen(function* ask() {
        const missing = missingControl(q, passed);
        if (!available || missing !== undefined) {
          yield* record(
            check(PHASE, step(q.name), 'BLOCKED', {
              expected: missing === undefined ? 'Catalog Unit revision' : labels[missing],
            }),
          );
          return;
        }
        const result = yield* settle(
          read,
          'listing',
          q.body,
          q.judge,
          q.name === 'unknown' ? Duration.zero : timeout,
          tally,
        );
        yield* recordSettled(step(q.name), labels[q.name], result);
        if (result.judgement.verdict === 'PASS') {
          passed.add(q.name);
        }
      });
    const { initial, revised } = ranges(seed);
    for (const q of [...axisQuestions(seed), ...initial]) {
      yield* run(q, true);
    }
    const policy = judgePolicy(seed, yield* input.policy);
    yield* record(check(PHASE, step('policy'), policy.verdict, { fields: policy.fields }));
    yield* descriptionChecks(seed, yield* input.description);
    const changed = yield* input.revise;
    for (const q of revised) {
      yield* run(q, changed);
    }
    yield* peerChecks(seed, input.peers, passed);
  });

const settingsInput = (state: AxisRun, read: GuestRead, timeout: Duration.Duration, query: string): SettingsInput => ({
  owner: liveSettingsOwner(state.run.session, state.run.runId, state.client),
  queries: [query],
  read,
  storefrontAppId: state.client.storefrontAppId,
  tenantId: state.run.session.tenantId,
  timeout,
  token: state.token,
});

const descriptiveLabel = 'units: descriptive facets';
/** Opts both run descriptive attributes into the storefront's facets, observes the answer and restores the layer. */
const observeDescription = (state: AxisRun, seed: AxisSeed, read: GuestRead, timeout: Duration.Duration) =>
  Effect.gen(function* observeDescriptionLayer() {
    const input = settingsInput(state, read, timeout, seed.words.plain);
    const baseline = yield* readSettingsBaseline(input, descriptiveLabel);
    if (Option.isNone(baseline)) {
      return Option.none<Exchange>();
    }
    const { layer } = baseline.value;
    const key = (resourceId: string) =>
      Schema.decodeUnknownOption(FacetSelectionKeySchema)({
        definitionRef: {
          moduleId: 'commerce.catalog',
          resourceId,
          resourceType: 'commerce.catalog.attribute-definition',
          tenantId: input.tenantId,
        },
        kind: 'DESCRIPTIVE_ATTRIBUTE',
      });
    const keys = Option.all([key(seed.attributes.finish), key(seed.attributes.pattern)]);
    if (Option.isNone(keys)) {
      yield* record(
        check(PHASE, descriptiveLabel, 'FAIL', { expected: 'valid Catalog descriptive definition references' }),
      );
      return Option.none<Exchange>();
    }
    const [finish, pattern] = keys.value;
    const selected = {
      ...layer,
      facetSelections: [
        ...(layer.facetSelections ?? []),
        { enabled: true, key: finish, order: 5 },
        { enabled: true, key: pattern, order: 6 },
      ],
    };
    const snapshot = yield* Ref.make(Option.none<Exchange>());
    const observe = (expected: Expected) =>
      Effect.gen(function* once() {
        const answer = yield* read('listing', wordQuestion(STOREFRONT_LOCALE, seed.words.plain));
        const found = judgeListing(answer, { productIds: [seed.descriptive] }).verdict === 'PASS';
        const offered = bucketCount(answer, seed.attributes.finish, 'matte', 1);
        if (expected === 'changed') {
          yield* Ref.set(snapshot, Option.some(answer));
        }
        const matches =
          found &&
          (expected === 'changed'
            ? offered
            : onlyAttribute(answer, '') && !answer.body.includes(seed.attributes.finish));
        return { fields: { found, offered }, matches };
      });
    yield* runSettingsChange(input, descriptiveLabel, baseline.value, {
      apply: saveLayer(input, selected),
      describe: 'opts the run finish and pattern into facets',
      observe,
      revert: saveLayer(input, layer),
    });
    return yield* Ref.get(snapshot);
  });

const policyLabel = 'units: Variant policy';
/** The next cursor of a one-item page of the trio word: issued under the configuration in force now. */
const openCursor = (read: GuestRead, pages: JsonBody) =>
  read('listing', pages).pipe(
    Effect.map((answer) => Option.flatMap(listingOf(answer), (page) => Option.fromUndefinedOr(page.nextCursor))),
  );
/** Whether that cursor now restarts: the storefront serves the changed configuration. */
const restartsAfterChange = (read: GuestRead, pages: JsonBody, cursor: Option.Option<string>) =>
  Option.match(cursor, {
    onNone: () => Effect.succeed(false),
    onSome: (issued) =>
      read('listing', { ...pages, cursor: issued }).pipe(
        Effect.map((answer) => judgeRestart(answer).verdict === 'PASS'),
      ),
  });
/** Switches the storefront to the other Variant policy, asks the split questions and restores the policy. */
const observePolicy = (state: AxisRun, seed: AxisSeed, read: GuestRead, timeout: Duration.Duration) =>
  Effect.gen(function* observeOtherPolicy() {
    const input = settingsInput(state, read, timeout, seed.words.split);
    const baseline = yield* readSettingsBaseline(input, policyLabel);
    if (Option.isNone(baseline)) {
      return Option.none<PolicyObservation>();
    }
    const { layer, view } = baseline.value;
    const policy = view.options.variantPolicy === 'STRICT_COMPATIBILITY' ? 'BROAD_PRODUCT' : 'STRICT_COMPATIBILITY';
    const pages: JsonBody = { limit: 1, locale: STOREFRONT_LOCALE, query: seed.words.trio };
    const cursor = yield* Ref.make(Option.none<string>());
    const snapshot = yield* Ref.make(Option.none<PolicyObservation>());
    const observe = (expected: Expected) =>
      Effect.gen(function* once() {
        const blueAnswer = yield* read('listing', blueQuestion(seed));
        const splitAnswer = yield* read('listing', crossVariantQuestion(seed));
        const found = judgeListing(blueAnswer, { productIds: [seed.split.productId] }).verdict === 'PASS';
        if (expected === 'original') {
          if (Option.isNone(yield* Ref.get(cursor))) {
            yield* Ref.set(cursor, yield* openCursor(read, pages));
          }
          return { fields: { found }, matches: found };
        }
        const restarted = yield* restartsAfterChange(read, pages, yield* Ref.get(cursor));
        yield* Ref.set(snapshot, Option.some({ blue: blueAnswer, policy, restarted, split: splitAnswer }));
        return { fields: { found, restarted }, matches: found && restarted };
      });
    yield* runSettingsChange(input, policyLabel, baseline.value, {
      apply: saveLayer(input, { ...layer, variantPolicy: policy }),
      describe: `switches the Variant policy to ${policy}`,
      observe,
      revert: saveLayer(input, layer),
    });
    return yield* Ref.get(snapshot);
  });

/** The peer readers the axis checks use, each picked from `--isolation-client` by its scope. */
const peerReader = (config: PinnedConfig, state: AxisRun, scope: PeerScope) =>
  Option.match(isolationPeer(config, state.client, scope), {
    onNone: () => Effect.succeed(Option.none<GuestRead>()),
    onSome: (peer) => openGuestReader(config, peer, scope),
  });
const peerReaders = (config: PinnedConfig, state: AxisRun) =>
  Effect.gen(function* readers() {
    return {
      storefront: yield* peerReader(config, state, 'storefront'),
      tenant: yield* peerReader(config, state, 'tenant'),
    } satisfies PeerReaders;
  });

/** The split Product as the exact-code sibling checks use it: red-L gets its own SKU, and they retire it. */
const siblingFixtureOf = (state: AxisRun, seed: AxisSeed) => ({
  controlWords: `${seed.words.split} green`,
  crossWords: `${seed.words.split} ${blue} ${red}`,
  firstVariantId: seed.split.first.variantId,
  prepare: prepareSiblingSku(state, seed.split.second.variantId, `${state.token.toUpperCase()}-SIB`),
  productId: seed.split.productId,
  retireSecond: addedVariant(state, seed.split.second.variantId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (variant) => retireAxisVariant(state, variant, PHASE).pipe(Effect.map(Option.isSome)),
      }),
    ),
  ),
  sku: `${state.token.toUpperCase()}-SIB`,
  variantId: seed.split.second.variantId,
});

const SIBLING_NEED = 'the seeded split Product of the axis stage (Variants blue-M and red-L)';

const checkSeeded = (config: PinnedConfig, state: AxisRun, read: GuestRead, timeout: Duration.Duration) =>
  Effect.gen(function* seedAndAsk() {
    const seeded = yield* ownerStep(
      PHASE,
      'axis: seed the run Products and merchant Units',
      seedAxes(state),
      (seed) => ({
        productId: seed.split.productId,
      }),
    );
    if (Option.isNone(seeded)) {
      yield* blockUnits('the run axis Products seeded and published');
      yield* blockSiblingChecks(SIBLING_NEED);
      return;
    }
    const seed = seeded.value;
    const revise = ownerStep(
      PHASE,
      'axis: revise the merchant conversion',
      reviseMerchant(state, seed.units.merchant),
      (r) => ({
        revision: r.revision,
      }),
    ).pipe(Effect.map(Option.isSome));
    yield* exerciseAxes({
      description: observeDescription(state, seed, read, timeout),
      peers: yield* peerReaders(config, state),
      policy: observePolicy(state, seed, read, timeout),
      read,
      revise,
      seed,
      timeout,
    });
    yield* runSiblingChecks(read, siblingFixtureOf(state, seed), timeout);
  });

export interface AxisStageInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  readonly runId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

/**
 * The axis stage: the fixture found (or created once), Cart's basis read, one seed for every axis, unit and sibling
 * check, and the cleanup of that seed, which always runs once the seed began.
 */
export const runAxisStage = (input: AxisStageInput) =>
  Effect.gen(function* axisStage() {
    const signedIn = 'demo-owner signed in and the Demo Storefront Client with a token';
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* blockUnits(signedIn);
      yield* blockSiblingChecks(signedIn);
      return;
    }
    const session = input.actor.value;
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* blockUnits(signedIn);
      yield* blockSiblingChecks(signedIn);
      return;
    }
    const run = { runId: input.runId, session };
    const basisStep = "axis: Cart's open-selection impact basis";
    const basis = yield* Effect.matchEffect(readImpactBasis(run, basisStep), {
      onFailure: (error) =>
        record(
          check(PHASE, basisStep, 'BLOCKED', { expected: CART_BASIS_READ_NEED, fields: refusalFields(error) }),
        ).pipe(Effect.as(Option.none<string>())),
      onSuccess: (token) =>
        record(check(PHASE, basisStep, 'PASS', { fields: { emptyPopulation: emptyPopulation(token) } })).pipe(
          Effect.as(Option.some(token)),
        ),
    });
    const missing = Option.match(basis, {
      onNone: () => Option.some(CART_BASIS_READ_NEED),
      onSome: (token) => (emptyPopulation(token) ? Option.none<string>() : Option.some(CART_SELECTIONS_NEED)),
    });
    if (Option.isSome(missing)) {
      yield* blockUnits(missing.value, missing.value);
      yield* blockSiblingChecks(missing.value);
      return;
    }
    const fixture = yield* ensureAxisFixture(session);
    if (Option.isNone(fixture)) {
      const need = 'the fixed Search proof fixture (see the axis fixture checks)';
      yield* blockUnits(need);
      yield* blockSiblingChecks(need);
      return;
    }
    const state = yield* axisStateOf({ client, fixture: fixture.value, run, token: input.token });
    yield* Effect.acquireUseRelease(
      Effect.succeed(state),
      (seeded) => checkSeeded(input.config, seeded, guest.value, input.timeout),
      (seeded) => cleanAxisRun(seeded),
    );
  });
