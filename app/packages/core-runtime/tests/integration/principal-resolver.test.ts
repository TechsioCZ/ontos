import { and, eq, inArray } from 'drizzle-orm';
import { DateTime, Effect, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { makePrincipalResolver } from '../../src/auth/principal-resolver.ts';
import type { PrincipalResolutionError } from '../../src/auth/principal-resolver-errors.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import { auditEvents, principalAuthBindings, principals, tenants } from '../../src/db/schema.ts';

const tenantOne = '10000000-0000-4000-8000-000000000001';
const tenantTwo = '10000000-0000-4000-8000-000000000002';
const principalOne = '20000000-0000-4000-8000-000000000001';
const principalTwo = '20000000-0000-4000-8000-000000000002';
const commercePrincipal = '20000000-0000-4000-8000-000000000003';
const apiKeyBinding = '30000000-0000-4000-8000-000000000001';
const subject = 'better-auth-integration-subject';
const apiKeySubject = 'better-auth-integration-api-key';
const staffAuthenticationNamespaceId = 'test.staff.better-auth.v1';
const commerceAuthenticationNamespaceId = 'test.commerce.identity.v1';

it.live('lists and selects multiple tenant-scoped principals and fails closed after access changes', () =>
  Effect.gen(function* principalResolverIntegration() {
    const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
    const { admin } = yield* loadDatabaseConnectionPair();
    const { executor: cleanupExecutor } = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
    const { executor: database } = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
    const resolver = makePrincipalResolver(
      { executor: database },
      { authenticationNamespaceId: staffAuthenticationNamespaceId },
    );
    const cleanup = Effect.gen(function* cleanPrincipalResolverFixtures() {
      // A rejected request of a disabled principal leaves its audited denial ahead of the binding.
      yield* cleanupExecutor.delete(auditEvents).where(inArray(auditEvents.tenantId, [tenantOne, tenantTwo]));
      yield* database.delete(principalAuthBindings).where(eq(principalAuthBindings.providerSubjectId, subject));
      yield* database.delete(principalAuthBindings).where(eq(principalAuthBindings.providerSubjectId, apiKeySubject));
      yield* database
        .delete(principals)
        .where(and(eq(principals.principalId, principalOne), eq(principals.tenantId, tenantOne)));
      yield* database
        .delete(principals)
        .where(and(eq(principals.principalId, principalTwo), eq(principals.tenantId, tenantTwo)));
      yield* database
        .delete(principals)
        .where(and(eq(principals.principalId, commercePrincipal), eq(principals.tenantId, tenantOne)));
      yield* database.delete(tenants).where(eq(tenants.tenantId, tenantOne));
      yield* database.delete(tenants).where(eq(tenants.tenantId, tenantTwo));
    });

    yield* Effect.acquireRelease(cleanup, () => cleanup.pipe(Effect.orDie));
    yield* database.insert(tenants).values([
      {
        defaultLocale: 'en',
        name: 'Resolver tenant one',
        slug: 'resolver-tenant-one',
        status: 'active',
        tenantId: tenantOne,
      },
      {
        defaultLocale: 'en',
        name: 'Resolver tenant two',
        slug: 'resolver-tenant-two',
        status: 'active',
        tenantId: tenantTwo,
      },
    ]);
    yield* database.insert(principals).values([
      {
        displayName: 'Resolver principal one',
        kind: 'human',
        principalId: principalOne,
        status: 'active',
        tenantId: tenantOne,
      },
      {
        displayName: 'Resolver principal two',
        kind: 'human',
        principalId: principalTwo,
        status: 'active',
        tenantId: tenantTwo,
      },
      {
        displayName: 'Resolver Commerce principal',
        kind: 'human',
        principalId: commercePrincipal,
        status: 'active',
        tenantId: tenantOne,
      },
    ]);
    yield* database.insert(principalAuthBindings).values([
      {
        authenticationNamespaceId: staffAuthenticationNamespaceId,
        principalId: principalOne,
        provider: 'better_auth',
        providerSubjectId: subject,
        status: 'active',
        subjectType: 'user',
        tenantId: tenantOne,
      },
      {
        authenticationNamespaceId: staffAuthenticationNamespaceId,
        principalId: principalTwo,
        provider: 'better_auth',
        providerSubjectId: subject,
        status: 'active',
        subjectType: 'user',
        tenantId: tenantTwo,
      },
      {
        authenticationNamespaceId: commerceAuthenticationNamespaceId,
        principalId: commercePrincipal,
        provider: 'better_auth',
        providerSubjectId: subject,
        status: 'active',
        subjectType: 'user',
        tenantId: tenantOne,
      },
      {
        authenticationNamespaceId: staffAuthenticationNamespaceId,
        principalAuthBindingId: apiKeyBinding,
        principalId: principalOne,
        provider: 'better_auth',
        providerSubjectId: apiKeySubject,
        status: 'disabled',
        subjectType: 'api_key',
        tenantId: tenantOne,
      },
    ]);

    expect(yield* resolver.listAvailableTenants(subject)).toEqual([
      { name: 'Resolver tenant one', tenantId: tenantOne },
      { name: 'Resolver tenant two', tenantId: tenantTwo },
    ]);
    const resolvedOne = yield* resolver.resolveBetterAuthUserForTenant(subject, tenantOne);
    const resolvedTwo = yield* resolver.resolveBetterAuthUserForTenant(subject, tenantTwo);
    expect(resolvedOne.principalId).toBe(principalOne);
    expect(resolvedTwo.principalId).toBe(principalTwo);
    const foreignResolution = yield* Effect.flip(
      resolver.resolveBetterAuthUserForTenant('foreign-better-auth-subject', tenantOne),
    );
    expect(Predicate.isTagged(foreignResolution, 'PrincipalBindingMissingError')).toBe(true);
    const disabledApiKeyResolution = yield* Effect.flip(
      resolver.resolveApiKeyBindingSubject({
        authBindingId: apiKeyBinding,
        principalId: principalOne,
        tenantId: tenantOne,
      }),
    );
    expect(Predicate.isTagged(disabledApiKeyResolution, 'PrincipalBindingInactiveError')).toBe(true);

    yield* database
      .update(principalAuthBindings)
      .set({
        revokedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-07T00:00:00.000Z')),
        status: 'revoked',
      })
      .where(
        and(
          eq(principalAuthBindings.tenantId, tenantOne),
          eq(principalAuthBindings.authenticationNamespaceId, staffAuthenticationNamespaceId),
        ),
      );
    expect(yield* resolver.listAvailableTenants(subject)).toEqual([
      { name: 'Resolver tenant two', tenantId: tenantTwo },
    ]);
    const revokedResolution = yield* Effect.flip(resolver.resolveBetterAuthUserForTenant(subject, tenantOne));
    expect(Predicate.isTagged(revokedResolution, 'PrincipalBindingInactiveError')).toBe(true);

    yield* database
      .update(principalAuthBindings)
      .set({ revokedAt: null, status: 'active' })
      .where(
        and(
          eq(principalAuthBindings.tenantId, tenantOne),
          eq(principalAuthBindings.authenticationNamespaceId, staffAuthenticationNamespaceId),
        ),
      );
    yield* database.update(principals).set({ status: 'disabled' }).where(eq(principals.principalId, principalOne));
    const inactivePrincipal = yield* Effect.flip(resolver.resolveBetterAuthUserForTenant(subject, tenantOne));
    expect(Predicate.isTagged(inactivePrincipal, 'PrincipalInactiveError')).toBe(true);
    expect(
      yield* database
        .select({ eventType: auditEvents.eventType, outcomeCode: auditEvents.outcomeCode })
        .from(auditEvents)
        .where(and(eq(auditEvents.tenantId, tenantOne), eq(auditEvents.principalId, principalOne))),
    ).toEqual([{ eventType: 'authn.rejected', outcomeCode: 'principal_inactive' }]);

    yield* database.update(principals).set({ status: 'active' }).where(eq(principals.principalId, principalOne));
    yield* database.update(tenants).set({ status: 'suspended' }).where(eq(tenants.tenantId, tenantOne));
    const inactiveTenant = yield* Effect.flip(resolver.resolveBetterAuthUserForTenant(subject, tenantOne));
    expect(Predicate.isTagged(inactiveTenant, 'TenantInactiveError')).toBe(true);
  }),
);

const delegationTenant = '10000000-0000-4000-8000-000000000011';
const delegationCustomer = '20000000-0000-4000-8000-000000000011';
const delegationService = '20000000-0000-4000-8000-000000000012';
const customerBinding = '30000000-0000-4000-8000-000000000011';
const serviceBinding = '30000000-0000-4000-8000-000000000012';
const customerSubject = 'delegation-integration-customer';
const serviceKey = 'delegation-integration-key';

const refusalOf = <Value>(lookup: Effect.Effect<Value, PrincipalResolutionError>) =>
  lookup.pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
  );

