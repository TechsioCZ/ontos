import { ChangePositionSchema } from '../domain/content.ts';
import { ContentIdSchema } from '../domain/identity.ts';
import { ContentLanguageSchema } from '../domain/language.ts';
import { ContentScopeSchema } from '../domain/scope.ts';
import { SubjectKeySchema } from '../domain/subject.ts';
import { UseKeySchema } from '../domain/use.ts';
import { Schema } from 'effect';

/** Which determination changed: ids, keys and the change position only. A consumer reads the new state itself. */
export const OutboxPayloadSchema = Schema.Struct({
  changePosition: ChangePositionSchema,
  /** The Content of the variant now determined; absent, like `variantId`, when no variant is. */
  contentId: Schema.optionalKey(ContentIdSchema),
  language: ContentLanguageSchema,
  previousVariantId: Schema.optionalKey(ContentIdSchema),
  /** Empty for a use without a subject. */
  subjectKey: SubjectKeySchema,
  target: ContentScopeSchema,
  tenantId: ContentIdSchema,
  useKey: UseKeySchema,
  variantId: Schema.optionalKey(ContentIdSchema),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.content.selection-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.content' as const;
