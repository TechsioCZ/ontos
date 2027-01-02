import { PAGE_KINDS } from '@app/content-contracts/content';
import { selectionScopeKey } from '@app/content-contracts/selection';
import { SubjectKeySchema } from '@app/content-contracts/subject';
import type { ActionHandlerContext } from '@app/core-runtime';
import { ModuleKeySchema, RecordKeySchema } from '@app/core-runtime/access/ids';
import { Effect, Option, Schema } from 'effect';
import type { PageAddressSwitchSchema } from '../../shared/action-contracts.ts';
import {
  ContentContextForbidden,
  ContentRecordNotFound,
  ContentUnavailable,
  PageAddressConflict,
  StaleVersion,
} from '../../shared/content-errors.ts';
import { pageRouteBlocked } from '../../shared/page-address.ts';
import { OutboxPayloadSchema, outboxTopic } from '../../shared/outbox/commerce-content-selection-changed-v1.ts';
import { contentSelectionListRead } from '../api/content-selection-list.read.ts';
import { determinedIds } from '../domain/determined-ids.ts';
import type { LockedPublication, publishRevisionService } from '../services/content-publication.service.ts';
import type { DeterminationKey } from '../services/selection-determination.service.ts';
import { changeSelectionAction } from './change-selection.action.ts';
import { MODULE_KEY } from './content-action-support.ts';
import { publicationDomainEvents } from './publication-support.ts';
import { createPublishRevisionCommerceContentSelectionChangedV1OutboxMessage as selectionChanged } from './publish-revision-commerce-content-selection-changed-v1.outbox-message.ts';

export const publishEvents = { ...publicationDomainEvents, [outboxTopic]: OutboxPayloadSchema };
export type PublishContext = ActionHandlerContext<
  typeof publishEvents,
  Effect.Success<ReturnType<typeof publishRevisionService>>
>;
type Switch = typeof PageAddressSwitchSchema.Type;
type Current = Effect.Success<ReturnType<PublishContext['services']['lockDetermination']>>;

const stale = () => new StaleVersion({ code: 'stale_version' });
const unavailable = () => new ContentUnavailable({ code: 'content_read_unavailable' });
const addressKeys = ({ destination, language, source }: Switch) => {
  const key = (slug: string): DeterminationKey => ({
    language,
    subjectKey: SubjectKeySchema.make(''),
    target: { kind: 'TENANT' },
    useKey: `page-${slug}`,
  });
  const to = key(destination.slug);
  const from = source === undefined ? undefined : key(source.slug);
  const keys = from === undefined ? [to] : [from, to].toSorted((a, b) => (a.useKey < b.useKey ? -1 : 1));
  return { from, keys, to };
};

type AddressQuestion = Parameters<NonNullable<PublishContext['decideOwnAccess']>>[0];
export const pageAddressQuestions = (address: Switch): readonly AddressQuestion[] => [
  { carrier: contentSelectionListRead.descriptor, legalEntityScope: 'forbidden' as const },
  ...addressKeys(address).keys.map(({ language, target, useKey }) => ({
    carrier: changeSelectionAction.descriptor,
    legalEntityScope: 'forbidden' as const,
    target: {
      moduleKey: ModuleKeySchema.make(MODULE_KEY),
      recordKey: RecordKeySchema.make(selectionScopeKey({ language, target, use: { useKey } })),
    },
  })),
];

const requireAccess = Effect.fn('PageAddress.requireAccess')(function* requireAccess(
  context: PublishContext,
  address: Switch,
) {
  const { decideOwnAccess } = context;
  if (decideOwnAccess === undefined) {
    return yield* unavailable();
  }
  return yield* Effect.forEach(
    pageAddressQuestions(address),
    (question) =>
      decideOwnAccess(question).pipe(
        Effect.flatMap(({ outcome }) => {
          if (outcome === 'ALLOWED') {
            return Effect.void;
          }
          return Effect.fail(
            outcome === 'UNAVAILABLE'
              ? unavailable()
              : new ContentContextForbidden({ code: 'content_context_forbidden' }),
          );
        }),
      ),
    { concurrency: 1, discard: true },
  );
});

