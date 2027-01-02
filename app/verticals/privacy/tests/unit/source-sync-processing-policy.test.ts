import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import {
  RegisteredGatewayRouteScopeSchema,
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { TestClock } from 'effect/testing';
import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../../database/identity-enrollment.ts';
import { installOperationalScopeAt } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';

import {
  SourceProcessingEligibilityRequestSchema,
  SourceProcessingEligibilityResponseSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { SYMMY_INTAKE_SET_MAX } from '@app/privacy-contracts/source-processing-eligibility-set';
import {
  SourceSyncProcessingEvidenceSchema,
  SourceSyncProcessingPolicySchema,
} from '@app/privacy-contracts/domain/source-sync-processing-policy';
import type { SourceSyncProcessingPolicy } from '@app/privacy-contracts/domain/source-sync-processing-policy';
import {
  sourceSyncProcessingPolicyMatches,
  sourceProcessingEligibilityRead,
  evaluateSourceProcessingEligibility,
} from '../../src/api/source-processing-eligibility.read.ts';
import type { SourceProcessingEligibilityServices } from '../../src/api/source-processing-eligibility.read.ts';
import { sourceProcessingEligibilitySetRead } from '../../src/api/source-processing-eligibility-set.read.ts';
import { makeSourceSyncProcessingFixture } from '../support/source-sync-processing.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const policy = Schema.decodeUnknownSync(SourceSyncProcessingPolicySchema)({
  active: true,
  callers: [{ authMethod: 'api_key', principalId: '72000000-0000-4000-8000-000000000021' }],
  customerRouteId: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
  dataUse: 'SOURCE_CUSTOMER_SYNC',
  effectiveFrom: '2026-11-23T00:00:00.000Z',
  groupRouteId: '5a6fb39a-c26e-4186-9dc2-5e410210d36c',
  issuer: 'symmy-akros',
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  namespace: 'akros-erp',
  policyId: 'akros-symmy-source-sync-v3',
  purpose: 'CUSTOMER_IMPORT',
  reason: 'Operator-approved source synchronization',
  revision: 'v3',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
  validUntil: '2026-12-23T00:00:00.000Z',
});
const endedAt = '2026-12-23T00:00:00.000Z';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '72000000-0000-4000-8000-000000000025',
    authContextRef: 'sourceSync:test:actual-caller',
    authMethod: 'api_key',
    legalEntityId: policy.legalEntityId,
    principalId: '72000000-0000-4000-8000-000000000021',
    tenantId: policy.tenantId,
  }),
  correlationId: 'sourceSync-test',
};
const source = {
  issuer: policy.issuer,
  namespace: policy.namespace,
  occurrenceId: 'first-occurrence',
  recordId: 'customer-not-known-at-bootstrap',
  recordType: 'CUSTOMER',
  routeRef: policy.customerRouteId,
};
const request = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
  consumerModuleId: 'integration.symmy',
  operation: 'CUSTOMER_SOURCE_INTAKE',
  source,
  target: null,
});
const at = '2026-11-23T01:00:00.000Z';
const services = (
  protectedScope = false,
  syncPolicy: SourceSyncProcessingPolicy = policy,
  standing?: { consulted: number },
): SourceProcessingEligibilityServices => ({
  // No standing route authorization exists: only the source-sync policy can answer. Each consultation is counted.
  authorizations: () =>
    Effect.sync(() => {
      if (standing !== undefined) {
        standing.consulted += 1;
      }
      return [];
    }),
  contexts: [],
  protections: () => Effect.succeed({ items: [], sourceSubjectRefs: [] }),
  purposes: { get: () => Effect.succeed(Option.none()) },
  repository: {
    listApplicabilityDecisions: () => Effect.succeed([]),
    listApplicabilityPolicies: () => Effect.succeed([]),
    listResponsibilities: () => Effect.die('Source synchronization reads no responsibility assignment'),
    resolveEligibilityInputs: () => Effect.die('Source synchronization does not fabricate legal basis inputs'),
  },
  resolveSubject: () => Effect.succeed(Option.none()),
  sourceSync: { hasScopeProtections: () => Effect.succeed(protectedScope), policy: syncPolicy },
  subjectExists: () => Effect.succeed(false),
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect(
    'authorizes two previously unseen customer records and occurrences without inventing a subject or consent',
    () =>
      Effect.gen(function* test() {
        for (const recordId of ['unseen-person-1', 'unseen-person-2']) {
          const exactRequest = {
            ...request,
            source: { ...source, occurrenceId: `new-${recordId}`, recordId },
          };
          const result = yield* evaluateSourceProcessingEligibility(exactRequest, scope, services(), at);
          expect(result.outcome).toBe('ALLOWED');
          expect(Schema.is(SourceProcessingEligibilityResponseSchema)(result)).toBe(true);
          if (result.outcome === 'ALLOWED') {
            expect(Schema.is(SourceSyncProcessingEvidenceSchema)(result.evidence)).toBe(true);
            expect(result.evidence).toMatchObject({ source: { recordId } });
            expect('subjectRef' in result.evidence).toBe(false);
            expect('consent' in result.evidence).toBe(false);
          }
        }
      }),
  );

  suite.effect('fails closed on expired, paused or protected source-wide source sync authority', () =>
    Effect.gen(function* test() {
      expect((yield* evaluateSourceProcessingEligibility(request, scope, services(), endedAt)).outcome).toBe('DENIED');
      expect(
        (yield* evaluateSourceProcessingEligibility(
          request,
          scope,
          {
            ...services(),
            sourceSync: { hasScopeProtections: () => Effect.succeed(false), policy: { ...policy, active: false } },
          },
          at,
        )).outcome,
      ).toBe('DENIED');
      expect(yield* evaluateSourceProcessingEligibility(request, scope, services(true), at)).toEqual({
        evaluatedAt: at,
        outcome: 'DENIED',
        reason: 'PROTECTED_MATERIAL',
      });
    }),
  );

  suite.effect(
    'an open-ended policy (owner decision 2026-12-17) admits an intake long after the old 2026-12-23 expiry',
    () =>
      Effect.gen(function* test() {
        const openEnded = { ...policy, validUntil: null };
        const standing = { consulted: 0 };
        const later = '2027-06-01T08:00:00.000Z';
        const result = yield* evaluateSourceProcessingEligibility(
          request,
          scope,
          services(false, openEnded, standing),
          later,
        );
        expect(result.outcome).toBe('ALLOWED');
        if (result.outcome === 'ALLOWED') {
          expect(Schema.is(SourceSyncProcessingEvidenceSchema)(result.evidence)).toBe(true);
          expect(result.evidence).toMatchObject({
            policyId: 'akros-symmy-source-sync-v3',
            trustedDecisionTime: later,
            validUntil: null,
          });
          expect(Schema.is(SourceProcessingEligibilityResponseSchema)(result)).toBe(true);
        }
        expect(standing.consulted).toBe(0);
      }),
  );

  suite.effect('an ended, paused or not yet effective policy does not match: the standing authorization decides', () =>
    Effect.gen(function* test() {
      for (const [candidate, evaluatedAt] of [
        [policy, endedAt],
        [{ ...policy, active: false }, at],
        [{ ...policy, effectiveFrom: '2026-11-24T00:00:00.000Z' }, at],
      ] as const) {
        const standing = { consulted: 0 };
        const result = yield* evaluateSourceProcessingEligibility(
          request,
          scope,
          services(false, candidate, standing),
          evaluatedAt,
        );
        // The route's standing authorizations were consulted and no source-sync evidence was issued.
        expect(standing.consulted).toBe(1);
        expect(result.outcome).toBe('DENIED');
        expect('evidence' in result).toBe(false);
      }
      const current = { consulted: 0 };
      expect(
        (yield* evaluateSourceProcessingEligibility(request, scope, services(false, policy, current), at)).outcome,
      ).toBe('ALLOWED');
      expect(current.consulted).toBe(0);
    }),
  );

  it('answers the Party writes of the customer import, the organisation name update included', () => {
    for (const operation of ['CREATE', 'UPDATE', 'ONBOARD_COUNTERPARTY_CUSTOMER', 'ADD_CONTACT_POINT']) {
      const partyRequest = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
        consumerModuleId: 'party.registry',
        operation,
        source,
        target: null,
      });
      expect({ matches: sourceSyncProcessingPolicyMatches(policy, partyRequest, scope), operation }).toEqual({
        matches: true,
        operation,
      });
    }
  });

  it('cannot enroll another tenant, company, issuer or data-use declaration', () => {
    const valid = Schema.is(SourceSyncProcessingPolicySchema);
    expect(valid({ ...policy, tenantId: '70000000-0000-4000-8000-000000000020' })).toBe(false);
    expect(valid({ ...policy, legalEntityId: '71000000-0000-4000-8000-000000000024' })).toBe(false);
    expect(valid({ ...policy, issuer: 'other-source' })).toBe(false);
    expect(valid({ ...policy, dataUse: 'REAL_CUSTOMER_RECORDS' })).toBe(false);
  });

  it('never extends source enrollment to another principal, company, namespace or unlisted operation', () => {
    expect(sourceSyncProcessingPolicyMatches(policy, request, scope)).toBe(true);
    expect(
      sourceSyncProcessingPolicyMatches(policy, request, {
        ...scope,
        principalId: Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
          ...scope,
          principalId: '72000000-0000-4000-8000-000000000026',
        }).principalId,
      }),
    ).toBe(false);
    const { legalEntityId: _legalEntityId, ...unscoped } = scope;
    expect(sourceSyncProcessingPolicyMatches(policy, request, unscoped)).toBe(false);
    expect(
      sourceSyncProcessingPolicyMatches(
        policy,
        {
          ...request,
          source: { ...source, namespace: 'foreign-source' },
        },
        scope,
      ),
    ).toBe(false);
    expect(sourceSyncProcessingPolicyMatches(policy, { ...request, operation: 'DELETE_ALL_CUSTOMERS' }, scope)).toBe(
      false,
    );
  });

  suite.effect('leaves ordinary exact-context authorization closed when no sourceSync policy is installed', () => {
    const { sourceSync: _demo, ...ordinary } = services();
    return evaluateSourceProcessingEligibility(request, scope, ordinary, at).pipe(
      Effect.map((result) => expect(result.outcome).toBe('DENIED')),
    );
  });

  suite.effect('authorizes only the enrolled Party business-name export as distinct source sync processing', () =>
    Effect.gen(function* test() {
      const exportRequest = {
        ...request,
        consumerModuleId: 'party.registry' as const,
        operation: 'ORGANIZATION_BUSINESS_NAME_EXPORT',
      };
      const result = yield* evaluateSourceProcessingEligibility(exportRequest, scope, services(), at);
      expect(result.outcome).toBe('ALLOWED');
      if (result.outcome === 'ALLOWED') {
        expect(Schema.is(SourceSyncProcessingEvidenceSchema)(result.evidence)).toBe(true);
        expect('subjectRef' in result.evidence).toBe(false);
      }
      expect((yield* evaluateSourceProcessingEligibility(exportRequest, scope, services(true), at)).outcome).toBe(
        'DENIED',
      );
      expect(
        sourceSyncProcessingPolicyMatches(policy, { ...exportRequest, consumerModuleId: 'integration.symmy' }, scope),
      ).toBe(false);
      expect(
        sourceSyncProcessingPolicyMatches(
          policy,
          { ...exportRequest, operation: 'ORGANIZATION_BUSINESS_UPDATE' },
          scope,
        ),
      ).toBe(false);
    }),
  );
});

