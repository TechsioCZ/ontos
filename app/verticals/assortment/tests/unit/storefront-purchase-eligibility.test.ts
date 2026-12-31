import {
  STOREFRONT_PURCHASE_ELIGIBILITY_ITEMS_MAXIMUM,
  StorefrontPurchaseEligibilityRequestSchema,
} from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Deferred, Effect, Fiber, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import {
  OperationalScopeTransaction,
  installOperationalScopeFromTransactionService,
} from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { AssortmentOwnerResourceRefSchema } from '../../shared/domain/decision-contracts.ts';
import { runStorefrontPurchaseEligibility } from '../../src/api/storefront-purchase-eligibility.read.ts';
import { ownerWorld, purchaseContext } from '../support/storefront-visibility-owners.ts';
import type {
  CatalogProductFact,
  OwnerWorld,
  StorefrontOwnerFixture,
  VisibilityContextOptions,
} from '../support/storefront-visibility-owners.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (n: number) => `018f8b4e-35a2-7b51-8d56-${String(n).padStart(12, '0')}` as const;
const tenantId = id(1);
const legalEntityId = id(2);
const storefrontApplicationId = id(3);
const marketId = id(4);
const categoryId = id(7);
/** Every Variant of these questions has its own Product, and its own evidence once it is decided. */
const productOf = (variant: number) => id(100 + variant);
const variantOf = (variant: number) => id(200 + variant);
const evidenceOf = (variant: number) => id(300 + variant);
const productId = productOf(1);
const evidenceId = evidenceOf(1);
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const scope = {
  authBindingId: id(9),
  authContextRef: 'storefront-key',
  authMethod: 'api_key',
  correlationId: id(10),
  legalEntityId,
  principalId: id(11),
  tenantId,
  trustedStorefrontId: 'guest-shop',
} satisfies OperationalScope;
const definition = catalogRef('commerce.catalog.package-definition', id(12));
const packageOption = { contentRevision: { resourceRef: definition, revision: 1 }, optionRef: definition };
const itemOf = (variant: number, packaged = false) => {
  const plain = {
    productRef: catalogRef('commerce.catalog.product', productOf(variant)),
    variantRef: catalogRef('commerce.catalog.variant', variantOf(variant)),
  };
  return {
    amount: '2',
    selection: packaged ? { ...plain, packageOption } : plain,
    unitRef: catalogRef('commerce.catalog.product-unit', id(13)),
  };
};
const requestOf = (...items: readonly ReturnType<typeof itemOf>[]) =>
  Schema.decodeUnknownSync(StorefrontPurchaseEligibilityRequestSchema)({ items, marketId });
const setOf = (...variants: readonly number[]) => requestOf(...variants.map((variant) => itemOf(variant)));
const question = setOf(1);

const selectorOf = (target?: Readonly<{ categoryId: string } | { variantId: string }>) => {
  if (target === undefined) {
    return { selectorKind: 'ALL', selectorOwnerModuleId: null, selectorResourceId: null, selectorResourceType: null };
  }
  return 'categoryId' in target
    ? {
        selectorKind: 'CATEGORY',
        selectorOwnerModuleId: 'commerce.catalog',
        selectorResourceId: target.categoryId,
        selectorResourceType: 'commerce.catalog.product-category',
      }
    : {
        selectorKind: 'VARIANT',
        selectorOwnerModuleId: 'commerce.catalog',
        selectorResourceId: target.variantId,
        selectorResourceType: 'commerce.catalog.variant',
      };
};

/** One Current SHARED PURCHASE rule as the owner routine states it: over everything, or over one Catalog target. */
const rule = (
  n: number,
  effect: 'ALLOW' | 'DENY',
  target?: Readonly<{ categoryId: string } | { variantId: string }>,
) => ({
  bindingEnd: null,
  bindingId: id(n),
  channelResourceId: 'B2C',
  effectiveFrom: '2020-01-01T00:00:00.000Z',
  marketResourceId: null,
  revisionEffect: effect,
  revisionId: id(n + 1),
  revisionNumber: 1,
  revisionPurpose: 'PURCHASE',
  ...selectorOf(target),
  semanticFingerprint: `rule-${n}`,
  stableRuleId: id(n + 2),
  stableRuleRetiredAt: null,
  storefrontResourceId: null,
});

