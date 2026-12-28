import { NodeCrypto } from '@effect/platform-node';
import { Effect, Predicate } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { systemPrincipalContextResolverFromRepository } from '../../src/auth/system-principal-context.ts';
import type { SystemPrincipalContextError } from '../../src/auth/system-principal-context.ts';
import { registerSystemWorkload } from '../../src/auth/system-workload-registration.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { coreRelations, legalEntities, principals, tenants } from '../../src/db/schema.ts';
import type { OperationContextError } from '../../src/operations/errors.ts';
import { makeOperationalScopeRepository, makeOperationalScopeResolver } from '../../src/operations/context.ts';
import { makeTestOperationalScopeAccess } from '../../src/testing/access-gate.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/*
 * A system Principal resolved for an enrolled workload may be bound to one Legal Entity of its Tenant. The enrollment stays
 * Tenant-wide and the resolver claims nothing about the company: Core's own persisted-scope validation, unchanged, finds the
 * company in this Tenant and active, or refuses. Each refusal is probed beside the accepted case on the real Core schema.
 */
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const workload = registerSystemWorkload({ jobKey: 'core-test.legal-entity-binding' });

const entity = (legalEntityId: string, owner: string, status: 'active' | 'suspended') => ({
  legalEntityId,
  legalName: 'System principal Legal Entity binding',
  registrationCountry: 'CZ',
  registrationNumber: legalEntityId,
  status,
  tenantId: owner,
});

const isDenied = (failure: OperationContextError | SystemPrincipalContextError) =>
  Predicate.isTagged(failure, 'OperationContextDenied');

it.layer(NodeCrypto.layer, { excludeTestServices: true })('system principal bound to a Legal Entity', (suite) => {
  suite.effect(
    'accepts an active company of the Tenant and refuses another Tenant, an inactive and an unknown company',
    () =>
      Effect.gen(function* boundSystemPrincipal() {
        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeTestDatabaseFromClient(
          yield* makeTestPgClient(connections.admin.connectionString),
          coreRelations,
        );
        const runtime = yield* makeTestDatabaseFromClient(
          yield* makeTestPgClient(connections.runtime.connectionString),
          coreRelations,
        );
        const tenantId = yield* nextUuid;
        const otherTenantId = yield* nextUuid;
        const principalId = yield* nextUuid;
        const activeEntity = yield* nextUuid;
        const secondEntity = yield* nextUuid;
        const foreignEntity = yield* nextUuid;
        const suspendedEntity = yield* nextUuid;
        const unknownEntity = yield* nextUuid;
        yield* admin.insert(tenants).values(
          [tenantId, otherTenantId].map((id) => ({
            defaultLocale: 'en',
            name: 'System principal Legal Entity binding',
            slug: `system-principal-le-binding-${id}`,
            status: 'active' as const,
            tenantId: id,
          })),
        );
        yield* admin.insert(principals).values({
          displayName: 'Bound system principal',
          kind: 'system',
          principalId,
          status: 'active',
          systemWorkloadKey: workload.jobKey,
          tenantId,
        });
        yield* admin
          .insert(legalEntities)
          .values([
            entity(activeEntity, tenantId, 'active'),
            entity(secondEntity, tenantId, 'active'),
            entity(foreignEntity, otherTenantId, 'active'),
            entity(suspendedEntity, tenantId, 'suspended'),
          ]);

        const resolver = systemPrincipalContextResolverFromRepository({
          load: () => Effect.succeedSome({ kind: 'system', principalStatus: 'active', tenantStatus: 'active' }),
          loadEnrolled: () => Effect.succeed([{ principalId }]),
        });
        // The access double answers exactly the company the request selected, so only Core's persisted validation decides.
        const scopes = yield* makeOperationalScopeResolver(
          makeOperationalScopeRepository({ executor: runtime }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
          makeTestOperationalScopeAccess(),
        );
        const resolveFor = Effect.fn('BoundSystemPrincipalTest.resolve')(function* resolveFor(
          legalEntityId: string | undefined,
          legalEntityScope: 'forbidden' | 'optional' | 'required',
        ) {
          const enrolled = { registration: workload, runReference: yield* nextUuid, tenantId };
          const principal = yield* resolver.resolveEnrolled(
            legalEntityId === undefined ? enrolled : { ...enrolled, legalEntityId },
          );
          return yield* scopes.resolve({ correlationId: yield* nextUuid, legalEntityScope, principal });
        });

        // Both companies of the one Tenant are reachable by the one Tenant-wide enrollment.
        for (const legalEntityId of [activeEntity, secondEntity]) {
          const scope = yield* resolveFor(legalEntityId, 'required');
          expect(scope.legalEntityId).toBe(legalEntityId);
          expect(scope.principalId).toBe(principalId);
          expect(scope.authMethod).toBe('system');
        }
        for (const legalEntityId of [foreignEntity, suspendedEntity, unknownEntity]) {
          expect(isDenied(yield* Effect.flip(resolveFor(legalEntityId, 'required')))).toBe(true);
          expect(isDenied(yield* Effect.flip(resolveFor(legalEntityId, 'optional')))).toBe(true);
        }
        // A Tenant-scoped operation runs Tenant-wide whatever company the workload was bound to.
        expect((yield* resolveFor(activeEntity, 'forbidden')).legalEntityId).toBeUndefined();

        // Without a company the workload behaves exactly as before: Tenant-wide, refused where a company is required.
        const tenantWide = yield* resolveFor(undefined, 'optional');
        expect(tenantWide.legalEntityId).toBeUndefined();
        expect(tenantWide.authMethod).toBe('system');
        expect(isDenied(yield* Effect.flip(resolveFor(undefined, 'required')))).toBe(true);
      }),
  );
});
