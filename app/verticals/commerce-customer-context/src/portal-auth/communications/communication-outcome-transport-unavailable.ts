import { Effect, Layer, Schema } from 'effect';

import { CommercePortalAuthCommunicationOutcomeTransport } from './communication-outcome-transport.ts';

/** The transport of a composition that has no authority to ask the Read: every ask is a typed failure, never an answer. */
class CommunicationOutcomeTransportUnavailable extends Schema.TaggedError<CommunicationOutcomeTransportUnavailable>()(
  'CommunicationOutcomeTransportUnavailable',
  { reason: Schema.Literal('NO_REQUEST_TIME_AUTHORITY') },
) {}

/**
 * The transport of the Auth API process (`api/index.ts`). The Read answers a registered source WORKFLOW about its own requests:
 * Core verifies the calling module on the sealed workload scope of the source's own Outbox Worker delivery
 * (`communications.core.request-source`), and a person, an API key or an admission is refused before anything is read. An
 * enrollment replay runs in a request-time fork of the API process, which holds no such delivery, so it has no authority to
 * ask, and this asks nothing: every ask is the typed unavailable. The replay needs the Read only for an issuance Auth HOLDS
 * (#1405 E23-11): an operation whose issuance Auth never held converges on Auth's own record (no held issuance, no request),
 * while for a held one every outcome means "no new issuance" and only which one is unknown, so the replay sends and issues
 * nothing and the Attempt stays retryable (fail closed). A request-time source authority to tell those apart is an open
 * Core/Communications question; the invitation criterion INV-COM-12 does not need it (the invitation owner's outcome
 * observer reads the feed inside its own delivery). Nothing here answers a guess.
 */
export const communicationOutcomeTransportUnavailableLayer = Layer.succeed(
  CommercePortalAuthCommunicationOutcomeTransport,
  { ask: () => Effect.fail(new CommunicationOutcomeTransportUnavailable({ reason: 'NO_REQUEST_TIME_AUTHORITY' })) },
);
