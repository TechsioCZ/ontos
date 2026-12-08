import { GuestCoverageVerifyRequestSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { getTableColumns } from 'drizzle-orm';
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
import { guestCoverageBuilds, guestCoverageMembers, guestCoverageSeals } from '../../src/database/schema.ts';
import { guestCoverageRepositoryForTransaction } from '../../src/services/guest-coverage-set.repository.ts';
import type {
  CoverageBuildRow,
  CoverageMemberRow,
  CoverageSealRow,
} from '../../src/services/guest-coverage-set.repository.ts';
import {
  GuestCoverageAdmissionUnavailable,
  readGuestCoverageVerificationSnapshot,
  verifyGuestCoverage,
} from '../../src/services/guest-coverage-verification.ts';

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
const date = (instant: string) => DateTime.toDateUtc(DateTime.makeUnsafe(instant));
const storedScope = { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId };
const stamps = { classificationBasis: 'class-1', policyEpoch: 'policy-1', sliceBasisKey: basisKey };
const build: CoverageBuildRow = {
  ...scope,
  ...slice,
  buildId,
  buildKind: 'COVER',
  buildVersion: 1,
  catalogBasis: 'catalog-1',
  previousDigest: null,
  previousSetId: null,
  recordedAt: date(start),
  sliceBasisKey: basisKey,
  storefrontApplicationId,
};
const sealWire = {
  ...stamps,
  catalogBasis: build.catalogBasis,
  digest: `v1-${'a'.repeat(64)}`,
  setId: '018f8b4e-35a2-7b51-8d56-91a4f37d6d01',
  validFrom: start,
  validUntil: end,
};
const seal: CoverageSealRow = {
  ...sealWire,
  ...storedScope,
  buildId,
  memberCount: 1,
  pageCount: 1,
  sealedAt: date(start),
  validFrom: date(start),
  validUntil: date(end),
};
const member: CoverageMemberRow = {
  ...stamps,
  ...storedScope,
  buildId,
  coverageRef: guestCoverageProofId(buildId, productRef.resourceId),
  pageOrdinal: 0,
  productRef: productRef.resourceId,
  recordedAt: date(start),
  validFrom: seal.validFrom,
  validUntil: seal.validUntil,
};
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
const owners = (
  policyEpoch = stamps.policyEpoch,
  admitted = context,
  classification = stamps.classificationBasis,
  stored = build,
): Parameters<typeof verifyGuestCoverage<never>>[2] => ({
  admit: (selection) => {
    expect(selection.marketId).toBeUndefined();
    expect(selection.storefrontAppId).toBe(scope.storefrontAppId);
    return Effect.succeed({ context: admitted, outcome: 'ADMITTED' });
  },
  classificationBasis: () => Effect.succeed(classification),
  snapshot: (_, ids) =>
    Effect.succeed({
      joined: { build: stored, members: ids.includes(member.productRef) ? [member] : [], seal },
      operationTime: DateTime.makeUnsafe(observed),
      policyEpoch,
      tenantId: scope.tenantId,
    }),
});

it.effect('verifies an empty page and clips the answer to fresh admission material validity', () =>
  Effect.gen(function* check() {
    expect(yield* verifyGuestCoverage(request, scope, owners())).toEqual({
      status: 'CURRENT',
      validFrom: DateTime.makeUnsafe(start),
      validUntil: DateTime.makeUnsafe(materialEnd),
    });
  }),
);

it.effect('returns STALE after an off-page policy revocation while its page proof remains unchanged', () =>
  Effect.gen(function* check() {
    const page = Schema.decodeUnknownSync(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef],
      seal: sealWire,
    });
    const before = yield* verifyGuestCoverage(page, scope, owners());
    const after = yield* verifyGuestCoverage(page, scope, owners('policy-2'));
    expect(before.status).toBe('CURRENT');
    expect(after).toEqual({ status: 'STALE' });
  }),
);

it.effect('requires a current classification fence even for an empty page', () =>
  Effect.gen(function* check() {
    expect(yield* verifyGuestCoverage(request, scope, owners(stamps.policyEpoch, context, 'class-2'))).toEqual({
      status: 'STALE',
    });
  }),
);

it.effect('returns UNVERIFIABLE for changed or absent Customer Context material', () =>
  Effect.gen(function* check() {
    const { materialBasis, ...withoutMaterial } = context;
    expect(materialBasis).toBeDefined();
    const changed = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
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
  }),
);

it.effect('certifies a page or an empty page only for the storefront application its build persisted', () =>
  Effect.gen(function* check() {
    const page = Schema.decodeUnknownSync(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef],
      seal: sealWire,
    });
    const { materialBasis, ...withoutMaterial } = context;
    expect(materialBasis).toBeDefined();
    const liveElsewhere = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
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
  }),
);