const matches = (
  consumerModuleId: 'integration.symmy' | 'commerce.customer-context',
  operation: string,
  recordType: string,
  routeRef: string = policy.groupRouteId,
) =>
  sourceSyncProcessingPolicyMatches(
    policy,
    Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
      ...request,
      consumerModuleId,
      operation,
      source: { ...source, recordType, routeRef },
    }),
    scope,
  );

it('never substitutes sync authority for a business context or the subject of a described child', () => {
  const { occurrenceId: _occurrence, ...customer } = source;
  for (const use of [
    { ...request, organizationBusinessUse: 'COMPANY_NAME', target: { kind: 'PARTY', resourceId: 'company' } },
    { ...request, describedSubjectSource: { ...customer, recordId: 'root' } },
  ]) {
    expect(
      sourceSyncProcessingPolicyMatches(
        policy,
        Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)(use),
        scope,
      ),
    ).toBe(false);
  }
});

it('separates group intake records from owner membership records on the same enrolled route', () => {
  expect(matches('integration.symmy', 'CUSTOMER_SOURCE_INTAKE', 'CUSTOMER_GROUP')).toBe(true);
  expect(matches('integration.symmy', 'CUSTOMER_SOURCE_INTAKE', 'CUSTOMER_GROUP_MEMBERSHIP')).toBe(false);
  for (const operation of ['customer-group-membership.write', 'customer-group-membership.recover']) {
    expect(matches('commerce.customer-context', operation, 'CUSTOMER_GROUP_MEMBERSHIP')).toBe(true);
    expect(matches('commerce.customer-context', operation, 'CUSTOMER_GROUP')).toBe(false);
    expect(matches('commerce.customer-context', operation, 'CUSTOMER_GROUP_MEMBERSHIP', policy.customerRouteId)).toBe(
      false,
    );
  }
});

