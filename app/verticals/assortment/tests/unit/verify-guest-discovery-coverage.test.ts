import { VerifyGuestDiscoveryCoverageRequestSchema } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import {
  GUEST_CLASSIFICATION_OBSERVE_FENCE,
  guestProductClassificationOperation,
} from '@app/catalog-selection-contracts/guest-product-classification';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CallUnavailableSchema, callOkSchema } from '@app/core-runtime/sdk';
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
import { getReadCalls, getReadRun } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { verifyGuestDiscoveryCoverageRead } from '../../src/api/verify-guest-discovery-coverage.read.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const storefrontApplicationId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a15';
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
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6c01',
  inventoryEpoch: '3',
  locale: slice.languageTag,
  schemaVersion: '1',
  sourceEpoch: '7',
  tenantId: scope.tenantId,
});
const sealWire = {
  catalogBasis: catalogSearchBasisStamp(catalogBasis),
  classificationBasis,
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: 'policy-1',
  setId: '018f8b4e-35a2-7b51-8d56-91a4f37d6d01',
  sliceBasisKey: basisKey,
  validFrom: start,
  validUntil: end,
};
const requestWith = (presented: typeof sealWire) =>
  Schema.decodeUnknownSync(VerifyGuestDiscoveryCoverageRequestSchema)({
    ...slice,
    productRefs: [],
    seal: presented,
  });
const request = requestWith(sealWire);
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
};
const seller: OperationalScope = {
  authBindingId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a14',
  authContextRef: 'storefront-key',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'test-coverage-verification',
  legalEntityId: scope.legalEntityId,
  principalId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a13',
  tenantId: scope.tenantId,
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
    subjectWorkloads: ['commerce.storefront-client'],
  });
  expect(descriptor.accessWorkload).toBeUndefined();
  expect(descriptor.legalEntityScope).toBe('required');
  const classification = getReadCalls(verifyGuestDiscoveryCoverageRead)['classification']?.operation;
  expect(classification?.provider).toStrictEqual(guestProductClassificationOperation.provider);
  expect(classification?.request).toBe(guestProductClassificationOperation.request);
  expect(classification?.response).toBe(guestProductClassificationOperation.response);
});

const observedAt = DateTime.makeUnsafe('2026-09-22T10:05:00.000Z');
const buildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b02';
/** The sealed build and its seal as the verification routine states them, for a request with no members. */
const verificationPayload = {
  generation: sealWire.policyEpoch,
  sealed: {
    build: { ...scope, ...slice, buildId, counterpartyId: null, storefrontApplicationId },
    members: [],
    seal: { ...sealWire, buildId },
  },
};

