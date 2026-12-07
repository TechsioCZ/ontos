import { VerifyGuestDiscoveryCoverageRequestSchema } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import {
  GUEST_CLASSIFICATION_OBSERVE_FENCE,
  guestProductClassificationOperation,
} from '@app/catalog-selection-contracts/guest-product-classification';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CallUnavailableSchema, callOkSchema } from '@app/core-runtime/sdk';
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
import { getReadCalls, getReadRun } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { verifyGuestDiscoveryCoverageRead } from '../../src/api/verify-guest-discovery-coverage.read.ts';

import { guestCoverageBuilds, guestCoverageMembers, guestCoverageSeals } from '../../src/database/schema.ts';

const scope = {
  legalEntityId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a12',
  storefrontAppId: 'storefront-1',
  tenantId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a11',
};
const slice = { channel: 'B2C', languageTag: 'cs-CZ', marketId: 'market-cz' } as const;
const basisKey = `v1:${'a'.repeat(64)}`;
const otherKey = `v1:${'b'.repeat(64)}`;
const start = '2026-09-22T10:00:00.000Z';
const materialEnd = '2026-09-22T10:30:00.000Z';
const end = '2026-09-22T11:00:00.000Z';
const classificationBasis = 'assignments:1;hierarchy:5';
const sealWire = {
  catalogBasis: 'catalog-1',
  classificationBasis,
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: 'policy-1',
  setId: '018f8b4e-35a2-7b51-8d56-91a4f37d6d01',
  sliceBasisKey: basisKey,
  validFrom: start,
  validUntil: end,
};
const request = Schema.decodeUnknownSync(VerifyGuestDiscoveryCoverageRequestSchema)({
  ...slice,
  productRefs: [],
  seal: sealWire,
});
const admissionContext = {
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
};
const seller: OperationalScope = {
  authBindingId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a14',
  authContextRef: 'better-auth-oauth-client:test-client',
  authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'oauth_client',
  correlationId: 'test-coverage-verification',
  legalEntityId: scope.legalEntityId,
  principalId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a13',
  tenantId: scope.tenantId,
  trustedStorefrontChannel: slice.channel,
  trustedStorefrontId: scope.storefrontAppId,
};
const { descriptor } = verifyGuestDiscoveryCoverageRead;
const searchApp = 'commerce-search';
const revision = 'c'.repeat(64);
const relay = (subject: OperationalScope, appId = searchApp) =>
  trustVerifiedGatewayPrincipalContext(subject, revision, undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: seller.principalId,
  });

const worker = () => {
  const jobKey = 'commerce.search.run-search-projection-work';
  const workloadKey = 'commerce.search.discovery-projection';
  const runReference = '018f8b4e-35a2-7b51-8d56-91a4f37d6e04';
  const workerScope: OperationalScope = {
    authContextRef: `job:${jobKey}:run:${runReference}`,
    authMethod: 'system',
    correlationId: seller.correlationId,
    legalEntityId: scope.legalEntityId,
    principalId: seller.principalId,
    tenantId: scope.tenantId,
  };
  const claim = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: '018f8b4e-35a2-7b51-8d56-91a4f37d6e01',
    bindingIncarnation: scope.legalEntityId,
    declarationKey: descriptor.accessDeclaration?.key,
    entrypointKey: descriptor.readKey,
    jobKey,
    legalEntityId: scope.legalEntityId,
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e02',
    originalPrincipalId: seller.principalId,
    originalWorkloadBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e03',
    originalWorkloadKey: workloadKey,
    runReference,
    schemaVersion: descriptor.schemaVersion,
    sourceAppId: searchApp,
    sourceBuildMarker: 'test-build',
    sourceMode: 'worker',
    workerKey: jobKey,
    workloadKey,
  });
  return trustVerifiedGatewayPrincipalContext(workerScope, revision, undefined, undefined, claim);
};

it('requires a Search actor with a Guest identity in a selling legal entity', () => {
  expect(descriptor.accessActor).toMatchObject({
    callers: [searchApp],
    subject: 'identity',
    subjectWorkloads: ['commerce.storefront.guest-discovery'],
  });
  expect(descriptor.accessWorkload).toBeUndefined();
  expect(descriptor.legalEntityScope).toBe('required');
  const classification = getReadCalls(verifyGuestDiscoveryCoverageRead)['classification']?.operation;
  expect(classification?.provider).toStrictEqual(guestProductClassificationOperation.provider);
  expect(classification?.request).toBe(guestProductClassificationOperation.request);
  expect(classification?.response).toBe(guestProductClassificationOperation.response);
});

