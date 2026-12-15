import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  GatewayContextV2ClaimsSchema,
  GatewayContextV9ClaimsSchema,
  GatewayContextV10ClaimsSchema,
  SupportedGatewayContextClaimsSchema,
  SymmyGatewayRouteScopeSchema,
  decodeSupportedGatewayContextClaims,
  originalAdmissionCustodyFromClaims,
} from '../../src/gateway-context.ts';

const principalId = '10000000-0000-4000-8000-000000000001';
const tenantId = '10000000-0000-4000-8000-000000000002';
const companyId = '10000000-0000-4000-8000-000000000003';
const originalPrincipalId = '10000000-0000-4000-8000-000000000004';
const runId = '10000000-0000-4000-8000-000000000005';
const claims = {
  aud: 'party-registry',
  compositionRevision: 'a'.repeat(64),
  exp: 1_700_000_300,
  iat: 1_700_000_000,
  iss: 'https://shell.example.test',
  jti: runId,
  principal: {
    authContextRef: `job:integration.symmy.route-read:run:${runId}`,
    authMethod: 'system',
    principalId,
    tenantId,
  },
  routeScope: {
    legalEntityId: companyId,
    nativeReadReceiver: {
      bindingIncarnation: runId,
      enrollmentLegalEntityId: companyId,
      originalPrincipalId,
      originalWorkloadBindingIncarnation: runId,
      originalWorkloadKey: 'integration.symmy-poll',
      workloadKey: 'party.registry.source-read',
    },
    operations: [{ entrypointKey: 'party.registry.api.source-profile-export', schemaVersion: '1' }],
    principalId,
    routeId: runId,
    routeKey: 'adminCustomers',
    routeRevision: '1',
    sourceRouteId: runId,
    sourceRouteRevision: '1',
    tenantId,
  },
  sub: principalId,
  targetBuildMarker: 'party-build',
  ver: 9,
};

it('decodes a native synchronous Read without any fabricated invocation or external identity namespace', () => {
  expect(Schema.is(GatewayContextV9ClaimsSchema)(claims)).toBe(true);
  expect(Schema.is(SupportedGatewayContextClaimsSchema)(claims)).toBe(true);
  expect('admissionInvocationId' in claims.routeScope.nativeReadReceiver).toBe(false);
});

it.effect('admits only the finite Symmy original workloads at issuance and both signed native wire versions', () =>
  Effect.gen(function* verifyFiniteNativeWorkloads() {
    for (const originalWorkloadKey of [
      'integration.symmy-admit',
      'integration.symmy-poll',
      'integration.symmy-customer-export',
      'integration.customer-import-admit',
      'symmy.source-read',
      'party.registry.source-write',
      'integration.symmy-admit.extra',
      '',
    ]) {
      const routeScope = {
        ...claims.routeScope,
        nativeReadReceiver: {
          ...claims.routeScope.nativeReadReceiver,
          originalWorkloadKey,
          requestHash: 'b'.repeat(64),
        },
      };
      const allowed =
        originalWorkloadKey === 'integration.symmy-admit' || originalWorkloadKey === 'integration.symmy-poll';
      const issuedScope = yield* Effect.result(
        Schema.decodeUnknownEffect(SymmyGatewayRouteScopeSchema, { onExcessProperty: 'error' })(routeScope),
      );
      expect(Result.isSuccess(issuedScope)).toBe(allowed);
      for (const nativeClaims of [
        { ...claims, routeScope },
        {
          ...claims,
          act: {
            appId: 'symmy-integration',
            buildMarker: 'symmy-build',
            principalId: '10000000-0000-4000-8000-000000000006',
          },
          routeScope,
          ver: 10,
        },
      ]) {
        expect(Result.isSuccess(yield* Effect.result(decodeSupportedGatewayContextClaims(nativeClaims)))).toBe(allowed);
      }
    }
  }),
);