/** The outcome of each request of one set, in their order. */
const runSourceSyncSet = (
  authority: OperationalScope,
  granted: SourceSyncProcessingPolicy,
  requests: readonly SourceProcessingEligibilityRequest[],
) => {
  const { layer } = makeSourceSyncProcessingFixture(authority, at, granted);
  return Effect.gen(function* sourceSyncSet() {
    const database = yield* Layer.build(layer);
    const executor = yield* testCoreDatabase.pipe(Effect.provideContext(database));
    return yield* executor
      .transaction((transaction) =>
        Effect.gen(function* scopedSourceSyncSet() {
          const { scoped } = yield* installOperationalScopeAt(transaction, authority, APP_DATABASE_IDENTITY_ENROLLMENT);
          const makeServices = getReadServiceFactory(sourceProcessingEligibilitySetRead);
          const { result } = yield* getReadHandler(sourceProcessingEligibilitySetRead)(
            { requests },
            {
              readKey: sourceProcessingEligibilitySetRead.descriptor.readKey,
              scope: authority,
              services: yield* makeServices(scoped, authority, 'offline-composition'),
            },
          );
          return result.decisions;
        }),
      )
      .pipe(Effect.provideContext(database));
  }).pipe(Effect.map((decisions) => decisions.map(({ outcome }) => outcome)));
};

const runSourceSyncRead = (
  authority: OperationalScope,
  granted: SourceSyncProcessingPolicy,
  input: SourceProcessingEligibilityRequest,
) => {
  const { layer } = makeSourceSyncProcessingFixture(authority, at, granted);
  return Effect.gen(function* sourceSyncRead() {
    const database = yield* Layer.build(layer);
    const executor = yield* testCoreDatabase.pipe(Effect.provideContext(database));
    return yield* executor
      .transaction((transaction) =>
        Effect.gen(function* scopedSourceSyncRead() {
          const { scoped } = yield* installOperationalScopeAt(transaction, authority, APP_DATABASE_IDENTITY_ENROLLMENT);
          const makeServices = getReadServiceFactory(sourceProcessingEligibilityRead);
          const scopedServices = yield* makeServices(scoped, authority, 'offline-composition');
          const decision = yield* getReadHandler(sourceProcessingEligibilityRead)(input, {
            readKey: sourceProcessingEligibilityRead.descriptor.readKey,
            scope: authority,
            services: scopedServices,
          });
          return decision.result.outcome;
        }),
      )
      .pipe(Effect.provideContext(database));
  });
};

it.effect(
  'requires the matching source module on the sealed Privacy receiver even when no delegated actor exists',
  () =>
    Effect.gen(function* test() {
      yield* TestClock.setTime(Date.parse(at));
      const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authContextRef: 'job:privacy:run:sourceSync',
        authMethod: 'system',
        principalId: scope.principalId,
        tenantId: scope.tenantId,
      });
      const receiver: OperationalScope = {
        ...principal,
        correlationId: scope.correlationId,
        legalEntityId: policy.legalEntityId,
      };
      const owner = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
        admissionInvocationId: scope.principalId,
        bindingIncarnation: scope.principalId,
        declarationKey: 'privacy.core.source-processing-eligibility.read',
        entrypointKey: 'privacy.core.api.source-processing-eligibility',
        jobKey: 'integration.symmy.execute-symmy-job',
        legalEntityId: scope.legalEntityId,
        legalEntityScope: 'required',
        originalOwnerBindingIncarnation: scope.principalId,
        originalPrincipalId: scope.principalId,
        originalWorkloadBindingIncarnation: scope.principalId,
        originalWorkloadKey: 'integration.symmy-admit',
        runReference: scope.principalId,
        schemaVersion: '2',
        sourceAppId: 'commerce-customer-context',
        sourceBuildMarker: 'test',
        sourceMode: 'worker',
        workloadKey: 'privacy.core.source-processing-check',
      });
      const authorized = trustVerifiedGatewayPrincipalContext(
        { ...receiver },
        'a'.repeat(64),
        undefined,
        undefined,
        owner,
      );
      const checked = (
        caller: typeof receiver,
        consumerModuleId: 'commerce.customer-context' | 'party.registry',
        operation: string,
      ) =>
        runSourceSyncRead(
          caller,
          { ...policy, callers: [{ authMethod: 'system', principalId: policy.callers[0].principalId }] },
          { ...request, consumerModuleId, operation },
        );
      expect(yield* checked(authorized, 'commerce.customer-context', 'customer-profile-source.read')).toBe('ALLOWED');
      const stale = trustVerifiedGatewayPrincipalContext(
        { ...receiver },
        'a'.repeat(64),
        undefined,
        undefined,
        yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({ ...owner, schemaVersion: '1' }),
      );
      expect(yield* checked(stale, 'commerce.customer-context', 'customer-profile-source.read')).toBe('DENIED');
      const set = trustVerifiedGatewayPrincipalContext(
        { ...receiver },
        'a'.repeat(64),
        undefined,
        undefined,
        yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
          ...owner,
          declarationKey: 'privacy.core.source-processing-eligibility-set.read',
          entrypointKey: 'privacy.core.api.source-processing-eligibility-set',
          schemaVersion: '1',
        }),
      );
      expect(yield* checked(set, 'commerce.customer-context', 'customer-profile-source.read')).toBe('DENIED');
      const setCheck = (caller: OperationalScope) =>
        runSourceSyncSet(
          caller,
          { ...policy, callers: [{ authMethod: 'system', principalId: policy.callers[0].principalId }] },
          [{ ...request, consumerModuleId: 'commerce.customer-context', operation: 'customer-profile-source.read' }],
        );
      expect(yield* setCheck(set)).toEqual(['ALLOWED']);
      expect(yield* setCheck(authorized)).toEqual(['DENIED']);
      expect(yield* checked(authorized, 'party.registry', 'EVIDENCE_READ')).toBe('DENIED');
      expect(yield* checked(receiver, 'commerce.customer-context', 'customer-profile-source.read')).toBe('DENIED');
    }).pipe(withStandInDatabaseClock),
);

const intakePrincipalId = Schema.decodeUnknownSync(PrincipalIdSchema)('72000000-0000-4000-8000-000000000027');