interface Policy {
  bindings: readonly ReturnType<typeof rule>[];
  generation: string;
}
const allowed: Policy = { bindings: [rule(20, 'ALLOW')], generation: id(80) };
const denied: Policy = { bindings: [rule(30, 'DENY')], generation: id(81) };
const byCategory: Policy = { bindings: [rule(40, 'ALLOW', { categoryId })], generation: id(82) };
const categoryWorld = { products: new Map([[productId, [categoryId]]]) };

const GuestContextInputSchema = Schema.Tuple([Schema.Record(Schema.String, Schema.Json)]);
const RecordedDecisionSchema = Schema.Tuple([
  Schema.Struct({
    materialFingerprint: Schema.String,
    outcome: Schema.Literals(['ELIGIBLE', 'INELIGIBLE']),
    requestJson: Schema.Struct({
      constituent: Schema.Struct({
        catalogSelection: Schema.Struct({ variantRef: AssortmentOwnerResourceRefSchema }),
      }),
    }),
  }),
]);
type RecordedDecision = (typeof RecordedDecisionSchema.Type)[0];
const recordedVariant = ({ requestJson }: RecordedDecision) =>
  Number(requestJson.constituent.catalogSelection.variantRef.resourceId.slice(-12)) - 200;

type OwnerCall = Parameters<NonNullable<VisibilityContextOptions['onCall']>>[0];

interface Scenario {
  /** Runs before each owner answers, with the number of times that owner was asked before. */
  readonly onCall?: (
    owner: OwnerCall,
    previous: number,
    state: ScenarioState,
    about: readonly string[],
  ) => Effect.Effect<void>;
  /** Runs before the decision of a Variant is recorded. */
  readonly onRecord?: (variant: number) => Effect.Effect<void>;
  readonly policy?: Policy;
  readonly question?: typeof question;
  readonly world?: Partial<OwnerWorld>;
}
interface ScenarioState {
  policy: Policy;
  world: OwnerWorld;
}

/**
 * The registered run over scripted owners and scripted owner routines. Candidate materialization, the resolver, the
 * proofs, their final revalidation and the evidence record are the production implementations.
 */
const scenario = ({
  onCall,
  onRecord = () => Effect.void,
  policy = allowed,
  question: asked = question,
  world,
}: Scenario = {}) => {
  const state: ScenarioState = { policy, world: ownerWorld(world) };
  const steps: string[] = [];
  const records: RecordedDecision[] = [];
  const answer = (name: string, values: readonly unknown[]): Effect.Effect<object> => {
    if (name === 'record_guest_browse_context') {
      return Effect.succeed(Schema.decodeUnknownSync(GuestContextInputSchema)(values)[0]);
    }
    if (name === 'read_guest_purchase_candidates') {
      return Effect.succeed(state.policy);
    }
    expect(name).toBe('record_guest_purchase_decision_evidence');
    const [record] = Schema.decodeUnknownSync(RecordedDecisionSchema)(values);
    records.push(record);
    return onRecord(recordedVariant(record)).pipe(
      Effect.as({ decisionEvidenceId: evidenceOf(recordedVariant(record)) }),
    );
  };
  const invoke: ScopedRoutineInvoker['invoke'] = (routine, values) =>
    Effect.suspend(() => {
      steps.push(routine.name);
      return answer(routine.name, values).pipe(
        Effect.flatMap((payload) => Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ payload }])),
      );
    }).pipe(Effect.orDie);
  const scoped = Effect.gen(function* scopedTransaction() {
    const connection = testSqlConnection(() => Effect.die('A purchase decision issues no SQL outside its routines'));
    const pg = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* Effect.provideContext(makeWithDefaults(), pg);
    return yield* installOperationalScopeFromTransactionService(scope).pipe(
      Effect.provideService(OperationalScopeTransaction, {
        delete: database.delete.bind(database),
        insert: database.insert.bind(database),
        install: () => Effect.succeed('session_setting' as const),
        scopedRoutineInvoker: () => ({ invoke }),
        select: database.select.bind(database),
        update: database.update.bind(database),
        verify: Effect.succeed(Option.some({ legal_entity_id: legalEntityId, tenant_id: tenantId })),
      }),
    );
  }).pipe(Effect.orDie);
  const fixture: StorefrontOwnerFixture = {
    asRuntime: (operation) => scoped.pipe(Effect.scoped, Effect.flatMap(operation)),
    legalEntityId,
    marketId,
    scope,
    storefrontApplicationId,
    tenantId,
  };
  const context = purchaseContext(fixture, {
    onCall: (owner, previous, about) =>
      Effect.suspend(() => {
        steps.push(owner);
        return onCall?.(owner, previous, state, about) ?? Effect.void;
      }),
    world: () => state.world,
  });
  const answers = runStorefrontPurchaseEligibility(asked, context).pipe(Effect.map(({ result }) => result.answers));
  return {
    answers,
    /** The answer to a question about one item. */
    read: answers.pipe(Effect.map(([only]) => only)),
    records,
    steps,
  };
};