interface JoinedRow {
  build: CoverageBuildRow;
  member: CoverageMemberRow | null;
  seal: CoverageSealRow;
}

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authContextRef: 'job:guest-coverage-verification:run:1',
  authMethod: 'system',
  principalId: scope.legalEntityId,
  tenantId: scope.tenantId,
});
const joinColumns = [
  Object.keys(getTableColumns(guestCoverageBuilds)),
  Object.keys(getTableColumns(guestCoverageMembers)),
  Object.keys(getTableColumns(guestCoverageSeals)),
];
const joinValues = (row: JoinedRow) => {
  const records = [row.build, row.member, row.seal];
  return Object.fromEntries(
    joinColumns.flatMap((columns, index) => {
      const record = records[index];
      const values = new Map(Object.entries(record ?? {}));
      return columns.map((key) => [`${index}:${key}`, values.get(key) ?? null]);
    }),
  );
};

const transaction = Effect.fnUntraced(function* makeTransaction(rows: readonly JoinedRow[]) {
  const calls: string[] = [];
  const connection = testSqlConnection((statement) =>
    Effect.sync(() => {
      expect(statement).toMatch(
        /^select .* from "assortment"\."guest_coverage_seals" inner join "assortment"\."guest_coverage_builds" .* left join "assortment"\."guest_coverage_members" /u,
      );
      calls.push('membership join');
      return rows.map(joinValues);
    }),
  );
  const database = yield* makeWithDefaults().pipe(
    Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
  );
  const tx = yield* installOperationalScopeFromTransactionService({
    ...principal,
    ...storedScope,
    correlationId: 'guest-coverage-verification',
  }).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      install: () => Effect.void,
      scopedRoutineInvoker: () => ({
        invoke: (routine, values) =>
          Effect.sync(() => {
            expect(routine).toMatchObject({ name: 'lock_decision_set_fence', schema: 'assortment' });
            expect(values).toEqual([]);
            calls.push('fence');
          }).pipe(
            Effect.andThen(
              Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ generation: stamps.policyEpoch }]),
            ),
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

it.effect('verifies a matching member with one fence and one join on the same executor, without writes', () =>
  Effect.gen(function* checkReadOnly() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(observed)));
    const { calls, tx } = yield* transaction([{ build, member, seal }]);
    const page = Schema.decodeUnknownSync(GuestCoverageVerifyRequestSchema)({
      ...slice,
      productRefs: [productRef],
      seal: sealWire,
    });
    const result = yield* verifyGuestCoverage(page, scope, {
      ...owners(),
      snapshot: (presented, ids) => {
        expect(presented).toEqual(page.seal);
        expect(ids).toEqual([member.productRef]);
        return readGuestCoverageVerificationSnapshot(tx, presented, ids);
      },
    });
    expect(result.status).toBe('CURRENT');
    expect(calls).toEqual(['fence', 'membership join']);
  }),
);

it.effect('preserves the seal and build for a null member and reports a missing seal separately', () =>
  Effect.gen(function* checkSnapshot() {
    const empty = yield* transaction([{ build, member: null, seal }]);
    const missing = yield* transaction([]);
    expect((yield* readGuestCoverageVerificationSnapshot(empty.tx, request.seal, [])).joined).toEqual({
      build,
      members: [],
      seal,
    });
    expect((yield* readGuestCoverageVerificationSnapshot(missing.tx, request.seal, [])).joined).toBeUndefined();
  }),
);

it.effect('rejects 31 product IDs without issuing a membership query', () =>
  Effect.gen(function* checkLimit() {
    const { calls, tx } = yield* transaction([]);
    const ids = Array.from(
      { length: 31 },
      (_, index) => `${member.productRef.slice(0, -2)}${index.toString(16).padStart(2, '0')}`,
    );
    const rejected = yield* readGuestCoverageVerificationSnapshot(tx, request.seal, ids).pipe(
      Effect.as(false),
      Effect.catchTag('GuestCoverageStoreUnavailable', () => Effect.succeed(true)),
    );
    expect(rejected).toBe(true);
    expect(calls).not.toContain('membership join');
  }),
);

it.effect('preserves the exact GuestCoverageStoreUnavailable failure returned by the snapshot', () =>
  Effect.gen(function* checkSnapshotFailure() {
    const { tx } = yield* transaction([]);
    const failure = yield* Effect.flip(
      guestCoverageRepositoryForTransaction({ ...tx, scope: { tenantId: scope.tenantId } }),
    );
    const received = yield* Effect.flip(
      verifyGuestCoverage(request, scope, {
        ...owners(),
        snapshot: () => Effect.fail(failure),
      }),
    );
    expect(received).toBe(failure);
  }),
);

it.effect('fails on unavailable admission but returns UNVERIFIABLE for denial without further reads', () =>
  Effect.gen(function* checkAdmission() {
    const unusedReads = {
      classificationBasis: () => Effect.die('Unexpected classification after unsuccessful admission'),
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