it.effect('requires sealed intake actor, original admission, enrolled receiver and matching logical source', () =>
  Effect.gen(function* test() {
    yield* TestClock.setTime(Date.parse(at));
    const native = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:integration.symmy.route-read:run:sourceSync',
      authMethod: 'system',
      principalId: intakePrincipalId,
      tenantId: scope.tenantId,
    });
    const caller = { ...native, correlationId: scope.correlationId, legalEntityId: policy.legalEntityId };
    const route = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
      legalEntityId: policy.legalEntityId,
      nativeReadReceiver: {
        bindingIncarnation: scope.principalId,
        enrollmentLegalEntityId: policy.legalEntityId,
        originalPrincipalId: scope.principalId,
        originalWorkloadBindingIncarnation: scope.principalId,
        originalWorkloadKey: 'integration.symmy-admit',
        requestHash: computeCanonicalValueHash(request),
        workloadKey: 'privacy.core.source-processing-check',
      },
      operations: [{ entrypointKey: 'privacy.core.api.source-processing-eligibility', schemaVersion: '2' }],
      principalId: native.principalId,
      routeId: policy.customerRouteId,
      routeKey: 'customersBatch',
      routeRevision: '1',
      sourceRouteId: policy.customerRouteId,
      sourceRouteRevision: '1',
      tenantId: scope.tenantId,
    });
    const actor = {
      appId: 'symmy-integration',
      buildMarker: 'test-build',
      principalId: '72000000-0000-4000-8000-000000000029',
    };
    const seal = (proof: typeof route, by?: typeof actor, audience = 'privacy', withCustody = true) =>
      trustVerifiedGatewayPrincipalContext(
        { ...caller },
        'a'.repeat(64),
        { assertion: Redacted.make('fixture'), audience },
        by,
        undefined,
        proof,
        undefined,
        undefined,
        withCustody ? 'native_tenant' : undefined,
      );
    const redeemed = seal(route, actor);
    const receiver: SourceSyncProcessingPolicy['callers'][number] = {
      authMethod: 'system',
      principalId: intakePrincipalId,
    };
    const both: SourceSyncProcessingPolicy = { ...policy, callers: [...policy.callers, receiver] };
    const outcome = (authority: typeof caller, granted = both, input = request) =>
      runSourceSyncRead(authority, granted, input);
    expect(yield* outcome(redeemed)).toBe('ALLOWED');
    expect(yield* outcome(redeemed, { ...both, callers: [receiver] })).toBe('DENIED');
    expect(yield* outcome(redeemed, { ...both, callers: [...policy.callers] })).toBe('DENIED');
    expect(yield* outcome(seal(route))).toBe('DENIED');
    expect(yield* outcome(seal(route, { ...actor, appId: 'party-registry' }))).toBe('DENIED');
    const proof = Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema);
    expect(yield* outcome(seal(route, actor, 'commerce-customer-context'))).toBe('DENIED');
    expect(yield* outcome(seal(route, actor, 'privacy', false))).toBe('DENIED');
    expect(yield* outcome(redeemed, both, { ...request, source: { ...source, recordId: 'other' } })).toBe('DENIED');
    const { requestHash: _hash, ...unbound } = route.nativeReadReceiver ?? {};
    for (const changed of [
      { tenantId: scope.principalId },
      { legalEntityId: scope.principalId },
      { principalId: scope.principalId },
    ]) {
      const changedRoute = yield* proof({ ...route, ...changed });
      expect(() => seal(changedRoute, actor)).toThrow();
    }
    for (const changed of [
      { nativeReadReceiver: unbound },
      {
        operations: [
          ...route.operations,
          { entrypointKey: 'privacy.core.api.source-processing-eligibility-set', schemaVersion: '1' },
        ],
      },
      { operations: [{ entrypointKey: 'privacy.core.api.source-processing-eligibility', schemaVersion: '1' }] },
      { operations: [{ entrypointKey: 'privacy.core.api.source-processing-eligibility-set', schemaVersion: '1' }] },
      { routeCode: 'group', routeKey: 'customerGroupCustomersBatch' },
      { routeCode: 'unexpected' },
      { nativeReadReceiver: { ...route.nativeReadReceiver, enrollmentLegalEntityId: scope.principalId } },
    ]) {
      expect(yield* outcome(seal(yield* proof({ ...route, ...changed }), actor))).toBe('DENIED');
    }
    expect(
      yield* outcome(
        seal(
          yield* proof({
            ...route,
            nativeReadReceiver: { ...route.nativeReadReceiver, originalWorkloadKey: 'integration.symmy-poll' },
          }),
          actor,
        ),
      ),
    ).toBe('DENIED');
    expect(yield* outcome(seal(yield* proof({ ...route, sourceRouteId: policy.groupRouteId }), actor))).toBe('DENIED');
    expect(
      yield* outcome(
        seal(
          yield* proof({
            ...route,
            nativeReadReceiver: {
              ...route.nativeReadReceiver,
              workloadKey: 'privacy.core.organization-business-check',
            },
          }),
          actor,
        ),
      ),
    ).toBe('DENIED');
    expect(yield* outcome(caller)).toBe('DENIED');
  }).pipe(withStandInDatabaseClock),
);

it('uses the enrolled logical group source and refuses the physical transport route as authority', () => {
  const membershipSource = {
    ...source,
    occurrenceId: 'new-membership',
    recordId: 'source-membership',
    recordType: 'CUSTOMER_GROUP_MEMBERSHIP',
    routeRef: policy.groupRouteId,
  };
  const membership = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
    ...request,
    consumerModuleId: 'commerce.customer-context',
    operation: 'customer-group-membership.write',
    source: membershipSource,
  });
  expect(sourceSyncProcessingPolicyMatches(policy, membership, scope)).toBe(true);
  expect(
    sourceSyncProcessingPolicyMatches(
      policy,
      {
        ...membership,
        source: { ...membershipSource, routeRef: 'f637a6ec-865b-43bc-9c28-57783757f367' },
      },
      scope,
    ),
  ).toBe(false);
  // The reserved ERP membership namespace of the same source is the same membership synchronisation; another
  // source's reserved namespace, or a customer read under it, is not.
  const erp = { ...membershipSource, namespace: `erp-membership-v1:${policy.namespace}` };
  expect(sourceSyncProcessingPolicyMatches(policy, { ...membership, source: erp }, scope)).toBe(true);
  for (const namespace of ['erp-membership-v1:another-source', `erp-membership-v2:${policy.namespace}`]) {
    expect(
      sourceSyncProcessingPolicyMatches(policy, { ...membership, source: { ...membershipSource, namespace } }, scope),
    ).toBe(false);
  }
  const customerRead = (namespace: string) =>
    Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
      ...request,
      consumerModuleId: 'commerce.customer-context',
      operation: 'customer-profile-source.read',
      source: { ...source, namespace },
    });
  expect(sourceSyncProcessingPolicyMatches(policy, customerRead(policy.namespace), scope)).toBe(true);
  expect(sourceSyncProcessingPolicyMatches(policy, customerRead(erp.namespace), scope)).toBe(false);
});

