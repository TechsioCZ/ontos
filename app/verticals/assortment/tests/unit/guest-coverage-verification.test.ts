import { GuestCoverageVerifyRequestSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import type { GuestCoverageVerifyRequest } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  OperationalScopeTransaction,
  installOperationalScopeFromTransactionService,
} from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { guestCoverageProofId } from '../../shared/domain/guest-coverage-set.ts';
import {
  GuestCoverageAdmissionUnavailable,
  verifyGuestCoverage,
} from '../../src/services/guest-coverage-verification.ts';
import {
  GuestCoverageSnapshotUnavailable,
  readGuestCoverageVerificationSnapshot,
} from '../../src/services/guest-coverage-verification-snapshot.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const scope = {
  legalEntityId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a12',
  storefrontAppId: 'storefront-1',
  tenantId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a11',
};
const slice = { channel: 'B2C', languageTag: 'cs-CZ', marketId: 'market-cz' } as const;
const basisKey = `v1:${'a'.repeat(64)}`;
const otherKey = `v1:${'b'.repeat(64)}`;
const buildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b02';
const storefrontApplicationId = '018f8b4e-35a2-7b51-8d56-91a4f37d6e01';
const otherApplicationId = '018f8b4e-35a2-7b51-8d56-91a4f37d6e02';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '018f8b4e-35a2-7b51-8d56-91a4f37d6c01',
  resourceType: 'commerce.catalog.product',
  tenantId: scope.tenantId,
};
const start = '2026-09-22T10:00:00.000Z';
const observed = '2026-09-22T10:05:00.000Z';
const materialEnd = '2026-09-22T10:30:00.000Z';
const end = '2026-09-22T11:00:00.000Z';
const storedScope = { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId };
const stamps = { classificationBasis: 'class-1', policyEpoch: 'policy-1', sliceBasisKey: basisKey };
const catalogBasis = catalogSearchBasisStamp(
  Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
    incarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6f01',
    inventoryEpoch: '2',
    locale: slice.languageTag,
    schemaVersion: '1',
    sourceEpoch: '9',
    tenantId: scope.tenantId,
  }),
);
/** The build, seal and member exactly as the owner routine states them. A Guest build names no Counterparty. */
const build = {
  ...scope,
  ...slice,
  buildId,
  counterpartyId: null,
  storefrontApplicationId,
};
const sealWire = {
  ...stamps,
  catalogBasis,
  digest: `v1-${'a'.repeat(64)}`,
  setId: '018f8b4e-35a2-7b51-8d56-91a4f37d6d01',
  validFrom: start,
  validUntil: end,
};
const seal = { ...sealWire, buildId };
const member = {
  ...stamps,
  buildId,
  coverageRef: guestCoverageProofId(buildId, productRef.resourceId),
  pageOrdinal: 0,
  productRef: productRef.resourceId,
  tenantId: scope.tenantId,
  validFrom: start,
  validUntil: end,
};
type WireBuild = typeof build | (Omit<typeof build, 'storefrontApplicationId'> & { storefrontApplicationId: string });
interface OwnerState {
  readonly build?: WireBuild;
  readonly generation?: string | null;
  readonly sealed?: boolean;
}
const payloadFor = (ids: readonly string[], state: OwnerState = {}) => ({
  generation: state.generation === undefined ? stamps.policyEpoch : state.generation,
  sealed:
    state.sealed === false
      ? null
      : { build: state.build ?? build, members: ids.includes(member.productRef) ? [member] : [], seal },
});
const request = Schema.decodeUnknownSync(GuestCoverageVerifyRequestSchema)({
  ...slice,
  productRefs: [],
  seal: sealWire,
});
const context = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
  ...slice,
  evaluatedAt: start,
  guestEvidence: {
    evidenceRef: {
      moduleId: 'commerce.customer-context',
      resourceId: otherKey,
      resourceType: 'commerce.customer-context.guest-storefront-discovery-admission',
      tenantId: scope.tenantId,
    },
    ownerModuleId: 'commerce.customer-context',
  },
  materialBasis: {
    basisKey,
    interval: { validUntil: materialEnd },
    revisions: {
      marketAssociationId: 'association-1',
      marketAssociationRevision: 1,
      marketDefinitionRevisionId: 'market-revision-1',
      registryOwnerRevision: 'registry-revision-1',
    },
    storefrontApplicationId,
    tuple: {
      ...slice,
      sellingLegalEntityId: scope.legalEntityId,
      storefrontAppId: scope.storefrontAppId,
      tenantId: scope.tenantId,
    },
  },
  nextApplicabilityBoundary: end,
  sellingLegalEntityId: scope.legalEntityId,
  storefrontAppId: scope.storefrontAppId,
  subject: { kind: 'GUEST', subjectRef: otherKey },
  tenantId: scope.tenantId,
});
const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authContextRef: 'job:guest-coverage-verification:run:1',
  authMethod: 'system',
  principalId: scope.legalEntityId,
  tenantId: scope.tenantId,
});

