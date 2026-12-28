import { randomUUID } from 'node:crypto';

import { SHARED_RUNTIME_IDENTITY } from '@app/core-runtime';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { hashPassword } from 'better-auth/crypto';
import { Effect, Redacted, Schema } from 'effect';

import { COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID as PORTAL_NAMESPACE } from '../../../../packages/commerce-customer-context-contracts/src/portal-session.ts';

import type { ExternalIdentityProviderConfigurationSchema } from '../../api/auth/external-identity-provider.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';

/**
 * The Shell's external identity provider deployment. The module that declares the Portal namespace in the active
 * composition supplies the provider and its verification endpoint, so the deployment names no provider origin.
 */
type CommerceDeployment = typeof ExternalIdentityProviderConfigurationSchema.Encoded;
type CustomerAdmin = Pick<AccessAdminCase, 'admin'>;

/*
 * A signed-in Retail customer of the composed Storefront API proof (#1418, #1420): a Commerce Portal account of its
 * own realm, its Principal Auth Binding in the Tenant, the capabilities of its portal role and a Retail profile bound
 * to it by the owner's own routines.
 */

export const PORTAL_TRUSTED_ORIGIN = 'https://shop.example.test';
/** The storefront origins the realm trusts and the world's Storefront application registers (E29 #1998, enrollment). */
export const STOREFRONT_ORIGINS = [PORTAL_TRUSTED_ORIGIN, 'https://shop.ontos.test', 'https://b2b.ontos.test'] as const;
/** Fresh per run, so no credential is written down. */
export const PORTAL_PASSWORD = `${randomUUID()}-${randomUUID()}`;
const VERIFY_OPERATION = 'commerce-portal-authentication.verify-external-authentication.v1';
const CATALOG_REVISION = 'retail-portal-permission-catalog.v1';
const OWNER_AUDIENCE = 'commerce-customer-context';

/** The Retail portal role's capabilities behind the published Storefront routes. */
const RETAIL_ROUTE_CAPABILITIES = [
  'billing-address.clear-default',
  'billing-address.set-default',
  'customer-change-commit.read',
  'customer-payment-term-entitlement.read',
  'customer-profile.read',
  'delivery-destination.clear-default',
  'delivery-destination.set-default',
  'portal-access-subjects.read',
  'retail-payment-term-preference.change',
  'saved-address-detail.personal.read',
  'saved-address-list.personal.read',
  'saved-address.add',
  'saved-address.defaults-read',
  'saved-address.list',
  'saved-address.read',
  'saved-address.remove',
  'saved-address.update',
].map((capability) => `commerce.customer-context.${capability}`);

/** The Counterparty portal role's capabilities behind the published Storefront routes. */
const COUNTERPARTY_ROUTE_CAPABILITIES = [
  'billing-address.clear-default',
  'billing-address.set-default',
  'customer-change-commit.read',
  'counterparty-access-invitation.create',
  'counterparty-access-invitation.read',
  'counterparty-access-invitation.resend',
  'counterparty-access-invitation.revoke',
  'counterparty-commerce-access.grant',
  'counterparty-commerce-access.list',
  'counterparty-commerce-access.revoke',
  'customer-payment-term-entitlement.read',
  'customer-payment-terms.change',
  'customer-profile.read',
  'delivery-destination.clear-default',
  'delivery-destination.set-default',
  'portal-counterparty-subjects.read',
  'saved-address-detail.personal.read',
  'saved-address-list.personal.read',
  'saved-address.add',
  'saved-address.defaults-read',
  'saved-address.list',
  'saved-address.read',
  'saved-address.remove',
  'saved-address.update',
].map((capability) => `commerce.customer-context.${capability}`);

/** One statement of fixture setup on the case database, as its admin. */
export const sqlOf = (accessCase: CustomerAdmin) => (statement: string) =>
  accessCase.admin.unsafe(statement).pipe(Effect.asVoid, Effect.orDie);

/**
 * What the case template does not grant the runtime role and the customer path needs, as the deployment grant scripts
 * do: the realm's own schema, and the trust routines an Action locks its access fence with.
 */
