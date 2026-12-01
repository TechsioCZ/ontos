import {
  buildApplicationCompositionCatalog,
  defineTenantModuleEntrypoint,
  OntosRegisteredWorkloadCallSchema,
} from '@app/core-runtime';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { symmyRouteSourceWorkloads } from '../../api/symmy/native-evidence-policy.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  RegisteredGatewayRouteScopeSchema,
  RegisteredGatewayWorkloadSchema,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { GatewayRegisteredAssertionSubjectSchema } from '@app/shared-contracts';
import { Context, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { GatewayNativeEvidenceLive } from '../../api/auth/gateway-native-evidence.service.ts';
import { GatewayNativeEvidence } from '../../api/auth/gateway-native-evidence.ts';
import { GatewayModuleBindingSchema } from '../../api/auth/gateway-delegation-policy.ts';

type DatabaseFreeOperations = {
  readonly [Method in keyof GatewayNativeEvidence['Service']]: (
    ...input: Parameters<GatewayNativeEvidence['Service'][Method]>
  ) => Effect.Effect<unknown, unknown>;
};

it.effect('selects only the dedicated original export workload and refuses unknown or mismatched route purposes', () =>
  Effect.gen(function* exactRouteWorkloads() {
    expect(yield* symmyRouteSourceWorkloads('read', 'adminCustomerExport')).toEqual({
      preferred: 'integration.symmy-customer-export',
    });
    expect(yield* symmyRouteSourceWorkloads('read', 'adminCustomers')).toEqual({
      preferred: 'integration.symmy-admit',
      secondary: 'integration.symmy-poll',
    });
    expect(yield* symmyRouteSourceWorkloads('poll', 'job')).toEqual({ preferred: 'integration.symmy-poll' });
    expect(yield* symmyRouteSourceWorkloads('read', 'demoOrders')).toEqual({
      preferred: 'integration.symmy-admit',
      secondary: 'integration.symmy-poll',
    });
    for (const effect of [
      symmyRouteSourceWorkloads('admit', 'adminCustomerExport'),
      symmyRouteSourceWorkloads('poll', 'adminCustomerExport'),
      symmyRouteSourceWorkloads('read', 'unknown'),
    ]) {
      expect(yield* effect.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
    }
  }),
);

it.effect('captures native custody, rechecks revocation on each call, and exposes no database requirement', () =>
  Effect.gen(function* nativeCustody() {
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: '10000000-0000-4000-8000-000000000001',
      authContextRef: 'better-auth-api-key:source-key',
      authenticationNamespaceId: 'source-namespace',
      authMethod: 'api_key',
      principalId: '10000000-0000-4000-8000-000000000002',
      tenantId: '10000000-0000-4000-8000-000000000003',
    });
    let active = true;
    let reads = 0;
    const connection = testSqlConnection((statement, parameters) => {
      if (!statement.includes('from core.principals p')) {
        return Effect.succeed([]);
      }
      reads += 1;
      expect(statement).toContain('a.revoked_at is null');
      expect(statement).toContain("p.kind='integration' and p.status='active'");
      expect(statement).toContain("w.status='active'");
      expect(parameters).toContain(principal.tenantId);
      expect(parameters).toContain(principal.authBindingId);
      expect(parameters).toContain(principal.authenticationNamespaceId);
      expect(parameters).toContain('source-key');
      return Effect.succeed(active ? [{ principal_id: principal.principalId }] : []);
    });
    const database = Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
      Layer.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    );
    // Only the capability escapes construction; the calling context contains no CoreDatabase.
    const services = yield* Layer.build(GatewayNativeEvidenceLive.pipe(Layer.provide(database)));
    const native = Context.get(services, GatewayNativeEvidence);
    const admitted: Effect.Effect<
      typeof TrustedPrincipalContextSchema.Type,
      Effect.Error<ReturnType<typeof native.validateRoutePrincipal>>
    > = (native satisfies DatabaseFreeOperations).validateRoutePrincipal(
      principal,
      yield* symmyRouteSourceWorkloads('admit', 'customersBatch'),
    );
    expect(yield* admitted).toEqual(principal);
    active = false;
    const revoked = yield* native
      .validateRoutePrincipal(principal, yield* symmyRouteSourceWorkloads('admit', 'customersBatch'))
      .pipe(Effect.flip);
    expect(revoked).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
    expect(reads).toBe(2);
  }).pipe(Effect.scoped),
);