it.effect('classifies verified V4 originals separately and refuses a native-only original without its route', () =>
  Effect.gen(function* verifyWorkloadCustody() {
    const { routeScope: _native, ...base } = claims;
    const workload = {
      admissionInvocationId: runId,
      bindingIncarnation: runId,
      declarationKey: 'payment.core.notification.read',
      entrypointKey: 'payment.core.api.notification',
      jobKey: 'payment.source-ingress',
      legalEntityScope: 'forbidden',
      originalOwnerBindingIncarnation: runId,
      originalPrincipalId,
      originalWorkloadBindingIncarnation: runId,
      originalWorkloadKey: 'payment.source-ingress',
      runReference: runId,
      schemaVersion: '1',
      sourceAppId: 'payment',
      sourceBuildMarker: 'payment-build',
      sourceMode: 'admission',
      workloadKey: 'payment.source-ingress',
    };
    const registered = {
      ...base,
      principal: { ...base.principal, authContextRef: `job:${workload.jobKey}:run:${runId}` },
      ver: 4,
      workload,
    };
    const accepted = yield* decodeSupportedGatewayContextClaims(registered);
    expect(originalAdmissionCustodyFromClaims(accepted)).toBe('registered_workload');
    const forged = {
      ...registered,
      workload: { ...workload, originalWorkloadKey: 'integration.symmy-customer-export' },
    };
    expect(Result.isFailure(yield* Effect.result(decodeSupportedGatewayContextClaims(forged)))).toBe(true);
    const tenantRead = yield* decodeSupportedGatewayContextClaims(claims);
    expect(originalAdmissionCustodyFromClaims(tenantRead)).toBe('native_tenant');
  }),
);

it('binds customer export to its dedicated original workload, company and one finite native Read', () => {
  const scope = {
    ...claims.routeScope,
    nativeReadReceiver: {
      ...claims.routeScope.nativeReadReceiver,
      originalWorkloadKey: 'integration.symmy-customer-export',
      workloadKey: 'commerce.customer-context.customer-export',
    },
    operations: [{ entrypointKey: 'commerce.customer-context.api.customer-profile-export-page', schemaVersion: '1' }],
    routeKey: 'adminCustomerExport',
  };
  expect(Schema.is(SymmyGatewayRouteScopeSchema)(scope)).toBe(true);
  const exportClaims = { ...claims, routeScope: scope };
  const delegated = {
    ...exportClaims,
    act: { appId: 'party-registry', buildMarker: 'party-build', principalId: runId },
    routeScope: { ...scope, nativeReadReceiver: { ...scope.nativeReadReceiver, requestHash: 'b'.repeat(64) } },
    ver: 10,
  };
  for (const token of [exportClaims, delegated]) {
    const decoded = Schema.decodeUnknownSync(SupportedGatewayContextClaimsSchema, { onExcessProperty: 'error' })(token);
    expect(originalAdmissionCustodyFromClaims(decoded)).toBe('native_company');
    const injected = Schema.decodeUnknownOption(SupportedGatewayContextClaimsSchema, { onExcessProperty: 'error' })({
      ...token,
      originalAdmissionCustody: 'native_tenant',
    });
    expect(Option.isNone(injected)).toBe(true);
  }
  const { legalEntityId: _company, ...companylessScope } = scope;
  for (const invalid of [
    { ...scope, routeKey: 'adminCustomers' },
    companylessScope,
    { ...scope, nativeReadReceiver: { ...scope.nativeReadReceiver, enrollmentLegalEntityId: originalPrincipalId } },
    { ...scope, nativeReadReceiver: { ...scope.nativeReadReceiver, originalWorkloadKey: 'integration.symmy-admit' } },
    { ...scope, nativeReadReceiver: { ...scope.nativeReadReceiver, originalWorkloadKey: 'integration.symmy-poll' } },
    {
      ...scope,
      nativeReadReceiver: { ...scope.nativeReadReceiver, workloadKey: 'commerce.customer-context.source-read' },
    },
    { ...scope, operations: [...scope.operations, ...claims.routeScope.operations] },
    {
      ...scope,
      operations: [{ entrypointKey: 'commerce.customer-context.api.customer-profile-source-page', schemaVersion: '1' }],
    },
    { ...scope, operations: [{ ...scope.operations[0], schemaVersion: '2' }] },
  ]) {
    expect(Schema.is(SymmyGatewayRouteScopeSchema)(invalid)).toBe(false);
  }
  for (const [workloadKey, entrypointKey, schemaVersion] of [
    ['party.registry.customer-export', 'party.registry.api.customer-profile-export', '1'],
    ['privacy.core.source-processing-check', 'privacy.core.api.source-processing-eligibility', '2'],
    ['commerce.customer-context.customer-export', 'commerce.customer-context.api.customer-profile-read', '1'],
  ] as const) {
    const accepts = (version: string) =>
      Schema.is(SymmyGatewayRouteScopeSchema)({
        ...scope,
        nativeReadReceiver: { ...scope.nativeReadReceiver, workloadKey },
        operations: [{ entrypointKey, schemaVersion: version }],
      });
    expect(accepts(schemaVersion)).toBe(true);
    expect(accepts(schemaVersion === '1' ? '2' : '1')).toBe(false);
  }
});