export const grantCustomerRuntimePrivileges = Effect.fn(function* grantRuntimePrivileges(accessCase: AccessAdminCase) {
  const sql = sqlOf(accessCase);
  yield* sql('grant usage on schema commerce_auth to ontos_runtime');
  yield* sql('grant select, insert, update, delete on all tables in schema commerce_auth to ontos_runtime');
  yield* sql('grant usage on schema trust to ontos_runtime');
  for (const { executableBy, signature } of SHELL_DATABASE_IDENTITY_ENROLLMENT.trustRoutines) {
    if (executableBy.includes(SHARED_RUNTIME_IDENTITY.role)) {
      yield* sql(`grant execute on function ${signature} to ontos_runtime`);
    }
  }
});

/** The realm configuration of the Customer Context process, and who may ask it about a session, per Tenant. */
export const portalRealmEnvironment = (input: {
  readonly databaseUrl: string;
  /** Where the realm's e-mail goes: a suite's own capture of the mail transport (`RESEND_API_URL`). */
  readonly mailEndpoint?: string | undefined;
  readonly origin: string;
  readonly workloads: readonly { readonly principalId: string; readonly tenantId: string }[];
}) => ({
  COMMERCE_PORTAL_AUTH_DATABASE_URL: input.databaseUrl,
  COMMERCE_PORTAL_AUTH_SECRET: 'commerce-storefront-composed-portal-secret-'.padEnd(64, 'p'),
  // The storefront origins of the browser journeys (the sign-in page's BFF presents the origin of its deployment).
  COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: STOREFRONT_ORIGINS.join(','),
  COMMERCE_PORTAL_AUTH_URL: input.origin,
  COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS: JSON.stringify({
    grants: input.workloads.map(({ principalId, tenantId }) => ({
      commerceAuthenticationNamespaceId: PORTAL_NAMESPACE,
      operation: VERIFY_OPERATION,
      receivingAudience: OWNER_AUDIENCE,
      tenantId,
      workloadAuthenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      workloadPrincipalId: principalId,
    })),
    providerEndpointAudience: OWNER_AUDIENCE,
  }),
  // Sign-in delivers no mail; the transport is a required operator value of the realm. A world that enrolls customers
  // points it at the suite's own capture of the mail transport.
  RESEND_API_KEY: 're_commerce_storefront_composed',
  RESEND_API_URL: input.mailEndpoint ?? 'https://127.0.0.1:9/emails',
  RESEND_FROM_EMAIL: 'no-reply@commerce.example.test',
});

/** A binding read names only the Portal namespace; customer admission also names a target audience. */
export const externalIdentityGrant = (
  operation: 'delegation-revalidate' | 'gateway-context' | 'read',
  principalId: string,
  tenantId: string,
  targetAudience: string = OWNER_AUDIENCE,
) => {
  const grant = {
    operation,
    receivingAudience: OWNER_AUDIENCE,
    targetAuthenticationNamespaceId: PORTAL_NAMESPACE,
    tenantId,
    workloadAuthenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    workloadPrincipalId: principalId,
  };
  return operation === 'read' ? grant : { ...grant, targetAudience };
};

/**
 * One operator grant of the service credential Customer Context presents to Core's identity API: an operation on the
 * Principal Auth Bindings of the Commerce Portal namespace, which names no target audience.
 */
export const coreIdentityGrant = (
  operation: 'activate' | 'read' | 'reserve' | 'resolve' | 'status',
  principalId: string,
  tenantId: string,
) => ({
  operation,
  receivingAudience: OWNER_AUDIENCE,
  targetAuthenticationNamespaceId: PORTAL_NAMESPACE,
  tenantId,
  workloadAuthenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  workloadPrincipalId: principalId,
});

/** The Shell's Commerce external-identity deployment, as an operator would configure it for this flow. */
export const externalIdentityDeployment = (input: {
  /** Further operator grants of the case, such as those of customer delegation. */
  readonly additionalGrants?: CommerceDeployment['grants'];
  readonly workloads: readonly { readonly principalId: string; readonly tenantId: string }[];
}): CommerceDeployment => ({
  attesterPrincipalId: randomUUID(),
  authenticationNamespaceId: PORTAL_NAMESPACE,
  grants: [
    ...input.workloads.map(({ principalId, tenantId }) =>
      externalIdentityGrant('gateway-context', principalId, tenantId),
    ),
    ...(input.additionalGrants ?? []),
  ],
  providerEndpointAudience: OWNER_AUDIENCE,
});

