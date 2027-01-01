import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq, inArray, isNull, lte, or, gt } from 'drizzle-orm';
import { DateTime, Effect, Option, Predicate } from 'effect';

import type {
  ContactPointCounterpartyLinkRequest,
  ContactPointCounterpartyLinkResponse,
} from '../../shared/apis/contact-point-counterparty-link.ts';
import { PartyContactPointPersistenceUnavailable } from '../../shared/domain/contact-point-errors.ts';
import { parties, partyAliases, partyRelationships } from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';
import { findCounterpartyRecord } from './counterparty-persistence.service.ts';
import { findPartyContactPointRecord } from './party-contact-point-persistence.service.ts';

type LinkTransaction = Pick<PartyTransaction, 'insert' | 'select' | 'update'>;

const NOT_TIED = { outcome: 'NOT_TIED' } as const satisfies ContactPointCounterpartyLinkResponse;

const unavailable = (cause: unknown) =>
  Object.assign(
    new PartyContactPointPersistenceUnavailable({
      code: 'party_contact_point_persistence_unavailable',
      reason: 'Party Contact Point persistence is temporarily unavailable',
    }),
    { cause },
  );

/** Every stored Party id that resolves to this canonical Party: itself and the Parties merged into it, however deep. */
const partyIdsResolvingTo = (
  transaction: LinkTransaction,
  tenantId: string,
  frontier: readonly string[],
  known: ReadonlySet<string>,
): Effect.Effect<readonly string[], PartyContactPointPersistenceUnavailable> =>
  frontier.length === 0
    ? Effect.succeed([...known])
    : transaction
        .select({ aliasPartyId: partyAliases.aliasPartyId })
        .from(partyAliases)
        .where(and(eq(partyAliases.tenantId, tenantId), inArray(partyAliases.canonicalPartyId, [...frontier])))
        .pipe(
          Effect.mapError(unavailable),
          Effect.flatMap((absorbed) => {
            const fresh = absorbed.map(({ aliasPartyId }) => aliasPartyId).filter((id) => !known.has(id));
            return partyIdsResolvingTo(transaction, tenantId, fresh, new Set([...known, ...fresh]));
          }),
        );

/** An archived Party (left, duplicate, erased) keeps its contacts ACTIVE, so it is checked itself. */
const isLiveParty = Effect.fn('ContactPointCounterpartyLink.isLiveParty')(function* isLive(
  transaction: LinkTransaction,
  tenantId: string,
  partyId: string,
) {
  const rows = yield* transaction
    .select({ partyId: parties.partyId })
    .from(parties)
    .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, partyId), isNull(parties.archivedAt)))
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  return rows.length > 0;
});

/** A Current ACTIVE `CONTACT_PERSON_OF` from the person (or a Party merged into it) to the organization likewise. */
const hasCurrentContactPersonOf = Effect.fn('ContactPointCounterpartyLink.hasCurrentContactPersonOf')(
  function* hasRelationship(
    transaction: LinkTransaction,
    tenantId: string,
    personPartyId: string,
    organizationPartyId: string,
  ) {
    const [people, organizations, now] = yield* Effect.all(
      [
        partyIdsResolvingTo(transaction, tenantId, [personPartyId], new Set([personPartyId])),
        partyIdsResolvingTo(transaction, tenantId, [organizationPartyId], new Set([organizationPartyId])),
        trustedNow.pipe(Effect.orDie, Effect.map(DateTime.toDateUtc)),
      ],
      { concurrency: 1 },
    );
    const rows = yield* transaction
      .select({ relationshipId: partyRelationships.relationshipId })
      .from(partyRelationships)
      .where(
        and(
          eq(partyRelationships.tenantId, tenantId),
          eq(partyRelationships.relationshipType, 'CONTACT_PERSON_OF'),
          eq(partyRelationships.assertionState, 'ACTIVE'),
          inArray(partyRelationships.fromPartyId, people),
          inArray(partyRelationships.toPartyId, organizations),
          or(isNull(partyRelationships.validFrom), lte(partyRelationships.validFrom, now)),
          or(isNull(partyRelationships.validTo), gt(partyRelationships.validTo, now)),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    return rows.length > 0;
  },
);

/**
 * Whether the named Contact Point is the Counterparty's own, or a contact person's of it. Reads only Party Registry's own
 * records, in the company of the call, and answers nothing that tells one `NOT_TIED` reason from another.
 */
export const contactPointCounterpartyLink = Effect.fn('ContactPointCounterpartyLink.link')(function* link(
  transaction: LinkTransaction,
  scope: OperationalScope,
  input: ContactPointCounterpartyLinkRequest,
) {
  const { tenantId, legalEntityId } = scope;
  if (
    legalEntityId === undefined ||
    input.counterpartyRef.tenantId !== tenantId ||
    input.contactPointRef.tenantId !== tenantId
  ) {
    return NOT_TIED;
  }
  const counterparty = yield* findCounterpartyRecord(
    transaction,
    tenantId,
    legalEntityId,
    input.counterpartyRef.resourceId,
  ).pipe(Effect.mapError(unavailable));
  if (!Predicate.hasProperty(counterparty, 'value')) {
    return NOT_TIED;
  }
  const found = yield* findPartyContactPointRecord(transaction, scope, input.contactPointRef.resourceId);
  const contactPoint = Option.getOrUndefined(found);
  if (contactPoint === undefined || !contactPoint.current || contactPoint.state !== 'ACTIVE') {
    return NOT_TIED;
  }
  // the e-mail for electronic documents is an invoice mailbox: nobody is invited through it
  if (contactPoint.value.type === 'EMAIL' && contactPoint.value.usage !== undefined) {
    return NOT_TIED;
  }
  const organizationPartyId = counterparty.value.party.canonicalPartyRef.resourceId;
  const contactPartyId = contactPoint.partyRef.resourceId;
  // the contact's Party is the Counterparty's own or the person endpoint of the relationship: neither may be archived
  if (!(yield* isLiveParty(transaction, tenantId, contactPartyId))) {
    return NOT_TIED;
  }
  const tied =
    contactPartyId === organizationPartyId ||
    (yield* hasCurrentContactPersonOf(transaction, tenantId, contactPartyId, organizationPartyId));
  return tied
    ? ({
        current: true,
        outcome: 'TIED',
        revision: contactPoint.revision,
        state: 'ACTIVE',
        type: contactPoint.value.type,
      } as const satisfies ContactPointCounterpartyLinkResponse)
    : NOT_TIED;
});