it('requires a distinct calling module on delegated native Reads without changing receiver or original identity rules', () => {
  const delegated = {
    ...claims,
    act: {
      appId: 'symmy-integration',
      buildMarker: 'symmy-build',
      principalId: '10000000-0000-4000-8000-000000000006',
    },
    routeScope: {
      ...claims.routeScope,
      nativeReadReceiver: { ...claims.routeScope.nativeReadReceiver, requestHash: 'b'.repeat(64) },
    },
    ver: 10,
  };
  expect(Schema.is(GatewayContextV10ClaimsSchema)(delegated)).toBe(true);
  const { act: _actor, ...withoutActor } = delegated;
  for (const invalid of [
    withoutActor,
    { ...delegated, routeScope: claims.routeScope },
    { ...delegated, act: { ...delegated.act, principalId } },
    { ...delegated, act: { ...delegated.act, principalId: originalPrincipalId } },
    { ...delegated, principal: { ...delegated.principal, authMethod: 'api_key' } },
    { ...delegated, principal: { ...delegated.principal, legalEntityId: companyId } },
    { ...delegated, exp: delegated.exp + 1 },
  ]) {
    expect(Schema.is(GatewayContextV10ClaimsSchema)(invalid)).toBe(false);
  }
});

it('rejects native Read evidence on old external claims, or a missing or mismatched receiver identity', () => {
  expect(
    Schema.is(GatewayContextV2ClaimsSchema)({
      ...claims,
      principal: {
        ...claims.principal,
        authBindingId: runId,
        authenticationNamespaceId: 'staff',
        authMethod: 'api_key',
        legalEntityId: companyId,
      },
      ver: 2,
    }),
  ).toBe(false);
  const { nativeReadReceiver: _receiver, ...routeScope } = claims.routeScope;
  for (const invalid of [
    { ...claims, routeScope },
    { ...claims, principal: { ...claims.principal, principalId: originalPrincipalId } },
    { ...claims, principal: { ...claims.principal, legalEntityId: companyId } },
    { ...claims, principal: { ...claims.principal, authenticationNamespaceId: 'staff' } },
    { ...claims, exp: claims.exp + 1 },
    { ...claims, routeScope: { ...claims.routeScope, principalId: originalPrincipalId } },
    {
      ...claims,
      routeScope: {
        ...claims.routeScope,
        nativeReadReceiver: {
          ...claims.routeScope.nativeReadReceiver,
          originalWorkloadKey: 'party.registry.source-write',
        },
      },
    },
  ]) {
    expect(Schema.is(GatewayContextV9ClaimsSchema)(invalid)).toBe(false);
  }
});
