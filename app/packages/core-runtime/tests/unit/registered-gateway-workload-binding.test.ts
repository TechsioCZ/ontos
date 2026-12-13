import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  registeredGatewayExecutorEligibility,
  registeredGatewayOriginalAdmission,
} from '../../src/access/workloads/bindings.ts';
import { LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '../../src/access/ids.ts';
import { makeAccessDecisionService } from '../../src/access/enforcement/service.ts';
import { AccessKeySchema, WorkloadKeySchema } from '../../src/authorization/access-declaration.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { internalWorkloadPrincipalId } from '../../src/auth/module-credentials.ts';
import {
  RegisteredGatewayRouteScopeSchema,
  RegisteredGatewayWorkloadSchema,
  isTrustedSystemPrincipalContext,
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayRouteScope,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';

const tenantId = TenantIdSchema.make('10000000-0000-4000-8000-000000000001');
const legalEntityId = '10000000-0000-4000-8000-000000000002';
const workloadKey = 'party.registry.source-read';
const principalId = PrincipalIdSchema.make(internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey }));
const originalPrincipalId = '20000000-0000-4000-8000-000000000001';
const bindingIncarnation = '30000000-0000-4000-8000-000000000001';
const originalWorkloadBindingIncarnation = '30000000-0000-4000-8000-000000000002';
const workload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
  admissionInvocationId: '40000000-0000-4000-8000-000000000001',
  bindingIncarnation,
  declarationKey: 'party.registry.source-read',
  entrypointKey: 'party.registry.api.source-read',
  jobKey: 'customer-source',
  legalEntityId,
  legalEntityScope: 'required',
  originalOwnerBindingIncarnation: bindingIncarnation,
  originalPrincipalId,
  originalWorkloadBindingIncarnation,
  originalWorkloadKey: 'integration.symmy-admit',
  runReference: '40000000-0000-4000-8000-000000000001',
  schemaVersion: '1',
  sourceAppId: 'symmy-integration',
  sourceBuildMarker: 'source-build',
  sourceMode: 'admission',
  workloadKey,
});
/** Every queried cell set is empty: this fixture holds no grant. */
const noCellSets = (queries: readonly unknown[]) => Effect.succeed(queries.map((): readonly never[] => []));

const dialect = new PgDialect();

it('keeps the original integration admission live without requiring an external receiver alias', () => {
  const principal = trustVerifiedGatewayPrincipalContext(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authContextRef: `job:${workload.jobKey}:run:${workload.runReference}`,
      authMethod: 'system',
      principalId,
      tenantId,
    }),
    'a'.repeat(64),
    undefined,
    undefined,
    workload,
    undefined,
    undefined,
    undefined,
    'registered_workload',
  );
  const scope = preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: 'original-admission' });
  const query = dialect.sqlToQuery(registeredGatewayOriginalAdmission({ principalId, scope, tenantId }, workload));
  expect(query.sql).not.toContain('and false');
  expect(query.sql).not.toContain('original_company');
  expect(query.sql).toContain("p.status='active' and p.kind='integration'");
  expect(query.sql).toContain("b.status='active'");
  expect(query.sql).toContain('"core"."access_workload_bindings"."incarnation"=');
  expect(query.sql).not.toContain('ob.principal_id');
  expect(query.params).toContain(originalPrincipalId);
  expect(query.params).toContain('integration.symmy-admit');
  expect(query.params).toContain(originalWorkloadBindingIncarnation);
  expect(query.params).toContain(bindingIncarnation);
  expect(query.params).not.toContain(workloadKey);
});