interface SymmyRoute {
  readonly routeCode?: string;
  readonly routeKey: string;
}
/** A native Privacy receiver signed for one module and one exact request or set under a route of the integration. */
const nativeScope = (
  route: SymmyRoute,
  body: SourceProcessingEligibilityRequest | { readonly requests: readonly SourceProcessingEligibilityRequest[] },
  appId: string,
  originalWorkloadKey = 'integration.symmy-admit',
) => {
  const routeId = route.routeKey === 'customerGroupCustomersBatch' ? policy.groupRouteId : policy.customerRouteId;
  return trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authContextRef: 'job:integration.symmy.route-read:run:membership',
        authMethod: 'system',
        principalId: intakePrincipalId,
        tenantId: scope.tenantId,
      }),
      correlationId: scope.correlationId,
      legalEntityId: policy.legalEntityId,
    },
    'a'.repeat(64),
    { assertion: Redacted.make('fixture'), audience: 'privacy' },
    { appId, buildMarker: 'test-build', principalId: '72000000-0000-4000-8000-000000000029' },
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
      legalEntityId: policy.legalEntityId,
      nativeReadReceiver: {
        bindingIncarnation: scope.principalId,
        enrollmentLegalEntityId: policy.legalEntityId,
        originalPrincipalId: scope.principalId,
        originalWorkloadBindingIncarnation: scope.principalId,
        originalWorkloadKey,
        requestHash: computeCanonicalValueHash(body),
        workloadKey: 'privacy.core.source-processing-check',
      },
      operations: [
        'requests' in body
          ? { entrypointKey: 'privacy.core.api.source-processing-eligibility-set', schemaVersion: '1' }
          : { entrypointKey: 'privacy.core.api.source-processing-eligibility', schemaVersion: '2' },
      ],
      principalId: intakePrincipalId,
      routeId,
      ...route,
      routeRevision: '1',
      sourceRouteId: routeId,
      sourceRouteRevision: '1',
      tenantId: scope.tenantId,
    }),
    undefined,
    undefined,
    'native_tenant',
  );
};
// The membership route is selected by its group's code; the customers route by none.
const membershipRoute: SymmyRoute = { routeCode: 'MALOOBCHOD', routeKey: 'customerGroupCustomersBatch' };
const customersRoute: SymmyRoute = { routeKey: 'customersBatch' };
const routeScope = (
  routeKey: 'customerGroupCustomersBatch' | 'customersBatch',
  use: SourceProcessingEligibilityRequest,
) => nativeScope(routeKey === 'customersBatch' ? customersRoute : membershipRoute, use, 'symmy-integration');

it('answers under the group membership route only the reads and the write a membership needs', () => {
  const enrolled: SourceSyncProcessingPolicy = {
    ...policy,
    callers: [...policy.callers, { authMethod: 'system', principalId: intakePrincipalId }],
  };
  const decode = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema);
  const decide = (
    routeKey: 'customerGroupCustomersBatch' | 'customersBatch',
    use: SourceProcessingEligibilityRequest,
  ) => sourceSyncProcessingPolicyMatches(enrolled, use, routeScope(routeKey, use));
  const customerUse = (consumerModuleId: string, operation: string) =>
    decode({ consumerModuleId, operation, source, target: null });
  // The customer writes of the import stay with the customers route; a membership batch never makes them.
  for (const [consumerModuleId, operation] of [
    ['commerce.customer-context', 'PROFILE_CREATE'],
    ['commerce.customer-context', 'customer-profile-source.write'],
    ['commerce.customer-context', 'saved-address-source.add'],
    ['party.registry', 'CREATE'],
    ['party.registry', 'UPDATE'],
    ['party.registry', 'ONBOARD_COUNTERPARTY_CUSTOMER'],
    ['party.registry', 'ADD_CONTACT_POINT'],
  ] as const) {
    expect({
      customers: decide('customersBatch', customerUse(consumerModuleId, operation)),
      membership: decide('customerGroupCustomersBatch', customerUse(consumerModuleId, operation)),
      operation,
    }).toEqual({ customers: true, membership: false, operation });
  }
  // The member's current profile and its Party evidence are read under the membership route.
  expect(
    decide('customerGroupCustomersBatch', customerUse('commerce.customer-context', 'customer-profile-source.read')),
  ).toBe(true);
  expect(decide('customerGroupCustomersBatch', customerUse('party.registry', 'EVIDENCE_READ'))).toBe(true);
  // A customer intake is never answered under the membership route.
  expect(decide('customerGroupCustomersBatch', customerUse('integration.symmy', 'CUSTOMER_SOURCE_INTAKE'))).toBe(false);

  // A price class: only for a company's purchasing profile and only on the customers route and source.
  const priceClass = (kind: string, from: Readonly<Record<string, string>> = source) =>
    decode({
      consumerModuleId: 'commerce.customer-context',
      operation: 'PRICE_GROUP_ASSIGN',
      source: from,
      target: { kind, resourceId: 'profile' },
    });
  const companyPriceClass = priceClass('COUNTERPARTY_PURCHASING_PROFILE');
  expect(decide('customersBatch', companyPriceClass)).toBe(true);
  expect(decide('customerGroupCustomersBatch', companyPriceClass)).toBe(false);
  expect(decide('customersBatch', priceClass('RETAIL_CUSTOMER_PROFILE'))).toBe(false);
  expect(decide('customersBatch', { ...companyPriceClass, target: null })).toBe(false);
  expect(decide('customersBatch', { ...companyPriceClass, consumerModuleId: 'party.registry' })).toBe(false);
  for (const other of [
    { namespace: 'another-source' },
    { recordType: 'CUSTOMER_GROUP' },
    { routeRef: policy.groupRouteId },
  ]) {
    expect(decide('customersBatch', priceClass('COUNTERPARTY_PURCHASING_PROFILE', { ...source, ...other }))).toBe(
      false,
    );
  }

  const membershipSource = {
    ...source,
    namespace: `erp-membership-v1:${policy.namespace}`,
    occurrenceId: 'membership-occurrence',
    recordId: 'membership-record',
    recordType: 'CUSTOMER_GROUP_MEMBERSHIP',
    routeRef: policy.groupRouteId,
  };
  for (const operation of ['customer-group-membership.write', 'customer-group-membership.recover']) {
    expect(
      decide(
        'customerGroupCustomersBatch',
        decode({
          consumerModuleId: 'commerce.customer-context',
          operation,
          source: membershipSource,
          target: { kind: 'COUNTERPARTY_PURCHASING_PROFILE', resourceId: 'organisation-profile' },
        }),
      ),
    ).toBe(true);
  }
  // An organisation's membership intake: answered on the membership route, never on another route or source.
  const organizationIntake = {
    consumerModuleId: 'integration.symmy',
    operation: 'CUSTOMER_SOURCE_INTAKE',
    organizationBusinessUse: 'GROUP_MEMBERSHIP',
    source: membershipSource,
    target: { kind: 'COUNTERPARTY_PURCHASING_PROFILE', resourceId: 'organisation-profile' },
  };
  expect(decide('customerGroupCustomersBatch', decode(organizationIntake))).toBe(true);
  expect(decide('customersBatch', decode(organizationIntake))).toBe(false);
  expect(
    decide(
      'customerGroupCustomersBatch',
      decode({
        ...organizationIntake,
        source: { ...membershipSource, namespace: 'erp-membership-v1:another-source' },
      }),
    ),
  ).toBe(false);
  expect(
    decide(
      'customerGroupCustomersBatch',
      decode({
        ...organizationIntake,
        source: { ...membershipSource, routeRef: policy.customerRouteId },
      }),
    ),
  ).toBe(false);
  // A person's membership intake is the same membership synchronisation, on the membership route only; a person's
  // membership bound to a prepared subject admission, or an organisation's without its business use, is not.
  const { organizationBusinessUse: _business, ...personIntake } = organizationIntake;
  const personMembership = {
    ...personIntake,
    target: { kind: 'RETAIL_CUSTOMER_PROFILE' as const, resourceId: 'person-profile' },
  };
  expect(decide('customerGroupCustomersBatch', decode(personMembership))).toBe(true);
  expect(decide('customersBatch', decode(personMembership))).toBe(false);
  expect(decide('customerGroupCustomersBatch', decode(personIntake))).toBe(false);
  // Tenant, company, issuer and listed callers stay exactly as the policy has them.
  const use = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)(organizationIntake);
  expect(sourceSyncProcessingPolicyMatches(policy, use, routeScope('customerGroupCustomersBatch', use))).toBe(false);
  expect(
    sourceSyncProcessingPolicyMatches(
      enrolled,
      { ...use, source: { ...membershipSource, issuer: 'other-issuer' } },
      routeScope('customerGroupCustomersBatch', use),
    ),
  ).toBe(false);
});