const observedAt = DateTime.makeUnsafe('2026-09-22T10:05:00.000Z');
const date = (instant: string) => DateTime.toDateUtc(DateTime.makeUnsafe(instant));
const buildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b02';
const build = {
  ...scope,
  ...slice,
  buildId,
  buildKind: 'COVER',
  buildVersion: 1,
  catalogBasis: sealWire.catalogBasis,
  previousDigest: null,
  previousSetId: null,
  recordedAt: date(start),
  sliceBasisKey: basisKey,
};
const seal = {
  ...sealWire,
  buildId,
  legalEntityId: scope.legalEntityId,
  memberCount: 0,
  pageCount: 1,
  sealedAt: date(start),
  tenantId: scope.tenantId,
  validFrom: date(start),
  validUntil: date(end),
};
const joinValues = (
  table: typeof guestCoverageBuilds | typeof guestCoverageMembers | typeof guestCoverageSeals,
  index: number,
  row?: typeof build | typeof seal,
) => {
  const values = new Map(Object.entries(row ?? {}));
  return Object.keys(getTableColumns(table)).map((key) => [`${index}:${key}`, values.get(key) ?? null] as const);
};
const emptySealRow = Object.fromEntries([
  ...joinValues(guestCoverageBuilds, 0, build),
  ...joinValues(guestCoverageMembers, 1),
  ...joinValues(guestCoverageSeals, 2, seal),
]);

const transaction = Effect.fnUntraced(function* makeTransaction() {
  const connection = testSqlConnection((statement) =>
    Effect.sync(() => {
      expect(statement).toContain('from "assortment"."guest_coverage_seals" inner join');
      return [emptySealRow];
    }),
  );
  const database = yield* makeWithDefaults().pipe(
    Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
  );
  return yield* installOperationalScopeFromTransactionService(seller).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      install: () => Effect.void,
      scopedRoutineInvoker: () => ({
        invoke: (routine) =>
          Effect.sync(() => {
            expect(routine.name).toBe('lock_decision_set_fence');
          }).pipe(
            Effect.andThen(
              Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ generation: seal.policyEpoch }]),
            ),
            Effect.orDie,
          ),
      }),
      select: database.select.bind(database),
      update: database.update.bind(database),
      verify: Effect.succeed(Option.some({ legal_entity_id: scope.legalEntityId, tenant_id: scope.tenantId })),
    }),
  );
});

const unexpected = () => Effect.die('Unexpected verifier dependency');
type AdmissionWire = { context: typeof admissionContext; outcome: 'ADMITTED' } | { outcome: 'DENIED' };
type FenceWire =
  | ReturnType<typeof observedFence>
  | { operation: typeof GUEST_CLASSIFICATION_OBSERVE_FENCE; status: 'UNAVAILABLE' }
  | { operation: 'VERIFY_CURRENT'; reason: string; status: 'STALE' };
const decodeCall = <Output>(response: Schema.Decoder<Output>, value: AdmissionWire | FenceWire | undefined) =>
  Schema.decodeUnknownEffect(callOkSchema(response))({ _tag: 'Ok', value }).pipe(
    Effect.catch(() =>
      Effect.succeed(CallUnavailableSchema.make({ reason: 'Invalid owner wire response', retryable: false })),
    ),
  );

