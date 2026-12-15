import { randomUUID } from 'node:crypto';

import {
  executeCreateContentWithAuthorization,
  executeCreateVariantWithAuthorization,
  executeSaveRevisionWithAuthorization,
  executePublishRevisionWithAuthorization,
  executeChangeSelectionWithAuthorization,
} from '../../../verticals/content/shared/content-client.ts';
import { ContentDocumentSchema } from '../../../packages/content-contracts/src/document/document.ts';
import { Effect, Redacted, Schema } from 'effect';

import {
  CreateContentResultSchema,
  CreateVariantResultSchema,
  SaveRevisionResultSchema,
  PublishRevisionResultSchema,
  ChangeSelectionResultSchema,
} from '../../../verticals/content/shared/action-contracts.ts';
import { discoveryLimitCorpus, discoveryPrivateFacts } from './commerce-search-discovery-expected.mts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

interface DiscoveryContentAccess {
  readonly compositionRevision: string;
  readonly ownerBaseUrl: (appId: 'content') => string | URL;
  readonly signBuyer: (audience: 'content', legalEntity: false) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly tenantId: string;
}
const unexpected = (action: string) => Effect.fail(new Error(`Discovery fixture ${action}: unexpected owner receipt`));

const contentActions =
  (access: DiscoveryContentAccess) =>
  <A, I>(
    action: Parameters<typeof runDiscoveryOwnerAction>[0],
    schema: Schema.Codec<A, I>,
    invoke: (
      header: string,
      correlation: string,
      options: {
        readonly baseUrl: string | URL;
        readonly compositionRevision: string;
        readonly idempotencyKey: string;
      },
    ) => Effect.Effect<unknown, unknown>,
  ) =>
    Effect.gen(function* runContentAction() {
      const authorization = yield* access
        .signBuyer('content', false)
        .pipe(Effect.mapError(() => new Error(`Discovery fixture ${action}: buyer authorization unavailable`)));
      return yield* runDiscoveryOwnerAction(
        action,
        schema,
        invoke(Redacted.value(authorization), randomUUID(), {
          baseUrl: access.ownerBaseUrl('content'),
          compositionRevision: access.compositionRevision,
          idempotencyKey: randomUUID(),
        }),
      );
    });
const saveAction = 'save-revision';
const language = 'cs-CZ';
const target = { kind: 'TENANT' } as const;

const makeDocument = (title: string) =>
  Schema.decodeUnknownEffect(ContentDocumentSchema)({
    blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], type: 'paragraph' }],
    title,
  });

export const seedDiscoveryContent = Effect.fn('Discovery.seedContent')(function* seedContent(
  access: DiscoveryContentAccess,
) {
  const act = contentActions(access);
  const publish = Effect.fnUntraced(function* publish(
    kind: 'PAGE' | 'ARTICLE',
    title: string,
    internalName: string = title,
  ) {
    const created = yield* act('create-content', CreateContentResultSchema, (...args) =>
      executeCreateContentWithAuthorization({ internalName, kind }, ...args),
    );
    if (created.version !== 1) {
      return yield* unexpected('create-content');
    }
    const { contentId } = created;
    const variant = yield* act('create-variant', CreateVariantResultSchema, (...args) =>
      executeCreateVariantWithAuthorization({ contentId, language, scope: target }, ...args),
    );
    if (variant.contentId !== contentId || variant.publicationVersion !== 0) {
      return yield* unexpected('create-variant');
    }
    const { variantId } = variant;
    const document = yield* makeDocument(title);
    const saved = yield* act(saveAction, SaveRevisionResultSchema, (...args) =>
      executeSaveRevisionWithAuthorization({ contentId, document, variantId }, ...args),
    );
    if (saved.contentId !== contentId || saved.variantId !== variantId || saved.sequence !== 1) {
      return yield* unexpected(saveAction);
    }
    const { revisionId } = saved;
    const published = yield* act('publish-revision', PublishRevisionResultSchema, (...args) =>
      executePublishRevisionWithAuthorization(
        { contentId, expectedPublicationVersion: 0, revisionId, variantId },
        ...args,
      ),
    );
    if (
      published.contentId !== contentId ||
      published.variantId !== variantId ||
      published.revisionId !== revisionId ||
      published.publicationVersion !== 1 ||
      (published.changePosition ?? 0) === 0
    ) {
      return yield* unexpected('publish-revision');
    }
    return { contentId, revisionId, variantId };
  });
  const select = Effect.fnUntraced(function* select(
    kind: 'PAGE' | 'ARTICLE',
    title: string,
    useKey: string,
    internalName: string = title,
  ) {
    const unit = yield* publish(kind, title, internalName);
    const selected = yield* act('change-selection', ChangeSelectionResultSchema, (...args) =>
      executeChangeSelectionWithAuthorization(
        { choice: 'VARIANT', expectedVersion: 0, language, target, use: { useKey }, variantId: unit.variantId },
        ...args,
      ),
    );
    if (selected.version !== 1 || (selected.changePosition ?? 0) === 0) {
      return yield* unexpected('change-selection');
    }
    return { ...unit, useKey };
  });
  const page = yield* select(
    'PAGE',
    'Horní hrnek průvodce',
    'discovery-mug-guide',
    discoveryPrivateFacts.internalTitle,
  );
  const document = yield* makeDocument(discoveryPrivateFacts.draftTitle);
  const draft = yield* act(saveAction, SaveRevisionResultSchema, (...args) =>
    executeSaveRevisionWithAuthorization(
      { contentId: page.contentId, document, expectedHeadRevisionId: page.revisionId, variantId: page.variantId },
      ...args,
    ),
  );
  if (
    draft.contentId !== page.contentId ||
    draft.variantId !== page.variantId ||
    draft.sequence !== 2 ||
    draft.revisionId === page.revisionId
  ) {
    return yield* unexpected(saveAction);
  }
  const article = yield* select('ARTICLE', 'Horní hrnek novinky', 'discovery-mug-news');
  const hidden = yield* publish('PAGE', 'Horní hrnek tajný');
  const limits = yield* Effect.all(
    discoveryLimitCorpus.content.map(({ title, useKey }) => select('PAGE', title, useKey)),
  );
  const units = [page, article, hidden, ...limits];
  for (const field of ['contentId', 'variantId', 'revisionId'] as const) {
    if (new Set(units.map((unit) => unit[field])).size !== units.length) {
      return yield* unexpected('duplicate content identity');
    }
  }
  if (units.some((unit) => unit.revisionId === draft.revisionId)) {
    return yield* unexpected('duplicate content identity');
  }
  return { article, draftRevisionId: draft.revisionId, hidden, limits: Object.freeze(limits), page };
});