it.effect(
  'decides a person or organisation membership intake signed for the integration on the source-sync policy',
  () =>
    Effect.gen(function* test() {
      yield* TestClock.setTime(Date.parse(at));
      const enrolled: SourceSyncProcessingPolicy = {
        ...policy,
        callers: [...policy.callers, { authMethod: 'system', principalId: intakePrincipalId }],
      };
      const membershipSource = {
        ...source,
        namespace: `erp-membership-v1:${policy.namespace}`,
        recordId: 'membership-record',
        recordType: 'CUSTOMER_GROUP_MEMBERSHIP',
        routeRef: policy.groupRouteId,
      };
      const organization = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        organizationBusinessUse: 'GROUP_MEMBERSHIP',
        source: membershipSource,
        target: { kind: 'COUNTERPARTY_PURCHASING_PROFILE', resourceId: 'organisation-profile' },
      });
      const decide = (use: SourceProcessingEligibilityRequest, granted = enrolled) =>
        runSourceSyncRead(routeScope('customerGroupCustomersBatch', use), granted, use);
      expect(yield* decide(organization)).toBe('ALLOWED');
      // The original integration must be a listed caller, exactly as for every other use of the policy.
      expect(yield* decide(organization, policy)).toBe('DENIED');
      // A person's membership is answered by the same policy, without a subject admission.
      const { organizationBusinessUse: _business, ...person } = organization;
      const personMembership = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
        ...person,
        target: { kind: 'RETAIL_CUSTOMER_PROFILE' as const, resourceId: 'person-profile' },
      });
      expect(yield* decide(personMembership)).toBe('ALLOWED');
      expect(yield* decide(personMembership, policy)).toBe('DENIED');
    }).pipe(withStandInDatabaseClock),
);

const enrolledPolicy: SourceSyncProcessingPolicy = {
  ...policy,
  callers: [...policy.callers, { authMethod: 'system', principalId: intakePrincipalId }],
};
const party = 'party-registry';
const commerce = 'commerce-customer-context';
const symmy = 'symmy-integration';
const { occurrenceId: _occurrence, recordId: customerRecord, ...customerSource } = source;
const customerProfileRead = {
  consumerModuleId: 'commerce.customer-context',
  operation: 'customer-profile-source.read',
  partySourceReference: { occurrenceId: 'party-occurrence', recordId: customerRecord, source: customerSource },
  source,
  target: { kind: 'RETAIL_CUSTOMER_PROFILE' as const, resourceId: 'person-profile' },
};
const partyEvidence = { consumerModuleId: 'party.registry', operation: 'EVIDENCE_READ', source, target: null };
const customerMembership = {
  ...source,
  namespace: `erp-membership-v1:${policy.namespace}`,
  recordType: 'CUSTOMER_GROUP_MEMBERSHIP',
  routeRef: policy.groupRouteId,
};
/** One use of the source-sync policy by the name of its asker and operation, with the module that asks. */
const uses = {
  'commerce customer-group-membership.write': [
    commerce,
    { ...customerProfileRead, operation: 'customer-group-membership.write', source: customerMembership },
  ],
  'commerce customer-profile-source.read': [commerce, customerProfileRead],
  'commerce customer-profile-source.read asked by party': [party, customerProfileRead],
  'commerce customer-profile-source.read of another record': [
    commerce,
    {
      ...customerProfileRead,
      partySourceReference: { ...customerProfileRead.partySourceReference, recordId: 'another-customer' },
    },
  ],
  'commerce customer-profile-source.write': [
    commerce,
    { ...customerProfileRead, operation: 'customer-profile-source.write' },
  ],
  'party CREATE': [party, { ...partyEvidence, operation: 'CREATE' }],
  'party EVIDENCE_READ': [party, partyEvidence],
  'party EVIDENCE_READ asked by commerce': [commerce, partyEvidence],
  'party EVIDENCE_READ of a party': [party, { ...partyEvidence, target: { kind: 'PARTY', resourceId: 'party' } }],
  'party PROFILE_EXPORT': [
    party,
    { ...partyEvidence, operation: 'PROFILE_EXPORT', target: { kind: 'PARTY', resourceId: 'party' } },
  ],
  'symmy CUSTOMER_SOURCE_INTAKE': [symmy, request],
  'symmy CUSTOMER_SOURCE_INTAKE of a membership': [
    symmy,
    { ...request, source: customerMembership, target: customerProfileRead.target },
  ],
} as const;
/** The uses Privacy allows a module that asks under one route: each alone, and each as a set. */
const allowedUses = Effect.fnUntraced(function* allowedUses(route: SymmyRoute, originalWorkloadKey?: string) {
  const single: string[] = [];
  const set: string[] = [];
  for (const [name, [appId, body]] of Object.entries(uses)) {
    const use = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)(body);
    const requests = [use];
    const alone = nativeScope(route, use, appId, originalWorkloadKey);
    if ((yield* runSourceSyncRead(alone, enrolledPolicy, use)) === 'ALLOWED') {
      single.push(name);
    }
    const together = nativeScope(route, { requests }, appId, originalWorkloadKey);
    if ((yield* runSourceSyncSet(together, enrolledPolicy, requests))[0] === 'ALLOWED') {
      set.push(name);
    }
  }
  return { set, single };
});