export const ResourceIdSchema = Schema.String.pipe(Schema.brand('ResourceId'));
const BoundSchema = Schema.Struct({ bindingRef: Schema.Struct({ resourceId: ResourceIdSchema }) });
const EnsuredSchema = Schema.Struct({ profileRef: Schema.Struct({ resourceId: ResourceIdSchema }) });

/** One owner routine under the scope the owner installs for it. */
const ownerRoutine = Effect.fn(function* ownerRoutine(
  accessCase: CustomerAdmin,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  call: string,
  /** Values of the call's `$1`, `$2`, ... placeholders, bound by the driver. */
  params: readonly unknown[] = [],
) {
  return yield* accessCase.admin
    .withTransaction(
      accessCase.admin
        .unsafe(
          `select set_config('ontos.tenant_id', '${scope.tenantId}', true),
                  set_config('ontos.legal_entity_id', '${scope.legalEntityId}', true)`,
        )
        .pipe(
          Effect.andThen(
            accessCase.admin.unsafe<{ readonly outcome: string; readonly payload: unknown }>(
              `select outcome, payload from commerce_customer_context.${call}`,
              params,
            ),
          ),
        ),
    )
    .pipe(Effect.orDie);
});

/** A Retail profile of a Party in the company, optionally bound to a customer by the owner's own routine. */
export const seedRetailProfile = Effect.fn(function* seedRetailProfile(
  accessCase: CustomerAdmin,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  actorPrincipalId: string,
  customer?: { readonly authBindingId: string; readonly principalId: string },
) {
  const { legalEntityId, tenantId } = scope;
  const partyId = randomUUID();
  const [ensured] = yield* ownerRoutine(
    accessCase,
    scope,
    `ensure_retail_profile('${tenantId}', '${legalEntityId}', '${partyId}', null, 'AUTHENTICATED', now(),
       'AUTHORIZED_ONBOARDING', '${randomUUID()}', '${actorPrincipalId}')`,
  );
  const profileId = Schema.decodeUnknownSync(EnsuredSchema)(ensured?.payload).profileRef.resourceId;
  if (customer === undefined) {
    return { bindingId: '', partyId, profileId };
  }
  const [bound] = yield* ownerRoutine(
    accessCase,
    scope,
    `mutate_retail_portal_binding('${tenantId}', '${legalEntityId}', '${profileId}', '${customer.principalId}',
       '${customer.authBindingId}', 'storefront-composed', null, null, 'BIND', now(), 'Composed proof',
       '${randomUUID()}', '${customer.principalId}')`,
  );
  return { bindingId: Schema.decodeUnknownSync(BoundSchema)(bound?.payload).bindingRef.resourceId, partyId, profileId };
});

/** Revokes exactly one atomic Retail Portal Permission of the binding through the owner's own routine. */
export const revokeRetailPermission = Effect.fn(function* revokeRetailPermission(
  accessCase: CustomerAdmin,
  input: {
    readonly actorPrincipalId: string;
    readonly bindingId: string;
    readonly legalEntityId: string;
    readonly permissionCode: 'retail.address_book.manage' | 'retail.profile.read';
    readonly tenantId: string;
  },
) {
  const [row] = yield* ownerRoutine(
    accessCase,
    input,
    `mutate_retail_portal_permission('${input.tenantId}', '${input.legalEntityId}', '${input.bindingId}',
       '${input.permissionCode}', 1, 1, 'REVOKE', '${CATALOG_REVISION}', 'Composed proof', '${randomUUID()}',
       '${input.actorPrincipalId}')`,
  );
  return row?.outcome;
});

/**
 * Grants one atomic Retail Portal Permission outside the Self-Service baseline to the ACTIVE binding of revision 1,
 * through the owner's own routine, as an administrator would.
 */
