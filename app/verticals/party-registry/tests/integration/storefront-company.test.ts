import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Layer, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { StorefrontCompanyResponseSchema } from '../../shared/apis/storefront-company.ts';
import {
  counterparties,
  counterpartyRolePeriods,
  parties,
  partyOfficialIdentifiers,
  partyRelations,
} from '../../src/db/schema.ts';
import { readStorefrontCompany } from '../../src/services/storefront-company.service.ts';
import {
  establishPartyGatewayScope,
  openBoundaryDatabases,
  openPartyBoundaryClients,
  registerPartyGatewayScope,
} from '../support/database-boundary.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'dfb10000-0000-4000-8000-000000000001';
const principalId = 'dfb20000-0000-4000-8000-000000000001';
const legalEntityId = 'dfb30000-0000-4000-8000-000000000001';
const invocationId = 'dfb40000-0000-4000-8000-000000000001';
const idOf = (kind: number, index: number) => `dfb${kind}0000-0000-4000-8000-00000000000${index}`;
const validFrom = DateTime.toDateUtc(DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'));
const accepted = {
  acceptedByActionInvocationId: invocationId,
  acceptedByPrincipalId: principalId,
  policyVersion: 'internal-fixture',
};
const [, NoCompany] = StorefrontCompanyResponseSchema.members;
const noCompany = NoCompany.make({});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('names the current organization customer a Counterparty is, and nobody else', () =>
    Effect.gen(function* storefrontCompany() {
      const clients = yield* openPartyBoundaryClients();
      const { runtime } = yield* openBoundaryDatabases(
        (client) => makeTestDatabaseFromClient(client, partyRelations),
        clients,
      );
      const grant = yield* registerPartyGatewayScope(clients, { legalEntityId, tenantId });
      const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authBindingId: principalId,
        authContextRef: 'api_key:internal-storefront-company-fixture',
        authMethod: 'api_key',
        legalEntityId,
        principalId,
        tenantId,
      });
      const scope = { ...principal, correlationId: 'internal-storefront-company-fixture' };
      const done = yield* runtime
        .transaction((transaction) =>
          Effect.gen(function* storefrontCompanyTransaction() {
            yield* establishPartyGatewayScope(transaction, grant);
            const customer = Effect.fnUntraced(function* customer(index: number, currentType = 'ORGANIZATION') {
              const partyId = idOf(5, index);
              const counterpartyId = idOf(6, index);
              yield* transaction.insert(parties).values({
                businessName: `Firma ${index}`,
                currentDisplayName: `Firma ${index}`,
                currentType,
                partyId,
                tenantId,
              });
              yield* transaction.insert(counterparties).values({
                ...accepted,
                counterpartyId,
                creationReason: 'fixture',
                evidenceRefs: ['fixture'],
                legalEntityId,
                partyId,
                provenanceMethod: 'fixture',
                provenanceSource: 'fixture',
                sourceRecordRefs: [],
                tenantId,
              });
              yield* transaction.insert(counterpartyRolePeriods).values({
                ...accepted,
                addEvidenceRefs: ['fixture'],
                addReason: 'fixture',
                counterpartyId,
                isCurrent: true,
                legalEntityId,
                provenanceMethod: 'fixture',
                provenanceSource: 'fixture',
                roleType: 'CUSTOMER',
                tenantId,
                validFrom,
              });
              return {
                moduleId: 'party.registry',
                resourceId: counterpartyId,
                resourceType: 'party.registry.counterparty',
                tenantId,
              } as const;
            });
            const counterpartyRef = yield* customer(1);
            yield* transaction.insert(partyOfficialIdentifiers).values({
              ...accepted,
              identifierTypeKey: 'ICO',
              namespace: 'CZ:ICO',
              normalizedValue: '12345678',
              partyId: idOf(5, 1),
              provenanceMethod: 'fixture',
              provenanceSource: 'fixture',
              tenantId,
              validFrom,
            });
            expect(yield* readStorefrontCompany(transaction, scope, { counterpartyRef })).toMatchObject({
              companyId: '12345678',
              counterpartyRef,
              name: 'Firma 1',
              partyRef: { resourceId: idOf(5, 1) },
            });
            const person = yield* customer(2, 'PERSON');
            expect(yield* readStorefrontCompany(transaction, scope, { counterpartyRef: person })).toEqual(noCompany);

            // A company that is no longer a customer is nobody's company.
            yield* transaction
              .update(counterpartyRolePeriods)
              .set({ isCurrent: false, state: 'RETRACTED' })
              .where(
                and(
                  eq(counterpartyRolePeriods.tenantId, tenantId),
                  eq(counterpartyRolePeriods.counterpartyId, counterpartyRef.resourceId),
                ),
              );
            expect(yield* readStorefrontCompany(transaction, scope, { counterpartyRef })).toEqual(noCompany);
            return yield* Effect.fail('ROLLBACK_FIXTURE' as const);
          }),
        )
        .pipe(Effect.result);
      expect(done).toEqual(Result.fail('ROLLBACK_FIXTURE'));
    }),
  );
});
