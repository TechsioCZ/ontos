import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import {
  AssortmentGuestPurchaseContextSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTrustedCommerceContextSchema,
  CatalogProductRefSchema,
} from '../../shared/domain/decision-contracts.ts';
import { AssortmentOrdinaryCandidateQueryV1Schema } from '../../shared/domain/decision-set-query.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';
import { readAssortmentDecisionSetV1 } from '../../src/services/decision-set-reader.ts';
import type { DecisionSetReadTransaction } from '../../src/services/decision-set-reader.ts';
import type { GuestPolicyContext } from '../../src/services/discovery-build-decisions.ts';
import { evaluateGuestBuildBatch, readGuestPolicyValidity } from '../../src/services/discovery-build-decisions.ts';
import { readAssortmentGuestVisibilityCandidatesV1 } from '../../src/services/guest-candidates.ts';

const id = (sequence: number) => `018f8b4e-35a2-7b51-8d56-${String(sequence).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const ownerRef = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const at = '2026-09-22T10:00:00.000Z';
const scheduled = '2026-09-22T10:05:00.000Z';
const generation = '12';
const catalogModule = 'commerce.catalog';
const productType = 'commerce.catalog.product';
const categoryType = 'commerce.catalog.product-category';
const storefrontModule = 'commerce.storefront-registry';
const storefrontType = 'commerce.storefront-registry.storefront-application';
/** The Storefront Registry application Customer Context attested for the slice. */
const storefrontId = id(6);
const otherStorefrontId = id(7);
const product = (sequence: number) =>
  Schema.decodeUnknownSync(CatalogProductRefSchema)(ownerRef(catalogModule, productType, id(sequence)));
const firstProduct = product(11);
const secondProduct = product(12);
const missingProduct = product(13);
const deniedProduct = product(14);
const toDbTime = (time: string) => DateTime.toDateUtc(DateTime.makeUnsafe(time));
const queryFor = (productRef: typeof firstProduct) =>
  Schema.decodeUnknownSync(AssortmentOrdinaryCandidateQueryV1Schema)({
    decisionPurpose: 'VISIBILITY',
    kind: 'ORDINARY_CANDIDATES',
    legalEntityId,
    operationTime: at,
    subject: {
      guestEvidence: {
        evidenceRef: ownerRef('commerce.customer-context', 'commerce.customer-context.guest-evidence', id(4)),
        ownerModuleId: 'commerce.customer-context',
      },
      kind: 'GUEST_PURCHASE_CONTEXT',
    },
    target: { kind: 'PRODUCT', productRef },
    tenantId,
    trustedContext: {
      channelRef: ownerRef('commerce.channel', 'commerce.channel.channel', 'B2C'),
      commerceMarketRef: ownerRef('commerce.market-catalog', 'commerce.market-catalog.market', id(5)),
      operationTime: at,
      sellingLegalEntityRef: ownerRef('core.identity', 'core.identity.legal-entity', legalEntityId),
      storefrontRef: ownerRef(storefrontModule, storefrontType, storefrontId),
      tenantId,
    },
    version: 1,
  });
const context = (storefrontRef = ownerRef(storefrontModule, storefrontType, storefrontId)): GuestPolicyContext => {
  const { subject, trustedContext } = queryFor(firstProduct);
  expect(subject.kind).toBe('GUEST_PURCHASE_CONTEXT');
  return Schema.decodeUnknownSync(
    Schema.toType(
      Schema.Struct({
        subject: AssortmentGuestPurchaseContextSchema,
        trustedContext: Schema.Struct({
          ...AssortmentTrustedCommerceContextSchema.fields,
          commerceMarketRef: AssortmentOwnerResourceRefSchema,
          storefrontRef: AssortmentOwnerResourceRefSchema,
        }),
      }),
    ),
  )({ subject, trustedContext: { ...trustedContext, storefrontRef } });
};

const row = (
  sequence: number,
  productRef: typeof firstProduct,
  revisionEffect: 'ALLOW' | 'DENY',
  effectiveFrom: string,
) => ({
  bindingEnd: null,
  bindingId: id(sequence),
  bindingKind: 'SHARED',
  channelResourceId: 'B2C',
  customerGroupResourceId: null,
  effectiveFrom: toDbTime(effectiveFrom),
  legalEntityId,
  marketResourceId: null,
  revisionEffect,
  revisionId: id(sequence + 1),
  revisionNumber: 1,
  revisionPurpose: 'VISIBILITY',
  selectorKind: 'PRODUCT',
  selectorOwnerModuleId: productRef.moduleId,
  selectorResourceId: productRef.resourceId,
  selectorResourceType: productRef.resourceType,
  semanticFingerprint: `rule-${sequence}`,
  stableRuleId: id(sequence + 2),
  stableRuleRetiredAt: null,
  storefrontResourceId: null,
  subjectKind: null,
  subjectResourceId: null,
  tenantId,
});
const rows = [
  row(100, firstProduct, 'ALLOW', at),
  row(110, secondProduct, 'ALLOW', at),
  row(120, firstProduct, 'DENY', scheduled),
  row(130, deniedProduct, 'DENY', at),
];
type StoredRow = Omit<
  ReturnType<typeof row>,
  'bindingEnd' | 'marketResourceId' | 'stableRuleRetiredAt' | 'storefrontResourceId'
> & {
  readonly bindingEnd: Date | null;
  readonly marketResourceId: string | null;
  readonly stableRuleRetiredAt: Date | null;
  readonly storefrontResourceId: string | null;
};
const operationAt = DateTime.toEpochMillis(DateTime.makeUnsafe(at));
const isCurrent =
  (includesScheduled: boolean) =>
  ({ bindingEnd, effectiveFrom }: StoredRow) =>
    (includesScheduled || effectiveFrom.getTime() <= operationAt) &&
    (bindingEnd === null || bindingEnd.getTime() > operationAt);
const instant = (value: Date | null) => (value === null ? null : value.toISOString());
/** The jsonb input of `read_guest_visibility_candidates`: only a build asks for scheduled Bindings. */
const PopulationInputSchema = Schema.Tuple([
  Schema.Struct({ includeScheduled: Schema.optionalKey(Schema.Literal(true)), operationTime: Schema.String }),
]);
/** A Binding as the owner routine `read_guest_visibility_candidates` states it. */
const routineBinding = (stored: StoredRow) => ({
  bindingEnd: instant(stored.bindingEnd),
  bindingId: stored.bindingId,
  channelResourceId: stored.channelResourceId,
  effectiveFrom: stored.effectiveFrom.toISOString(),
  marketResourceId: stored.marketResourceId,
  revisionEffect: stored.revisionEffect,
  revisionId: stored.revisionId,
  revisionNumber: stored.revisionNumber,
  revisionPurpose: stored.revisionPurpose,
  selectorKind: stored.selectorKind,
  selectorOwnerModuleId: stored.selectorOwnerModuleId,
  selectorResourceId: stored.selectorResourceId,
  selectorResourceType: stored.selectorResourceType,
  semanticFingerprint: stored.semanticFingerprint,
  stableRuleId: stored.stableRuleId,
  stableRuleRetiredAt: instant(stored.stableRuleRetiredAt),
  storefrontResourceId: stored.storefrontResourceId,
});
const fakeTransaction = Effect.fnUntraced(function* makeTransaction(
  stored: readonly StoredRow[] = rows,
  populationGeneration = generation,
) {
  const calls: string[] = [];
  const connection = testSqlConnection((statement) =>
    Effect.sync(() => {
      calls.push(statement);
      return stored.filter(isCurrent(!statement.includes('"effective_from" <=')));
    }),
  );
  const pg = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Effect.provideContext(makeWithDefaults(), pg);
  const transaction: DecisionSetReadTransaction = {
    invoke: (routine, values) => {
      if (routine.name === 'lock_decision_set_fence') {
        calls.push('lock');
        return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ generation }]).pipe(Effect.orDie);
      }
      return Schema.decodeUnknownEffect(PopulationInputSchema, { onExcessProperty: 'error' })(values).pipe(
        Effect.flatMap(([{ includeScheduled }]) => {
          const includesScheduled = includeScheduled === true;
          calls.push(includesScheduled ? 'population:scheduled' : 'population');
          const bindings = stored.filter(isCurrent(includesScheduled)).map(routineBinding);
          return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
            { payload: { bindings, generation: populationGeneration } },
          ]);
        }),
        Effect.orDie,
      );
    },
    scope: { legalEntityId, tenantId },
    select: database.select.bind(database),
  };
  return { calls, transaction };
});

it.effect('matches per-Product ordinary decisions and proof identities with only one fenced read', () =>
  Effect.gen(function* checkDecisions() {
    const { calls, transaction } = yield* fakeTransaction();
    const products = [firstProduct, secondProduct, deniedProduct, missingProduct];
    const batch = yield* evaluateGuestBuildBatch(
      transaction,
      context(),
      products.map((productRef) => ({ productRef })),
    );
    // The fence lock first, then the SHARED population the storefront read uses, with the scheduled Bindings.
    expect(calls).toEqual(['lock', 'population:scheduled']);
    expect(batch.policyEpoch).toBe(generation);
    expect(batch.validUntil).toEqual(DateTime.makeUnsafe(scheduled));
    const ordinary = yield* Effect.forEach(
      products,
      Effect.fnUntraced(function* ordinary(productRef) {
        const request = queryFor(productRef);
        const set = yield* readAssortmentDecisionSetV1(transaction, request);
        if (set.kind !== 'COMPLETE_ORDINARY_CANDIDATE_SET') {
          return yield* Effect.die('Expected an ordinary policy set');
        }
        const { decisionPurpose, subject, target, trustedContext } = request;
        const result = resolveAssortmentOrdinary(
          yield* Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryResolutionInputSchema))({
            candidates: set.candidates,
            completeness: set.completeness,
            decisionPurpose,
            factCurrentness: set.factCurrentness,
            subject,
            target,
            tenantId,
            trustedContext,
          }),
        );
        if (result.kind === 'INDETERMINATE') {
          return yield* Effect.die('Expected a complete ordinary decision');
        }
        if (result.kind !== 'RESOLVED') {
          return { outcome: 'UNESTABLISHED', productRef };
        }
        return result.outcome === 'ELIGIBLE'
          ? { outcome: result.outcome, productRef, proof: result.evidence.completeness.proof }
          : { outcome: result.outcome, productRef };
      }),
      { concurrency: 1 },
    );
    expect(calls[3]).toContain('"effective_from" <=');
    expect(batch.decisions).toEqual(ordinary);
    expect(batch.decisions.map(({ outcome }) => outcome)).toEqual([
      'ELIGIBLE',
      'ELIGIBLE',
      'INELIGIBLE',
      'UNESTABLISHED',
    ]);
    const proofs = batch.decisions.flatMap((decision) =>
      decision.outcome === 'ELIGIBLE' ? [decision.proof.evidenceRef.resourceId] : [],
    );
    expect(new Set(proofs).size).toBe(2);
    expect(batch.decisions[2]).not.toHaveProperty('proof');
    expect(batch.decisions[3]).not.toHaveProperty('proof');
  }),
);

const earlyBoundary = '2026-09-22T10:01:00.000Z';
const assertEmptyCoverBoundary = Effect.fnUntraced(function* checkValidity(bindingEnd: string, retirement: string) {
  const { calls, transaction } = yield* fakeTransaction([
    {
      ...row(100, firstProduct, 'ALLOW', at),
      bindingEnd: toDbTime(bindingEnd),
      stableRuleRetiredAt: toDbTime(retirement),
    },
  ]);
  const validity = yield* readGuestPolicyValidity(transaction, context());
  expect(validity).toEqual({ policyEpoch: generation, validUntil: DateTime.makeUnsafe(earlyBoundary) });
  expect(calls).toEqual(['lock', 'population:scheduled']);
});

it.effect('clips empty-cover validity when retirement precedes binding end', () =>
  assertEmptyCoverBoundary(scheduled, earlyBoundary),
);

it.effect('clips empty-cover validity when binding end precedes retirement', () =>
  assertEmptyCoverBoundary(earlyBoundary, scheduled),
);

const assertMissingDimension = Effect.fnUntraced(function* checkDimension(
  dimension: 'commerceMarketRef' | 'storefrontRef',
) {
  const { calls, transaction } = yield* fakeTransaction();
  const incomplete = context();
  expect(Reflect.deleteProperty(incomplete.trustedContext, dimension)).toBe(true);
  const buildFailure = yield* Effect.flip(
    evaluateGuestBuildBatch(transaction, incomplete, [{ productRef: firstProduct }]),
  );
  const validityFailure = yield* Effect.flip(readGuestPolicyValidity(transaction, incomplete));
  expect(Schema.is(AssortmentPolicyPersistenceUnavailable)(buildFailure)).toBe(true);
  expect(Schema.is(AssortmentPolicyPersistenceUnavailable)(validityFailure)).toBe(true);
  expect(calls).toHaveLength(0);
});

it.effect('rejects build and validity reads without a Commerce Market before touching the transaction', () =>
  assertMissingDimension('commerceMarketRef'),
);

it.effect('rejects build and validity reads without a storefront before touching the transaction', () =>
  assertMissingDimension('storefrontRef'),
);

const assertInvalidProduct = Effect.fnUntraced(function* checkProduct(resourceId: string, resourceType: string) {
  const { calls, transaction } = yield* fakeTransaction();
  const productRef = yield* Schema.decodeUnknownEffect(CatalogProductRefSchema)(
    ownerRef(catalogModule, resourceType, resourceId),
  );
  const failure = yield* Effect.flip(evaluateGuestBuildBatch(transaction, context(), [{ productRef }]));
  expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  expect(calls).toHaveLength(0);
});

it.effect('rejects a single Product with uppercase UUID hex before touching the transaction', () =>
  assertInvalidProduct(id(11).toUpperCase(), productType),
);

it.effect('rejects a single same-tenant Catalog category before touching the transaction', () =>
  assertInvalidProduct(id(11), categoryType),
);

it.effect('fails the whole batch when required Catalog classification is unavailable', () =>
  Effect.gen(function* checkClassification() {
    const { transaction } = yield* fakeTransaction([
      {
        ...row(100, firstProduct, 'ALLOW', at),
        selectorKind: 'CATEGORY',
        selectorResourceType: categoryType,
      },
    ]);
    const failure = yield* Effect.flip(evaluateGuestBuildBatch(transaction, context(), [{ productRef: firstProduct }]));
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }),
);

const assertUnprovable = Effect.fnUntraced(function* checkUnprovable(
  stored: readonly StoredRow[],
  populationGeneration = generation,
) {
  const { transaction } = yield* fakeTransaction(stored, populationGeneration);
  const buildFailure = yield* Effect.flip(
    evaluateGuestBuildBatch(transaction, context(), [{ productRef: firstProduct }]),
  );
  const validityFailure = yield* Effect.flip(readGuestPolicyValidity(transaction, context()));
  expect(Schema.is(AssortmentPolicyPersistenceUnavailable)(buildFailure)).toBe(true);
  expect(Schema.is(AssortmentPolicyPersistenceUnavailable)(validityFailure)).toBe(true);
});

const narrowedTo = (
  storefrontResourceId: string,
  productRef: typeof firstProduct,
  revisionEffect: 'ALLOW' | 'DENY',
  effectiveFrom: string,
  sequence = 140,
): StoredRow => ({ ...row(sequence, productRef, revisionEffect, effectiveFrom), storefrontResourceId });
const outcomesOf = (batch: Effect.Success<ReturnType<typeof evaluateGuestBuildBatch>>) =>
  batch.decisions.map(({ outcome }) => outcome);

it.effect('applies a DENY narrowed to the attested storefront application', () =>
  Effect.gen(function* checkMatchingStore() {
    const { calls, transaction } = yield* fakeTransaction([
      ...rows,
      narrowedTo(storefrontId, firstProduct, 'DENY', at),
    ]);
    const batch = yield* evaluateGuestBuildBatch(transaction, context(), [
      { productRef: firstProduct },
      { productRef: secondProduct },
    ]);
    expect(calls).toEqual(['lock', 'population:scheduled']);
    expect(outcomesOf(batch)).toEqual(['INELIGIBLE', 'ELIGIBLE']);
  }),
);

it.effect('ignores a valid Binding narrowed to another storefront application', () =>
  Effect.gen(function* checkOtherStore() {
    const products = [{ productRef: firstProduct }, { productRef: secondProduct }];
    const baseline = yield* fakeTransaction();
    const expected = yield* evaluateGuestBuildBatch(baseline.transaction, context(), products);
    const { calls, transaction } = yield* fakeTransaction([
      ...rows,
      narrowedTo(otherStorefrontId, firstProduct, 'DENY', at),
    ]);
    const batch = yield* evaluateGuestBuildBatch(transaction, context(), products);
    expect(calls).toEqual(['lock', 'population:scheduled']);
    expect(outcomesOf(batch)).toEqual(['ELIGIBLE', 'ELIGIBLE']);
    // The foreign Binding is not part of the proved set at all, so the proofs are the ones without it.
    expect(batch).toEqual(expected);
  }),
);

const assertInvalidStorefront = Effect.fnUntraced(function* checkStorefront(
  moduleId: string,
  resourceType: string,
  resourceId: string,
) {
  const { calls, transaction } = yield* fakeTransaction();
  const invalid = context(ownerRef(moduleId, resourceType, resourceId));
  const buildFailure = yield* Effect.flip(
    evaluateGuestBuildBatch(transaction, invalid, [{ productRef: firstProduct }]),
  );
  const validityFailure = yield* Effect.flip(readGuestPolicyValidity(transaction, invalid));
  expect(Schema.is(AssortmentPolicyPersistenceUnavailable)(buildFailure)).toBe(true);
  expect(Schema.is(AssortmentPolicyPersistenceUnavailable)(validityFailure)).toBe(true);
  expect(calls).toHaveLength(0);
});

it.effect('refuses a storefront named by its app slug before touching the transaction', () =>
  assertInvalidStorefront(storefrontModule, storefrontType, 'shop-cz'),
);

it.effect('refuses a storefront application id in uppercase hex before touching the transaction', () =>
  assertInvalidStorefront(storefrontModule, storefrontType, storefrontId.toUpperCase()),
);

it.effect('refuses a storefront ref of another owner before touching the transaction', () =>
  assertInvalidStorefront('commerce.customer-context', storefrontType, storefrontId),
);

it.effect('fails the whole batch for a Binding narrowed to a storefront stored in a form it cannot compare', () =>
  assertUnprovable([...rows, narrowedTo('shop-cz', firstProduct, 'DENY', at)]),
);

it.effect('fails a future Binding stored in a form it cannot compare instead of skipping it', () =>
  assertUnprovable([...rows, { ...row(140, firstProduct, 'DENY', scheduled), marketResourceId: 'market-cz' }]),
);

it.effect('refuses a population read under another fence generation than the lock', () => assertUnprovable(rows, '13'));

const unrelatedEarlyBoundary = '2026-09-22T10:00:30.000Z';
const laterBoundary = '2026-09-22T10:07:00.000Z';
const assertMatchingBoundary = Effect.fnUntraced(function* checkBoundary(matchingFrom: string, expected: string) {
  const stored = [
    ...rows,
    narrowedTo(otherStorefrontId, secondProduct, 'DENY', unrelatedEarlyBoundary, 140),
    narrowedTo(storefrontId, secondProduct, 'DENY', matchingFrom, 150),
  ];
  const build = yield* fakeTransaction(stored);
  const batch = yield* evaluateGuestBuildBatch(build.transaction, context(), [{ productRef: secondProduct }]);
  const validity = yield* fakeTransaction(stored);
  const policy = yield* readGuestPolicyValidity(validity.transaction, context());
  expect(outcomesOf(batch)).toEqual(['ELIGIBLE']);
  expect(batch.validUntil).toEqual(DateTime.makeUnsafe(expected));
  expect(policy).toEqual({ policyEpoch: generation, validUntil: DateTime.makeUnsafe(expected) });
});

it.effect('ends validity at a scheduled Binding of the attested storefront before the shared one', () =>
  assertMatchingBoundary(earlyBoundary, earlyBoundary),
);

it.effect('ends validity at the shared scheduled Binding before a later one of the attested storefront', () =>
  assertMatchingBoundary(laterBoundary, scheduled),
);

const role = 'ontos_runtime';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: id(8),
    authContextRef: 'api-key:discovery-build-decisions-test',
    authMethod: 'api_key',
    legalEntityId,
    principalId: id(9),
    tenantId,
    trustedStorefrontId: 'shop-cz',
  }),
  correlationId: 'discovery-build-decisions-test',
};
/** The jsonb argument as the scoped routine invoker binds it. */
const JsonbParameterSchema = Schema.Struct({ oid: Schema.Number, value: Schema.Record(Schema.String, Schema.Unknown) });
const jsonbOid = 3802;

it.effect('reads the storefront candidates without scheduled Bindings and without the build fence lock', () =>
  Effect.gen(function* checkOrdinaryPath() {
    const stored = [...rows, narrowedTo(storefrontId, secondProduct, 'DENY', at)];
    const owned: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
    const connection = testSqlConnection((sql, params) =>
      Effect.sync(() => {
        if (sql.includes("set_config('ontos.tenant_id'")) {
          return [{ legal_entity_id: legalEntityId, role, tenant_id: tenantId }];
        }
        if (sql.includes('current_user')) {
          return [{ role }];
        }
        if (!sql.includes('"assortment"')) {
          return [];
        }
        owned.push({ params, sql });
        return [{ payload: { bindings: stored.filter(isCurrent(false)).map(routineBinding), generation } }];
      }),
    );
    const { subject, trustedContext } = context();
    const pg = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* Effect.provideContext(makeWithDefaults(), pg);
    const sets = yield* database.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) =>
          readAssortmentGuestVisibilityCandidatesV1(executor, {
            productRefs: [firstProduct, secondProduct],
            subject,
            trustedContext,
          }),
        ),
      ),
    );
    // One candidate read and no `lock_decision_set_fence`: browsing never takes the build lock.
    expect(owned).toHaveLength(1);
    const [invocation] = owned;
    expect(invocation?.sql).toContain('"assortment"."read_guest_visibility_candidates"(');
    const input = yield* Schema.decodeUnknownEffect(JsonbParameterSchema)(invocation?.params[2]);
    expect(input.oid).toBe(jsonbOid);
    // The key is absent, not merely false: only a build asks for scheduled Bindings.
    expect(Object.keys(input.value)).toEqual(['operationTime']);
    expect(input.value).toStrictEqual({ operationTime: at });
    expect(sets).toHaveLength(2);
  }),
);
