import { Context, Effect, Layer } from 'effect';

import type { ApplicationRef, CommercialScope } from '../domain/context.ts';
import type { Channel } from '../domain/identifiers.ts';
import { contextConfirmationOutcome } from './context-confirmation.ts';
import { capabilityMissing } from './outcomes.ts';

/*
 * The owner statements that make a declared Publication Context a verified one (#1720, #1722). The Storefront
 * Registry confirms the application, its Channel and the public audience; the Commerce Market Catalog confirms the
 * Market and the selling legal entity. Each answer names the exact value it verified for exactly one dimension, so
 * evidence for another value proves nothing, and the answer of one owner is never used for a dimension of another. The
 * site scope and the language are confirmed by the address owner (`SiteScopesPort`). `toContextEvidence` turns an
 * answer into the evidence `verifyContext` weighs.
 */

const ApplicationConfirmationSchema = contextConfirmationOutcome('STOREFRONT_APPLICATION');
const ChannelConfirmationSchema = contextConfirmationOutcome('CHANNEL');
const AudienceConfirmationSchema = contextConfirmationOutcome('AUDIENCE');
const CommercialConfirmationSchema = contextConfirmationOutcome('COMMERCIAL_SCOPE');

export class StorefrontContextPort extends Context.Service<
  StorefrontContextPort,
  {
    /** The application exists and is current under both of its identifiers. */
    readonly confirmApplication: (
      application: ApplicationRef,
    ) => Effect.Effect<typeof ApplicationConfirmationSchema.Type>;
    /** The application allows the public audience in this Channel; a Counterparty or customer is never an audience. */
    readonly confirmAudience: (
      application: ApplicationRef,
      channel: Channel,
    ) => Effect.Effect<typeof AudienceConfirmationSchema.Type>;
    /** The application serves this Channel. */
    readonly confirmChannel: (
      application: ApplicationRef,
      channel: Channel,
    ) => Effect.Effect<typeof ChannelConfirmationSchema.Type>;
    /** The Market of the application sells in this Channel for this selling legal entity and currency. */
    readonly confirmCommercialScope: (
      application: ApplicationRef,
      channel: Channel,
      commercial: CommercialScope,
    ) => Effect.Effect<typeof CommercialConfirmationSchema.Type>;
  }
>()('@app/channel-publication/ports/storefront-context/StorefrontContextPort') {}

export const StorefrontContextPortUnavailable = Layer.succeed(StorefrontContextPort, {
  confirmApplication: () => Effect.succeed(capabilityMissing('StorefrontContextPort.confirmApplication')),
  confirmAudience: () => Effect.succeed(capabilityMissing('StorefrontContextPort.confirmAudience')),
  confirmChannel: () => Effect.succeed(capabilityMissing('StorefrontContextPort.confirmChannel')),
  confirmCommercialScope: () => Effect.succeed(capabilityMissing('StorefrontContextPort.confirmCommercialScope')),
});
