import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
/*
 * The customer's portal access of the composed Cart journeys, assigned the way production assigns it (E29, #1906, #2113):
 * Customer Context's own services (the bind of a Retail Portal profile and the Counterparty Commerce Access grant and
 * revoke) run over Core's real portal writes in one scoped transaction, so Core itself assigns the roles the owners declare
 * in their contracts packages. The world's capabilities are then READ back from Core's access tables, never granted.
 *
 * SUBSTITUTED: the transport. The owner's Actions are run as in-process services over the runtime database login, not as
 * HTTP calls of the Storefront workload and the administrator through the Shell; the tenant's access scopes and release are
 * written the way production bootstrap writes them (`ensureAccessInstallation`).
 */
import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { BindRetailPortalProfilePayloadSchema } from '../../../../verticals/commerce-customer-context/shared/actions/bind-retail-portal-profile.ts';
import {
  bindRetailPortalProfileForScope,
  grantCounterpartyAccessForScope,
  revokeCounterpartyAccessForScope,
  revokeRetailPortalProfileBindingForScope,
} from '../../../../verticals/commerce-customer-context/tests/support/cart-world-owner-services.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { withTrustedClock } from '@app/core-runtime/testing/reads';
import { grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';

class RealRolesCoreDatabase extends Context.Service<
  RealRolesCoreDatabase,
  TestDatabaseFromClient<typeof coreRelations>
>()('@app/shell-super-app/tests/support/commerce-storefront-real-roles/RealRolesCoreDatabase') {}

interface Holder {
  readonly authBindingId: string;
  readonly principalId: string;
}

interface CompanyScope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

const ownerTransaction = Effect.fn(function* ownerTransaction<Value, Failure, Requirements>(
  accessCase: AccessAdminCase,
  scope: OperationalScope,
  run: (
    scoped: Effect.Success<ReturnType<typeof installOperationalScope>>,
  ) => Effect.Effect<Value, Failure, Requirements>,
) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(accessCase.databases.runtime.connectionString) }).pipe(
      Layer.provide(Reactivity.layer),
    ),
  ).pipe(Effect.map((built) => Context.get(built, PgClient.PgClient)));
  const database = yield* Layer.build(layerTestDatabaseFromClient(RealRolesCoreDatabase, client, coreRelations)).pipe(
    Effect.map((built) => Context.get(built, RealRolesCoreDatabase)),
  );
  return yield* database.transaction((transaction) =>
    installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT).pipe(
      Effect.flatMap(run),
      withTrustedClock(transaction),
    ),
  );
});

/** One owner transaction under the scope an Action of the person runs in, with the runtime database login. */
const inOwnerTransaction = <Value, Failure, Requirements>(
  accessCase: AccessAdminCase,
  scope: OperationalScope,
  run: (
    scoped: Effect.Success<ReturnType<typeof installOperationalScope>>,
  ) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.scoped(ownerTransaction(accessCase, scope, run)).pipe(Effect.orDie);

const sessionScope = (company: CompanyScope, holder: Holder): OperationalScope => ({
  authBindingId: holder.authBindingId,
  authContextRef: `session:real-roles:${randomUUID()}`,
  authMethod: 'session',
  correlationId: randomUUID(),
  legalEntityId: company.legalEntityId,
  principalId: holder.principalId,
  tenantId: company.tenantId,
});

/**
 * The tenant's access scopes, memberships table and release, written the way production bootstrap writes them. The one
 * holder named here holds a role of NO capability: nothing is granted to any customer by it.
 */
export const ensureAccessInstallation = Effect.fn(function* ensureAccessInstallation(
  accessCase: AccessAdminCase,
  input: {
    readonly companies: readonly [string, ...string[]];
    readonly principalId: string;
    readonly tenantId: string;
  },
) {
  yield* grantTestTenantRoleAccess({
    adminConnectionString: Redacted.make(accessCase.databases.admin.connectionString),
    assignmentScope: 'companies',
    holders: [{ capabilityKeys: [], principalId: input.principalId, withoutRun: [] }],
    legalEntityIds: input.companies,
    spiceDb: yield* loadSpiceDbConfig().pipe(Effect.orDie),
    tenantId: input.tenantId,
    writerConnectionString: Redacted.make(accessCase.databases.runtime.connectionString),
  });
});

/**
 * What an owner Action's post-attempt hook does once the portal access committed: Core's single writer reconciles the
 * tenant into the authorization engine, so the person is admitted at once (`reconcileAccessPortalAfterAttempt`).
 */
export const projectCommittedAccess = Effect.fn(function* projectCommittedAccess(
  accessCase: AccessAdminCase,
  tenantId: string,
) {
  const [first = '', ...others] = accessCase.companies;
  yield* ensureAccessInstallation(accessCase, {
    companies: [first, ...others],
    principalId: (yield* accessCase.scopeFor('member')).principalId,
    tenantId,
  });
});

const REASON = 'Composed proof';
/** Deterministic instants of the two activations, both in the past of every run. */
const ACTIVATED_AT = '2026-12-01T00:00:00.000Z';
const REVOKED_AT = '2026-12-02T00:00:00.000Z';

const bindingPayload = (
  company: CompanyScope,
  input: {
    readonly effectiveAt: string;
    readonly expected?: { readonly revision: number; readonly state: 'ACTIVE' | 'REVOKED' };
    readonly principalId: string;
    readonly profileId: string;
  },
) =>
  Schema.decodeUnknownSync(BindRetailPortalProfilePayloadSchema)({
    effectiveAt: input.effectiveAt,
    enrollmentEvidenceRef: 'storefront-composed',
    expectedRevision: input.expected?.revision ?? null,
    expectedState: input.expected?.state ?? null,
    principalRef: {
      moduleId: 'core.identity',
      resourceId: input.principalId,
      resourceType: 'core.identity.principal',
      tenantId: company.tenantId,
    },
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: input.profileId,
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId: company.tenantId,
    },
    reason: REASON,
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: company.legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId: company.tenantId,
    },
  });