it.effect('rechecks the dedicated original company at the first receiver and every onward native Read', () =>
  Effect.gen(function* originalExportCompany() {
    const id = '10000000-0000-4000-8000-000000000001';
    const tenantId = '10000000-0000-4000-8000-000000000002';
    const company = '10000000-0000-4000-8000-000000000003';
    const originalPrincipalId = '10000000-0000-4000-8000-000000000004';
    const original = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: id,
      authContextRef: 'better-auth-api-key:export-key',
      authenticationNamespaceId: 'export-test',
      authMethod: 'api_key',
      principalId: originalPrincipalId,
      tenantId,
    });
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: `job:integration.symmy.route-read:run:${id}`,
      authMethod: 'system',
      principalId: id,
      tenantId,
    });
    const routeScope = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
      legalEntityId: company,
      nativeReadReceiver: {
        bindingIncarnation: id,
        enrollmentLegalEntityId: company,
        originalPrincipalId,
        originalWorkloadBindingIncarnation: id,
        originalWorkloadKey: 'integration.symmy-customer-export',
        workloadKey: 'commerce.customer-context.customer-export',
      },
      operations: [{ entrypointKey: 'commerce.customer-context.api.customer-profile-export-page', schemaVersion: '1' }],
      principalId: id,
      routeId: id,
      routeKey: 'adminCustomerExport',
      routeRevision: '1',
      sourceRouteId: id,
      sourceRouteRevision: '1',
      tenantId,
    });
    const nativeReceiver = routeScope.nativeReadReceiver;
    if (nativeReceiver === undefined) {
      return yield* Effect.die('Missing native receiver in the company-proof fixture');
    }
    let companyActive = true;
    let sourceCompanyActive = true;
    let targetCompanyActive = true;
    let guardedReads = 0;
    const connection = testSqlConnection((statement, parameters) => {
      if (!statement.includes('original_binding')) {
        return Effect.succeed([]);
      }
      expect(statement).toContain('original_company.workload_binding_id=original_binding.binding_id');
      expect(statement).toContain('original_company.tenant_id=original_binding.tenant_id');
      expect(statement).toContain("original_company.status='active'");
      expect(statement).toContain('receiver_company.workload_binding_id=b.binding_id');
      const onwardRead = statement.includes('current_source');
      if (onwardRead) {
        expect(statement).toContain('receiver_company.workload_binding_id=current_source.binding_id');
        expect(statement).toContain('receiver_company.tenant_id=current_source.tenant_id');
      }
      expect(parameters).toContain(company);
      guardedReads += 1;
      return Effect.succeed(
        companyActive && targetCompanyActive && (!onwardRead || sourceCompanyActive)
          ? [
              {
                bindingIncarnation: id,
                originalWorkloadBindingIncarnation: id,
                originalWorkloadKey: 'integration.symmy-customer-export',
                principalId: id,
              },
            ]
          : [],
      );
    });
    const database = Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
      Layer.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    );
    const native = Context.get(
      yield* Layer.build(GatewayNativeEvidenceLive.pipe(Layer.provide(database))),
      GatewayNativeEvidence,
    );
    const workloads = yield* symmyRouteSourceWorkloads('read', 'adminCustomerExport');
    const first = native.selectNativeReadReceiver(
      original,
      company,
      'commerce.customer-context.customer-export',
      workloads,
    );
    const onward = native.selectOnwardNativeReadReceiver({
      principal,
      routeScope,
      workloadKey: 'party.registry.customer-export',
    });
    expect((yield* first).principalId).toBe(id);
    expect((yield* onward).principalId).toBe(id);
    for (const [sourceWorkload, sourceOperation, targetWorkload] of [
      [
        'commerce.customer-context.customer-export',
        'commerce.customer-context.api.customer-profile-export-page',
        'party.registry.customer-export',
      ],
      [
        'party.registry.customer-export',
        'party.registry.api.customer-profile-export',
        'privacy.core.source-processing-check',
      ],
      [
        'party.registry.customer-export',
        'party.registry.api.customer-profile-export',
        'commerce.customer-context.customer-export',
      ],
    ] as const) {
      const handoff = native.selectOnwardNativeReadReceiver({
        principal,
        routeScope: {
          ...routeScope,
          nativeReadReceiver: { ...nativeReceiver, workloadKey: sourceWorkload },
          operations: [{ entrypointKey: sourceOperation, schemaVersion: '1' }],
        },
        workloadKey: targetWorkload,
      });
      expect((yield* handoff).principalId).toBe(id);
      sourceCompanyActive = false;
      expect(yield* handoff.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
      sourceCompanyActive = true;
      targetCompanyActive = false;
      expect(yield* handoff.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
      targetCompanyActive = true;
    }
    companyActive = false;
    expect(yield* first.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
    expect(yield* onward.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
    const reads = guardedReads;
    expect(
      yield* native
        .selectNativeReadReceiver(original, undefined, 'commerce.customer-context.customer-export', workloads)
        .pipe(Effect.flip),
    ).toMatchObject({ code: 'forbidden' });
    expect(
      yield* native
        .selectOnwardNativeReadReceiver({
          principal,
          routeScope: { ...routeScope, routeKey: 'adminCustomers' },
          workloadKey: 'party.registry.customer-export',
        })
        .pipe(Effect.flip),
    ).toMatchObject({ code: 'forbidden' });
    expect(guardedReads).toBe(reads);
    return yield* Effect.void;
  }).pipe(Effect.scoped),
);

it.effect('rechecks original Payment source authority independently of the receiving system binding', () =>
  Effect.gen(function* originalPaymentAuthority() {
    const principalId = '10000000-0000-4000-8000-000000000001';
    const tenantId = '10000000-0000-4000-8000-000000000002';
    const incarnation = '10000000-0000-4000-8000-000000000003';
    const rule = yield* Schema.decodeUnknownEffect(OntosRegisteredWorkloadCallSchema)({
      audience: 'payment',
      declarationKey: 'payment.core.source-ingress',
      entrypointKey: 'payment.core.submit-source-statement',
      jobKey: 'payment.core.process-provider-notification',
      legalEntityScope: 'required',
      schemaVersion: '1',
      workerKey: 'payment.core.process-provider-notification',
      workloadKey: 'payment.source-ingress',
    });
    const binding = yield* Schema.decodeUnknownEffect(GatewayModuleBindingSchema)({
      compositionRevision: 'a'.repeat(64),
      providerKeyId: 'payment-test-key',
      sourceAppId: 'payment',
      sourceBuildMarker: 'payment-build',
    });
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: `job:${rule.jobKey}:run:${principalId}`,
      authMethod: 'system',
      principalId,
      tenantId,
    });
    const subject = yield* Schema.decodeUnknownEffect(GatewayRegisteredAssertionSubjectSchema)({
      _tag: 'RegisteredAssertion',
      declarationKey: rule.declarationKey,
      sourceAssertion: 'signed-source-assertion',
    });
    const workload = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
      ...rule,
      admissionInvocationId: principalId,
      bindingIncarnation: incarnation,
      legalEntityId: tenantId,
      originalOwnerBindingIncarnation: incarnation,
      originalPrincipalId: tenantId,
      originalWorkloadBindingIncarnation: incarnation,
      originalWorkloadKey: 'payment.provider-notification-ingress',
      runReference: principalId,
      sourceAppId: 'payment',
      sourceBuildMarker: 'payment-build',
      sourceMode: 'admission',
    });
    const payment = makeModuleContractFixture({ appId: 'payment', moduleId: 'payment.core' });
    const operation = {
      apiKey: 'payment.core.api.source',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'write',
        authorization: { kind: 'protected' },
        entrypointKey: rule.entrypointKey,
        moduleKey: 'payment.core',
        role: 'api',
      }),
      operationKey: 'source.submit',
      schemaVersion: rule.schemaVersion,
      workloadCarrier: { declarationKey: rule.declarationKey, workloads: [rule.workloadKey] },
    };
    const installed = yield* makeCompositionSnapshot([
      {
        ...payment,
        manifest: {
          ...payment.manifest,
          publicSurface: {
            ...payment.manifest.publicSurface,
            api: [{ key: operation.apiKey, operationKeys: [operation.operationKey] }],
            operationContracts: [operation],
          },
        },
      },
    ]);
    const catalog = yield* buildApplicationCompositionCatalog(installed.composition);
    const [contract] = catalog.contracts;
    if (contract === undefined) {
      yield* Effect.die('Expected a Payment release in the installed catalog');
      return;
    }
    const statements: string[] = [];
    let systemActive = false;
    const connection = testSqlConnection((statement, parameters) => {
      if (statement.includes('from core.access_workload_bindings receiver')) {
        statements.push(statement);
        expect(statement).toMatch(/\$\d+ not in \(\$\d+, \$\d+\) or exists/u);
        expect(statement).toContain('original_payment_source.tenant_id=original.tenant_id');
        expect(statement).toContain('original_payment_source.principal_id=original.principal_id');
        expect(statement).toMatch(/original_payment_source.workload_key=\$\d+/u);
        expect(statement).toContain("original_payment_source.status='active'");
        expect(parameters.slice(7, 11)).toEqual([
          workload.originalWorkloadKey,
          'payment.provider-notification-ingress',
          'payment.provider-reconciliation',
          'payment.source-ingress',
        ]);
        expect(parameters).toContain(workload.originalPrincipalId);
        return Effect.succeed(
          systemActive ? [{ bindingIncarnation: incarnation, ownerBindingIncarnation: incarnation, principalId }] : [],
        );
      }
      return Effect.succeed([]);
    });
    const database = Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
      Layer.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    );
    const services = yield* Layer.build(GatewayNativeEvidenceLive.pipe(Layer.provide(database)));
    const native = Context.get(services, GatewayNativeEvidence);
    yield* Effect.forEach(
      [0, 1],
      () =>
        native
          .admitAssertion({
            binding,
            destination: contract,
            rule,
            source: contract,
            sourceAccess: 'write',
            sourcePrincipal: principal,
            subject,
            workload,
          })
          .pipe(
            Effect.flip,
            Effect.tap((error) =>
              Effect.sync(() => {
                expect(error).toMatchObject({ code: 'forbidden', reason: 'workload_binding_not_active' });
              }),
            ),
          ),
      { concurrency: 1 },
    );
    expect(statements).toHaveLength(2);

    systemActive = true;
    const input = {
      binding,
      destination: contract,
      rule,
      source: contract,
      sourceAccess: 'write' as const,
      sourcePrincipal: principal,
      subject,
      workload,
    };
    const installedOperation = contract.manifest.publicSurface.operationContracts?.[0];
    if (installedOperation === undefined) {
      yield* Effect.die('Expected the installed Payment operation');
      return;
    }
    const ambiguous = {
      ...contract,
      manifest: {
        ...contract.manifest,
        publicSurface: {
          ...contract.manifest.publicSurface,
          operationContracts: [installedOperation, installedOperation],
        },
      },
    };
    for (const invalid of [
      { ...input, rule: { ...rule, schemaVersion: '2' } },
      { ...input, destination: ambiguous },
      { ...input, workload: { ...workload, schemaVersion: '2' } },
      { ...input, source: ambiguous },
    ]) {
      const refusal = yield* Effect.flip(native.admitAssertion(invalid));
      expect(refusal).toMatchObject({ code: 'forbidden', reason: 'registered_operation_refused' });
    }
    expect(statements).toHaveLength(2);
  }).pipe(Effect.scoped),
);
