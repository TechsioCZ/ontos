import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvocationError } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import type { CounterpartyAccessInvitationDelivery } from '../../shared/domain/invitation-contract.ts';
import { InvitationCommunicationOutcomeSchema } from '../invitation-communications/communication-outcome.ts';
import type { InvitationCommunicationOutcome } from '../invitation-communications/communication-outcome.ts';
import type { CounterpartyAccessScopedRoutineInvoker } from './access-persistence.ts';

/**
 * The delivery of one invitation as the owner recorded it (#326, #1405 INV-COM-12). The routine speaks only for the
 * invitation's newest proof, because a resend rotates the proof and an earlier proof's outcome states no later send, and
 * answers only the recorded outcome and the instant it was observed: never the proof, the delivery reference, the address
 * or the outcome codes. The record is read here and written only by the outcome observer.
 *
 * The routine checks the Tenant and Legal Entity of the verified scope and that the proof belongs to the stated
 * Counterparty, and nothing else: whether the caller may see this invitation in the stated scope is decided before it,
 * by `getInvitation` in the invitation Read, which must have run first. Do not call the routine from another path
 * without that check. A proof is NOT_OBSERVED until the outcome observer recorded something for it, so a proof whose own
 * delivery staging failed (`delivery_state = 'FAILED'`) is shown as NOT_OBSERVED exactly like a proof just issued: the
 * routine does not read the staging state, and stating it apart needs a new routine version.
 */
const unavailable = (cause?: ScopedRoutineInvocationError) =>
  Object.defineProperty(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'The invitation delivery state cannot be read',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/* oxlint-disable effect-native/no-nullable-schema-field -- The routine projects SQL NULL for a proof nothing was recorded about; the mapping below turns the absence into NOT_OBSERVED. */
const DeliveryRowSchema = Schema.Struct({
  communication_outcome: Schema.NullOr(InvitationCommunicationOutcomeSchema),
  communication_outcome_observed_at: Schema.NullOr(Schema.Union([Schema.Date, Schema.String])),
});
/* oxlint-enable effect-native/no-nullable-schema-field */

const readDeliveryRoutine = defineScopedRoutine({
  name: 'read_invitation_delivery_state',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: DeliveryRowSchema,
  routineKey: 'counterparty-invitation.read-delivery-state',
  schema: 'commerce_customer_context',
});

/**
 * What each recorded outcome states. `SENT` is a provider acceptance and no more: the owner records no provider delivery
 * evidence, so no state claims one.
 */
const stateOfOutcome = {
  FAILED: 'FAILED',
  NOT_SENT: 'NOT_SENT',
  NOT_SUBMITTED: 'NOT_SUBMITTED',
  PENDING: 'PENDING',
  SENT: 'PROVIDER_ACCEPTED',
  UNCERTAIN: 'UNCERTAIN',
} as const satisfies Record<InvitationCommunicationOutcome, CounterpartyAccessInvitationDelivery['state']>;

const instantOf = (value: Date | string): string =>
  Schema.is(Schema.String)(value) ? DateTime.formatIso(DateTime.makeUnsafe(value)) : value.toISOString();

/** The delivery of the invitation's newest proof; an invitation nothing was recorded about is NOT_OBSERVED. */
export const readInvitationDeliveryForScope = (
  transaction: CounterpartyAccessScopedRoutineInvoker,
  input: { readonly counterpartyResourceId: string; readonly invitationId: string },
): Effect.Effect<CounterpartyAccessInvitationDelivery, CounterpartyAccessUnavailable> =>
  transaction.invoke(readDeliveryRoutine, [input.invitationId, input.counterpartyResourceId]).pipe(
    Effect.mapError(unavailable),
    Effect.map(([row]) => {
      if (row === undefined || row.communication_outcome === null || row.communication_outcome_observed_at === null) {
        return { state: 'NOT_OBSERVED' as const };
      }
      return {
        observedAt: instantOf(row.communication_outcome_observed_at),
        state: stateOfOutcome[row.communication_outcome],
      };
    }),
  );