/**
 * A seller-scoped transaction whose only owner access is the verification routine: any SQL statement fails the test.
 * `calls` records each routine invocation with the input it was given.
 */
/** An owner routine answer as it arrives on the wire, before the reader parses it. */
type OwnerPayload = Schema.Json;

const transaction = Effect.fnUntraced(function* makeTransaction(payload: (ids: readonly string[]) => OwnerPayload) {
  const calls: unknown[] = [];
  const connection = testSqlConnection((statement) =>
    Effect.sync(() => {
      calls.push(`statement:${statement}`);
      return [];
    }),
  );
  const pg = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Effect.provideContext(makeWithDefaults(), pg);
  const tx = yield* installOperationalScopeFromTransactionService({
    ...principal,
    ...storedScope,
    correlationId: 'guest-coverage-verification',
  }).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      install: () => Effect.succeed('session_setting' as const),
      scopedRoutineInvoker: () => ({
        invoke: (routine, values) =>
          Effect.gen(function* invoke() {
            calls.push({ routine: `${routine.schema}.${routine.name}`, values });
            const [input] = values;
            const ids = yield* Schema.decodeUnknownEffect(Schema.Struct({ productRefs: Schema.Array(Schema.String) }))(
              input,
            );
            return [{ payload: payload(ids.productRefs) }];
          }).pipe(
            Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows)),
            Effect.orDie,
          ),
      }),
      select: database.select.bind(database),
      update: database.update.bind(database),
      verify: Effect.succeed(Option.some({ legal_entity_id: scope.legalEntityId, tenant_id: scope.tenantId })),
    }),
  );
  return { calls, tx };
});

const atObservation = TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(observed)));

const owners = (
  policyEpoch = stamps.policyEpoch,
  admitted = context,
  classification = stamps.classificationBasis,
  stored: WireBuild = build,
  searchBasis: 'CURRENT' | 'STALE' = 'CURRENT',
): Parameters<typeof verifyGuestCoverage<never>>[2] => ({
  admit: (selection) => {
    expect(selection.marketId).toBeUndefined();
    expect(selection.storefrontAppId).toBe(scope.storefrontAppId);
    return Effect.succeed({ context: admitted, outcome: 'ADMITTED' });
  },
  classificationFence: () => Effect.succeed({ classificationBasis: classification, searchBasis }),
  guestPolicy: () => Effect.die('The live policy is asked only after the policy moved'),
  snapshot: (presented, ids) =>
    transaction((requested) => payloadFor(requested, { build: stored, generation: policyEpoch })).pipe(
      Effect.flatMap(({ tx }) => readGuestCoverageVerificationSnapshot(tx, presented, ids)),
      Effect.scoped,
      Effect.orDie,
    ),
});