/** The person's activation of its Retail Portal binding, with the roles Core assigns for it (revision 1). */
export const activateRetailBinding = Effect.fn(function* activateRetailBinding(
  accessCase: AccessAdminCase,
  company: CompanyScope,
  profileId: string,
  customer: Holder,
) {
  const scope = sessionScope(company, customer);
  const committed = yield* inOwnerTransaction(accessCase, scope, (transaction) =>
    bindRetailPortalProfileForScope(
      transaction,
      { ...scope, authBindingId: customer.authBindingId, legalEntityId: company.legalEntityId },
      bindingPayload(company, { effectiveAt: ACTIVATED_AT, principalId: customer.principalId, profileId }),
      randomUUID(),
    ),
  );
  yield* projectCommittedAccess(accessCase, company.tenantId);
  return committed;
});

/** The person's revocation of the activation of revision 1, which ends exactly the roles that activation held. */
export const revokeRetailActivation = Effect.fn(function* revokeRetailActivation(
  accessCase: AccessAdminCase,
  company: CompanyScope,
  profileId: string,
  customer: Holder,
) {
  const scope = sessionScope(company, customer);
  const committed = yield* inOwnerTransaction(accessCase, scope, (transaction) =>
    revokeRetailPortalProfileBindingForScope(
      transaction,
      { ...scope, authBindingId: customer.authBindingId, legalEntityId: company.legalEntityId },
      bindingPayload(company, {
        effectiveAt: REVOKED_AT,
        expected: { revision: 1, state: 'ACTIVE' },
        principalId: customer.principalId,
        profileId,
      }),
      randomUUID(),
    ),
  );
  yield* projectCommittedAccess(accessCase, company.tenantId);
  return committed;
});

const counterpartyRefOf = (tenantId: string, counterpartyId: string) =>
  ({
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  }) as const;

const PermissionCodeSchema = Schema.Literals([
  'counterparty.cart.read',
  'counterparty.profile.read',
  'counterparty.purchase.prepare',
]);
type PermissionCode = typeof PermissionCodeSchema.Type;

/** One ACTIVE Counterparty Commerce Access grant by the administrator, with the roles Core assigns the grantee for it. */
export const grantBuyerPermission = Effect.fn(function* grantBuyerPermission(
  accessCase: AccessAdminCase,
  company: CompanyScope,
  input: {
    readonly administrator: Holder;
    readonly counterpartyId: string;
    readonly permissionCode: PermissionCode;
    readonly principalId: string;
  },
) {
  const scope = sessionScope(company, input.administrator);
  const committed = yield* inOwnerTransaction(accessCase, scope, (transaction) =>
    grantCounterpartyAccessForScope(transaction, scope, {
      actionInvocationId: randomUUID(),
      actor: { principalId: input.administrator.principalId, tenantId: company.tenantId },
      counterpartyRef: counterpartyRefOf(company.tenantId, input.counterpartyId),
      legalEntityId: company.legalEntityId,
      permission: input.permissionCode,
      reason: REASON,
      recipient: { principalId: input.principalId, tenantId: company.tenantId },
      scope: { kind: 'counterparty' },
    }),
  );
  yield* projectCommittedAccess(accessCase, company.tenantId);
  return committed;
});

/** The administrator's revocation of one Buyer's permission, which ends the roles the grant row held. */
export const revokeBuyerPermission = Effect.fn(function* revokeBuyerPermission(
  accessCase: AccessAdminCase,
  company: CompanyScope,
  input: {
    readonly administrator: Holder;
    readonly counterpartyId: string;
    readonly permissionCode: PermissionCode;
    readonly principalId: string;
  },
) {
  const scope = sessionScope(company, input.administrator);
  const committed = yield* inOwnerTransaction(accessCase, scope, (transaction) =>
    revokeCounterpartyAccessForScope(transaction, scope, {
      actionInvocationId: randomUUID(),
      actor: { principalId: input.administrator.principalId, tenantId: company.tenantId },
      counterpartyRef: counterpartyRefOf(company.tenantId, input.counterpartyId),
      legalEntityId: company.legalEntityId,
      permission: input.permissionCode,
      reason: REASON,
      recipient: { principalId: input.principalId, tenantId: company.tenantId },
      scope: { kind: 'counterparty' },
    }),
  );
  yield* projectCommittedAccess(accessCase, company.tenantId);
  return committed;
});

/**
 * The portal roles Core holds for the person now, by role key and company: read from Core's access tables, the evidence
 * that the assignment is real. An ended assignment is not listed.
 */
export const assignedPortalRoles = Effect.fn(function* assignedPortalRoles(
  accessCase: AccessAdminCase,
  principalId: string,
) {
  const rows = yield* accessCase.admin
    .unsafe<{ readonly legal_entity_id: string | null; readonly role_key: string }>(
      `select r.template_key as role_key, s.legal_entity_id
         from core.access_assignments a
         join core.access_role_revisions r
           on r.tenant_id = a.tenant_id and r.role_id = a.role_id and r.role_revision_id = a.role_revision_id
         join core.access_scopes s on s.tenant_id = a.tenant_id and s.scope_id = a.scope_id
        where a.principal_id = '${principalId}' and a.status = 'active' and r.template_key is not null
        order by r.template_key, s.legal_entity_id`,
    )
    .pipe(Effect.orDie);
  return rows.map(({ legal_entity_id, role_key }) => ({ legalEntityId: legal_entity_id, roleKey: role_key }));
});
