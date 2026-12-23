import { ChangePositionSchema } from '../domain/content.ts';
import { ContentIdSchema } from '../domain/identity.ts';
import { Schema } from 'effect';

/**
 * Which variant was published or withdrawn, and at which change position. A consumer reads the new state itself.
 * Ids and the change position only: delivery is unordered, so the message states nothing a reader could act on as current.
 */
export const OutboxPayloadSchema = Schema.Struct({
  changePosition: ChangePositionSchema,
  contentId: ContentIdSchema,
  /** The revision published, or the one that stopped being published. */
  revisionId: ContentIdSchema,
  tenantId: ContentIdSchema,
  variantId: ContentIdSchema,
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.content.publication-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.content' as const;
