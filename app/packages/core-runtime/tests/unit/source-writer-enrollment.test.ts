import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { readScopedWorkloadEnrollment } from '../../src/access/workloads/system-enrollment.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { internalWorkloadPrincipalId } from '../../src/auth/module-credentials.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '10000000-0000-4000-8000-000000000002';
const legacyId = '10000000-0000-4000-8000-000000000003';
const incarnation = '10000000-0000-4000-8000-000000000004';
const nativeSourceWriters = ['party.registry.source-write', 'commerce.customer-context.source-write'];
interface Enrollment {
  readonly bindingIncarnation: string;
  readonly companyRegistered?: boolean;
  readonly principalId: string;
}

const run = (input: {
  readonly company?: boolean;
  readonly enrollmentMode?: 'system' | 'system-or-canonical-company-service';
  readonly executorJobKey?: string;
  readonly requireCompanyRegistration?: true;
  readonly services?: readonly Enrollment[];
  readonly systems?: readonly Enrollment[];
  readonly workloadKey: string;
}) =>
  Effect.gen(function* readEnrollment() {
    const statements: { sql: string; values: readonly unknown[] }[] = [];
    const inputPrincipal = {
      authBindingId: '10000000-0000-4000-8000-000000000005',
      authContextRef: 'source-writer-enrollment-unit',
      authMethod: 'session',
      principalId: legacyId,
      tenantId,
    };
    const scope = {
      ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(
        input.company === false ? inputPrincipal : { ...inputPrincipal, legalEntityId },
      )),
      correlationId: 'source-writer-enrollment-unit',
    };
    const database = yield* makeTestDatabase((sql, values) => {
      if (sql.includes("set_config('ontos.tenant_id'")) {
        return Effect.succeed([
          {
            legal_entity_id: scope.legalEntityId ?? '',
            operation_at: DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-23T00:00:00Z')),
            role: 'ontos_runtime',
            tenant_id: tenantId,
          },
        ]);
      }
      if (sql.includes('"core"."access_workload_bindings"')) {
        statements.push({ sql, values });
        const serviceQuery = sql.includes('"platform_role"');
        const rows = serviceQuery ? (input.services ?? []) : (input.systems ?? []);
        return Effect.succeed(
          rows.map(({ bindingIncarnation, companyRegistered, principalId }) => {
            if (serviceQuery) {
              return { bindingIncarnation, principalId };
            }
            // The scripted PostgreSQL adapter maps selected columns positionally.
            return {
              bindingIncarnation,
              companyRegistered: input.requireCompanyRegistration === true ? companyRegistered === true : true,
              principalId,
            };
          }),
        );
      }
      return Effect.succeed([]);
    });
    const result = yield* database
      .transaction((transaction) =>
        installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.flatMap((scoped) => {
            const declaration: Parameters<typeof readScopedWorkloadEnrollment>[1] = {
              enrollmentMode: input.enrollmentMode ?? 'system',
              workloadKey: input.workloadKey,
            };
            if (input.executorJobKey !== undefined) {
              Object.assign(declaration, { executorJobKey: input.executorJobKey });
            }
            if (input.requireCompanyRegistration === true) {
              Object.assign(declaration, { requireCompanyRegistration: input.requireCompanyRegistration });
            }
            return readScopedWorkloadEnrollment(scoped, declaration);
          }),
        ),
      )
      .pipe(Effect.result);
    return { result, statements };
  });

it.effect(
  'selects the enrolled job before limiting shared owner bindings, without filtering company services by job',
  () =>
    Effect.gen(function* exactJob() {
      const executorJobKey = 'integration.symmy.execute-symmy-job';
      const { statements } = yield* run({
        enrollmentMode: 'system-or-canonical-company-service',
        executorJobKey,
        workloadKey: 'party.registry.source-write',
      });
      const [system, service] = statements;
      expect(system?.sql.split('limit')[0]).toContain('"system_workload_key" = $');
      expect(system?.values).toContain(executorJobKey);
      expect(service?.values).not.toContain(executorJobKey);
    }),
);

