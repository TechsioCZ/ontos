import type { ActionHandlerContext, OutboxMessage } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import {
  OutboxPayloadSchema as publicationChangedSchema,
  outboxTopic as publicationChangedTopic,
} from '../../shared/outbox/commerce-content-publication-changed-v1.ts';
import type { OutboxPayload } from '../../shared/outbox/commerce-content-publication-changed-v1.ts';
import {
  OutboxPayloadSchema as bindingChangedSchema,
  outboxTopic as bindingChangedTopic,
} from '../../shared/outbox/commerce-content-reference-binding-changed-v1.ts';
import { changesReferences, documentBindings } from '../domain/reference-bindings.ts';
import { storedDocument } from '../domain/stored-document.ts';
import type { contentPublicationService } from '../services/content-publication.service.ts';
import { MODULE_KEY, auditCount, auditEvidence, auditId } from './content-action-support.ts';

export const publicationDomainEvents = {
  [bindingChangedTopic]: bindingChangedSchema,
  [publicationChangedTopic]: publicationChangedSchema,
} as const;

const addressChange = Schema.Struct({
  changePosition: auditCount,
  selectionId: auditId,
  version: auditCount,
});
export const PublicationAuditEvidenceSchema = auditEvidence({
  addresses: addressChange.pipe(Schema.Array, Schema.optionalKey),
  changePosition: Schema.optionalKey(auditCount),
  contentId: auditId,
  /** The revision that was Current before a publication; absent when none was. */
  previousRevisionId: Schema.optionalKey(auditId),
  publicationVersion: auditCount,
  revisionId: Schema.optionalKey(auditId),
  variantId: auditId,
});

export type PublicationServices = Effect.Success<ReturnType<typeof contentPublicationService>>;
type Handled = Pick<
  ActionHandlerContext<typeof publicationDomainEvents, PublicationServices>,
  'services' | 'scope' | 'recordAuditEvidence' | 'addDomainEvent' | 'addOutboxMessage'
>;

type Variant = Option.Option.Value<Effect.Success<ReturnType<PublicationServices['lockVariant']>>>;

/** The source revision of a publication, as audit evidence names it. */
export const replacedRevision = ({ publishedRevisionId }: Variant) =>
  publishedRevisionId === null ? {} : { previousRevisionId: publishedRevisionId };

/** What a stored revision's text references; none when the revision cannot be read. */
export const revisionBindings = (
  revision: Option.Option.Value<Effect.Success<ReturnType<PublicationServices['revision']>>>,
  subjectKey: string,
) =>
  Option.map(storedDocument(revision.formatVersion, revision.document), (document) =>
    documentBindings(document, subjectKey),
  );

/**
 * Whether `next` in place of what is Current now changes what the public text references. A Current revision that
 * cannot be read counts as changed, so no consumer keeps what can no longer be compared.
 */
export const referencesChange = Effect.fn('ContentPublication.referencesChange')(function* referencesChange(
  variant: Variant,
  next: ReadonlySet<string>,
  context: Handled,
) {
  if (variant.publishedRevisionId === null) {
    return changesReferences(new Set(), next);
  }
  const current = yield* context.services.revision(variant.variantId, variant.publishedRevisionId);
  const previous = current.pipe(Option.flatMap((revision) => revisionBindings(revision, variant.subjectKey)));
  return Option.match(previous, { onNone: () => true, onSome: (before) => changesReferences(before, next) });
});

/** How one Action builds the two Outbox messages it owns. */
export interface PublicationMessages {
  readonly bindingChanged: (payload: OutboxPayload) => OutboxMessage;
  readonly publicationChanged: (payload: OutboxPayload) => OutboxMessage;
}

/**
 * One publication change with its signals and audit evidence, all in the Action transaction. The answer holds ids, the
 * version and the position of the publication change only.
 */
export const applyPublication = Effect.fn('ContentPublication.apply')(function* applyPublication(
  change: {
    readonly addresses?: readonly (typeof addressChange.Type)[];
    readonly bindingsChanged: boolean;
    readonly kind: 'PUBLISHED' | 'WITHDRAWN';
    readonly revisionId: string;
    readonly variant: Variant;
  },
  messages: PublicationMessages,
  context: Handled,
) {
  const { contentId, variantId } = change.variant;
  const changed = { contentId, revisionId: change.revisionId, variantId };
  const recorded = yield* context.services.record({ ...change, principalId: context.scope.principalId });
  const emit = Effect.fnUntraced(function* emit(
    eventType: keyof typeof publicationDomainEvents,
    changePosition: number,
    message: (payload: OutboxPayload) => OutboxMessage,
  ) {
    const payload = { ...changed, changePosition, tenantId: context.scope.tenantId };
    const event = yield* context.addDomainEvent({
      eventType,
      payloadJson: payload,
      producerModuleKey: MODULE_KEY,
      subjectModuleKey: MODULE_KEY,
      subjectResourceId: variantId,
      subjectResourceType: 'commerce.content.content-variant',
    });
    yield* context.addOutboxMessage(event, message(payload));
  });
  yield* emit(publicationChangedTopic, recorded.changePosition, messages.publicationChanged);
  if (Option.isSome(recorded.bindingChangePosition)) {
    yield* emit(bindingChangedTopic, recorded.bindingChangePosition.value, messages.bindingChanged);
  }
  const { changePosition, publicationVersion } = recorded;
  const answer = { ...changed, changePosition, publicationVersion };
  const replaced = change.kind === 'PUBLISHED' ? replacedRevision(change.variant) : {};
  yield* context.recordAuditEvidence({
    ...answer,
    ...replaced,
    ...(change.addresses && { addresses: change.addresses }),
    outcome: 'APPLIED',
  });
  return answer;
});
