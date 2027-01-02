import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import type { StorefrontCompanyRequest, StorefrontCompanyResponse } from '../../shared/apis/storefront-company.ts';
import {
  StorefrontCompanyRequestSchema,
  StorefrontCompanyResponseSchema,
} from '../../shared/apis/storefront-company.ts';
import { makePartyRef, PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import type { PartyPersistenceUnavailableError } from '../../shared/domain/identity-contracts.ts';
import {
  counterparties,
  counterpartyRolePeriods,
  parties,
  partyContactPoints,
  partyOfficialIdentifiers,
} from '../db/schema.ts';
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

/**
 * The organization's own preferred e-mail, as the ERP import wrote it (`SYMMY_CONTACT_PROVENANCE`). An e-mail somebody
 * typed in is never used, nor is the invoice mailbox: nobody gets a company's prices through either.
 */
const preferredSourceEmail = (email: string, now: Date) =>
  sql`exists (select 1 from ${partyContactPoints} where ${partyContactPoints.tenantId} = ${parties.tenantId}
    and ${partyContactPoints.partyId} = ${parties.partyId}
    and ${partyContactPoints.contactPointType} = 'EMAIL' and ${partyContactPoints.preferred}
    and ${partyContactPoints.emailUsage} is null
    and ${partyContactPoints.state} = 'ACTIVE' and ${partyContactPoints.isCurrent}
    and ${partyContactPoints.validFrom} <= ${now}
    and (${partyContactPoints.validTo} is null or ${partyContactPoints.validTo} > ${now})
    and ${partyContactPoints.provenanceSource} = 'EXTERNAL_EVIDENCE'
    and ${partyContactPoints.provenanceMethod} = 'PROVIDER_OBSERVATION'
    and lower(btrim(${partyContactPoints.displayValue})) = ${email.trim().toLowerCase()})`;

const currentCustomerRole = (now: Date) =>
  sql`exists (select 1 from ${counterpartyRolePeriods} where ${counterpartyRolePeriods.tenantId} = ${counterparties.tenantId}
    and ${counterpartyRolePeriods.legalEntityId} = ${counterparties.legalEntityId}
    and ${counterpartyRolePeriods.counterpartyId} = ${counterparties.counterpartyId}
    and ${counterpartyRolePeriods.roleType} = 'CUSTOMER' and ${counterpartyRolePeriods.state} = 'ACTIVE'
    and ${counterpartyRolePeriods.validFrom} <= ${now}
    and (${counterpartyRolePeriods.validTo} is null or ${counterpartyRolePeriods.validTo} > ${now}))`;

/**
 * The one current organization customer of the selling company a storefront customer stands for. Customer Context proved
 * the session and the e-mail; two companies with one e-mail name neither.
 */
export const readStorefrontCompany = Effect.fn('StorefrontCompany.read')(function* readCompany(
  transaction: Pick<PartyTransaction, 'select'>,
  scope: OperationalScope,
  input: StorefrontCompanyRequest,
): Effect.fn.Return<StorefrontCompanyResponse, PartyPersistenceUnavailableError> {
  const none = StorefrontCompanyResponseSchema.members[1].make({ reason: 'NONE' });
  const { legalEntityId, tenantId } = scope;
  const [, byCounterparty] = StorefrontCompanyRequestSchema.members;
  const named = Schema.is(byCounterparty)(input) ? input.counterpartyRef : undefined;
  if (legalEntityId === undefined || (named !== undefined && named.tenantId !== tenantId)) {
    return none;
  }
  const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
  const rows = yield* transaction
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
        Schema.is(byCounterparty)(input)
          ? eq(counterparties.counterpartyId, input.counterpartyRef.resourceId)
          : preferredSourceEmail(input.verifiedEmail, now),
      ),
    )
    .limit(2)
    .pipe(Effect.mapError(unavailable));
  const [company] = rows;
  if (company === undefined) {
    return none;
  }
  if (rows.length > 1) {
    return StorefrontCompanyResponseSchema.members[1].make({ reason: 'SEVERAL' });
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