const writeAddress = Effect.fn('PageAddress.write')(function* writeAddress(
  context: PublishContext,
  key: DeterminationKey,
  current: Current,
  variant: LockedPublication | null,
) {
  const previous = Option.getOrElse(current, () => ({
    choice: 'UNSET' as const,
    storefrontApplicationId: null,
    variantId: null,
  }));
  const variantId = variant?.variantId ?? null;
  const recorded = yield* context.services.recordDetermination({
    contentId: variant?.contentId,
    current,
    key,
    next: { choice: variant === null ? 'UNSET' : 'VARIANT', storefrontApplicationId: null, variantId },
    previous,
    principalId: context.scope.principalId,
  });
  // Missing rows cannot be locked. The unique insert decides a concurrent first claim.
  if (Option.isNone(recorded)) {
    return yield* stale();
  }
  const { changePosition, selectionId } = recorded.value;
  const payload = {
    ...key,
    ...determinedIds({ contentId: variant?.contentId, previousVariantId: previous.variantId, variantId }),
    changePosition,
    tenantId: context.scope.tenantId,
  };
  const event = yield* context.addDomainEvent({
    eventType: outboxTopic,
    payloadJson: payload,
    producerModuleKey: MODULE_KEY,
    subjectModuleKey: MODULE_KEY,
    subjectResourceId: selectionId,
    subjectResourceType: 'commerce.content.use-selection',
  });
  yield* context.addOutboxMessage(event, selectionChanged(payload));
  return recorded.value;
});

const lockAddresses = Effect.fn('PageAddress.lock')(function* lockAddresses(
  context: PublishContext,
  address: Switch,
  variantId: string,
) {
  const { destination, source } = address;
  const { from, keys, to } = addressKeys(address);
  if (source === undefined && (yield* context.services.hasPageAddress(variantId, address.language))) {
    return yield* stale();
  }
  const rows = yield* Effect.forEach(keys, (scope) => context.services.lockDetermination(scope), { concurrency: 1 });
  const locked = new Map(keys.map((scope, index) => [scope.useKey, rows[index]]));
  const prior = from === undefined ? Option.none() : (locked.get(from.useKey) ?? Option.none());
  if (
    source !== undefined &&
    (Option.isNone(prior) ||
      prior.value.choice !== 'VARIANT' ||
      prior.value.variantId !== variantId ||
      prior.value.version !== source.expectedVersion)
  ) {
    return yield* stale();
  }
  const current = locked.get(to.useKey) ?? Option.none();
  const row = Option.getOrNull(current);
  if (row?.choice === 'NONE' || (row?.choice === 'VARIANT' && row.variantId !== variantId)) {
    return yield* new PageAddressConflict({ code: 'page_address_occupied' });
  }
  if ((row?.version ?? 0) !== destination.expectedVersion) {
    return yield* stale();
  }
  return { current, from, prior, row, to };
});

export const switchPageAddress = Effect.fn('PageAddress.switch')(function* switchAddress(
  address: Switch,
  revisionId: string,
  variant: LockedPublication,
  context: PublishContext,
) {
  const { destination, language, source } = address;
  if (
    !Schema.is(Schema.Literals(PAGE_KINDS))(variant.kind) ||
    variant.subjectKey !== '' ||
    variant.language !== language ||
    variant.scopeKind !== 'TENANT'
  ) {
    return yield* new ContentRecordNotFound({ code: 'content_record_not_found' });
  }
  if (
    variant.headRevisionId !== revisionId ||
    variant.draftSlug !== destination.slug ||
    source?.slug === destination.slug
  ) {
    return yield* stale();
  }
  if (pageRouteBlocked(destination.slug, source?.slug)) {
    return yield* new PageAddressConflict({ code: 'page_address_reserved' });
  }
  yield* requireAccess(context, address);
  const { current, from, prior, row, to } = yield* lockAddresses(context, address, variant.variantId);
  const assigned = row?.choice === 'VARIANT' ? undefined : yield* writeAddress(context, to, current, variant);
  const removed = from === undefined ? undefined : yield* writeAddress(context, from, prior, null);
  yield* context.services.clearDraftSlug(variant);
  return {
    addresses: [assigned, removed].filter((item) => item !== undefined),
    addressVersion: assigned?.version ?? destination.expectedVersion,
  };
});