it('requires the dedicated customer export original company from the verified exact native scope', () => {
  const route = Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
    legalEntityId,
    nativeReadReceiver: {
      bindingIncarnation,
      enrollmentLegalEntityId: legalEntityId,
      originalPrincipalId,
      originalWorkloadBindingIncarnation,
      originalWorkloadKey: 'integration.symmy-customer-export',
      workloadKey: 'commerce.customer-context.customer-export',
    },
    operations: [{ entrypointKey: 'commerce.customer-context.api.customer-profile-export-page', schemaVersion: '1' }],
    principalId,
    routeId: workload.runReference,
    routeKey: 'adminCustomerExport',
    routeRevision: '1',
    sourceRouteId: workload.runReference,
    sourceRouteRevision: '1',
    tenantId,
  });
  const principal = trustVerifiedGatewayPrincipalContext(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authContextRef: `job:integration.symmy.route-read:run:${workload.runReference}`,
      authMethod: 'system',
      principalId,
      tenantId,
    }),
    'a'.repeat(64),
    undefined,
    undefined,
    undefined,
    route,
    undefined,
    undefined,
    'native_company',
  );
  const scope = preserveSystemPrincipalContextTrust(principal, {
    ...principal,
    correlationId: 'export-company',
    legalEntityId: LegalEntityIdSchema.make(legalEntityId),
  });
  const original = { ...workload, originalWorkloadKey: 'integration.symmy-customer-export' };
  const query = dialect.sqlToQuery(registeredGatewayOriginalAdmission({ principalId, scope, tenantId }, original));
  expect(query.sql).toContain('original_company.workload_binding_id=b.binding_id');
  expect(query.sql).toContain('original_company.tenant_id=b.tenant_id');
  expect(query.sql).toContain("original_company.status='active'");
  expect(query.sql).toContain("original_legal_entity.status='active'");
  expect(query.params).toContain(legalEntityId);
  expect(query.params).toContain(originalWorkloadBindingIncarnation);
  expect(
    dialect.sqlToQuery(registeredGatewayOriginalAdmission({ principalId, scope, tenantId }, workload)).sql,
  ).toContain('and false');
  const withoutCompany = preserveSystemPrincipalContextTrust(principal, {
    ...principal,
    correlationId: 'no-export-company',
  });
  const unclassified = trustVerifiedGatewayPrincipalContext(
    principal,
    'a'.repeat(64),
    undefined,
    undefined,
    undefined,
    route,
  );
  for (const invalid of [
    { principalId, tenantId },
    { principalId, scope: withoutCompany, tenantId },
    { principalId, scope: preserveSystemPrincipalContextTrust(unclassified, { ...scope }), tenantId },
    { principalId, scope: { ...scope }, tenantId },
  ]) {
    expect(dialect.sqlToQuery(registeredGatewayOriginalAdmission(invalid, original)).sql).toContain('and false');
  }
  expect(() =>
    preserveSystemPrincipalContextTrust(principal, {
      ...scope,
      legalEntityId: LegalEntityIdSchema.make(originalPrincipalId),
    }),
  ).toThrow();
});

it('admits native SYSTEM and exact company-canonical SERVICE receivers, never an integration or arbitrary service', () => {
  const query = dialect.sqlToQuery(registeredGatewayExecutorEligibility({ principalId, tenantId }, workload));
  expect(query.sql).toContain("s.kind = 'system'");
  expect(query.sql).toContain("s.kind = 'service' and s.platform_role = 'internal_workload'");
  expect(query.sql).toContain("s.status = 'active'");
  expect(query.sql).toContain("cb.status='active'");
  expect(query.sql).toContain("le.status='active'");
  expect(query.sql).toContain('cb.workload_binding_id="core"."access_workload_bindings"."binding_id"');
  expect(query.params.filter((value) => value === principalId)).toHaveLength(2);
  expect(query.params).toContain(legalEntityId);
  expect(query.params).not.toContain(originalPrincipalId);
});

it('keeps a projected tenant-only receiver fenced to platform identity and its active native company registration', () => {
  const { legalEntityId: _company, ...rest } = workload;
  const tenantOnly = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    ...rest,
    legalEntityScope: 'forbidden',
  });
  const query = dialect.sqlToQuery(registeredGatewayExecutorEligibility({ principalId, tenantId }, tenantOnly));
  expect(query.sql).toContain("s.platform_role = 'internal_workload'");
  expect(query.sql).toContain('cb.workload_binding_id="core"."access_workload_bindings"."binding_id"');
  expect(query.sql).toContain("cb.status='active'");
  expect(query.sql).toContain("le.status='active'");
  expect(query.params).not.toContain(legalEntityId);
});