export const grantRetailPermission = Effect.fn(function* grantRetailPermission(
  accessCase: AccessAdminCase,
  input: {
    readonly actorPrincipalId: string;
    readonly bindingId: string;
    readonly legalEntityId: string;
    readonly permissionCode: 'retail.settings.payment_term_preference.manage';
    readonly tenantId: string;
  },
) {
  const [row] = yield* ownerRoutine(
    accessCase,
    input,
    `mutate_retail_portal_permission('${input.tenantId}', '${input.legalEntityId}', '${input.bindingId}',
       '${input.permissionCode}', 1, null, 'GRANT', '${CATALOG_REVISION}', 'Composed proof', '${randomUUID()}',
       '${input.actorPrincipalId}')`,
  );
  return row?.outcome;
});

/**
 * Makes a Retail profile hold one payment term through the owner's own persistence routine. No owner operation grants a
 * Retail profile a payment term, so this stands in for the staff process that will; it writes revision 2 over the
 * profile's first payment terms revision.
 */
export const seedRetailPaymentTerm = Effect.fn(function* seedRetailPaymentTerm(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  input: {
    readonly actorPrincipalId: string;
    readonly effectiveFrom: string;
    readonly paymentTermRef: Schema.JsonObject;
    readonly profileId: string;
    readonly semanticRevisionId: string;
  },
) {
  const { legalEntityId, tenantId } = scope;
  const state = {
    entitlements: [
      {
        effectiveFrom: input.effectiveFrom,
        entitlementRef: {
          moduleId: 'commerce.customer-context',
          resourceId: randomUUID(),
          resourceType: 'commerce.customer-context.customer-payment-term-entitlement',
          tenantId,
        },
        originalEffectiveTo: null,
        paymentTermRef: input.paymentTermRef,
        semanticRevisionId: input.semanticRevisionId,
        status: 'ACTIVE',
      },
    ],
    preferences: [],
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: input.profileId,
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId,
    },
    revision: 2,
  };
  const persisted = JSON.stringify({
    actionInvocationId: randomUUID(),
    changed: true,
    counterpartyResourceId: null,
    expectedRevision: 1,
    principalId: input.actorPrincipalId,
    profileKind: 'RETAIL',
    profileResourceId: input.profileId,
    reason: 'Composed proof',
    state,
  });
  const [row] = yield* ownerRoutine(accessCase, scope, 'persist_customer_payment_terms($1, $2, $3::jsonb)', [
    tenantId,
    legalEntityId,
    persisted,
  ]);
  return row?.outcome;
});

/** Revokes the person's ACTIVE binding to the profile through the owner's own routine. */
export const revokeRetailBinding = Effect.fn(function* revokeRetailBinding(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  profileId: string,
  customer: { readonly authBindingId: string; readonly principalId: string },
) {
  const [row] = yield* ownerRoutine(
    accessCase,
    scope,
    `mutate_retail_portal_binding('${scope.tenantId}', '${scope.legalEntityId}', '${profileId}',
       '${customer.principalId}', '${customer.authBindingId}', 'storefront-composed', 'ACTIVE', 1, 'REVOKE', now(),
       'Composed proof', '${randomUUID()}', '${customer.principalId}')`,
  );
  return row?.outcome;
});

/** Recovers the person's REVOKED binding of revision 2 through the owner's own routine; it restores no Permission. */
export const recoverRetailBinding = Effect.fn(function* recoverRetailBinding(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  profileId: string,
  customer: { readonly authBindingId: string; readonly principalId: string },
) {
  const [row] = yield* ownerRoutine(
    accessCase,
    scope,
    `mutate_retail_portal_binding('${scope.tenantId}', '${scope.legalEntityId}', '${profileId}',
       '${customer.principalId}', '${customer.authBindingId}', 'storefront-composed', 'REVOKED', 2, 'RECOVER', now(),
       'Composed proof', '${randomUUID()}', '${customer.principalId}')`,
  );
  return row?.outcome;
});

