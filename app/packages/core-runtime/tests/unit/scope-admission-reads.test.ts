import { Effect, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeDrizzleAccessPrincipalKinds } from '../../src/access/enforcement/actor.ts';
import { withAdmissionReads } from '../../src/access/enforcement/admission-reads.ts';
import { makeDrizzleLegalEntityCandidates } from '../../src/access/enforcement/legal-entities.ts';
import { PrincipalIdSchema, TenantIdSchema } from '../../src/access/ids.ts';
import { makeDrizzleAccessWorkloadBindings } from '../../src/access/workloads/bindings.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { makeOperationalScopeRepository } from '../../src/operations/context.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

const COMPANY = '30000000-0000-4000-8000-000000000001';
const principal = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:scope-admission-reads',
    authMethod: 'api_key' as const,
    correlationId: 'scope-admission-reads',
    legalEntityId: COMPANY,
    principalId: '10000000-0000-4000-8000-000000000001',
    tenantId: '20000000-0000-4000-8000-000000000001',
  },
  'a'.repeat(64),
  { assertion: Redacted.make('verified-scope-admission-assertion'), audience: 'catalog' },
);
const query = {
  principalId: PrincipalIdSchema.make(principal.principalId),
  scope: principal,
  tenantId: TenantIdSchema.make(principal.tenantId),
};

/** The columns of one scope lookup, in the order its statement selects them. */
const scopeRow = (kind: string) => ({
  bindingAuthenticationNamespaceId: null,
  bindingIssuingLegalEntityId: null,
  bindingPrincipalId: principal.principalId,
  bindingRevision: 1,
  bindingRevokedAt: null,
  bindingStatus: 'active',
  bindingSubjectType: 'api_key',
  bindingTenantId: principal.tenantId,
  impersonatorStatus: null,
  impersonatorTenantId: null,
  legalEntityStatus: 'active',
  legalEntityTenantId: principal.tenantId,
  principalKind: kind,
  principalStatus: 'active',
  principalTenantId: principal.tenantId,
  tenantStatus: 'active',
});

const scriptedAdmission = Effect.fnUntraced(function* scriptedAdmission(kind: string) {
  const statements: string[] = [];
  const executor = yield* makeTestDatabase((statement) => {
    statements.push(statement);
    if (statement.includes('current_user')) {
      return Effect.succeed([{ legal_entity_id: COMPANY, role: 'ontos_runtime', tenant_id: principal.tenantId }]);
    }
    if (statement.includes('from "core"."tenants"')) {
      return Effect.succeed([scopeRow(kind)]);
    }
    if (statement.includes('from "core"."access_workload_bindings"')) {
      return Effect.succeed([{ legalEntityId: COMPANY, ownedCompanyId: COMPANY, workloadKey: 'commerce.storefront' }]);
    }
    if (statement.includes('from "core"."principals"')) {
      return Effect.succeed([{ kind }]);
    }
    if (statement.includes('from "core"."legal_entities"')) {
      return Effect.succeed([{ legalEntityId: COMPANY, projectionToken: 'token-1' }]);
    }
    return Effect.succeed([]);
  });
  const database = { enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, executor };
  const candidates = makeDrizzleLegalEntityCandidates(database);
  const kinds = makeDrizzleAccessPrincipalKinds(database);
  const workloadBindings = makeDrizzleAccessWorkloadBindings(database);
  const repository = makeOperationalScopeRepository(
    { executor, identityReads: { candidates, workloadBindings } },
    FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
  );
  return { candidates, kinds, repository, statements, workloadBindings };
});

const transactionsOf = (statements: readonly string[]) =>
  statements.filter((statement) => statement === 'BEGIN').length;

it.effect('admits a workload with its kind and registered companies in the one transaction of its scope', () =>
  Effect.gen(function* workloadAdmission() {
    const { kinds, repository, statements, workloadBindings } = yield* scriptedAdmission('integration');
    yield* withAdmissionReads(
      Effect.gen(function* admission() {
        yield* repository.load(principal);
        expect(yield* kinds.readKind(query)).toStrictEqual(Option.some('integration'));
        const authority = yield* workloadBindings.readWorkloadAuthority(query);
        expect([...authority.activeCompanyIds]).toStrictEqual([COMPANY]);
        expect([...(authority.ownedCompanyIds ?? [])]).toStrictEqual([COMPANY]);
        expect([...authority.workloadKeys]).toStrictEqual(['commerce.storefront']);
      }),
    );
    expect(transactionsOf(statements)).toBe(1);
    expect(statements.some((statement) => statement.includes('from "core"."principals"'))).toBe(false);
    expect(statements.filter((statement) => statement.includes('"access_workload_bindings"'))).toHaveLength(1);
    // The transaction installs its scope once; the reads the admission hands it to do not install it again.
    expect(statements.filter((statement) => statement.includes('set_config'))).toHaveLength(1);
    expect(statements.at(-1)).toBe('COMMIT');
  }),
);

it.effect('admits a person with the candidate companies in the one transaction of the scope', () =>
  Effect.gen(function* personAdmission() {
    const { candidates, kinds, repository, statements } = yield* scriptedAdmission('human');
    yield* withAdmissionReads(
      Effect.gen(function* admission() {
        yield* repository.load(principal);
        expect(yield* kinds.readKind(query)).toStrictEqual(Option.some('human'));
        expect(yield* candidates.listCandidateIds(principal)).toStrictEqual({
          legalEntityIds: [COMPANY],
          projectionToken: 'token-1',
        });
      }),
    );
    expect(transactionsOf(statements)).toBe(1);
    expect(statements.some((statement) => statement.includes('"access_workload_bindings"'))).toBe(false);
    expect(statements.filter((statement) => statement.includes('set_config'))).toHaveLength(1);
    // The companies and the projection token are one statement.
    expect(statements.filter((statement) => statement.includes('"access_projection_tokens"'))).toHaveLength(1);
    expect(statements.filter((statement) => statement.includes('from "core"."legal_entities"'))).toHaveLength(1);
  }),
);

it.effect('asks again for another company, and keeps nothing outside an admission', () =>
  Effect.gen(function* boundedAnswers() {
    const { kinds, repository, statements, workloadBindings } = yield* scriptedAdmission('integration');
    yield* repository.load(principal);
    expect(statements.some((statement) => statement.includes('"access_workload_bindings"'))).toBe(false);
    yield* kinds.readKind(query);
    expect(transactionsOf(statements)).toBe(2);
    const { legalEntityId: _company, ...tenantScope } = principal;
    yield* withAdmissionReads(
      repository
        .load(principal)
        .pipe(Effect.andThen(Effect.exit(workloadBindings.readWorkloadAuthority({ ...query, scope: tenantScope })))),
    );
    // The scope's own transaction and a second one: the answer read for the company never serves the tenant's scope.
    expect(transactionsOf(statements)).toBe(4);
  }),
);
