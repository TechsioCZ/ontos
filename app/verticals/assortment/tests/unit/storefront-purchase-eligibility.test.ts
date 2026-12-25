import { StorefrontPurchaseEligibilityRequestSchema } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Deferred, Effect, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import {
  OperationalScopeTransaction,
  installOperationalScopeFromTransactionService,
} from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { runStorefrontPurchaseEligibility } from '../../src/api/storefront-purchase-eligibility.read.ts';
import { ownerWorld, purchaseContext } from '../support/storefront-visibility-owners.ts';
import type {
  OwnerWorld,
  StorefrontOwnerFixture,
  VisibilityContextOptions,
} from '../support/storefront-visibility-owners.ts';

const id = (n: number) => `018f8b4e-35a2-7b51-8d56-${String(n).padStart(12, '0')}` as const;
const tenantId = id(1);
const legalEntityId = id(2);
const storefrontApplicationId = id(3);
const marketId = id(4);
const productId = id(5);
const variantId = id(6);
const categoryId = id(7);
const evidenceId = id(8);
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
const plainSelection = {
  productRef: catalogRef('commerce.catalog.product', productId),
  variantRef: catalogRef('commerce.catalog.variant', variantId),
};
const definition = catalogRef('commerce.catalog.package-definition', id(12));
const questionOf = (packaged: boolean) =>
  Schema.decodeUnknownSync(StorefrontPurchaseEligibilityRequestSchema)({
    amount: '2',
    marketId,
    selection: packaged
      ? {
          ...plainSelection,
          packageOption: { contentRevision: { resourceRef: definition, revision: 1 }, optionRef: definition },
        }
      : plainSelection,
    unitRef: catalogRef('commerce.catalog.product-unit', id(13)),
  });
const question = questionOf(false);

/** One Current SHARED PURCHASE rule as the owner routine states it: over everything, or over one Category. */
const rule = (n: number, effect: 'ALLOW' | 'DENY', category = false) => ({
  bindingEnd: null,
  bindingId: id(n),
  channelResourceId: 'B2C',
  effectiveFrom: '2020-01-01T00:00:00.000Z',
  marketResourceId: null,
  revisionEffect: effect,
  revisionId: id(n + 1),
  revisionNumber: 1,
  revisionPurpose: 'PURCHASE',
  selectorKind: category ? 'CATEGORY' : 'ALL',
  selectorOwnerModuleId: category ? 'commerce.catalog' : null,
  selectorResourceId: category ? categoryId : null,
  selectorResourceType: category ? 'commerce.catalog.product-category' : null,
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
const byCategory: Policy = { bindings: [rule(40, 'ALLOW', true)], generation: id(82) };
const categoryWorld = { products: new Map([[productId, [categoryId]]]) };

const GuestContextInputSchema = Schema.Tuple([Schema.Record(Schema.String, Schema.Json)]);
const RecordedDecisionSchema = Schema.Tuple([Schema.Struct({ outcome: Schema.Literals(['ELIGIBLE', 'INELIGIBLE']) })]);

type OwnerCall = Parameters<NonNullable<VisibilityContextOptions['onCall']>>[0];

interface Scenario {
  /** Runs before each owner answers, with the number of times that owner was asked before. */
  readonly onCall?: (owner: OwnerCall, previous: number, state: ScenarioState) => Effect.Effect<void>;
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
const scenario = ({ onCall, policy = allowed, question: asked = question, world }: Scenario = {}) => {
  const state: ScenarioState = { policy, world: ownerWorld(world) };
  const steps: string[] = [];
  const recorded: string[] = [];
  const answer = (name: string, values: readonly unknown[]) => {
    if (name === 'record_guest_browse_context') {
      return Schema.decodeUnknownSync(GuestContextInputSchema)(values)[0];
    }
    if (name === 'read_guest_purchase_candidates') {
      return state.policy;
    }
    expect(name).toBe('record_guest_purchase_decision_evidence');
    recorded.push(Schema.decodeUnknownSync(RecordedDecisionSchema)(values)[0].outcome);
    return { decisionEvidenceId: evidenceId };
  };
  const invoke: ScopedRoutineInvoker['invoke'] = (routine, values) =>
    Effect.suspend(() => {
      steps.push(routine.name);
      return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
        { payload: answer(routine.name, values) },
      ]);
    }).pipe(Effect.orDie);
  const scoped = Effect.gen(function* scopedTransaction() {
    const connection = testSqlConnection(() => Effect.die('A purchase decision issues no SQL outside its routines'));
    const database = yield* makeWithDefaults().pipe(
      Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    );
    return yield* installOperationalScopeFromTransactionService(scope).pipe(
      Effect.provideService(OperationalScopeTransaction, {
        delete: database.delete.bind(database),
        insert: database.insert.bind(database),
        install: () => Effect.void,
        scopedRoutineInvoker: () => ({ invoke }),
        select: database.select.bind(database),
        update: database.update.bind(database),
        verify: Effect.succeed(Option.some({ legal_entity_id: legalEntityId, tenant_id: tenantId })),
      }),
    );
  }).pipe(Effect.orDie);
  const fixture: StorefrontOwnerFixture = {
    asRuntime: (operation) => scoped.pipe(Effect.flatMap(operation)),
    legalEntityId,
    marketId,
    scope,
    storefrontApplicationId,
    tenantId,
  };
  const context = purchaseContext(fixture, {
    onCall: (owner, previous) =>
      Effect.suspend(() => {
        steps.push(owner);
        return onCall?.(owner, previous, state) ?? Effect.void;
      }),
    world: () => state.world,
  });
  const read = runStorefrontPurchaseEligibility(asked, context).pipe(Effect.map(({ result }) => result));
  return { read, recorded, steps };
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

it.live('asks its three owners at once, decides, asks all three again at once, then reads the policy and records', () =>
  Effect.gen(function* rounds() {
    // Each round is answered only once all three owners are waiting, so asking them in turn would never end.
    const together = yield* Effect.all([Deferred.make<true>(), Deferred.make<true>()], { concurrency: 1 });
    const waiting = [0, 0];
    const { read, recorded, steps } = scenario({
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
    expect(recorded).toEqual(['ELIGIBLE']);
  }),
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
    expect(once.recorded).toEqual(['ELIGIBLE']);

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
    expect(yield* refusalOf(always.read)).toBe('UNAVAILABLE');
    expect(always.recorded).toEqual([]);
  }),
);

it.live.each([
  // The second attempt meets the ended fact first: the storefront itself is refused, the others leave it undecided.
  ['application', { applicationChannels: ['B2B'] }, { failure: { code: 'read_permission_denied' } }],
  ['market', { marketOutcome: 'MARKET_NOT_ACTIVE' }, { success: UNDECIDED }],
  ['meaning', { meaning: 'SELECTION_NOT_CURRENT' }, { success: UNDECIDED }],
] as const)('never publishes a decision whose %s fact ended before it was asked again', ([owner, ended, answer]) =>
  Effect.gen(function* endedFact() {
    const { read, recorded } = scenario({
      onCall: (asked, previous, state) =>
        Effect.sync(() => {
          if (asked === owner && previous === 1) {
            state.world = ownerWorld(ended);
          }
        }),
    });
    expect(yield* Effect.result(read)).toMatchObject(answer);
    expect(recorded).toEqual([]);
  }),
);

it.live('answers a DENY committed while the owners are asked again', () =>
  Effect.gen(function* lateDeny() {
    const { read, recorded } = scenario({
      onCall: (owner, previous, state) =>
        Effect.sync(() => {
          if (owner === 'meaning' && previous === 1) {
            state.policy = denied;
          }
        }),
    });
    expect(yield* read).toMatchObject({ outcome: 'INELIGIBLE' });
    expect(recorded).toEqual(['INELIGIBLE']);
  }),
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
    expect(yield* refusalOf(moving.read)).toBe('UNAVAILABLE');
    expect(moving.recorded).toEqual([]);
  }),
);