/** Opens a reconciliation case over two Retail profiles of the company through the owner's own routine (#327). */
export const openRetailReconciliation = Effect.fn(function* openRetailReconciliation(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  profiles: readonly [{ readonly partyId: string; readonly profileId: string }, { readonly profileId: string }],
  actorPrincipalId: string,
) {
  const { legalEntityId, tenantId } = scope;
  const [first, second] = profiles;
  const subject = JSON.stringify({
    kind: 'RETAIL',
    partyRef: { moduleId: 'party.registry', resourceId: first.partyId, resourceType: 'party.registry.party', tenantId },
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  });
  const evidence = JSON.stringify({
    decisionRef: 'storefront-composed',
    evidenceKind: 'AUTHORIZED_OPERATOR_DECISION',
    observedAt: '2026-11-29T00:00:00.000Z',
    policyVersion: 'v1',
  });
  const [row] = yield* ownerRoutine(
    accessCase,
    scope,
    `open_profile_reconciliation('${tenantId}', '${legalEntityId}',
       array['${first.profileId}', '${second.profileId}']::uuid[], 'storefront-composed-collision',
       'CREATE_COLLISION', '${subject}'::jsonb, '${evidence}'::jsonb, now(), 'Composed proof', '${randomUUID()}',
       '${actorPrincipalId}')`,
  );
  return row?.outcome;
});