it.effect('resolves both real owner source-write jobs through exact platform company service bindings', () =>
  Effect.gen(function* test() {
    for (const workloadKey of nativeSourceWriters) {
      const principalId = internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey });
      const { result, statements } = yield* run({
        enrollmentMode: 'system-or-canonical-company-service',
        services: [{ bindingIncarnation: incarnation, principalId }],
        workloadKey,
      });
      expect(Result.isSuccess(result)).toBe(true);
      if (Result.isSuccess(result)) {
        expect(result.success).toEqual(Option.some({ bindingIncarnation: incarnation, principalId }));
      }
      expect(statements).toHaveLength(2);
      const [, service] = statements;
      expect(service?.sql).toContain('"core"."access_workload_company_bindings"');
      expect(service?.sql).toContain('"core"."legal_entities"');
      expect(service?.values).toContain('service');
      expect(service?.values).toContain('internal_workload');
      expect(service?.values).toContain(principalId);
      expect(service?.values).toContain(legalEntityId);
      expect(service?.sql).toContain('"workload_binding_id" = "core"."access_workload_bindings"."binding_id"');
      expect(service?.sql).toContain('"core"."access_workload_company_bindings"."status"');
      expect(service?.sql).toContain('"core"."legal_entities"."status"');
    }
  }),
);

it.effect('preserves unique legacy system identity without requiring a company row or querying services', () =>
  Effect.gen(function* test() {
    const { result, statements } = yield* run({
      company: false,
      enrollmentMode: 'system-or-canonical-company-service',
      systems: [{ bindingIncarnation: incarnation, principalId: legacyId }],
      workloadKey: nativeSourceWriters[0] ?? '',
    });
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success).toEqual(Option.some({ bindingIncarnation: incarnation, principalId: legacyId }));
    }
    expect(statements).toHaveLength(1);
  }),
);

it.effect('requires a SYSTEM native Read binding itself to be registered for the exact current company', () =>
  Effect.gen(function* nativeReadCompanyRegistration() {
    const workloadKey = 'commerce.customer-context.customer-export';
    for (const companyRegistered of [true, false]) {
      const { result, statements } = yield* run({
        enrollmentMode: 'system-or-canonical-company-service',
        requireCompanyRegistration: true,
        services: [
          {
            bindingIncarnation: incarnation,
            principalId: internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey }),
          },
        ],
        systems: [{ bindingIncarnation: incarnation, companyRegistered, principalId: legacyId }],
        workloadKey,
      });
      expect(result).toMatchObject({
        success: companyRegistered
          ? Option.some({ bindingIncarnation: incarnation, principalId: legacyId })
          : Option.none(),
      });
      expect(statements).toHaveLength(1);
      expect(statements[0]?.sql).toContain('"workload_binding_id" = "core"."access_workload_bindings"."binding_id"');
      expect(statements[0]?.values).toContain(legalEntityId);
    }
    const missingCompany = yield* run({
      company: false,
      requireCompanyRegistration: true,
      systems: [{ bindingIncarnation: incarnation, companyRegistered: true, principalId: legacyId }],
      workloadKey,
    });
    expect(missingCompany.result).toMatchObject({ success: Option.none() });
    expect(missingCompany.statements).toHaveLength(0);
  }),
);

it.effect('checks independent native owner receivers without requiring one shared worker identity', () =>
  Effect.gen(function* independentReadReceivers() {
    for (const [workloadKey, principalId] of new Map<string, string>([
      ['commerce.customer-context.customer-export', legacyId],
      ['party.registry.customer-export', legalEntityId],
      ['privacy.core.source-processing-check', tenantId],
    ])) {
      const { result } = yield* run({
        enrollmentMode: 'system-or-canonical-company-service',
        requireCompanyRegistration: true,
        systems: [{ bindingIncarnation: incarnation, companyRegistered: true, principalId }],
        workloadKey,
      });
      expect(result).toMatchObject({ success: Option.some({ bindingIncarnation: incarnation, principalId }) });
    }
  }),
);