// The owners now answer in any order, so each pair of simultaneous refusals must still be judged Registry first, then
// Market, then Catalog.
it.live.each([
  ['a refused storefront, whatever Market answers', { applicationChannels: ['B2B'], unavailable: 'market' }, 'DENIED'],
  ['a refused storefront, whatever Catalog states', { applicationChannels: ['B2B'], unavailable: 'meaning' }, 'DENIED'],
  ['an unknown storefront', { marketOutcome: 'MARKET_NOT_ACTIVE', unavailable: 'application' }, 'UNAVAILABLE'],
  ['an unknown Market', { meaning: 'SELECTION_NOT_CURRENT', unavailable: 'market' }, 'UNAVAILABLE'],
  ['an unknown Selection', { unavailable: 'meaning' }, 'UNAVAILABLE'],
] as const)('refuses for %s', ([, world, refusal]) =>
  Effect.gen(function* refusals() {
    const { read, recorded, steps } = scenario({ world });
    expect(yield* refusalOf(read)).toBe(refusal);
    expect(steps.toSorted()).toEqual(OWNERS);
    expect(recorded).toEqual([]);
  }),
);

it.live('leaves undecided what no owner decides, without a second round', () =>
  Effect.gen(function* undecided() {
    const closed = scenario({ world: { marketOutcome: 'MARKET_NOT_ACTIVE', unavailable: 'meaning' } });
    expect(yield* closed.read).toEqual(UNDECIDED);
    expect(closed.steps.toSorted()).toEqual(OWNERS);

    const unruled = scenario({ policy: { ...allowed, bindings: [] } });
    expect(yield* unruled.read).toEqual(UNDECIDED);
    expect(unruled.steps.slice(3)).toEqual(OBSERVE);

    // Catalog publishes no meaning of a Package Option, so it is not asked for one.
    const packaged = scenario({ question: questionOf(true) });
    expect(yield* packaged.read).toEqual(UNDECIDED);
    expect(packaged.steps.toSorted()).toEqual(['application', 'market']);
  }),
);