const runRegistered = (
  subject: OperationalScope,
  fixture?: { readonly admission?: AdmissionWire; readonly fence?: FenceWire; readonly steps: string[] },
) => {
  const run = getReadRun(verifyGuestDiscoveryCoverageRead);
  return run === undefined
    ? Effect.die('Coverage verifier must register a run step')
    : run(request, {
        access: {},
        call: (name, ...args) => {
          if (fixture === undefined) {
            return unexpected();
          }
          if (name === 'admission') {
            fixture.steps.push(name);
            const operation = guestStorefrontDiscoveryContextOperation;
            expect(Schema.decodeUnknownSync(operation.request)(args[0])).toStrictEqual({
              channel: slice.channel,
              languageTag: slice.languageTag,
              storefrontAppId: scope.storefrontAppId,
              tenantId: scope.tenantId,
            });
            return decodeCall(
              operation.response,
              fixture.admission ?? { context: admissionContext, outcome: 'ADMITTED' },
            );
          }
          if (name === 'classification') {
            fixture.steps.push(name);
            const operation = guestProductClassificationOperation;
            expect(Schema.decodeUnknownSync(operation.request)(args[0])).toStrictEqual({
              channel: slice.channel,
              request: { operation: GUEST_CLASSIFICATION_OBSERVE_FENCE },
              storefrontAppId: scope.storefrontAppId,
            });
            return decodeCall(operation.response, fixture.fence);
          }
          return unexpected();
        },
        execution: {
          compositionRevision: revision,
          identity: { _tag: 'Request', via: 'person' },
          operationKey: descriptor.readKey,
          owningModuleKey: descriptor.owningModuleKey,
        },
        readKey: descriptor.readKey,
        scope: subject,
        transaction: (body) => {
          if (fixture === undefined) {
            return unexpected();
          }
          return Effect.sync(() => {
            fixture.steps.push('snapshot');
          }).pipe(
            Effect.andThen(transaction()),
            Effect.orDie,
            Effect.flatMap((tx) => body({ transaction: tx }, { operationAt: observedAt, sequence: 1 })),
          );
        },
      });
};

const { legalEntityId: _legalEntityId, ...withoutLegalEntity } = seller;
it.effect.each([
  ['verified projection worker', worker()],
  ['wrong relay', relay({ ...seller }, 'assortment')],
  ['direct storefront OAuth', seller],
  ['wrong trusted channel', relay({ ...seller, trustedStorefrontChannel: 'B2B' })],
  ['missing legal entity', relay(withoutLegalEntity)],
] as const)('refuses %s before invoking an owner or repository', ([, subject]) =>
  Effect.gen(function* check() {
    expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(runRegistered(subject)))).toBe(true);
  }),
);

const observedFence = (basis: string) => ({
  classificationBasis: basis,
  operation: GUEST_CLASSIFICATION_OBSERVE_FENCE,
  status: 'OBSERVED' as const,
});

it.effect.each([
  [classificationBasis, 'CURRENT'],
  ['assignments:2;hierarchy:5', 'STALE'],
] as const)('compares a fresh Catalog fence %s with the stored empty seal', ([basis, status]) =>
  Effect.gen(function* check() {
    yield* TestClock.setTime(DateTime.toEpochMillis(observedAt));
    const steps: string[] = [];
    const answer = yield* runRegistered(relay({ ...seller }), { fence: observedFence(basis), steps });
    expect(answer.result.status).toBe(status);
    expect(steps).toStrictEqual(['admission', 'classification', 'snapshot']);
  }),
);

it.effect.each([
  ['owner unavailable', { operation: GUEST_CLASSIFICATION_OBSERVE_FENCE, status: 'UNAVAILABLE' }, true],
  ['malformed owner answer', observedFence('invalid'), false],
  [
    'unrelated Product answer',
    { operation: 'VERIFY_CURRENT', reason: 'Product classification changed', status: 'STALE' },
    true,
  ],
] as const)('fails closed without a snapshot on %s', ([, fence, decodes]) =>
  Effect.gen(function* check() {
    const steps: string[] = [];
    const decoded = yield* Schema.decodeUnknownEffect(guestProductClassificationOperation.response)(fence).pipe(
      Effect.option,
    );
    expect(Option.isSome(decoded)).toBe(decodes);
    const failure = yield* Effect.flip(runRegistered(relay({ ...seller }), { fence, steps }));
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    expect(steps).toStrictEqual(['admission', 'classification']);
  }),
);

it.effect('does not observe Catalog or take a snapshot after the admission owner denies the subject', () =>
  Effect.gen(function* check() {
    const steps: string[] = [];
    const answer = yield* runRegistered(relay({ ...seller }), { admission: { outcome: 'DENIED' }, steps });
    expect(answer.result.status).toBe('UNVERIFIABLE');
    expect(steps).toStrictEqual(['admission']);
  }),
);
