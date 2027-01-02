import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import type { StorefrontCompanyRequest, StorefrontCompanyResponse } from '../../shared/apis/storefront-company.ts';
import { StorefrontCompanyResponseSchema } from '../../shared/apis/storefront-company.ts';
import { makePartyRef, PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import type { PartyPersistenceUnavailableError } from '../../shared/domain/identity-contracts.ts';
import { counterparties, counterpartyRolePeriods, parties, partyOfficialIdentifiers } from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';
import { partyIsCanonical } from '../merge/party-alias-resolution.service.ts';

const unavailable = (cause?: unknown) =>
  Object.assign(
    new PartyPersistenceUnavailable({
      code: 'party_persistence_unavailable',
      reason: 'The company of the signed-in customer is unavailable',
    }),
    { cause },
  );

const currentCustomerRole = (now: Date) =>
  sql`exists (select 1 from ${counterpartyRolePeriods} where ${counterpartyRolePeriods.tenantId} = ${counterparties.tenantId}
    and ${counterpartyRolePeriods.legalEntityId} = ${counterparties.legalEntityId}
    and ${counterpartyRolePeriods.counterpartyId} = ${counterparties.counterpartyId}
    and ${counterpartyRolePeriods.roleType} = 'CUSTOMER' and ${counterpartyRolePeriods.state} = 'ACTIVE'
    and ${counterpartyRolePeriods.validFrom} <= ${now}
    and (${counterpartyRolePeriods.validTo} is null or ${counterpartyRolePeriods.validTo} > ${now}))`;

/** The current organization customer of the selling company that a storefront customer's own grant names. */
export const readStorefrontCompany = Effect.fn('StorefrontCompany.read')(function* readCompany(
  transaction: Pick<PartyTransaction, 'select'>,
  scope: OperationalScope,
  { counterpartyRef }: StorefrontCompanyRequest,
): Effect.fn.Return<StorefrontCompanyResponse, PartyPersistenceUnavailableError> {
  const none = StorefrontCompanyResponseSchema.members[1].make({});
  const { legalEntityId, tenantId } = scope;
  if (legalEntityId === undefined || counterpartyRef.tenantId !== tenantId) {
    return none;
  }
  const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
  const [company] = yield* transaction
    .select({
      businessName: parties.businessName,
      counterpartyId: counterparties.counterpartyId,
      displayName: parties.currentDisplayName,
      partyId: parties.partyId,
    })
    .from(counterparties)
    .innerJoin(parties, and(eq(parties.tenantId, counterparties.tenantId), eq(parties.partyId, counterparties.partyId)))
    .where(
      and(
        eq(counterparties.tenantId, tenantId),
        eq(counterparties.legalEntityId, legalEntityId),
        isNull(counterparties.archivedAt),
        eq(parties.currentType, 'ORGANIZATION'),
        isNull(parties.archivedAt),
        partyIsCanonical(),
        currentCustomerRole(now),
        eq(counterparties.counterpartyId, counterpartyRef.resourceId),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (company === undefined) {
    return none;
  }
  const name = company.businessName ?? company.displayName;
  if (name === null) {
    return yield* unavailable();
  }
  const [ico] = yield* transaction
    .select({ value: partyOfficialIdentifiers.normalizedValue })
    .from(partyOfficialIdentifiers)
    .where(
      and(
        eq(partyOfficialIdentifiers.tenantId, tenantId),
        eq(partyOfficialIdentifiers.partyId, company.partyId),
        eq(partyOfficialIdentifiers.identifierTypeKey, 'ICO'),
        eq(partyOfficialIdentifiers.state, 'ACTIVE'),
        eq(partyOfficialIdentifiers.isCurrent, true),
        lte(partyOfficialIdentifiers.validFrom, now),
        or(isNull(partyOfficialIdentifiers.validTo), gt(partyOfficialIdentifiers.validTo, now)),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  const found = {
    _tag: 'STOREFRONT_COMPANY',
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: company.counterpartyId,
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    name,
    partyRef: makePartyRef(tenantId, company.partyId),
  };
  return yield* Schema.decodeUnknownEffect(StorefrontCompanyResponseSchema)(
    ico === undefined ? found : { ...found, companyId: ico.value },
  ).pipe(Effect.mapError(unavailable));
});
