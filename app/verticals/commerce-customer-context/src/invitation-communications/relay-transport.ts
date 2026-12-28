import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { UNRESOLVED_REFERENCE } from '../integrations/invitation-proof-sealer.ts';
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';

import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import {
  RelayCounterpartyInvitationCommunicationActionAlreadyCommittedProblemSchema,
  RelayCounterpartyInvitationCommunicationActionAuthenticationProblemSchema,
  RelayCounterpartyInvitationCommunicationActionConflictProblemSchema,
  RelayCounterpartyInvitationCommunicationActionForbiddenProblemSchema,
  RelayCounterpartyInvitationCommunicationActionIneligibleProblemSchema,
  RelayCounterpartyInvitationCommunicationActionInvalidProblemSchema,
  RelayCounterpartyInvitationCommunicationActionNotFoundProblemSchema,
  RelayCounterpartyInvitationCommunicationActionPreconditionProblemSchema,
} from '../../shared/apis/relay-counterparty-invitation-communication-action.ts';
import type { OutboxPayload } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import { executeRelayCounterpartyInvitationCommunicationWithAuthorization } from '../api/relay-counterparty-invitation-communication-action-client.ts';
import {
  GatewayHttpUrlSchema,
  PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES,
} from '../portal-auth/communications/relay-configuration.ts';
import { InvitationCommunicationRelayUnavailable } from './relay-unavailable.ts';

/**
 * The transport of the invitation communication relay (#1405). The worker that consumes a committed proof delivery request
 * runs for the person's invitation invocation, from which the Shell issues no call to Communications, so it hands the
 * reference to this module's own relay Action under a managed integration API key; the Action queues it for the source
 * worker. Configuration, read at every delivery so a repaired deployment serves a redriven one:
 * - `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS`: a JSON array `[{ tenantId, apiKey }]`, one managed API key per Tenant,
 *   bound to an integration principal of that Tenant for `commerce.customer-context.counterparty-invitation-communication-relay`;
 * - `ONTOS_SHELL_GATEWAY_BASE_URL` and `ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL`: the Shell gateway and this
 *   module's own API.
 */
export const INVITATION_RELAY_CREDENTIALS_VARIABLE = 'ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS';

const RELAY_AUDIENCE = 'commerce-customer-context';

type CommittedProofDelivery = OutboxPayload;

export interface InvitationCommunicationRelayService {
  readonly relay: (
    delivery: CommittedProofDelivery,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<void, InvitationCommunicationRelayUnavailable>;
}

export class InvitationCommunicationRelay extends Context.Service<
  InvitationCommunicationRelay,
  InvitationCommunicationRelayService
>()('@app/commerce-customer-context/invitation-communications/relay-transport/InvitationCommunicationRelay') {}

const notConfigured = (variable: string) =>
  new InvitationCommunicationRelayUnavailable({
    code: 'INVITATION_RELAY_NOT_CONFIGURED',
    reason: `The invitation communication relay has no usable ${variable}`,
  });

const unavailable = (cause: unknown) =>
  withSafeCause(
    new InvitationCommunicationRelayUnavailable({
      code: 'INVITATION_RELAY_UNAVAILABLE',
      reason: 'The invitation reference could not be relayed now; the same reference is delivered again',
    }),
    cause,
  );

const refused = (cause: unknown) =>
  withSafeCause(
    new InvitationCommunicationRelayUnavailable({
      code: 'INVITATION_RELAY_REFUSED',
      reason: 'The relay Action refused the invitation reference; this delivery cannot relay it',
    }),
    cause,
  );

/**
 * The relay Action's answers that refuse this reference under this key for good: a redelivery sends the same reference
 * with the same key, so waiting for the expiry would only repeat them. Its outages (unavailable, internal, an
 * indeterminate commit) and any transport failure are not among them and are asked again.
 */
const isFinalRelayRefusal = Schema.is(
  Schema.Union([
    RelayCounterpartyInvitationCommunicationActionAuthenticationProblemSchema,
    RelayCounterpartyInvitationCommunicationActionConflictProblemSchema,
    RelayCounterpartyInvitationCommunicationActionForbiddenProblemSchema,
    RelayCounterpartyInvitationCommunicationActionIneligibleProblemSchema,
    RelayCounterpartyInvitationCommunicationActionInvalidProblemSchema,
    RelayCounterpartyInvitationCommunicationActionNotFoundProblemSchema,
    RelayCounterpartyInvitationCommunicationActionPreconditionProblemSchema,
  ]),
);
/** The Action already committed this relay under this key: the reference is queued, nothing is left to do. */
const isAlreadyRelayed = Schema.is(RelayCounterpartyInvitationCommunicationActionAlreadyCommittedProblemSchema);

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
// each entry is read on its own, so one malformed entry never disables another Tenant
const decodeEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    apiKey: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed())),
    tenantId: TenantIdSchema,
  }),
  { onExcessProperty: 'error' },
);

/** The one credential of the Tenant; none when the list is unusable or holds no or several keys for it. */
const credentialOf = (tenantId: string) =>
  Config.Redacted(INVITATION_RELAY_CREDENTIALS_VARIABLE).pipe(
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
          ? Option.fromNullishOr(keys[0]).pipe(Option.filter((key) => !UNRESOLVED_REFERENCE.test(Redacted.value(key))))
          : Option.none();
      }),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(notConfigured(INVITATION_RELAY_CREDENTIALS_VARIABLE)),
        onSome: Effect.succeed,
      }),
    ),
  );

// the configuration failure is not kept: it can repeat the value it could not read
const urlOf = (variable: string) =>
  Config.schema(GatewayHttpUrlSchema, variable).pipe(
    Effect.catchTag('ConfigError', () => Effect.fail(notConfigured(variable))),
  );

const relayDelivery = Effect.fn('InvitationCommunicationRelay.relay')(function* relay(
  delivery: CommittedProofDelivery,
  context: OutboxWorkerHandlerContext,
) {
  const apiKey = yield* credentialOf(context.tenantId);
  const [shellBaseUrl, baseUrl] = yield* Effect.all(
    [
      urlOf(PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES.shellBaseUrl),
      urlOf(PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES.ownerBaseUrl),
    ],
    { concurrency: 1 },
  );
  const requestCorrelation = context.correlationId ?? context.messageId;
  const issued = yield* issueApiKeyGatewayContext(
    { audience: RELAY_AUDIENCE, compositionRevision: context.compositionRevision },
    { apiKey, baseUrl: shellBaseUrl, requestCorrelation },
  ).pipe(Effect.mapError(unavailable));
  yield* executeRelayCounterpartyInvitationCommunicationWithAuthorization(
    { delivery },
    `Bearer ${issued.token}`,
    requestCorrelation,
    {
      baseUrl,
      compositionRevision: issued.compositionRevision,
      // one key per claim: Core replays a recorded denial for its key, so a key of the proof alone would keep a missing
      // binding for good. The submission itself stays single through its own proof key. The claim id carries the process
      // identity and a key is bounded, so it is hashed.
      idempotencyKey: `invitation-relay:${delivery.proofReference}:${computeCanonicalValueHash(context.claimId)}`,
    },
  ).pipe(
    Effect.asVoid,
    Effect.catchIf(isAlreadyRelayed, () => Effect.void),
    Effect.mapError((cause) => (isFinalRelayRefusal(cause) ? refused(cause) : unavailable(cause))),
  );
});

export const InvitationCommunicationRelayLive = Layer.succeed(InvitationCommunicationRelay, { relay: relayDelivery });