/** One Commerce Portal account with its Principal and Auth Binding in the Tenant, with no access yet. */
export const seedPortalIdentity = Effect.fn(function* seedPortalIdentity(
  accessCase: CustomerAdmin,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
) {
  const sql = sqlOf(accessCase);
  const userId = `customer-${randomUUID()}`;
  const email = `${userId}@example.test`;
  const principalId = randomUUID();
  const authBindingId = randomUUID();
  const passwordHash = yield* Effect.promise(async () => await hashPassword(PORTAL_PASSWORD));
  yield* sql(
    `insert into commerce_auth."user" (id, name, email, email_verified)
     values ('${userId}', 'Composed customer', '${email}', true)`,
  );
  yield* sql(
    `insert into commerce_auth.account (id, account_id, provider_id, user_id, password, updated_at)
     values ('${randomUUID()}', '${userId}', 'credential', '${userId}', '${passwordHash}', now())`,
  );
  yield* sql(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
     values ('${principalId}', '${scope.tenantId}', 'human', 'D24 customer', 'active')`,
  );
  yield* sql(
    `insert into core.principal_auth_bindings
       (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type,
        provider_subject_id, status)
     values ('${authBindingId}', '${scope.tenantId}', '${principalId}', '${PORTAL_NAMESPACE}', 'better-auth', 'user',
             '${userId}', 'active')`,
  );
  return { authBindingId, email, principalId };
});

export const grantPortalCapabilities = Effect.fn(function* grantPortalCapabilities(
  accessCase: AccessAdminCase,
  input: {
    readonly capabilityKeys: readonly string[];
    readonly companies: readonly [string, ...string[]];
    readonly principalId: string;
    readonly tenantId: string;
    readonly withoutRun?: readonly string[];
  },
) {
  yield* grantTestTenantRoleAccess({
    adminConnectionString: Redacted.make(accessCase.databases.admin.connectionString),
    assignmentScope: 'companies',
    holders: [
      {
        capabilityKeys: input.capabilityKeys,
        principalId: input.principalId,
        withoutRun: input.withoutRun ?? [],
      },
    ],
    legalEntityIds: input.companies,
    spiceDb: yield* loadSpiceDbConfig().pipe(Effect.orDie),
    tenantId: input.tenantId,
    // Core writes the Tenant's access intent through the shared runtime login, never an administrative one.
    writerConnectionString: Redacted.make(accessCase.databases.runtime.connectionString),
  });
});

/**
 * One portal account with the Retail portal capabilities in the named companies, bound to no profile yet. Sign-in
 * happens later, through the realm's own route.
 */
export const seedPortalAccount = Effect.fn(function* seedPortalAccount(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  companies: readonly string[] = accessCase.companies,
  /** Capabilities of the role that the account may propose but not run. */
  withoutRun: readonly string[] = [],
) {
  const account = yield* seedPortalIdentity(accessCase, scope);
  const [first = scope.legalEntityId, ...others] = companies;
  yield* grantPortalCapabilities(accessCase, {
    capabilityKeys: RETAIL_ROUTE_CAPABILITIES,
    companies: [first, ...others],
    principalId: account.principalId,
    tenantId: scope.tenantId,
    withoutRun,
  });
  return account;
});

/** One portal account with the Counterparty portal capabilities in the company, holding no Counterparty grant yet. */
export const seedCounterpartyRepresentative = Effect.fn(function* seedCounterpartyRepresentative(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
) {
  const account = yield* seedPortalIdentity(accessCase, scope);
  yield* grantPortalCapabilities(accessCase, {
    capabilityKeys: COUNTERPARTY_ROUTE_CAPABILITIES,
    companies: [scope.legalEntityId],
    principalId: account.principalId,
    tenantId: scope.tenantId,
  });
  return account;
});

/** A Counterparty purchasing profile of the company, made by the owner's own routine. */
export const seedCounterpartyProfile = Effect.fn(function* seedCounterpartyProfile(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  actorPrincipalId: string,
) {
  const counterpartyId = randomUUID();
  const [ensured] = yield* ownerRoutine(
    accessCase,
    scope,
    `ensure_counterparty_profile('${scope.tenantId}', '${scope.legalEntityId}', '${counterpartyId}', '1',
       '${randomUUID()}', '1', now(), 'AUTHORIZED_ONBOARDING', '${randomUUID()}', '${actorPrincipalId}')`,
  );
  const profileId = Schema.decodeUnknownSync(EnsuredSchema)(ensured?.payload).profileRef.resourceId;
  return { counterpartyId, profileId };
});

/** One ACTIVE Counterparty Commerce Access grant, written by the owner's own routine. */
export const grantCounterpartyPermission = Effect.fn(function* grantCounterpartyPermission(
  accessCase: AccessAdminCase,
  input: {
    readonly actorPrincipalId: string;
    readonly counterpartyId: string;
    readonly legalEntityId: string;
    readonly permissionCode: string;
    readonly principalId: string;
    /** Omitted for a Counterparty-wide grant. */
    readonly storefrontId?: string;
    readonly tenantId: string;
  },
) {
  const storefront = input.storefrontId === undefined ? 'null' : `'${input.storefrontId}'`;
  yield* accessCase.admin
    .withTransaction(
      accessCase.admin
        .unsafe(
          `select set_config('ontos.tenant_id', '${input.tenantId}', true),
                  set_config('ontos.legal_entity_id', '${input.legalEntityId}', true)`,
        )
        .pipe(
          Effect.andThen(
            accessCase.admin.unsafe(
              `select operation_outcome from commerce_customer_context.grant_access(
                 '${input.tenantId}', '${input.legalEntityId}', '${input.counterpartyId}', '${input.principalId}',
                 '${input.permissionCode}', ${storefront}, '${input.actorPrincipalId}', '${randomUUID()}',
                 'Composed proof', true)`,
            ),
          ),
        ),
    )
    .pipe(Effect.orDie);
});

/** Opens a reconciliation case over two Counterparty profiles through the owner's own routine (#327). */
export const openCounterpartyReconciliation = Effect.fn(function* openCounterpartyReconciliation(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  profiles: readonly [{ readonly counterpartyId: string; readonly profileId: string }, { readonly profileId: string }],
  actorPrincipalId: string,
) {
  const { legalEntityId, tenantId } = scope;
  const [first, second] = profiles;
  const subject = JSON.stringify({
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: first.counterpartyId,
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    kind: 'COUNTERPARTY',
  });
  const evidence = JSON.stringify({
    decisionRef: 'storefront-composed',
    evidenceKind: 'AUTHORIZED_OPERATOR_DECISION',
    observedAt: '2026-11-29T00:00:00.000Z',
    policyVersion: 'v1',
  });
  const [row] = yield* ownerRoutine(
    accessCase,
    scope,
    `open_profile_reconciliation('${tenantId}', '${legalEntityId}',
       array['${first.profileId}', '${second.profileId}']::uuid[], 'storefront-composed-counterparty',
       'CREATE_COLLISION', '${subject}'::jsonb, '${evidence}'::jsonb, now(), 'Composed proof', '${randomUUID()}',
       '${actorPrincipalId}')`,
  );
  return row?.outcome;
});

/** A portal account bound to one Retail profile of the company. */
export const seedPortalCustomer = Effect.fn(function* seedPortalCustomer(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
) {
  const account = yield* seedPortalAccount(accessCase, scope);
  const profile = yield* seedRetailProfile(accessCase, scope, account.principalId, account);
  return { ...account, ...profile };
});