it.effect(
  'allows a set exactly the customer prerequisites it allows alone on the membership and customers routes',
  () =>
    Effect.gen(function* allowance() {
      yield* TestClock.setTime(Date.parse(at));
      const membershipReads = [
        'commerce customer-profile-source.read',
        'party EVIDENCE_READ',
        'party EVIDENCE_READ of a party',
      ];
      const customerReads = ['party EVIDENCE_READ', 'party EVIDENCE_READ of a party'];
      // Symmy's own customer intake is a set on the customers route only; a membership intake is decided alone.
      expect(yield* allowedUses(membershipRoute)).toEqual({
        set: membershipReads,
        single: [...membershipReads, 'symmy CUSTOMER_SOURCE_INTAKE of a membership'],
      });
      expect(yield* allowedUses(customersRoute)).toEqual({
        set: [...customerReads, 'symmy CUSTOMER_SOURCE_INTAKE'],
        single: [...customerReads, 'symmy CUSTOMER_SOURCE_INTAKE'],
      });
      // No route selected by a code it needs or refuses, and no other original workload, is allowed either form.
      for (const [route, original] of [
        [{ routeKey: membershipRoute.routeKey }, undefined],
        [{ ...customersRoute, routeCode: 'MALOOBCHOD' }, undefined],
        [membershipRoute, 'integration.symmy-poll'],
        [customersRoute, 'integration.symmy-poll'],
      ] as const) {
        expect(yield* allowedUses(route, original)).toEqual({ set: [], single: [] });
      }
    }).pipe(withStandInDatabaseClock),
);

it.effect('answers each request of a set under both routes for itself and binds the whole set to its credential', () =>
  Effect.gen(function* setAnswers() {
    yield* TestClock.setTime(Date.parse(at));
    const decode = Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema);
    const evidenceOf = (recordId: string, namespace: string = policy.namespace) =>
      decode({ ...partyEvidence, source: { ...source, namespace, recordId } });
    const first = yield* evidenceOf('first');
    const last = yield* evidenceOf('last');
    for (const route of [membershipRoute, customersRoute]) {
      const requests = [
        first,
        yield* evidenceOf('foreign', 'another-source'),
        yield* decode({ ...partyEvidence, operation: 'CREATE' }),
        yield* decode(customerProfileRead),
        last,
      ];
      const caller = nativeScope(route, { requests }, party);
      const answers = ['ALLOWED', 'DENIED', 'DENIED', 'DENIED', 'ALLOWED'];
      expect(yield* runSourceSyncSet(caller, enrolledPolicy, requests)).toEqual(answers);
      // Each answer is that of the same request alone, so a set tells nothing more about a customer.
      for (const [index, use] of requests.entries()) {
        expect(yield* runSourceSyncRead(nativeScope(route, use, party), enrolledPolicy, use)).toBe(answers[index]);
      }
      const both = nativeScope(route, { requests: [first, last] }, party);
      expect(yield* runSourceSyncSet(both, enrolledPolicy, [first, last])).toEqual(['ALLOWED', 'ALLOWED']);
      // The credential of one exact set answers no other set, order or single request, nor does a single one a set.
      expect(yield* runSourceSyncSet(both, enrolledPolicy, [last, first])).toEqual(['DENIED', 'DENIED']);
      expect(yield* runSourceSyncSet(both, enrolledPolicy, [first])).toEqual(['DENIED']);
      expect(yield* runSourceSyncRead(both, enrolledPolicy, first)).toBe('DENIED');
      expect(yield* runSourceSyncSet(nativeScope(route, first, party), enrolledPolicy, [first])).toEqual(['DENIED']);
      // The original integration stays a listed caller of the policy, and the module that asks its own.
      expect(yield* runSourceSyncSet(both, policy, [first, last])).toEqual(['DENIED', 'DENIED']);
      for (const appId of [commerce, symmy]) {
        const other = nativeScope(route, { requests: [first] }, appId);
        expect(yield* runSourceSyncSet(other, enrolledPolicy, [first])).toEqual(['DENIED']);
      }
    }
  }).pipe(withStandInDatabaseClock),
);

const signedFor = (requests: readonly SourceProcessingEligibilityRequest[], appId = symmy) =>
  nativeScope(customersRoute, { requests }, appId);
const intakeOf = (recordId: string, changed: Partial<typeof SourceProcessingEligibilityRequestSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
    ...request,
    source: { ...source, recordId },
    ...changed,
  });
const intakes = (count: number) => Array.from({ length: count }, (_, index) => intakeOf(`customer-${index}`));

