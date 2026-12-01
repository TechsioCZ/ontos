import { and, asc, eq } from 'drizzle-orm';
import { Effect, Option } from 'effect';

import { parties, partyAliases, partyFactAssertions } from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';

type Transaction = Pick<PartyTransaction, 'select'>;

/** Only what decides whether a Party is a current person: no name, contact or other fact column is selected. */
export const findPersonPartyState = (transaction: Transaction, tenantId: string, partyId: string) =>
  transaction
    .select({
      archivedAt: parties.archivedAt,
      currentType: parties.currentType,
      mergedBy: partyAliases.mergeId,
      revision: parties.revision,
    })
    .from(parties)
    .leftJoin(
      partyAliases,
      and(eq(partyAliases.tenantId, parties.tenantId), eq(partyAliases.aliasPartyId, parties.partyId)),
    )
    .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, partyId)))
    .limit(1)
    .pipe(Effect.map(([row]) => Option.fromUndefinedOr(row)));

export const findCurrentPartyTypeAssertions = (transaction: Transaction, tenantId: string, partyId: string) =>
  transaction
    .select({
      assertionId: partyFactAssertions.assertionId,
      validFrom: partyFactAssertions.validFrom,
      validTo: partyFactAssertions.validTo,
      value: partyFactAssertions.normalizedValue,
    })
    .from(partyFactAssertions)
    .where(
      and(
        eq(partyFactAssertions.tenantId, tenantId),
        eq(partyFactAssertions.partyId, partyId),
        eq(partyFactAssertions.factKind, 'PARTY_TYPE'),
        eq(partyFactAssertions.state, 'ACTIVE'),
        eq(partyFactAssertions.isCurrent, true),
      ),
    )
    .orderBy(asc(partyFactAssertions.recordedAt), asc(partyFactAssertions.assertionId));