/** The two exact lookups customer delegation rests on, over the runtime role's own rows. */
it.live('resolves an exact external user binding and a service Principal’s keys only while all are Current', () =>
  Effect.gen(function* delegationLookups() {
    const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
    const { executor: database } = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
    const resolver = makePrincipalResolver(
      { executor: database },
      { authenticationNamespaceId: staffAuthenticationNamespaceId },
    );
    const cleanup = Effect.gen(function* cleanDelegationFixtures() {
      yield* database.delete(principalAuthBindings).where(eq(principalAuthBindings.tenantId, delegationTenant));
      yield* database.delete(principals).where(eq(principals.tenantId, delegationTenant));
      yield* database.delete(tenants).where(eq(tenants.tenantId, delegationTenant));
    });
    yield* Effect.acquireRelease(cleanup, () => cleanup.pipe(Effect.orDie));
    yield* database.insert(tenants).values({
      defaultLocale: 'en',
      name: 'Delegation resolver tenant',
      slug: 'delegation-resolver-tenant',
      status: 'active',
      tenantId: delegationTenant,
    });
    yield* database.insert(principals).values([
      {
        displayName: 'Delegation customer',
        kind: 'human',
        principalId: delegationCustomer,
        status: 'active',
        tenantId: delegationTenant,
      },
      {
        displayName: 'Delegation service',
        kind: 'service',
        principalId: delegationService,
        status: 'active',
        tenantId: delegationTenant,
      },
    ]);
    yield* database.insert(principalAuthBindings).values([
      {
        authenticationNamespaceId: commerceAuthenticationNamespaceId,
        principalAuthBindingId: customerBinding,
        principalId: delegationCustomer,
        provider: 'better-auth',
        providerSubjectId: customerSubject,
        status: 'active',
        subjectType: 'user',
        tenantId: delegationTenant,
      },
      {
        authenticationNamespaceId: staffAuthenticationNamespaceId,
        principalAuthBindingId: serviceBinding,
        principalId: delegationService,
        provider: 'better_auth',
        providerSubjectId: serviceKey,
        status: 'active',
        subjectType: 'api_key',
        tenantId: delegationTenant,
      },
    ]);

    const customer = {
      authBindingId: customerBinding,
      authenticationNamespaceId: commerceAuthenticationNamespaceId,
      principalId: delegationCustomer,
      tenantId: delegationTenant,
    };
    const service = { principalId: delegationService, tenantId: delegationTenant };
    expect(yield* resolver.resolveExternalUserBindingSubject(customer)).toBe(customerSubject);
    expect(yield* resolver.resolveServicePrincipalApiKeys(service)).toStrictEqual([
      { authBindingId: serviceBinding, providerKeyId: serviceKey },
    ]);
    for (const other of [
      { ...customer, authenticationNamespaceId: staffAuthenticationNamespaceId },
      { ...customer, principalId: delegationService },
      { ...customer, tenantId: tenantTwo },
    ]) {
      expect(yield* refusalOf(resolver.resolveExternalUserBindingSubject(other))).toBe('PrincipalBindingMissingError');
    }
    expect(
      yield* refusalOf(resolver.resolveExternalUserBindingSubject({ ...customer, authBindingId: serviceBinding })),
    ).toBe('PrincipalBindingInactiveError');
    // A person is no service Principal, whatever namespace is asked.
    expect(
      yield* refusalOf(resolver.resolveServicePrincipalApiKeys({ ...service, principalId: delegationCustomer })),
    ).toBe('PrincipalBindingMissingError');

    // The Principal kind decides, not which bindings it holds: a person with an API key and a service with a user
    // binding are both refused.
    yield* database.insert(principalAuthBindings).values([
      {
        authenticationNamespaceId: staffAuthenticationNamespaceId,
        principalId: delegationCustomer,
        provider: 'better_auth',
        providerSubjectId: `${serviceKey}-of-a-person`,
        status: 'active',
        subjectType: 'api_key',
        tenantId: delegationTenant,
      },
    ]);
    expect(
      yield* refusalOf(resolver.resolveServicePrincipalApiKeys({ ...service, principalId: delegationCustomer })),
    ).not.toBe('PrincipalBindingMissingError');

    const bothRefuse = Effect.fn(function* bothRefuse(reason: string) {
      expect(yield* refusalOf(resolver.resolveExternalUserBindingSubject(customer))).toBe(reason);
      expect(yield* refusalOf(resolver.resolveServicePrincipalApiKeys(service))).toBe(reason);
    });
    const bindingStatus = (status: 'active' | 'disabled') =>
      database
        .update(principalAuthBindings)
        .set({ status })
        .where(eq(principalAuthBindings.tenantId, delegationTenant));
    const principalStatus = (status: 'active' | 'disabled') =>
      database.update(principals).set({ status }).where(eq(principals.tenantId, delegationTenant));
    yield* bindingStatus('disabled');
    yield* bothRefuse('PrincipalBindingInactiveError');
    yield* bindingStatus('active');
    yield* principalStatus('disabled');
    yield* bothRefuse('PrincipalInactiveError');
    yield* principalStatus('active');
    yield* database.update(tenants).set({ status: 'suspended' }).where(eq(tenants.tenantId, delegationTenant));
    yield* bothRefuse('TenantInactiveError');
  }),
);
