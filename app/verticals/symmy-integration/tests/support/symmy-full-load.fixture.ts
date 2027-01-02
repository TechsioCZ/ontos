import { Effect, Match, Option, Schema } from 'effect';
import { assert, rs } from 'effect-rstest';

import { SymmyOwnerEffectRefSchema } from '@app/shared-contracts/symmy';

import { SymmyExecutionJobSchema } from '../../shared/domain/symmy-job-execution.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { measureProductThroughput } from './symmy-product-throughput.fixture.ts';

export type EncodedJob = typeof SymmyExecutionJobSchema.Encoded;
type EncodedState = EncodedJob['effects'][number];
export type EncodedEffect = EncodedState['effect'];
const id = (suffix: number) => `70000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const executorPrincipalId = id(1);
const invocationId = id(2);

/** The first job of a real 150-product import: 128 plan items at most, each product with four prices. */
const importedJob = measureProductThroughput((job) => Effect.fail(job)).pipe(
  Effect.flip,
  Effect.flatMap(Schema.encodeUnknownEffect(SymmyExecutionJobSchema)),
);

/** The items of the first `count` products, with the stored effects of exactly those. */
const firstProducts = (job: EncodedJob, count: number): EncodedJob => {
  const items = job.plan.items.filter(({ itemKey }) => Number(/^product-(?<product>\d+)/u.exec(itemKey)?.[1]) < count);
  const [first, ...rest] = items;
  assert.isDefined(first);
  const kept = new Set(items.map(({ itemId }) => itemId));
  return {
    ...job,
    effects: job.effects.filter(({ effect }) => kept.has(effect.itemId)),
    plan: { ...job.plan, items: [first, ...rest] },
  };
};

const productRefs = ({ itemId, ref }: EncodedEffect) => {
  const moduleId = 'commerce.catalog' as const;
  const shared = { moduleId, tenantId: ref.occurrence.record.route.tenantId };
  const resourceId = (suffix: string) => `${itemId.slice(0, 24)}${suffix.padStart(12, '0')}`;
  return {
    productRef: { ...shared, resourceId: resourceId('1'), resourceType: 'commerce.catalog.product' as const },
    variantRef: { ...shared, resourceId: resourceId('2'), resourceType: 'commerce.catalog.variant' as const },
  };
};

/** The command a price is sent as once its product exists: what the price adapter stores beside the admitted one. */
const resolvedPrice = (effect: EncodedEffect): Option.Option<EncodedEffect> =>
  Match.value(effect.intent).pipe(
    Match.when({ _tag: 'CatalogProductDependentEffect', request: { _tag: 'DefinePrice' } }, ({ request }) => {
      const { payload } = request;
      const identityKey = { ...payload.identityKey, catalogSelection: productRefs(effect) };
      return { ...effect, intent: { _tag: 'PriceDefine' as const, payload: { ...payload, identityKey } } };
    }),
    Match.option,
  );
const createsProduct = (effect: EncodedEffect) =>
  Match.value(effect.intent).pipe(
    Match.when({ _tag: 'CatalogCreateProduct' }, () => true),
    Match.orElse(() => false),
  );

/** What a stopped delivery leaves: products created, half of the prices resolved and sent, the rest still planned. */
const resumed = (job: EncodedJob): EncodedJob => {
  let prices = 0;
  return {
    ...job,
    effects: job.effects.map((saved): EncodedState => {
      const { effect } = saved;
      const { effectId, operation } = effect.ref;
      const sent = {
        ...saved,
        ownerAuthContextRef: 'job:fixture:run:1',
        ownerCall: { effectIds: [effectId], idempotencyKey: id(3) },
        ownerExecutorPrincipalId: executorPrincipalId,
        ownerRequestHash: 'a'.repeat(64),
      };
      const settled = {
        outcome: { effectId, owner: operation.moduleId, status: 'accepted_change' as const },
        ownerInvocationId: invocationId,
        state: 'settled' as const,
        version: 2,
      };
      if (createsProduct(effect)) {
        const { productRef, variantRef } = productRefs(effect);
        const receipt = { actionInvocationId: invocationId, initialVariantRef: variantRef, productRef };
        return { ...sent, ...settled, ownerReceipt: { _tag: 'ProductCreated' as const, ...receipt } };
      }
      const price = resolvedPrice(effect);
      if (Option.isNone(price)) {
        return saved;
      }
      prices += 1;
      if (prices % 2 === 0) {
        return saved;
      }
      const resolved = { ...sent, resolvedEffect: price.value };
      // Every other resolved price was answered; the last answer of the others was lost.
      return prices % 4 === 1 ? { ...resolved, ...settled } : { ...resolved, state: 'indeterminate', version: 1 };
    }),
  };
};

/** The same admitted job as its first delivery and as a later one load it, whole or cut to its first products. */
export const fullLoadJobs = Effect.fnUntraced(function* fullLoadJobs(products = Infinity) {
  const first = firstProducts(yield* importedJob, products);
  return { first, resumed: resumed(first) };
});

/** The production store over an invoker that decodes a row exactly once by its declared schema, as the Core one does. */
export const loadingStore = (job: EncodedJob) =>
  symmyJobExecutionStore({
    invoke: (routine) =>
      Effect.suspend(() =>
        Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(
          routine.routineKey === 'symmy-job.next-in-turn' ? [] : [{ job, state: 'FOUND', waits: false }],
        ),
      ).pipe(Effect.orDie),
  });

/** Where a loaded job names an owner effect: as admitted, as stored, and as resolved. */
const EffectPlaceSchema = Schema.Literals(['plan', 'resolved', 'stored']);
export type EffectPlace = typeof EffectPlaceSchema.Type;
export const effectPlaces = EffectPlaceSchema.literals;
const mapEffects = (job: EncodedJob, map: (effect: EncodedEffect, place: EffectPlace) => EncodedEffect): EncodedJob => {
  const [first, ...rest] = job.plan.items.map((item) => ({
    ...item,
    effects: item.effects.map((effect) => map(effect, 'plan')),
  }));
  assert.isDefined(first);
  return {
    ...job,
    effects: job.effects.map((saved) => {
      const stored = { ...saved, effect: map(saved.effect, 'stored') };
      const resolved = saved.resolvedEffect ?? undefined;
      return resolved === undefined ? stored : { ...stored, resolvedEffect: map(resolved, 'resolved') };
    }),
    plan: { ...job.plan, items: [first, ...rest] },
  };
};

/** The job with one effect changed in these places: one that is resolved already, if the job has any. */
export const changeEffect = (
  job: EncodedJob,
  places: readonly EffectPlace[],
  change: (effect: EncodedEffect) => EncodedEffect,
): EncodedJob => {
  const target = job.effects.find(({ resolvedEffect }) => resolvedEffect !== undefined) ?? job.effects[0];
  assert.isDefined(target);
  const { effectId } = target.effect.ref;
  return mapEffects(job, (effect, place) =>
    places.includes(place) && effect.ref.effectId === effectId ? change(effect) : effect,
  );
};

const isMarked = Schema.is(Schema.Struct({ mappingVersion: EffectPlaceSchema }));
/** The job with every effect naming where it stands, so that a check of it can be told from a check of its copies. */
export const markPlaces = (job: EncodedJob): EncodedJob =>
  mapEffects(job, (effect, place) => ({ ...effect, ref: { ...effect.ref, mappingVersion: place } }));

/**
 * How often `run` holds an effect to its tenant and owner, by the place the effect stands in. A decoding starts when it
 * is called, so `run` is asked for only once the count is on.
 */
export const countScopeChecks = Effect.fnUntraced(function* countScopeChecks<Value, Failure, Requirements>(
  run: () => Effect.Effect<Value, Failure, Requirements>,
) {
  const counts = { plan: 0, resolved: 0, stored: 0 };
  const [filter] = SymmyOwnerEffectRefSchema.ast.checks ?? [];
  if (filter === undefined || !('run' in filter)) {
    return yield* Effect.die('The reference of an effect no longer checks its tenant and owner');
  }
  const check = filter.run;
  const spy = rs.spyOn(filter, 'run').mockImplementation((value: Schema.Json, ast, options) => {
    if (isMarked(value)) {
      counts[value.mappingVersion] += 1;
    }
    return check(value, ast, options);
  });
  yield* Effect.suspend(run).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
  return counts;
});

export const effectsIn = (job: EncodedJob) => ({
  plan: job.plan.items.reduce((count, { effects }) => count + effects.length, 0),
  resolved: job.effects.filter(({ resolvedEffect }) => resolvedEffect !== undefined).length,
  stored: job.effects.length,
});