const refusalOf = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  request.pipe(
    Effect.flip,
    Effect.map((failure) => {
      if (Schema.is(ReadHandlerUnavailable)(failure)) {
        return 'UNAVAILABLE';
      }
      return Schema.is(ReadPermissionDenied)(failure) ? 'DENIED' : failure;
    }),
  );

const OWNERS = ['application', 'market', 'meaning'] as const;
const OBSERVE = ['record_guest_browse_context', 'read_guest_purchase_candidates'];
const PUBLISH = ['read_guest_purchase_candidates', 'record_guest_purchase_decision_evidence'];
const UNDECIDED = { outcome: 'INDETERMINATE' };
const UNAVAILABLE = { outcome: 'UNAVAILABLE' };
const outcomesOf = (records: readonly RecordedDecision[]) => records.map(({ outcome }) => outcome);

it.live('asks its three owners at once, decides, asks all three again at once, then reads the policy and records', () =>
  Effect.gen(function* rounds() {
    // Each round is answered only once all three owners are waiting, so asking them in turn would never end.
    const together = yield* Effect.all([Deferred.make<true>(), Deferred.make<true>()], { concurrency: 1 });
    const waiting = [0, 0];
    const { read, records, steps } = scenario({
      onCall: (_owner, round) => {
        const all = together[round];
        if (all === undefined) {
          return Effect.die('An unchanged decision asks each owner twice');
        }
        waiting[round] = (waiting[round] ?? 0) + 1;
        return (waiting[round] === OWNERS.length ? Deferred.succeed(all, true) : Effect.void).pipe(
          Effect.andThen(Deferred.await(all)),
          Effect.asVoid,
        );
      },
    });
    expect(yield* read).toMatchObject({ decisionEvidenceId: evidenceId, outcome: 'ELIGIBLE' });
    expect(steps.slice(0, 3).toSorted()).toEqual(OWNERS);
    expect(steps.slice(3, 5)).toEqual(OBSERVE);
    expect(steps.slice(5, 8).toSorted()).toEqual(OWNERS);
    expect(steps.slice(8)).toEqual(PUBLISH);
    expect(outcomesOf(records)).toEqual(['ELIGIBLE']);
  }).pipe(withStandInDatabaseClock),
);

const ownerChanges = [
  ['application', 'applicationRevision'],
  ['market', 'marketRevision'],
  ['meaning', 'meaningRevision'],
] as const;