it.effect('verifies an empty page and clips the answer to fresh admission material validity', () =>
  Effect.gen(function* check() {
    yield* atObservation;
    expect(yield* verifyGuestCoverage(request, scope, owners())).toEqual({
      status: 'CURRENT',
      validFrom: DateTime.makeUnsafe(start),
      validUntil: DateTime.makeUnsafe(materialEnd),
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('serves an old seal after a policy write, dropping only the Products the live policy no longer admits', () =>
  Effect.gen(function* check() {
    yield* atObservation;
    const page = yield* Schema.decodeUnknownEffect(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef],
      seal: sealWire,
    });
    // An Assortment publish (a new rule and Binding) moved the tenant's decision-set generation after the seal.
    const decidedAs = (policyEpoch: string, eligibleProductIds: readonly string[]) => ({
      ...owners('policy-2'),
      guestPolicy: (
        ...[basis, at, refs]: Parameters<Parameters<typeof verifyGuestCoverage<never>>[2]['guestPolicy']>
      ) => {
        expect(basis).toEqual(context.materialBasis);
        expect(at).toEqual(DateTime.makeUnsafe(observed));
        expect(refs).toEqual([productRef]);
        return Effect.succeed({ eligibleProductIds, policyEpoch, validUntil: DateTime.makeUnsafe(end) });
      },
    });
    expect(yield* verifyGuestCoverage(page, scope, owners())).toMatchObject({ status: 'CURRENT' });
    // The presented Product is still admitted: it is served, nothing is dropped.
    expect(yield* verifyGuestCoverage(page, scope, decidedAs('policy-2', [productRef.resourceId]))).toEqual({
      rejectedProductRefs: [],
      status: 'CATCHING_UP',
      validFrom: DateTime.makeUnsafe(start),
      validUntil: DateTime.makeUnsafe(materialEnd),
    });
    // The write revoked the presented Product: it is dropped instead of being served from the old seal.
    expect(yield* verifyGuestCoverage(page, scope, decidedAs('policy-2', []))).toEqual({
      rejectedProductRefs: [productRef],
      status: 'CATCHING_UP',
      validFrom: DateTime.makeUnsafe(start),
      validUntil: DateTime.makeUnsafe(materialEnd),
    });
    // The policy moved again between the snapshot and the decision: nothing is certified.
    expect(yield* verifyGuestCoverage(page, scope, decidedAs('policy-3', [productRef.resourceId]))).toEqual({
      status: 'STALE',
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires a current classification fence even for an empty page', () =>
  Effect.gen(function* check() {
    yield* atObservation;
    expect(yield* verifyGuestCoverage(request, scope, owners(stamps.policyEpoch, context, 'class-2'))).toEqual({
      status: 'STALE',
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('returns UNVERIFIABLE for changed or absent Customer Context material', () =>
  Effect.gen(function* check() {
    yield* atObservation;
    const { materialBasis, ...withoutMaterial } = context;
    expect(materialBasis).toBeDefined();
    const changed = yield* Schema.decodeUnknownEffect(GuestStorefrontDiscoveryContextSchema)({
      ...withoutMaterial,
      evaluatedAt: start,
      materialBasis: { ...materialBasis, basisKey: otherKey, interval: { validUntil: materialEnd } },
      nextApplicabilityBoundary: end,
    });
    const [different, absent] = yield* Effect.all(
      [
        verifyGuestCoverage(request, scope, owners(stamps.policyEpoch, changed)),
        verifyGuestCoverage(request, scope, owners(stamps.policyEpoch, withoutMaterial)),
      ],
      { concurrency: 1 },
    );
    expect(different).toEqual({ status: 'UNVERIFIABLE' });
    expect(absent).toEqual({ status: 'UNVERIFIABLE' });
  }).pipe(withStandInDatabaseClock),
);

for (const status of ['CURRENT', 'CATCHING_UP'] as const) {
  it.effect(`requires the signed registration, fresh material and sealed build to agree before serving ${status}`, () =>
    Effect.gen(function* checkRegistration() {
      yield* atObservation;
      const signed = { ...scope, trustedStorefrontResourceId: storefrontApplicationId };
      const { materialBasis, ...withoutMaterial } = context;
      expect(materialBasis).toBeDefined();
      const reads = owners();
      const live =
        status === 'CURRENT'
          ? reads
          : {
              ...reads,
              classificationFence: () =>
                Effect.succeed({
                  catchUp: { oldestImpactAt: DateTime.makeUnsafe(observed), productIds: [] },
                  classificationBasis: stamps.classificationBasis,
                  searchBasis: 'STALE',
                } as const),
            };
      expect((yield* verifyGuestCoverage(request, signed, live)).status).toBe(status);
      expect(
        yield* verifyGuestCoverage(request, { ...scope, trustedStorefrontResourceId: otherApplicationId }, live),
      ).toEqual({ status: 'UNVERIFIABLE' });
      expect(
        yield* verifyGuestCoverage(request, signed, {
          ...live,
          admit: owners(stamps.policyEpoch, withoutMaterial).admit,
        }),
      ).toEqual({ status: 'UNVERIFIABLE' });
      expect(
        yield* verifyGuestCoverage(request, signed, {
          ...live,
          snapshot: owners(stamps.policyEpoch, context, stamps.classificationBasis, {
            ...build,
            storefrontApplicationId: otherApplicationId,
          }).snapshot,
        }),
      ).toEqual({ status: 'UNVERIFIABLE' });
    }).pipe(withStandInDatabaseClock),
  );
}

it.effect('certifies a page or an empty page only for the storefront application its build persisted', () =>
  Effect.gen(function* check() {
    yield* atObservation;
    const page = yield* Schema.decodeUnknownEffect(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef],
      seal: sealWire,
    });
    const { materialBasis, ...withoutMaterial } = context;
    expect(materialBasis).toBeDefined();
    const liveElsewhere = yield* Schema.decodeUnknownEffect(GuestStorefrontDiscoveryContextSchema)({
      ...withoutMaterial,
      evaluatedAt: start,
      materialBasis: {
        ...materialBasis,
        interval: { validUntil: materialEnd },
        storefrontApplicationId: otherApplicationId,
      },
      nextApplicabilityBoundary: end,
    });
    const storedElsewhere = { ...build, storefrontApplicationId: otherApplicationId };
    const answers = yield* Effect.forEach(
      [request, page],
      (presented) =>
        Effect.all(
          [
            verifyGuestCoverage(presented, scope, owners()),
            verifyGuestCoverage(presented, scope, owners(stamps.policyEpoch, liveElsewhere)),
            verifyGuestCoverage(
              presented,
              scope,
              owners(stamps.policyEpoch, context, stamps.classificationBasis, storedElsewhere),
            ),
            verifyGuestCoverage(presented, scope, owners(stamps.policyEpoch, withoutMaterial)),
          ],
          { concurrency: 1 },
        ),
      { concurrency: 1 },
    );
    expect(answers.map((answer) => answer.map(({ status }) => status))).toEqual([
      ['CURRENT', 'UNVERIFIABLE', 'UNVERIFIABLE', 'UNVERIFIABLE'],
      ['CURRENT', 'UNVERIFIABLE', 'UNVERIFIABLE', 'UNVERIFIABLE'],
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('verifies a matching member through one nonlocking owner routine statement and no SQL of its own', () =>
  Effect.gen(function* checkReadOnly() {
    yield* atObservation;
    const { calls, tx } = yield* transaction((ids) => payloadFor(ids));
    const page = yield* Schema.decodeUnknownEffect(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef],
      seal: sealWire,
    });
    const result = yield* verifyGuestCoverage(page, scope, {
      ...owners(),
      snapshot: (presented, ids) => {
        expect(presented).toEqual(page.seal);
        expect(ids).toEqual([member.productRef]);
        return readGuestCoverageVerificationSnapshot(tx, presented, ids).pipe(Effect.orDie);
      },
    });
    expect(result.status).toBe('CURRENT');
    // Exactly one owner statement: no decision-set fence lock and no separate join.
    expect(calls).toEqual([
      {
        routine: 'assortment.read_guest_coverage_verification',
        values: [{ digest: sealWire.digest, productRefs: [member.productRef], setId: sealWire.setId }],
      },
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('preserves the seal and build for a zero-member request and reports a missing seal separately', () =>
  Effect.gen(function* checkSnapshot() {
    const empty = yield* transaction((ids) => payloadFor(ids));
    const missing = yield* transaction((ids) => payloadFor(ids, { sealed: false }));
    expect((yield* readGuestCoverageVerificationSnapshot(empty.tx, request.seal, [])).joined).toMatchObject({
      build: { buildId, storefrontApplicationId },
      members: [],
      seal: { digest: sealWire.digest, setId: sealWire.setId },
    });
    expect((yield* readGuestCoverageVerificationSnapshot(missing.tx, request.seal, [])).joined).toBeUndefined();
  }).pipe(withStandInDatabaseClock),
);

it.effect('treats a missing fence or a malformed owner answer as unavailable, never as zero', () =>
  Effect.gen(function* checkUnavailable() {
    for (const payload of [
      (ids: readonly string[]) => payloadFor(ids, { generation: null }),
      () => ({ generation: stamps.policyEpoch }),
      (ids: readonly string[]) => ({ ...payloadFor(ids), sealed: { build, members: [member], seal: {} } }),
    ]) {
      const { tx } = yield* transaction(payload);
      const failure = yield* Effect.flip(readGuestCoverageVerificationSnapshot(tx, request.seal, [member.productRef]));
      expect(Schema.is(GuestCoverageSnapshotUnavailable)(failure)).toBe(true);
    }
  }),
);

it.effect('rejects 31 product IDs without invoking the owner routine', () =>
  Effect.gen(function* checkLimit() {
    const { calls, tx } = yield* transaction((ids) => payloadFor(ids));
    const ids = Array.from(
      { length: 31 },
      (_, index) => `${member.productRef.slice(0, -2)}${index.toString(16).padStart(2, '0')}`,
    );
    const failure = yield* Effect.flip(readGuestCoverageVerificationSnapshot(tx, request.seal, ids));
    expect(Schema.is(GuestCoverageSnapshotUnavailable)(failure)).toBe(true);
    expect(calls).toEqual([]);
  }),
);

it.effect('answers STALE when Catalog says the sealed search basis moved', () =>
  Effect.gen(function* checkSearchBasis() {
    yield* atObservation;
    const stale = owners(stamps.policyEpoch, context, stamps.classificationBasis, build, 'STALE');
    expect(yield* verifyGuestCoverage(request, scope, stale)).toEqual({ status: 'STALE' });
  }).pipe(withStandInDatabaseClock),
);

const memberOf = (id: string) => ({ ...member, coverageRef: guestCoverageProofId(buildId, id), productRef: id });
/** The owner snapshot of a seal whose members are exactly the requested Products. */
const everyMemberSnapshot = (presented: GuestCoverageVerifyRequest['seal'], ids: readonly string[]) =>
  transaction(() => ({
    generation: stamps.policyEpoch,
    sealed: { build, members: ids.map(memberOf), seal },
  })).pipe(
    Effect.flatMap(({ tx }) => readGuestCoverageVerificationSnapshot(tx, presented, ids)),
    Effect.scoped,
    Effect.orDie,
  );

it.effect('serves an old seal while a fresh Product-local change catches up, dropping only the changed Product', () =>
  Effect.gen(function* checkCatchUp() {
    // The seal is twenty minutes old; the unapplied Catalog change is one minute old.
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe('2026-09-22T10:20:00.000Z')));
    const unaffected = { ...productRef, resourceId: '018f8b4e-35a2-7b51-8d56-91a4f37d6c02' };
    const page = yield* Schema.decodeUnknownEffect(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef, unaffected],
      seal: sealWire,
    });
    const pendingSince = (oldestImpactAt: string) => ({
      ...owners(),
      classificationFence: () =>
        Effect.succeed({
          catchUp: { oldestImpactAt: DateTime.makeUnsafe(oldestImpactAt), productIds: [productRef.resourceId] },
          classificationBasis: stamps.classificationBasis,
          searchBasis: 'STALE',
        } as const),
      snapshot: everyMemberSnapshot,
    });
    expect(yield* verifyGuestCoverage(page, scope, pendingSince('2026-09-22T10:19:00.000Z'))).toEqual({
      rejectedProductRefs: [productRef],
      status: 'CATCHING_UP',
      validFrom: DateTime.makeUnsafe(start),
      validUntil: DateTime.makeUnsafe('2026-09-22T10:24:00.000Z'),
    });
    // A change Search has not applied for five minutes no longer serves the sealed lane.
    expect(yield* verifyGuestCoverage(page, scope, pendingSince('2026-09-22T10:15:00.000Z'))).toEqual({
      status: 'STALE',
    });
    // Without a complete Product-local suffix (shared or oversized), Catalog names no catch-up.
    const shared = owners(stamps.policyEpoch, context, stamps.classificationBasis, build, 'STALE');
    expect(
      yield* verifyGuestCoverage(page, scope, {
        ...pendingSince(start),
        classificationFence: shared.classificationFence,
      }),
    ).toEqual({ status: 'STALE' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('serves an old seal while a shared Category change catches up, dropping the Products under it', () =>
  Effect.gen(function* checkSharedCatchUp() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe('2026-09-22T10:20:00.000Z')));
    const unaffected = { ...productRef, resourceId: '018f8b4e-35a2-7b51-8d56-91a4f37d6c02' };
    const unsealed = { ...productRef, resourceId: '018f8b4e-35a2-7b51-8d56-91a4f37d6c03' };
    const page = yield* Schema.decodeUnknownEffect(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef, unaffected, unsealed],
      seal: sealWire,
    });
    // A Category rename moves the classification counters too; Catalog names the Products under the Category,
    // here the sealed one and one the seal never proved (it is dropped, so it needs no proof).
    const renamed = {
      ...owners(),
      classificationFence: () =>
        Effect.succeed({
          catchUp: {
            oldestImpactAt: DateTime.makeUnsafe('2026-09-22T10:19:30.000Z'),
            productIds: [productRef.resourceId, unsealed.resourceId],
          },
          classificationBasis: 'class-2',
          searchBasis: 'STALE',
        } as const),
      snapshot: (presented: GuestCoverageVerifyRequest['seal']) =>
        everyMemberSnapshot(presented, [productRef.resourceId, unaffected.resourceId]),
    };
    expect(yield* verifyGuestCoverage(page, scope, renamed)).toEqual({
      rejectedProductRefs: [productRef, unsealed],
      status: 'CATCHING_UP',
      validFrom: DateTime.makeUnsafe(start),
      validUntil: DateTime.makeUnsafe('2026-09-22T10:24:30.000Z'),
    });
    // A moved classification without a keyed catch-up still makes the seal STALE.
    expect(
      yield* verifyGuestCoverage(page, scope, {
        ...renamed,
        classificationFence: () => Effect.succeed({ classificationBasis: 'class-2', searchBasis: 'STALE' } as const),
      }),
    ).toEqual({ status: 'STALE' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('fails on unavailable admission but returns UNVERIFIABLE for denial without further reads', () =>
  Effect.gen(function* checkAdmission() {
    const unusedReads = {
      classificationFence: () => Effect.die('Unexpected classification after unsuccessful admission'),
      guestPolicy: () => Effect.die('Unexpected live policy after unsuccessful admission'),
      snapshot: () => Effect.die('Unexpected snapshot after unsuccessful admission'),
    };
    const failure = yield* Effect.flip(
      verifyGuestCoverage(request, scope, {
        ...unusedReads,
        admit: () => Effect.succeed({ outcome: 'UNAVAILABLE', retryable: true } as const),
      }),
    );
    expect(Schema.is(GuestCoverageAdmissionUnavailable)(failure)).toBe(true);
    const denied = yield* verifyGuestCoverage(request, scope, {
      ...unusedReads,
      admit: () => Effect.succeed({ outcome: 'DENIED' } as const),
    });
    expect(denied).toEqual({ status: 'UNVERIFIABLE' });
  }),
);