it.effect('does not hide ambiguous legacy enrollment behind a service candidate', () =>
  Effect.gen(function* test() {
    const { result, statements } = yield* run({
      enrollmentMode: 'system-or-canonical-company-service',
      systems: [
        { bindingIncarnation: incarnation, principalId: legacyId },
        { bindingIncarnation: incarnation, principalId: legalEntityId },
      ],
      workloadKey: 'party.registry.source-write',
    });
    expect(Result.isFailure(result)).toBe(true);
    expect(statements).toHaveLength(1);
  }),
);

it.effect('never widens unrelated jobs or tenant-only source requests to service principals', () =>
  Effect.gen(function* test() {
    for (const input of [
      { workloadKey: 'integration.symmy.execute-symmy-job' },
      {
        company: false,
        enrollmentMode: 'system-or-canonical-company-service' as const,
        workloadKey: 'party.registry.source-write',
      },
      { workloadKey: 'commerce.customer-context.source-read' },
    ]) {
      const { result, statements } = yield* run(input);
      expect(Result.isSuccess(result)).toBe(true);
      if (Result.isSuccess(result)) {
        expect(result.success).toEqual(Option.none());
      }
      expect(statements).toHaveLength(1);
    }
  }),
);

it.effect('returns no enrollment when the exact active company service binding is absent', () =>
  Effect.gen(function* test() {
    const { result, statements } = yield* run({
      enrollmentMode: 'system-or-canonical-company-service',
      workloadKey: 'party.registry.source-write',
    });
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success).toEqual(Option.none());
    }
    expect(statements).toHaveLength(2);
  }),
);

it.effect('reads SYSTEM facts only when the receiver selects system enrollment, even for a customer workload', () =>
  Effect.gen(function* explicitSystemEnrollment() {
    const workloadKey = 'commerce.customer-context.source-write';
    const principalId = internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey });
    const { result, statements } = yield* run({
      enrollmentMode: 'system',
      services: [{ bindingIncarnation: incarnation, principalId }],
      workloadKey,
    });
    expect(result).toMatchObject({ success: Option.none() });
    expect(statements).toHaveLength(1);
  }),
);

it.effect('reads canonical company SERVICE facts without knowing the receiver workload name', () =>
  Effect.gen(function* ownerNeutralEnrollment() {
    const workloadKey = 'example.receiver.work';
    const principalId = internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey });
    const { result, statements } = yield* run({
      enrollmentMode: 'system-or-canonical-company-service',
      services: [{ bindingIncarnation: incarnation, principalId }],
      workloadKey,
    });
    expect(result).toMatchObject({ success: Option.some({ bindingIncarnation: incarnation, principalId }) });
    expect(statements).toHaveLength(2);
  }),
);

it.effect('keeps SYSTEM precedence even when a canonical company SERVICE candidate exists', () =>
  Effect.gen(function* systemPrecedence() {
    const workloadKey = 'example.receiver.work';
    for (const enrollmentMode of ['system', 'system-or-canonical-company-service'] as const) {
      const { result, statements } = yield* run({
        enrollmentMode,
        services: [
          {
            bindingIncarnation: incarnation,
            principalId: internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey }),
          },
        ],
        systems: [{ bindingIncarnation: incarnation, principalId: legacyId }],
        workloadKey,
      });
      expect(result).toMatchObject({
        success: Option.some({ bindingIncarnation: incarnation, principalId: legacyId }),
      });
      expect(statements).toHaveLength(1);
    }
  }),
);

it.effect('refuses ambiguous canonical company SERVICE enrollment', () =>
  Effect.gen(function* ambiguousServiceEnrollment() {
    const workloadKey = 'example.receiver.work';
    const candidate = {
      bindingIncarnation: incarnation,
      principalId: internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey }),
    };
    const { result, statements } = yield* run({
      enrollmentMode: 'system-or-canonical-company-service',
      services: [candidate, candidate],
      workloadKey,
    });
    expect(Result.isFailure(result)).toBe(true);
    expect(statements).toHaveLength(2);
  }),
);
