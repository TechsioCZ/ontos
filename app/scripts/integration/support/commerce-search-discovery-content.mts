import { randomUUID } from 'node:crypto';

import {
  executeCreateContentWithAuthorization,
  executeCreateVariantWithAuthorization,
  executeSaveRevisionWithAuthorization,
  executePublishRevisionWithAuthorization,
  executeChangeSelectionWithAuthorization,
  executeWithdrawPublicationWithAuthorization,
} from '../../../verticals/content/shared/content-client.ts';
import type { ContentScope } from '../../../packages/content-contracts/src/domain/scope.ts';
import { ContentDocumentSchema } from '../../../packages/content-contracts/src/document/document.ts';
import { Effect, Redacted, Schema } from 'effect';

import {
  CreateContentResultSchema,
  CreateVariantResultSchema,
  SaveRevisionResultSchema,
  PublishRevisionResultSchema,
  ChangeSelectionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../../verticals/content/shared/action-contracts.ts';
import {
  discoveryLimitCorpus,
  discoveryPrivateFacts,
  discoveryPublication,
} from './commerce-search-discovery-expected.mts';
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

const makeDocument = (title: string) =>
  Schema.decodeUnknownEffect(ContentDocumentSchema)({
    blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], type: 'paragraph' }],
    title,
  });

const tenantTarget = { kind: 'TENANT' } as const;
const publicationActions = (access: DiscoveryContentAccess, target: ContentScope = tenantTarget) => {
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
      published.changePosition === undefined ||
      published.changePosition <= 0
    ) {
      return yield* unexpected('publish-revision');
    }
    return { position: published.changePosition, unit: { contentId, revisionId, variantId } };
  });
  type Published = Effect.Success<ReturnType<typeof publish>>;
  const select = Effect.fnUntraced(function* select({ position, unit }: Published, useKey: string) {
    const selected = yield* act('change-selection', ChangeSelectionResultSchema, (...args) =>
      executeChangeSelectionWithAuthorization(
        { choice: 'VARIANT', expectedVersion: 0, language, target, use: { useKey }, variantId: unit.variantId },
        ...args,
      ),
    );
    if (selected.version !== 1 || selected.changePosition === undefined || selected.changePosition <= position) {
      return yield* unexpected('change-selection');
    }
    return selected.changePosition;
  });
  const saveDraft = Effect.fnUntraced(function* saveDraft(page: Published['unit'], title: string) {
    const document = yield* makeDocument(title);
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
    return draft.revisionId;
  });
  const withdraw = Effect.fnUntraced(function* withdraw(
    { contentId, revisionId, variantId }: Published['unit'],
    position: number,
  ) {
    const receipt = yield* act('withdraw-publication', WithdrawPublicationResultSchema, (...args) =>
      executeWithdrawPublicationWithAuthorization({ contentId, expectedPublicationVersion: 1, variantId }, ...args),
    );
    if (
      receipt.contentId !== contentId ||
      receipt.variantId !== variantId ||
      receipt.revisionId !== revisionId ||
      receipt.publicationVersion !== 2 ||
      receipt.changePosition <= position
    ) {
      yield* unexpected('withdraw-publication');
    }
    return receipt;
  });
  const publishSelected = Effect.fnUntraced(function* publishSelected(
    kind: 'PAGE' | 'ARTICLE',
    title: string,
    useKey: string,
    internalName: string = title,
  ) {
    const published = yield* publish(kind, title, internalName);
    yield* select(published, useKey);
    return { ...published.unit, useKey };
  });
  return { publish, publishSelected, saveDraft, select, withdraw };
};

export interface DiscoveryPublication {
  readonly contentId: string;
  readonly revisionId: string;
  readonly select: Effect.Effect<
    { readonly draftRevisionId: string; readonly withdraw: Effect.Effect<void, unknown> },
    unknown
  >;
  readonly useKey: string;
  readonly variantId: string;
}

export const startDiscoveryPublication = Effect.fn('Discovery.startPublication')(function* startPublication(
  access: DiscoveryContentAccess,
) {
  const { publish, saveDraft, select, withdraw } = publicationActions(access);
  const { draftTitle, title, useKey } = discoveryPublication;
  const published = yield* publish('PAGE', title);
  return {
    ...published.unit,
    select: Effect.gen(function* selectPublication() {
      const position = yield* select(published, useKey);
      const draftRevisionId = yield* saveDraft(published.unit, draftTitle);
      return { draftRevisionId, withdraw: Effect.asVoid(withdraw(published.unit, position)) };
    }),
    useKey,
  } satisfies DiscoveryPublication;
});

const guideTitle = 'Horní hrnek průvodce';
const guideUseKey = 'discovery-mug-guide';

export const seedDiscoverySecondPage = Effect.fn('Discovery.seedSecondPage')(function* seedSecondPage(
  access: DiscoveryContentAccess,
) {
  return yield* publicationActions(access).publishSelected('PAGE', guideTitle, guideUseKey);
});

/** Visibility proofs need the same public and hidden documents, but only the group limit
 * proof asks for the separate matching corpus. Every document retains its own revision chain. */
export const seedDiscoveryContent = Effect.fn('Discovery.seedContent')(function* seedContent(
  access: DiscoveryContentAccess,
  purpose: 'visibility' | 'limits',
) {
  const { publish, publishSelected, saveDraft } = publicationActions(access);
  const page = yield* publishSelected('PAGE', guideTitle, guideUseKey, discoveryPrivateFacts.internalTitle);
  const draftRevisionId = yield* saveDraft(page, discoveryPrivateFacts.draftTitle);
  const article = yield* publishSelected('ARTICLE', 'Horní hrnek novinky', 'discovery-mug-news');
  const { unit: hidden } = yield* publish('PAGE', 'Horní hrnek tajný');
  const limits =
    purpose === 'limits'
      ? yield* Effect.all(
          discoveryLimitCorpus.content.map(({ title, useKey }) => publishSelected('PAGE', title, useKey)),
        )
      : [];
  const units = [page, article, hidden, ...limits];
  for (const field of ['contentId', 'variantId', 'revisionId'] as const) {
    if (new Set(units.map((unit) => unit[field])).size !== units.length) {
      return yield* unexpected('duplicate content identity');
    }
  }
  if (units.some((unit) => unit.revisionId === draftRevisionId)) {
    return yield* unexpected('duplicate content identity');
  }
  return { article, draftRevisionId, hidden, limits: Object.freeze(limits), page };
});

export const seedDiscoveryScopedPages = Effect.fn('Discovery.seedScopedPages')(function* seedScopedPages(
  access: DiscoveryContentAccess,
  storefrontAppId: Extract<ContentScope, { kind: 'STOREFRONT' }>['storefrontAppId'],
) {
  const useKey = 'discovery-regional-news';
  const pages = [];
  for (const [scope, suffix] of [
    [{ kind: 'TENANT' }, 'centrala'],
    [{ channel: 'B2C', kind: 'CHANNEL' }, 'obchod'],
    [{ channel: 'B2C', kind: 'STOREFRONT', storefrontAppId }, 'vychod'],
  ] as const) {
    const title = `Keramika region ${suffix}`;
    const { publish, select, withdraw } = publicationActions(access, scope);
    const published = yield* publish('ARTICLE', title);
    const position = yield* select(published, useKey);
    const page = { ...published.unit, useKey };
    pages.push({ page, path: `/clanky/zpravy-${suffix}`, scope, title, withdraw: withdraw(published.unit, position) });
  }
  return pages;
});