it.effect(
  'admits only the exact synchronous native Read and cannot reuse its proof for an Action or another workload',
  () =>
    Effect.gen(function* nativeSourceRead() {
      const route = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
        legalEntityId,
        nativeReadReceiver: {
          bindingIncarnation,
          enrollmentLegalEntityId: legalEntityId,
          originalPrincipalId,
          originalWorkloadBindingIncarnation,
          originalWorkloadKey: 'integration.symmy-poll',
          workloadKey,
        },
        operations: [{ entrypointKey: workload.entrypointKey, schemaVersion: '1' }],
        principalId,
        routeId: workload.runReference,
        routeKey: 'adminCustomers',
        routeRevision: '1',
        sourceRouteId: workload.runReference,
        sourceRouteRevision: '1',
        tenantId,
      });
      const principal = trustVerifiedGatewayPrincipalContext(
        yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          authContextRef: `job:integration.symmy.source-read:run:${workload.runReference}`,
          authMethod: 'system',
          principalId,
          tenantId,
        }),
        'a'.repeat(64),
        undefined,
        undefined,
        undefined,
        route,
      );
      const scope = preserveSystemPrincipalContextTrust(principal, {
        ...principal,
        correlationId: 'native-source-read',
        legalEntityId: LegalEntityIdSchema.make(legalEntityId),
      });
      expect(isTrustedSystemPrincipalContext(scope)).toBe(true);
      expect(readVerifiedGatewayRouteScope(scope)?.nativeReadReceiver?.bindingIncarnation).toBe(bindingIncarnation);
      const makeGate = () =>
        makeAccessDecisionService({
          authorityFor: () => ({
            readCells: () => Effect.succeed([]),
            readCellsMany: noCellSets,
            readCompanyOwnership: () => Effect.succeed(true),
            readConnection: () => Effect.succeed(Option.none()),
            readScope: () => Effect.succeed(Option.none()),
            readTeamIds: () => Effect.succeed([]),
          }),
          check: { checkBulk: () => Effect.succeed([]) },
          decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
          legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
          principalKinds: { readKind: () => Effect.succeed(Option.some('service')) },
          workloadBindings: {
            readWorkloadAuthority: () =>
              Effect.succeed({
                activeCompanyIds: new Set([LegalEntityIdSchema.make(legalEntityId)]),
                workloadKeys: new Set([workloadKey]),
              }),
          },
        });
      const gate = makeGate();
      const carrier = {
        accessDeclaration: {
          key: AccessKeySchema.make('party.registry.source-read'),
          kind: 'read',
          modes: ['run'],
          placement: { group: 'source-evidence', level: 'basic' },
          risk: 'sensitive',
          selectors: [],
        },
        accessWorkload: { reason: 'Exact native source Read', workloads: [WorkloadKeySchema.make(workloadKey)] },
        entrypoint: { entrypointKey: workload.entrypointKey },
        schemaVersion: '1',
      } satisfies Parameters<typeof gate.decide>[0]['carrier'];
      const input = {
        carrier,
        legalEntityScope: 'required',
        now: yield* DateTime.nowAsDate,
        scope,
      } satisfies Parameters<typeof gate.decide>[0];
      expect((yield* gate.decide(input)).outcome).toBe('ALLOWED');
      expect(
        (yield* makeGate().decide({
          ...input,
          carrier: { ...carrier, accessDeclaration: { ...carrier.accessDeclaration, kind: 'action' } },
        })).outcome,
      ).toBe('DENIED');
      expect(
        (yield* makeGate().decide({
          ...input,
          carrier: {
            ...carrier,
            accessWorkload: {
              ...carrier.accessWorkload,
              workloads: [WorkloadKeySchema.make('party.registry.source-write')],
            },
          },
        })).outcome,
      ).toBe('DENIED');
      expect(
        (yield* makeGate().decide({
          ...input,
          carrier: { ...carrier, entrypoint: { entrypointKey: 'party.registry.api.other-read' } },
        })).outcome,
      ).toBe('DENIED');
    }),
);
