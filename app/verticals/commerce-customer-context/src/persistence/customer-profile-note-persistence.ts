import { defineScopedRoutine, requireModuleOperation } from '@app/core-runtime';
import type { ActionServiceFactory, OperationalScope } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import {
  CustomerProfileNoteRejected,
  SetCustomerProfileNotePayloadSchema,
} from '../../shared/actions/set-customer-profile-note.ts';
import type {
  SetCustomerProfileNotePayload,
  SetCustomerProfileNoteResult,
} from '../../shared/actions/set-customer-profile-note.ts';
import { CommerceSourceProcessingEligibility } from '../integrations/source-processing-eligibility.ts';

const PRIVACY_REQUIREMENT = 'commerce.customer-context.requirement.set-customer-profile-note-privacy';

const noteRoutine = defineScopedRoutine({
  name: 'set_customer_profile_note',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({
    changed: Schema.Boolean,
    outcome: Schema.Literals(['APPLIED', 'SOURCE_AUTHORITY_DENIED', 'PROFILE_INELIGIBLE']),
  }),
  routineKey: 'customer-profile-note.set',
  schema: 'commerce_customer_context',
});

const rejected = (code: CustomerProfileNoteRejected['code'], cause?: unknown) =>
  Object.defineProperty(
    new CustomerProfileNoteRejected({ code, reason: 'The customer profile note was not set' }),
    'cause',
    { value: cause },
  );
const unavailable = (cause?: unknown) => rejected('customer_profile_note_unavailable', cause);

export interface CustomerProfileNoteServices {
  readonly setNote: (
    payload: SetCustomerProfileNotePayload,
  ) => Effect.Effect<SetCustomerProfileNoteResult, CustomerProfileNoteRejected>;
}

export const customerProfileNoteServices = (
  transaction: Parameters<ActionServiceFactory<CustomerProfileNoteServices>>[0],
  scope: OperationalScope,
): Effect.Effect<CustomerProfileNoteServices> =>
  Effect.succeed({
    setNote: Effect.fn('CustomerProfileNote.set')(function* setNote(payload: SetCustomerProfileNotePayload) {
      yield* requireModuleOperation(PRIVACY_REQUIREMENT).pipe(Effect.mapError(unavailable));
      const privacy = yield* Effect.serviceOption(CommerceSourceProcessingEligibility).pipe(
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed })),
      );
      const { source } = payload;
      yield* privacy
        .check(
          scope,
          {
            operation: 'customer-profile-note.set',
            source: {
              issuer: source.issuer,
              namespace: source.namespace,
              occurrenceId: source.occurrenceId,
              recordId: source.recordId,
              recordType: source.recordType,
              routeRef: source.route.id,
            },
            target: {
              kind:
                payload.profileRef.kind === 'RETAIL' ? 'RETAIL_CUSTOMER_PROFILE' : 'COUNTERPARTY_PURCHASING_PROFILE',
              resourceId: payload.profileRef.resourceId,
            },
          },
          PRIVACY_REQUIREMENT,
        )
        .pipe(
          Effect.mapError((cause) =>
            cause.code === 'DENIED'
              ? rejected('customer_profile_note_source_privacy_denied', cause)
              : unavailable(cause),
          ),
        );
      const encoded = yield* Schema.encodeEffect(SetCustomerProfileNotePayloadSchema)(payload).pipe(
        Effect.mapError(unavailable),
      );
      const [row] = yield* transaction
        .invoke(noteRoutine, [scope.principalId, encoded])
        .pipe(Effect.mapError(unavailable));
      if (row === undefined) {
        return yield* unavailable();
      }
      if (row.outcome === 'SOURCE_AUTHORITY_DENIED') {
        return yield* rejected('customer_profile_note_source_authority_denied');
      }
      if (row.outcome === 'PROFILE_INELIGIBLE') {
        return yield* rejected('customer_profile_note_profile_ineligible');
      }
      return { changed: row.changed, profileRef: payload.profileRef };
    }),
  });
