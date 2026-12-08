import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { assortmentMeaningFingerprint } from '../../shared/domain/policy-fingerprint.ts';
import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';
import { GuestBrowseContextRefSchema } from '../../shared/resources/guest-browse-context.ts';

const fact = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).pipe(
  Schema.brand('AssortmentGuestBrowseFact'),
);

/**
 * The owner facts of one anonymous browse context, each verified by its owner for this request. Nothing in them
 * identifies a visitor, and none of them is accepted from the caller as evidence.
 */
export const AssortmentGuestBrowseFactsSchema = Schema.Struct({
  channelResourceId: Schema.Literal('B2C'),
  marketAssociationRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  marketDefinitionRevisionResourceId: fact,
  marketOwnerRevision: fact,
  marketResourceId: fact,
  storefrontAppId: fact,
  storefrontOwnerRevision: fact,
  storefrontResourceId: fact,
});
export type AssortmentGuestBrowseFacts = typeof AssortmentGuestBrowseFactsSchema.Type;

const StoredContextSchema = Schema.Struct({
  ...AssortmentGuestBrowseFactsSchema.fields,
  guestBrowseContextId: fact,
});
const storedContextEquivalence = Schema.toEquivalence(StoredContextSchema);

const recordGuestBrowseContext = defineScopedRoutine({
  name: 'record_guest_browse_context',
  ownerModuleKey: 'commerce.assortment',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ payload: Schema.Unknown }),
  routineKey: 'guest-browse-context.record',
  schema: 'assortment',
});

const unavailable = (cause?: unknown) => {
  const failure = new AssortmentPolicyPersistenceUnavailable({
    code: 'assortment_policy_persistence_unavailable',
    reason: 'The Assortment guest browse context is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/** Issues (or finds) the Assortment-owned context of these facts for the trusted Tenant and Seller. */
export const issueAssortmentGuestBrowseContext = Effect.fn('AssortmentGuestBrowseContext.issue')(function* issue(
  transaction: ScopedTransactionExecutor,
  facts: AssortmentGuestBrowseFacts,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* unavailable();
  }
  const expected = yield* Schema.decodeEffect(StoredContextSchema)({
    ...facts,
    guestBrowseContextId: `v1-${assortmentMeaningFingerprint({ ...facts, legalEntityId, tenantId })}`,
  }).pipe(Effect.mapError(unavailable));
  const [row] = yield* transaction.invoke(recordGuestBrowseContext, [expected]).pipe(Effect.mapError(unavailable));
  const stored = yield* Schema.decodeUnknownEffect(StoredContextSchema)(row?.payload).pipe(
    Effect.mapError(unavailable),
  );
  if (!storedContextEquivalence(stored, expected)) {
    return yield* unavailable();
  }
  return yield* Schema.decodeEffect(GuestBrowseContextRefSchema)({
    moduleId: 'commerce.assortment',
    resourceId: expected.guestBrowseContextId,
    resourceType: 'commerce.assortment.guest-browse-context',
    tenantId,
  }).pipe(Effect.mapError(unavailable));
});