const transaction = Effect.fnUntraced(function* makeTransaction() {
  const connection = testSqlConnection(() => Effect.die('Coverage verification issues no SQL of its own'));
  const pg = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Effect.provideContext(makeWithDefaults(), pg);
  return yield* installOperationalScopeFromTransactionService(seller).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      install: () => Effect.succeed('session_setting' as const),
      scopedRoutineInvoker: () => ({
        invoke: (routine) =>
          Effect.sync(() => {
            expect(routine.name).toBe('read_guest_coverage_verification');
          }).pipe(
            Effect.andThen(
              Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ payload: verificationPayload }]),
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
  input = request,
) => {
  const run = getReadRun(verifyGuestDiscoveryCoverageRead);
  return run === undefined
    ? Effect.die('Coverage verifier must register a run step')
    : run(input, {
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
            // Catalog is asked about the exact basis of the presented seal, never a caller boolean.
            const asked = Schema.decodeUnknownSync(operation.request)(args[0]);
            expect(asked).toMatchObject({ channel: slice.channel, storefrontAppId: scope.storefrontAppId });
            expect(
              asked.request.operation === GUEST_CLASSIFICATION_OBSERVE_FENCE &&
                catalogSearchBasisStamp(asked.request.expectedBasis) === input.seal.catalogBasis,
            ).toBe(true);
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
            Effect.andThen(Effect.scoped(transaction())),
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
  ['direct storefront client', seller],
  ['staff session', relay({ ...seller, authMethod: 'session' })],
  ['missing legal entity', relay(withoutLegalEntity)],
] as const)('refuses %s before invoking an owner or repository', ([, subject]) =>
  Effect.gen(function* check() {
    expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(runRegistered(subject)))).toBe(true);
  }),
);

const observedFence = (basis: string, searchBasis: 'CURRENT' | 'STALE' = 'CURRENT') => ({
  classificationBasis: basis,
  operation: GUEST_CLASSIFICATION_OBSERVE_FENCE,
  searchBasis,
  status: 'OBSERVED' as const,
});

it.effect.each([
  [classificationBasis, 'CURRENT', 'CURRENT'],
  ['assignments:2;hierarchy:5', 'CURRENT', 'STALE'],
  [classificationBasis, 'STALE', 'STALE'],
] as const)(
  'compares a fresh Catalog fence %s and search basis %s with the stored empty seal',
  ([basis, search, status]) =>
    Effect.gen(function* check() {
      yield* TestClock.setTime(DateTime.toEpochMillis(observedAt));
      const steps: string[] = [];
      const answer = yield* runRegistered(relay({ ...seller }), { fence: observedFence(basis, search), steps });
      expect(answer.result.status).toBe(status);
      // E2 admission, then Catalog, then the Assortment snapshot: zero members is a legal question.
      expect(steps).toStrictEqual(['admission', 'classification', 'snapshot']);
    }).pipe(withStandInDatabaseClock),
);

const restamped = (changes: Partial<typeof catalogBasis>) => catalogSearchBasisStamp({ ...catalogBasis, ...changes });

it.effect.each([
  ['a malformed seal stamp', 'catalog-1'],
  ['a seal stamp of another Tenant', restamped({ tenantId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a99' })],
  ['a seal stamp of another language', restamped({ locale: 'en-GB' })],
] as const)('answers UNVERIFIABLE for %s without asking Catalog', ([, stamp]) =>
  Effect.gen(function* check() {
    yield* TestClock.setTime(DateTime.toEpochMillis(observedAt));
    const steps: string[] = [];
    const swapped = requestWith({ ...sealWire, catalogBasis: stamp });
    const answer = yield* runRegistered(
      relay({ ...seller }),
      { fence: observedFence(classificationBasis), steps },
      swapped,
    );
    expect(answer.result.status).toBe('UNVERIFIABLE');
    expect(steps).toStrictEqual(['admission']);
  }),
);

it.effect.each([
  ['epoch', { sourceEpoch: '8' }],
  ['incarnation', { incarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6c02' }],
  ['boundary', { nextBoundary: '2026-09-22T12:00:00.000000Z' }],
] as const)('never takes a valid stamp with a changed %s for the persisted seal', ([, changes]) =>
  Effect.gen(function* check() {
    yield* TestClock.setTime(DateTime.toEpochMillis(observedAt));
    const steps: string[] = [];
    // Catalog confirms the presented basis, but it is not the basis this seal was persisted with.
    const swapped = requestWith({ ...sealWire, catalogBasis: restamped(changes) });
    const answer = yield* runRegistered(
      relay({ ...seller }),
      { fence: observedFence(classificationBasis), steps },
      swapped,
    );
    expect(answer.result.status).toBe('UNVERIFIABLE');
    expect(steps).toStrictEqual(['admission', 'classification', 'snapshot']);
  }).pipe(withStandInDatabaseClock),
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

it.effect('rejects live material for a different storefront registration than the signed relay', () =>
  Effect.gen(function* check() {
    yield* TestClock.setTime(DateTime.toEpochMillis(observedAt));
    const steps: string[] = [];
    const subject = relay({ ...seller, trustedStorefrontResourceId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a16' });
    const answer = yield* runRegistered(subject, { fence: observedFence(classificationBasis), steps });
    expect(answer.result.status).toBe('UNVERIFIABLE');
    expect(steps).toStrictEqual(['admission']);
  }),
);
