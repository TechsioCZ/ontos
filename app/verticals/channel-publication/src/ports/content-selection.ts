import { Context, Effect, Layer, Schema } from 'effect';

import type { ApplicationRef } from '../domain/context.ts';
import { LanguageTagSchema } from '../domain/identifiers.ts';
import type { Channel } from '../domain/identifiers.ts';
import { RouteTargetSchema } from '../domain/items.ts';
import { capabilityMissing, pageOutcome } from './outcomes.ts';
import type { OpaqueCursor } from './outcomes.ts';

/* What Channel Publication reads about what is written (#1722). Content owns published text; an answer names no address. */

/** A published page of Content, in one actual language. A language without its own text is never filled in. */
const PublishedContentPageSchema = Schema.Struct({
  language: LanguageTagSchema,
  route: RouteTargetSchema,
});

const PublishedContentOutcomeSchema = pageOutcome(PublishedContentPageSchema);
type PublishedContentOutcome = typeof PublishedContentOutcomeSchema.Type;

export class ContentSelectionPort extends Context.Service<
  ContentSelectionPort,
  {
    /** One page of the published Content for the application's Channel, Tenant scope included. */
    readonly publishedContent: (
      application: ApplicationRef,
      channel: Channel,
      cursor?: OpaqueCursor,
    ) => Effect.Effect<PublishedContentOutcome>;
  }
>()('@app/channel-publication/ports/content-selection/ContentSelectionPort') {}

export const ContentSelectionPortUnavailable = Layer.succeed(ContentSelectionPort, {
  publishedContent: () => Effect.succeed(capabilityMissing('ContentSelectionPort.publishedContent')),
});