it.effect('allows Symmy one signed set of customer intakes, in order, up to its maximum', () =>
  Effect.gen(function* intakeSets() {
    yield* TestClock.setTime(Date.parse(at));
    for (const count of [1, 2, SYMMY_INTAKE_SET_MAX]) {
      const requests = intakes(count);
      const caller = nativeScope(customersRoute, { requests }, symmy);
      expect(yield* runSourceSyncSet(caller, enrolledPolicy, requests)).toEqual(requests.map(() => 'ALLOWED'));
    }
    // One foreign source is answered for itself, at its own position.
    const foreign = intakeOf('foreign', { source: { ...source, namespace: 'another-source' } });
    const requests = [intakeOf('first'), foreign, intakeOf('last')];
    expect(yield* runSourceSyncSet(nativeScope(customersRoute, { requests }, symmy), enrolledPolicy, requests)).toEqual(
      ['ALLOWED', 'DENIED', 'ALLOWED'],
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('decides an intake set under an ended policy by the standing authorizations, as the single check does', () =>
  Effect.gen(function* endedPolicy() {
    yield* TestClock.setTime(Date.parse(at));
    const ended = { ...enrolledPolicy, validUntil: '2026-11-23T00:30:00.000Z' };
    const requests = intakes(2);
    expect(yield* runSourceSyncSet(nativeScope(customersRoute, { requests }, symmy), ended, requests)).toEqual([
      'DENIED',
      'DENIED',
    ]);
    for (const use of requests) {
      expect(yield* runSourceSyncRead(nativeScope(customersRoute, use, symmy), ended, use)).toBe('DENIED');
    }
  }).pipe(withStandInDatabaseClock),
);

/** Runs the set handler on services that count every fact an envelope makes Privacy read. */
const decideCounted = Effect.fnUntraced(function* decideCounted(
  authority: OperationalScope,
  requests: readonly SourceProcessingEligibilityRequest[],
) {
  const facts = { consulted: 0 };
  const counted: SourceProcessingEligibilityServices = {
    ...services(false, enrolledPolicy, facts),
    sourceSync: {
      hasScopeProtections: () =>
        Effect.sync(() => {
          facts.consulted += 1;
          return false;
        }),
      policy: enrolledPolicy,
    },
  };
  const { result } = yield* getReadHandler(sourceProcessingEligibilitySetRead)(
    { requests },
    { readKey: sourceProcessingEligibilitySetRead.descriptor.readKey, scope: authority, services: counted },
  );
  return { consulted: facts.consulted, decisions: result.decisions };
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('refuses every item of an altered, mixed or foreign intake envelope before reading any fact', () =>
    Effect.gen(function* refusedEnvelopes() {
      yield* TestClock.setTime(Date.parse(at));
      const first = intakeOf('first');
      const last = intakeOf('last');
      const both = [first, last];
      const evidence = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)(partyEvidence);
      const mixed = [first, evidence];
      const membership = [
        first,
        intakeOf('member', { source: customerMembership, target: customerProfileRead.target }),
      ];
      const business = [
        first,
        intakeOf('company', {
          organizationBusinessUse: 'COMPANY_NAME',
          target: { kind: 'PARTY', resourceId: 'company' },
        }),
      ];
      const targeted = [first, intakeOf('party', { target: { kind: 'PARTY', resourceId: 'party' } })];
      const otherRoute = [first, intakeOf('other-route', { source: { ...source, routeRef: policy.groupRouteId } })];
      const tooMany = intakes(SYMMY_INTAKE_SET_MAX + 1);
      for (const [name, caller, requests] of [
        ['reordered', signedFor(both), [last, first]],
        ['shortened', signedFor(both), [first]],
        ['extended', signedFor([first]), both],
        ['replaced', signedFor(both), [first, intakeOf('another')]],
        ['signed for a single request', nativeScope(customersRoute, first, symmy), [first]],
        ['mixed with a Party use', signedFor(mixed), mixed],
        ['mixed with a Party use and asked by Party', signedFor(mixed, party), mixed],
        ['only a Party use asked by Symmy', signedFor([evidence]), [evidence]],
        ['with a membership', signedFor(membership), membership],
        ['with an organisation business use', signedFor(business), business],
        ['with an external target', signedFor(targeted), targeted],
        ['with a record of another route', signedFor(otherRoute), otherRoute],
        ['over the maximum', signedFor(tooMany), tooMany],
        ['asked by Party', signedFor(both, party), both],
        ['asked by Commerce', signedFor(both, commerce), both],
        ['under the membership route', nativeScope(membershipRoute, { requests: both }, symmy), both],
        [
          'under a selected customers route',
          nativeScope({ ...customersRoute, routeCode: 'MALOOBCHOD' }, { requests: both }, symmy),
          both,
        ],
        [
          'of another original workload',
          nativeScope(customersRoute, { requests: both }, symmy, 'integration.symmy-poll'),
          both,
        ],
        ['without a native receiver', scope, both],
      ] as const) {
        const { consulted, decisions } = yield* decideCounted(caller, requests);
        expect({ consulted, decisions, name }).toEqual({
          consulted: 0,
          decisions: requests.map(() => ({ evaluatedAt: at, outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' })),
          name,
        });
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses an intake set signed for another version, more operations, audience or custody', () =>
    Effect.gen(function* refusedReceivers() {
      yield* TestClock.setTime(Date.parse(at));
      const requests = intakes(2);
      const setKey = 'privacy.core.api.source-processing-eligibility-set';
      const exact = [{ entrypointKey: setKey, schemaVersion: '1' }];
      const sealed = (operations: readonly object[], audience = 'privacy', custody = true) =>
        trustVerifiedGatewayPrincipalContext(
          {
            ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
              authContextRef: 'job:integration.symmy.route-read:run:intake-set',
              authMethod: 'system',
              principalId: intakePrincipalId,
              tenantId: scope.tenantId,
            }),
            correlationId: scope.correlationId,
            legalEntityId: policy.legalEntityId,
          },
          'a'.repeat(64),
          { assertion: Redacted.make('fixture'), audience },
          { appId: symmy, buildMarker: 'test-build', principalId: '72000000-0000-4000-8000-000000000029' },
          undefined,
          Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
            legalEntityId: policy.legalEntityId,
            nativeReadReceiver: {
              bindingIncarnation: scope.principalId,
              enrollmentLegalEntityId: policy.legalEntityId,
              originalPrincipalId: scope.principalId,
              originalWorkloadBindingIncarnation: scope.principalId,
              originalWorkloadKey: 'integration.symmy-admit',
              requestHash: computeCanonicalValueHash({ requests }),
              workloadKey: 'privacy.core.source-processing-check',
            },
            operations,
            principalId: intakePrincipalId,
            routeId: policy.customerRouteId,
            routeKey: 'customersBatch',
            routeRevision: '1',
            sourceRouteId: policy.customerRouteId,
            sourceRouteRevision: '1',
            tenantId: scope.tenantId,
          }),
          undefined,
          undefined,
          custody ? 'native_tenant' : undefined,
        );
      expect(yield* runSourceSyncSet(sealed(exact), enrolledPolicy, requests)).toEqual(['ALLOWED', 'ALLOWED']);
      const single = { entrypointKey: 'privacy.core.api.source-processing-eligibility', schemaVersion: '2' };
      for (const caller of [
        sealed([{ entrypointKey: setKey, schemaVersion: '2' }]),
        sealed([single]),
        sealed([...exact, single]),
        sealed(exact, 'commerce-customer-context'),
        sealed(exact, 'privacy', false),
      ]) {
        const { consulted, decisions } = yield* decideCounted(caller, requests);
        expect({ consulted, outcomes: decisions.map(({ outcome }) => outcome) }).toEqual({
          consulted: 0,
          outcomes: ['DENIED', 'DENIED'],
        });
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('answers no intake set while source synchronization is absent', () =>
    Effect.gen(function* withoutSourceSync() {
      yield* TestClock.setTime(Date.parse(at));
      const requests = intakes(2);
      const { sourceSync: _absent, ...ordinary } = services();
      const failure = yield* getReadHandler(sourceProcessingEligibilitySetRead)(
        { requests },
        {
          readKey: sourceProcessingEligibilitySetRead.descriptor.readKey,
          scope: nativeScope(customersRoute, { requests }, symmy),
          services: ordinary,
        },
      ).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }).pipe(withStandInDatabaseClock),
  );
});
