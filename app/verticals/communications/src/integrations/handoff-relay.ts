import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { isUnsetReference } from '@app/messaging-adapter/webhook-routes';
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';

import type { RelayMessageHandoffPayload } from '../../shared/message-handoff-relay.ts';
import { executeRelayMessageHandoffWithAuthorization } from '../api/relay-message-handoff-action-client.ts';
import { safeCauseOf } from '../domain/intake/safe-cause.ts';
import { MessageHandoffRelayUnavailable } from '../handoff/handoff-relay-unavailable.ts';
import { ownApiCall, OwnApiNotConfigured } from './own-api-gateway.ts';

/**
 * The handoff relay's credentials (#1618), `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS`: a JSON array
 * `[{ tenantId, apiKey }]`, one managed API key per Tenant, bound to an integration principal of that Tenant for
 * `communications.core.handoff-relay`. The addresses it calls are `own-api-gateway.ts`.
 */
const CREDENTIALS_VARIABLE = 'ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS';

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
// each entry is read on its own, so one malformed entry never disables another Tenant
const decodeEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    apiKey: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed())),
    tenantId: TenantIdSchema,
  }),
  { onExcessProperty: 'error' },
);

const notConfigured = (variable: string) =>
  new MessageHandoffRelayUnavailable({
    code: 'HANDOFF_RELAY_NOT_CONFIGURED',
    reason: `The handoff relay has no usable ${variable}`,
  });

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new MessageHandoffRelayUnavailable({
      code: 'HANDOFF_RELAY_UNAVAILABLE',
      reason: 'The handoff relay could not ask for the evaluation',
    }),
    'cause',
    { enumerable: false, value: safeCauseOf(cause) },
  );

/** The one credential of the Tenant; none when the list is unusable or holds no or several keys for it. */
const credentialOf = (tenantId: string) =>
  Config.Redacted(CREDENTIALS_VARIABLE).pipe(
    Effect.option,
    Effect.map(
      Option.flatMap((configured) => {
        const keys = configured
          .pipe(
            Redacted.value,
            decodeDocument,
            Option.getOrElse(() => []),
          )
          .flatMap((entry) =>
            Option.match(decodeEntry(entry), {
              onNone: () => [],
              onSome: (decoded) => (decoded.tenantId === tenantId ? [decoded.apiKey] : []),
            }),
          );
        // Count duplicate entries before rejecting a reference in the selected credential.
        return keys.length === 1
          ? Option.fromNullishOr(keys[0]).pipe(Option.filter((key) => !isUnsetReference(key)))
          : Option.none();
      }),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(notConfigured(CREDENTIALS_VARIABLE)),
        onSome: Effect.succeed,
      }),
    ),
  );

/** The relay Action's answer that no evaluation is due (already evaluated, or not pending): the relay is done. */
const isNotFirst = Schema.is(
  Schema.TaggedStruct('RelayMessageHandoffActionIneligibleProblem', { code: Schema.Literal('handoff_not_first') }),
);
export interface MessageHandoffRequesterService {
  /** `REQUESTED`, or `NOT_FIRST` when no evaluation of the intent is due any more. */
  readonly request: (
    payload: RelayMessageHandoffPayload,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<'NOT_FIRST' | 'REQUESTED', MessageHandoffRelayUnavailable>;
}

export class MessageHandoffRequester extends Context.Service<MessageHandoffRequester, MessageHandoffRequesterService>()(
  '@app/communications/integrations/handoff-relay/MessageHandoffRequester',
) {}

const requestHandoff = Effect.fn('Communications.requestMessageHandoff')(function* requestHandoff(
  payload: RelayMessageHandoffPayload,
  context: OutboxWorkerHandlerContext,
) {
  const apiKey = yield* credentialOf(context.tenantId);
  const requestCorrelation = context.correlationId ?? context.messageId;
  const own = yield* ownApiCall({ apiKey, compositionRevision: context.compositionRevision, requestCorrelation }).pipe(
    Effect.mapError((cause) =>
      Schema.is(OwnApiNotConfigured)(cause) ? notConfigured(cause.variable) : unavailable(cause),
    ),
  );
  return yield* executeRelayMessageHandoffWithAuthorization(payload, own.authorization, requestCorrelation, {
    baseUrl: own.baseUrl,
    compositionRevision: own.compositionRevision,
    // one key per claim: Core replays a recorded denial for its key, so a redrive after a repaired binding asks anew.
    // The claim id is hashed because it carries the process identity and a key is bounded.
    idempotencyKey: `handoff-request:${payload.intentId}:${computeCanonicalValueHash(context.claimId)}`,
  }).pipe(
    Effect.as('REQUESTED' as const),
    Effect.catch((error) =>
      isNotFirst(error) ? Effect.succeed('NOT_FIRST' as const) : Effect.fail(unavailable(error)),
    ),
  );
});

/**
 * The relay's transport: the Tenant's API key buys a fresh assertion, which calls the relay Action. The configuration is
 * read at every delivery, so a repaired deployment serves a redriven delivery.
 */
export const messageHandoffRequesterLive = Layer.succeed(MessageHandoffRequester, { request: requestHandoff });