it.live.each(ownerChanges)('decides again when the %s fact changed after it was first read', ([owner, field]) =>
  Effect.gen(function* changedOnce() {
    const once = scenario({
      onCall: (asked, previous, state) =>
        Effect.sync(() => {
          if (asked === owner && previous === 1) {
            state.world = ownerWorld({ [field]: 2 });
          }
        }),
    });
    expect(yield* once.read).toMatchObject({ outcome: 'ELIGIBLE' });
    expect(once.steps.filter((step) => step === owner)).toHaveLength(4);
    expect(outcomesOf(once.records)).toEqual(['ELIGIBLE']);

    // A fact that changes under every attempt is never decided, and nothing is recorded.
    let revision = 1;
    const always = scenario({
      onCall: (asked, _previous, state) =>
        Effect.sync(() => {
          if (asked === owner) {
            revision += 1;
            state.world = ownerWorld({ [field]: revision });
          }
        }),
    });
    expect(yield* always.read).toEqual(UNAVAILABLE);
    expect(outcomesOf(always.records)).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.live.each([
  // The second attempt meets the ended fact first: the storefront itself is refused, the others leave it undecided.
  ['application', { applicationChannels: ['B2B'] }, { failure: { code: 'read_permission_denied' } }],
  ['market', { marketOutcome: 'MARKET_NOT_ACTIVE' }, { success: UNDECIDED }],
  ['meaning', { meaning: 'SELECTION_NOT_CURRENT' }, { success: UNDECIDED }],
] as const)('never publishes a decision whose %s fact ended before it was asked again', ([owner, ended, answer]) =>
  Effect.gen(function* endedFact() {
    const { read, records } = scenario({
      onCall: (asked, previous, state) =>
        Effect.sync(() => {
          if (asked === owner && previous === 1) {
            state.world = ownerWorld(ended);
          }
        }),
    });
    expect(yield* Effect.result(read)).toMatchObject(answer);
    expect(outcomesOf(records)).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.live('answers a DENY committed while the owners are asked again', () =>
  Effect.gen(function* lateDeny() {
    const { read, records } = scenario({
      onCall: (owner, previous, state) =>
        Effect.sync(() => {
          if (owner === 'meaning' && previous === 1) {
            state.policy = denied;
          }
        }),
    });
    expect(yield* read).toMatchObject({ outcome: 'INELIGIBLE' });
    expect(outcomesOf(records)).toEqual(['INELIGIBLE']);
  }).pipe(withStandInDatabaseClock),
);

it.live('holds a Category rule to a classification read after the policy and verified after the decision', () =>
  Effect.gen(function* categories() {
    const stable = scenario({ policy: byCategory, world: categoryWorld });
    expect(yield* stable.read).toMatchObject({ outcome: 'ELIGIBLE' });
    expect(stable.steps.slice(3, 6)).toEqual([...OBSERVE, 'classification-observe']);
    expect(stable.steps.slice(6, 10).toSorted()).toEqual(['application', 'classification-verify', 'market', 'meaning']);
    expect(stable.steps.slice(10)).toEqual(PUBLISH);

    let revision = 1;
    const moving = scenario({
      onCall: (owner, _previous, state) =>
        Effect.sync(() => {
          if (owner === 'classification-verify') {
            revision += 1;
            state.world = ownerWorld({ ...categoryWorld, categoryRevision: revision });
          }
        }),
      policy: byCategory,
      world: categoryWorld,
    });
    expect(yield* moving.read).toEqual(UNAVAILABLE);
    expect(outcomesOf(moving.records)).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

// The owners now answer in any order, so each pair of simultaneous refusals must still be judged Registry first, then
// Market, then Catalog.
it.live.each([
  ['a refused storefront, whatever Market answers', { applicationChannels: ['B2B'], unavailable: 'market' }, 'DENIED'],
  ['a refused storefront, whatever Catalog states', { applicationChannels: ['B2B'], unavailable: 'meaning' }, 'DENIED'],
  ['an unknown storefront', { marketOutcome: 'MARKET_NOT_ACTIVE', unavailable: 'application' }, 'UNAVAILABLE'],
  ['an unknown Market', { meaning: 'SELECTION_NOT_CURRENT', unavailable: 'market' }, 'UNAVAILABLE'],
] as const)('refuses for %s', ([, world, refusal]) =>
  Effect.gen(function* refusals() {
    const { read, records, steps } = scenario({ world });
    expect(yield* refusalOf(read)).toBe(refusal);
    expect(steps.toSorted()).toEqual(OWNERS);
    expect(outcomesOf(records)).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.live('leaves undecided what no owner decides, without a second round', () =>
  Effect.gen(function* undecided() {
    const closed = scenario({ world: { marketOutcome: 'MARKET_NOT_ACTIVE', unavailable: 'meaning' } });
    expect(yield* closed.read).toEqual(UNDECIDED);
    expect(closed.steps.toSorted()).toEqual(OWNERS);

    const unruled = scenario({ policy: { ...allowed, bindings: [] } });
    expect(yield* unruled.read).toEqual(UNDECIDED);
    expect(unruled.steps.slice(3)).toEqual(OBSERVE);

    // Catalog could not say what is selected: that ends the item, not the request.
    const unknown = scenario({ world: { unavailable: 'meaning' } });
    expect(yield* unknown.read).toEqual(UNAVAILABLE);
    expect(unknown.steps.toSorted()).toEqual(OWNERS);

    // Catalog publishes no meaning of a Package Option, so it is not asked for one.
    const packaged = scenario({ question: requestOf(itemOf(1, true)) });
    expect(yield* packaged.read).toEqual(UNDECIDED);
    expect(packaged.steps.toSorted()).toEqual(['application', 'market']);
  }).pipe(withStandInDatabaseClock),
);

/* Several Selections in one request. */

const count = (steps: readonly string[]) =>
  Object.fromEntries([...new Set(steps)].map((step) => [step, steps.filter((other) => other === step).length]));
const ownerCalls = new Set<string>([...OWNERS, 'classification-observe', 'classification-verify']);
const ownerCallsOf = (steps: readonly string[]) => steps.filter((step) => ownerCalls.has(step)).length;
const recordsByVariant = (records: readonly RecordedDecision[]) =>
  records.map((record) => [recordedVariant(record), record.outcome, record.materialFingerprint]);
const numberOfVariant = (resourceId: string) => Number(resourceId.slice(-12)) - 200;
const isVariant = (about: readonly string[], variant: number) => about.includes(variantOf(variant));
const mixedPolicy: Policy = {
  bindings: [rule(20, 'ALLOW'), rule(30, 'DENY', { variantId: variantOf(2) })],
  generation: id(83),
};

it.live('asks each owner twice and reads the policy twice for a whole set, in two rounds', () =>
  Effect.gen(function* wholeSet() {
    // Four Variants: each round is answered only once Registry, Market and the one Catalog question are waiting.
    const together = yield* Effect.all([Deferred.make<true>(), Deferred.make<true>()], { concurrency: 1 });
    let waiting = 0;
    const meanings: (readonly string[])[] = [];
    const { answers, steps } = scenario({
      onCall: (owner, _previous, _state, about) => {
        if (owner === 'meaning') {
          meanings.push(about);
        }
        const round = together[Math.floor(waiting / OWNERS.length)];
        waiting += 1;
        return round === undefined
          ? Effect.die('An unchanged set takes two rounds')
          : (waiting % OWNERS.length === 0 ? Deferred.succeed(round, true) : Effect.void).pipe(
              Effect.andThen(Deferred.await(round)),
              Effect.asVoid,
            );
      },
      question: setOf(4, 1, 3, 2),
    });
    // In the order asked, each with its own evidence and Catalog revision.
    expect(yield* answers).toMatchObject(
      [4, 1, 3, 2].map((variant) => ({
        decisionEvidenceId: evidenceOf(variant),
        outcome: 'ELIGIBLE',
        sourceRevisionRefs: expect.arrayContaining([`commerce.catalog.variant:${variantOf(variant)}@1`]),
      })),
    );
    expect(count(steps)).toEqual({
      application: 2,
      market: 2,
      meaning: 2,
      read_guest_purchase_candidates: 2,
      record_guest_browse_context: 1,
      record_guest_purchase_decision_evidence: 4,
    });
    expect(ownerCallsOf(steps)).toBe(6);
    // Both times about every Variant: what was stated before the decisions never stands for what is stated after them.
    expect(meanings).toEqual([[4, 1, 3, 2].map(variantOf), [4, 1, 3, 2].map(variantOf)]);
  }).pipe(withStandInDatabaseClock),
);

it.live('decides every item of a mixed set exactly as it decides that item alone', () =>
  Effect.gen(function* mixedSet() {
    const world = {
      meaningByVariant: new Map([
        [variantOf(3), { meaning: 'SELECTION_NOT_CURRENT' }],
        [variantOf(4), { unavailable: 'meaning' }],
      ] as const),
    };
    const items = [itemOf(1), itemOf(2), itemOf(3), itemOf(4), itemOf(5, true), itemOf(6)];
    const together = scenario({ policy: mixedPolicy, question: requestOf(...items), world });
    const answered = yield* together.answers;
    expect(answered.map(({ outcome }) => outcome)).toEqual([
      'ELIGIBLE',
      'INELIGIBLE',
      'INDETERMINATE',
      'UNAVAILABLE',
      'INDETERMINATE',
      'ELIGIBLE',
    ]);
    const alone = yield* Effect.forEach(
      items,
      (item) => {
        const { answers, records } = scenario({ policy: mixedPolicy, question: requestOf(item), world });
        return answers.pipe(Effect.map(([answer]) => ({ answer, records })));
      },
      { concurrency: 1 },
    );
    const untimed = (answer: (typeof answered)[number] | undefined) => ({ ...answer, decidedAt: null });
    expect(answered.map(untimed)).toEqual(alone.map(({ answer }) => untimed(answer)));
    // The same evidence too: its material identity covers the request, the candidates and every proof.
    expect(recordsByVariant(together.records)).toEqual(alone.flatMap(({ records }) => recordsByVariant(records)));
  }).pipe(withStandInDatabaseClock),
);

it.live('decides again only the item whose fact changed, and keeps the answers of the others', () =>
  Effect.gen(function* oneChanged() {
    const asked: number[] = [];
    let changes = 0;
    let revision = 1;
    const changing = (times: number, end: Partial<OwnerWorld> = {}) =>
      scenario({
        onCall: (owner, previous, state, about) =>
          Effect.sync(() => {
            if (owner === 'meaning') {
              asked.push(...about.map(numberOfVariant));
            }
            changes += isVariant(about, 2) ? 1 : 0;
            if (isVariant(about, 2) && changes <= times) {
              revision += 1;
              state.world = ownerWorld({ meaningByVariant: new Map([[variantOf(2), { meaningRevision: revision }]]) });
            }
            // The third question to the Registry opens the second attempt.
            if (owner === 'application' && previous === 2) {
              state.world = { ...state.world, ...end };
            }
          }),
        question: setOf(1, 2, 3),
      });
    const once = changing(2);
    expect((yield* once.answers).map(({ outcome }) => outcome)).toEqual(['ELIGIBLE', 'ELIGIBLE', 'ELIGIBLE']);
    expect([1, 2, 3].map((variant) => asked.filter((other) => other === variant).length)).toEqual([2, 4, 2]);
    expect(once.records.map(recordedVariant)).toEqual([1, 3, 2]);

    changes = 0;
    const always = changing(Number.POSITIVE_INFINITY);
    expect(yield* always.answers).toMatchObject([{ outcome: 'ELIGIBLE' }, UNAVAILABLE, { outcome: 'ELIGIBLE' }]);
    expect(always.records.map(recordedVariant)).toEqual([1, 3]);

    // What becomes of the storefront while Variant 2 is decided again takes nothing from the decided ones.
    for (const end of [{ unavailable: 'application' }, { applicationChannels: ['B2B'] }] as const) {
      changes = 0;
      const closing = changing(2, end);
      expect(yield* closing.answers).toMatchObject([{ outcome: 'ELIGIBLE' }, UNAVAILABLE, { outcome: 'ELIGIBLE' }]);
      expect(closing.records.map(recordedVariant)).toEqual([1, 3]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.live('classifies the Products of a set once, and lets none of them decide for another', () =>
  Effect.gen(function* classifiedSet() {
    const classified: (readonly string[])[] = [];
    const { answers, records, steps } = scenario({
      onCall: (owner, _previous, _state, about) =>
        Effect.sync(() => {
          if (owner.startsWith('classification')) {
            classified.push(about);
          }
        }),
      policy: byCategory,
      // Two Quantities of Variant 1 share its Product; 2 is in no Category, 3 has no classification, 4 is gone.
      question: setOf(1, 2, 3, 4, 1),
      world: {
        products: new Map<string, CatalogProductFact>([
          [productOf(1), [categoryId]],
          [productOf(3), 'UNCLASSIFIABLE'],
          [productOf(4), 'ABSENT'],
        ]),
      },
    });
    expect(yield* answers).toMatchObject([
      { outcome: 'ELIGIBLE' },
      UNDECIDED,
      UNAVAILABLE,
      UNAVAILABLE,
      { outcome: 'ELIGIBLE' },
    ]);
    // Only what was decided on is verified, so a change of another item's Product discards nothing.
    expect(classified).toEqual([[1, 2, 3, 4].map(productOf), [productOf(1)]]);
    expect(count(steps)).toMatchObject({ 'classification-observe': 1, 'classification-verify': 1, meaning: 2 });
    expect(records.map(recordedVariant)).toEqual([1, 1]);
  }).pipe(withStandInDatabaseClock),
);

it.live('refuses the whole request, with no answer, when a fact all items share cannot be established', () =>
  Effect.gen(function* sharedOutage() {
    for (const unavailable of ['application', 'market'] as const) {
      const { answers, records } = scenario({ question: setOf(1, 2), world: { unavailable } });
      expect(yield* refusalOf(answers)).toBe('UNAVAILABLE');
      expect(records).toEqual([]);
    }
    const refused = scenario({ question: setOf(1, 2), world: { applicationChannels: ['B2B'] } });
    expect(yield* refusalOf(refused.answers)).toBe('DENIED');
    // The Registry is judged first, so it is refused also when Catalog has already answered every item.
    const undecidable = scenario({
      question: requestOf(itemOf(1, true), itemOf(2, true)),
      world: { unavailable: 'application' },
    });
    expect(yield* refusalOf(undecidable.answers)).toBe('UNAVAILABLE');
  }).pipe(withStandInDatabaseClock),
);

it.live('answers nothing from a publishing transaction that did not commit', () =>
  Effect.gen(function* lostTransaction() {
    const { answers } = scenario({
      onRecord: (variant) => (variant === 2 ? Effect.die('controlled defect') : Effect.void),
      question: setOf(1, 2),
    });
    expect(yield* answers.pipe(Effect.sandbox, Effect.flip)).toMatchObject({ reasons: [{ _tag: 'Die' }] });
  }).pipe(withStandInDatabaseClock),
);

it.live('records in one order whatever the order asked, so two requests never wait for each other', () =>
  Effect.gen(function* recordingOrder() {
    for (const variants of [
      [3, 1, 2],
      [2, 3, 1],
    ]) {
      const { answers, records } = scenario({ question: setOf(...variants) });
      expect((yield* answers).map((answer) => 'decisionEvidenceId' in answer && answer.decisionEvidenceId)).toEqual(
        variants.map(evidenceOf),
      );
      expect(records.map(recordedVariant)).toEqual([1, 2, 3]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.live('publishes nothing once the request is interrupted while the owners are asked again', () =>
  Effect.gen(function* interrupted() {
    const rechecking = yield* Deferred.make<true>();
    const { answers, records, steps } = scenario({
      onCall: (owner, previous) =>
        owner === 'market' && previous === 1
          ? Deferred.succeed(rechecking, true).pipe(Effect.andThen(Effect.never))
          : Effect.void,
      question: setOf(1, 2),
    });
    const running = yield* Effect.forkChild(answers);
    yield* Deferred.await(rechecking);
    yield* Fiber.interrupt(running);
    expect(records).toEqual([]);
    expect(count(steps)).toMatchObject({ read_guest_purchase_candidates: 1 });
  }).pipe(withStandInDatabaseClock),
);

it.live.each(['REFUSED', 'INCOMPLETE'] as const)(
  'asks Catalog about each Variant alone when its answer about the set is %s, and shares nothing of it',
  (meaningSets) =>
    Effect.gen(function* brokenSet() {
      const asked: (readonly string[])[] = [];
      const { answers, steps } = scenario({
        onCall: (owner, _previous, _state, about) =>
          Effect.sync(() => {
            if (owner === 'meaning') {
              asked.push(about);
            }
          }),
        question: setOf(1, 2, 3),
        world: { meaningByVariant: new Map([[variantOf(2), { unavailable: 'meaning' }]]), meaningSets },
      });
      expect(yield* answers).toMatchObject([
        { decisionEvidenceId: evidenceOf(1), outcome: 'ELIGIBLE' },
        UNAVAILABLE,
        { decisionEvidenceId: evidenceOf(3), outcome: 'ELIGIBLE' },
      ]);
      const alone = (variants: readonly number[]) => variants.map((variant) => [variantOf(variant)]);
      expect(asked).toEqual([
        [1, 2, 3].map(variantOf),
        ...alone([1, 2, 3]),
        // Only what was decided is asked about again.
        [1, 3].map(variantOf),
        ...alone([1, 3]),
      ]);
      expect(count(steps)).toMatchObject({ application: 2, market: 2 });
    }).pipe(withStandInDatabaseClock),
);

it.live.each([
  ['answers sets', {}, 16],
  ['answers only single Variants', { meaningSets: 'REFUSED' }, 64],
] as const)(
  'stays within the 64 calls of one Read when a full set is decided again and Catalog %s',
  ([, sets, calls]) =>
    Effect.gen(function* callBudget() {
      const variants = Array.from({ length: STOREFRONT_PURCHASE_ELIGIBILITY_ITEMS_MAXIMUM }, (_, index) => index + 1);
      const world = { ...sets, products: new Map(variants.map((variant) => [productOf(variant), [categoryId]])) };
      const { answers, steps } = scenario({
        onCall: (owner, _previous, state) =>
          Effect.sync(() => {
            if (owner === 'classification-verify') {
              state.world = ownerWorld({ ...world, categoryRevision: state.world.categoryRevision + 1 });
            }
          }),
        policy: byCategory,
        question: setOf(...variants),
        world,
      });
      expect(yield* answers).toEqual(variants.map(() => UNAVAILABLE));
      expect(ownerCallsOf(steps)).toBe(calls);
    }).pipe(withStandInDatabaseClock),
);
