import { Schema } from 'effect';

/*
 * The identifiers the lifecycle adds to the domain identifiers: the issuance that made a revision the published one and
 * the withdrawal that stopped a target. Each is branded so neither is accepted where a revision or a target is meant.
 */

const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());

export const RevisionIssuanceIdSchema = canonicalUuid.pipe(Schema.brand('PublicationRevisionIssuanceId'));

export const WithdrawalIdSchema = canonicalUuid.pipe(Schema.brand('PublicationWithdrawalId'));
