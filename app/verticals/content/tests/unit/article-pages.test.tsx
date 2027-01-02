import { SystemEditorPage } from '../../src/routes/[lang]/obsah/stranky/[id]/page.tsx';
import { NewSystemPage } from '../../src/routes/[lang]/obsah/stranky/nova/page.tsx';
import { preloadPage as preloadSystemPages, SystemPage } from '../../src/routes/[lang]/obsah/stranky/page.tsx';
// @rstest-environment happy-dom
// The staff article pages ("Články") run under the module's real i18n and router. Their clients reach the owner
// contracts through in-process HTTP, so what is asserted is what Content's own Actions and reads receive.
import {
  acted,
  buttons,
  passFakeTime,
  settleOnFakeTimers,
  text,
  unmountAll,
  waitUntil,
} from '@app/admin-ui/testing/module-ui';
import { spanText } from '@app/content-contracts/document/inline';
import type { ArticleImageRequest } from '@app/content-contracts/article-image';
import { ArticleImageApi } from '@app/content-contracts/article-image';
import { downloadImage } from '../../src/cms/media/media-client.ts';
import { storeImage } from '../../src/cms/article-client.ts';
import type { UploadArticleImagePayloadSchema } from '../../shared/action-contracts.ts';
import { ContentHistoryApi, ContentHistoryResponseSchema } from '@app/content-contracts/content-history';
import {
  ContentManagementDetailApi,
  ContentManagementDetailResponseSchema,
} from '@app/content-contracts/content-management-detail';
import {
  ContentManagementListApi,
  ContentManagementListForbiddenProblemSchema,
  ContentManagementListResponseSchema,
} from '@app/content-contracts/content-management-list';
import {
  ContentRevisionPreviewApi,
  ContentRevisionPreviewResponseSchema,
  FIRST_CONTENT_REVISION_SEQUENCE,
} from '@app/content-contracts/content-revision-preview';
import {
  ContentSelectionListApi,
  ContentSelectionListForbiddenProblemSchema,
  ContentSelectionListResponseSchema,
  ContentSelectionListUnavailableProblemSchema,
} from '@app/content-contracts/content-selection-list';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { DateTime, Deferred, Effect, Layer, Option, Record, Schema } from 'effect';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';

import { ChangeSelectionActionApi } from '../../shared/apis/change-selection-action.ts';
import { CreateContentActionApi } from '../../shared/apis/create-content-action.ts';
import { CreateVariantActionApi } from '../../shared/apis/create-variant-action.ts';
import {
  PublishRevisionActionApi,
  PublishRevisionActionAlreadyCommittedProblemSchema,
  PublishRevisionActionCommitIndeterminateProblemSchema,
  PublishRevisionActionForbiddenProblemSchema,
} from '../../shared/apis/publish-revision-action.ts';
import {
  RenameContentActionApi,
  RenameContentActionConflictProblemSchema,
} from '../../shared/apis/rename-content-action.ts';
import {
  SaveRevisionActionApi,
  SaveRevisionActionForbiddenProblemSchema,
} from '../../shared/apis/save-revision-action.ts';
import { WithdrawPublicationActionApi } from '../../shared/apis/withdraw-publication-action.ts';
import { createContentActionSchemaErrorLive } from '../../api/create-content-action-problems.ts';
import { createVariantActionSchemaErrorLive } from '../../api/create-variant-action-problems.ts';
import { renameContentActionSchemaErrorLive } from '../../api/rename-content-action-problems.ts';
import {
  saveRevisionActionProblem,
  saveRevisionActionSchemaErrorLive,
} from '../../api/save-revision-action-problems.ts';
import { changeSelectionActionSchemaErrorLive } from '../../api/change-selection-action-problems.ts';
import { publishRevisionActionSchemaErrorLive } from '../../api/publish-revision-action-problems.ts';
import { withdrawPublicationActionSchemaErrorLive } from '../../api/withdraw-publication-action-problems.ts';
import type { ChangeSelectionPayloadSchema } from '../../shared/actions/change-selection.ts';
import type { CreateContentPayloadSchema } from '../../shared/actions/create-content.ts';
import type { CreateVariantPayloadSchema } from '../../shared/actions/create-variant.ts';
import type { PublishRevisionPayloadSchema } from '../../shared/actions/publish-revision.ts';
import { SaveRevisionPayloadSchema } from '../../shared/actions/save-revision.ts';
import type { WithdrawPublicationPayloadSchema } from '../../shared/actions/withdraw-publication.ts';
import { ArticleEditorPage, ArticleEditorRouteParams } from '../../src/routes/[lang]/obsah/clanky/[id]/page.tsx';
import { NewArticlePage } from '../../src/routes/[lang]/obsah/clanky/novy/page.tsx';
import { ArticlesPage, preloadPage as preloadArticles } from '../../src/routes/[lang]/obsah/clanky/page.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const t = moduleText('cs');
const list = (key: string) => t(`content.pages.articles.${key}`);
const editor = (key: string) => t(`content.pages.articleEditor.${key}`);

const uuid = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PRINCIPAL = uuid(900);
const NEW_ARTICLE = uuid(70);
const TENANT = { kind: 'TENANT' } as const;

interface StoredArticle {
  readonly contentId: string;
  contentVersion: number;
  draftSlug?: string | null;
  head: string;
  readonly kind: 'ARTICLE' | 'LEGAL_PAGE';
  publishedAt: DateTime.Utc | null;
  publishedRevision: string | null;
  selectedAt?: DateTime.Utc;
  slug: string;
  state: 'NEVER_PUBLISHED' | 'PUBLISHED' | 'WITHDRAWN';
  readonly title: string;
  version: number;
}

const stored = (n: number, title: string, slug: string, state: StoredArticle['state'], version: number) => ({
  contentId: uuid(n),
  contentVersion: 2,
  head: uuid(n + 50),
  kind: 'ARTICLE' as const,
  publishedAt: state === 'PUBLISHED' ? DateTime.makeUnsafe('2026-12-05T09:30:00Z') : null,
  publishedRevision: state === 'PUBLISHED' ? uuid(n + 50) : null,
  slug,
  state,
  title,
  version,
});
const variantOf = (article: StoredArticle) => uuid(Number(article.contentId.slice(-12)) + 100);

let articles: StoredArticle[] = [];
let listRefused = false;
let delaySave = false;
let publicationReply: 'lost' | 'unknown' | 'wrongAddress' | null = null;
let delayedReply = Promise.withResolvers<null>();
const renames: number[] = [];
let refusedOperation: 'save' | 'publish' | 'selection' | 'unavailable' | 'occupied' | null = null;
let revisionGate: Effect.Effect<void> = Effect.void;
let refuseRevision = false;
const previews: ArticleImageRequest[] = [];
type RecordedPayload =
  | typeof UploadArticleImagePayloadSchema.Encoded
  | typeof ChangeSelectionPayloadSchema.Encoded
  | typeof CreateContentPayloadSchema.Encoded
  | typeof CreateVariantPayloadSchema.Encoded
  | typeof PublishRevisionPayloadSchema.Encoded
  | typeof SaveRevisionPayloadSchema.Encoded
  | typeof WithdrawPublicationPayloadSchema.Encoded;
const calls: { readonly action: string; readonly payload: RecordedPayload }[] = [];
const sent = () => calls.map(({ action }) => action);
const payloadOf = (action: string) => calls.find((call) => call.action === action)?.payload;

const resetFixtures = () => {
  articles = [
    stored(1, 'Jak vybrat správný šroub', 'jak-vybrat-sroub', 'PUBLISHED', 3),
    stored(2, 'Nerez A2, nebo A4?', 'nerez-a2-a4', 'NEVER_PUBLISHED', 0),
    { ...stored(3, 'Obchodní podmínky', 'obchodni-podminky', 'PUBLISHED', 3), kind: 'LEGAL_PAGE' },
  ];
  listRefused = false;
  delaySave = false;
  publicationReply = null;
  delayedReply = Promise.withResolvers<null>();
  renames.length = 0;
  refusedOperation = null;
  refuseRevision = false;
  revisionGate = Effect.void;
  previews.length = 0;
  calls.length = 0;
};

const articleOf = (contentId: string) => articles.find((candidate) => candidate.contentId === contentId);
const found = (contentId: string) => {
  const article = articleOf(contentId);
  if (article === undefined) {
    throw new Error(`no fixture ${contentId}`);
  }
  return article;
};

const detailResponse = (contentId: string) => {
  const article = found(contentId);
  return Schema.decodeUnknownSync(ContentManagementDetailResponseSchema)({
    contentId,
    createdAt: '2026-12-01T10:00:00Z',
    internalName: article.title,
    kind: article.kind,
    selections: [
      {
        language: 'cs',
        selectionId: uuid(Number(contentId.slice(-12)) + 200),
        target: TENANT,
        use: { useKey: `${article.kind === 'ARTICLE' ? 'blog' : 'page'}-${article.slug}` },
        variantId: variantOf(article),
        version: 1,
      },
    ],
    variants: [
      {
        ...Record.getSomes({ draftSlug: Option.fromNullishOr(article.draftSlug) }),
        headRevisionId: article.head,
        language: 'cs',
        publication: {
          ...Record.getSomes({ publishedRevisionId: Option.fromNullOr(article.publishedRevision) }),
          state: article.state,
          version: article.version,
        },
        scope: TENANT,
        variantId: variantOf(article),
      },
    ],
    version: article.contentVersion,
  });
};
const listResponse = (overview: boolean) =>
  Schema.decodeUnknownSync(ContentManagementListResponseSchema)({
    contents: articles.map((article) => {
      const { selections, variants } = Schema.encodeSync(ContentManagementDetailResponseSchema)(
        detailResponse(article.contentId),
      );
      return {
        contentId: article.contentId,
        createdAt: '2026-12-01T10:00:00Z',
        internalName: article.title,
        kind: article.kind,
        ...(overview && {
          overview: {
            lastChangedAt:
              article.publishedAt === null ? '2026-12-03T08:00:00Z' : DateTime.formatIso(article.publishedAt),
            selections,
            variants: variants.map((variant) => ({ ...variant, title: article.title })),
          },
        }),
        version: article.contentVersion,
      };
    }),
  });
const historyResponse = (contentId: string) => {
  if (contentId === NEW_ARTICLE) {
    return Schema.decodeUnknownSync(ContentHistoryResponseSchema)({ contentId, events: [] });
  }
  const article = found(contentId);
  return Schema.decodeUnknownSync(ContentHistoryResponseSchema)({
    contentId,
    events:
      article.publishedAt === null
        ? []
        : [
            {
              changePosition: article.version === 3 ? 1 : 3,
              kind: 'PUBLISHED',
              principalId: PRINCIPAL,
              recordedAt: DateTime.formatIso(article.publishedAt),
              revisionId: article.publishedRevision,
              type: 'PUBLICATION',
              variantId: variantOf(article),
            },
            ...(article.selectedAt === undefined
              ? []
              : [
                  {
                    changePosition: 4,
                    language: 'cs',
                    next: { choice: 'VARIANT', variantId: variantOf(article) },
                    previous: { choice: 'UNSET' },
                    principalId: PRINCIPAL,
                    recordedAt: DateTime.formatIso(article.selectedAt),
                    subjectKey: '',
                    target: TENANT,
                    type: 'SELECTION',
                    useKey: `page-${article.slug}`,
                  },
                ]),
          ],
  });
};
const previewResponse = (contentId: string) => {
  const article = found(contentId);
  return Schema.decodeUnknownSync(ContentRevisionPreviewResponseSchema)({
    contentId,
    headRevisionId: article.head,
    kind: article.kind,
    language: 'cs',
    publication: {
      ...Record.getSomes({ publishedRevisionId: Option.fromNullOr(article.publishedRevision) }),
      state: article.state,
      version: article.version,
    },
    revision: {
      authorPrincipalId: PRINCIPAL,
      createdAt: '2026-12-03T08:00:00Z',
      document: {
        blocks: [
          { blockId: 'perex', spans: [{ text: `Perex: ${article.title}`, type: 'text' }], type: 'paragraph' },
          { blockId: 'b1', level: 2, text: 'Nadpis článku', type: 'heading' },
        ],
        title: article.title,
      },
      documentFormatVersion: 1,
      revisionId: article.head,
      sequence: 1,
    },
    revisions: [],
    scope: TENANT,
    status: 'PREVIEW',
    variantId: variantOf(article),
  });
};

const ImageApi = ArticleImageApi.prefix('/content-api');
const ListApi = ContentManagementListApi.prefix('/content-api');
const DetailApi = ContentManagementDetailApi.prefix('/content-api');
const HistoryApi = ContentHistoryApi.prefix('/content-api');
const PreviewApi = ContentRevisionPreviewApi.prefix('/content-api');
const SelectionApi = ContentSelectionListApi.prefix('/content-api');
const CreateContent = CreateContentActionApi.prefix('/content-api');
const CreateVariant = CreateVariantActionApi.prefix('/content-api');
const RenameContent = RenameContentActionApi.prefix('/content-api');
const SaveRevision = SaveRevisionActionApi.prefix('/content-api');
const ChangeSelection = ChangeSelectionActionApi.prefix('/content-api');
const PublishRevision = PublishRevisionActionApi.prefix('/content-api');
const WithdrawPublication = WithdrawPublicationActionApi.prefix('/content-api');

const refusal = Schema.decodeUnknownSync(ContentManagementListForbiddenProblemSchema)({
  _tag: 'ContentManagementListForbiddenProblem',
  detail: 'No grant',
  status: 403,
  title: 'Forbidden',
  type: 'urn:test:forbidden',
});

const saveRefusal = Schema.decodeUnknownSync(SaveRevisionActionForbiddenProblemSchema)({
  ...refusal,
  _tag: 'SaveRevisionActionForbiddenProblem',
  code: 'action_permission_denied',
});

const publishRefusal = Schema.decodeUnknownSync(PublishRevisionActionForbiddenProblemSchema)({
  ...refusal,
  _tag: 'PublishRevisionActionForbiddenProblem',
  code: 'action_permission_denied',
});

const selectionRefusal = Schema.decodeUnknownSync(ContentSelectionListForbiddenProblemSchema)({
  ...refusal,
  _tag: 'ContentSelectionListForbiddenProblem',
});

const selectionUnavailable = Schema.decodeUnknownSync(ContentSelectionListUnavailableProblemSchema)({
  ...refusal,
  _tag: 'ContentSelectionListUnavailableProblem',
  retryable: true,
  status: 503,
  title: 'Unavailable',
});
const emptyAddress = Schema.decodeUnknownSync(ContentSelectionListResponseSchema)({ events: [], selections: [] });
const occupiedAddress = Schema.decodeUnknownSync(ContentSelectionListResponseSchema)({
  events: [],
  selections: [
    {
      choice: 'VARIANT',
      language: 'cs',
      selectionId: uuid(98),
      target: TENANT,
      use: { useKey: 'page-obsazena' },
      variantId: uuid(99),
      version: 4,
    },
  ],
});

const NEW_VARIANT = uuid(71);
const NEW_REVISION = uuid(72);
const coverAssetRef = {
  moduleId: 'core.media',
  resourceId: uuid(73),
  resourceType: 'core.media.asset',
  tenantId: uuid(74),
} as const;

const record = (action: string, payload: RecordedPayload) => {
  calls.push({ action, payload });
};

const network = browserNetwork(
  shellGatewayIssuer({ content: '/content-api' }).application,
  serveApi(
    ImageApi,
    HttpApiBuilder.group(ImageApi, 'articleImage', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          previews.push(payload);
          return { contentBase64: '/9j/', mimeType: 'image/jpeg' as const };
        }),
      ),
    ),
  ),
  serveApi(
    ListApi,
    HttpApiBuilder.group(ListApi, 'contentManagementList', (group) =>
      group.handle('execute', ({ payload }) =>
        listRefused ? Effect.fail(refusal) : Effect.sync(() => listResponse(payload.overview === true)),
      ),
    ),
  ),
  serveApi(
    DetailApi,
    HttpApiBuilder.group(DetailApi, 'contentManagementDetail', (group) =>
      group.handle('execute', ({ payload }) => Effect.sync(() => detailResponse(payload.contentId))),
    ),
  ),
  serveApi(
    HistoryApi,
    HttpApiBuilder.group(HistoryApi, 'contentHistory', (group) =>
      group.handle('execute', ({ payload }) => Effect.sync(() => historyResponse(payload.contentId))),
    ),
  ),
  serveApi(
    PreviewApi,
    HttpApiBuilder.group(PreviewApi, 'contentRevisionPreview', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          expect(payload.revisionsBeforeSequence).toBe(FIRST_CONTENT_REVISION_SEQUENCE);
          return previewResponse(payload.contentId);
        }),
      ),
    ),
  ),
  serveApi(
    SelectionApi,
    HttpApiBuilder.group(SelectionApi, 'contentSelectionList', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.gen(function* selection() {
          if (refusedOperation === 'selection') {
            return yield* Effect.fail(selectionRefusal);
          }
          if (refusedOperation === 'unavailable') {
            return yield* Effect.fail(selectionUnavailable);
          }
          const occupied = refusedOperation === 'occupied' && payload.useKey === 'page-obsazena';
          return occupied ? occupiedAddress : emptyAddress;
        }),
      ),
    ),
  ),
  serveApi(
    CreateContent,
    HttpApiBuilder.group(CreateContent, 'createContentAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          record('create-content', payload);
          return { contentId: NEW_ARTICLE, version: 1 };
        }),
      ),
    ).pipe(Layer.provide(createContentActionSchemaErrorLive)),
  ),
  serveApi(
    CreateVariant,
    HttpApiBuilder.group(CreateVariant, 'createVariantAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          record('create-variant', payload);
          return { contentId: NEW_ARTICLE, publicationVersion: 0, variantId: NEW_VARIANT };
        }),
      ),
    ).pipe(Layer.provide(createVariantActionSchemaErrorLive)),
  ),
  serveApi(
    RenameContent,
    HttpApiBuilder.group(RenameContent, 'renameContentAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.gen(function* rename() {
          const article = found(payload.contentId);
          renames.push(payload.expectedVersion);
          if (payload.expectedVersion !== article.contentVersion) {
            return yield* Effect.fail(
              RenameContentActionConflictProblemSchema.make({
                code: 'stale_version',
                detail: 'Stale',
                status: 409,
                title: 'Conflict',
                type: 'urn:test:stale',
              }),
            );
          }
          article.contentVersion += 1;
          return { contentId: payload.contentId, version: article.contentVersion };
        }),
      ),
    ).pipe(Layer.provide(renameContentActionSchemaErrorLive)),
  ),
  serveApi(
    SaveRevision,
    HttpApiBuilder.group(SaveRevision, 'saveRevisionAction', (group) =>
      group
        .handle('uploadArticleImage', ({ payload }) =>
          Effect.sync(() => {
            record('upload-article-image', payload);
            return { mediaAssetRef: coverAssetRef };
          }),
        )
        .handle('execute', ({ payload }) =>
          Effect.gen(function* saveRevision() {
            record('save-revision', payload);
            yield* revisionGate;
            if (refuseRevision) {
              return yield* Effect.fail(saveRevisionActionProblem.internal());
            }
            if (delaySave) {
              yield* Effect.promise(() => delayedReply.promise);
            }
            if (refusedOperation === 'save') {
              return yield* Effect.fail(saveRefusal);
            }
            const article = articleOf(payload.contentId);
            const revisionId =
              payload.pageAddress?.addressOnly === true && article !== undefined ? article.head : NEW_REVISION;
            if (article !== undefined) {
              article.draftSlug = payload.pageAddress?.slug ?? null;
              article.head = revisionId;
            }
            return {
              ...(payload.coverUpload && { coverAssetRef }),
              contentId: payload.contentId,
              revisionId,
              ...(payload.pageAddress?.addressOnly !== true && { savedAt: '2026-12-17T10:00:00Z' }),
              sequence: 1,
              variantId: payload.variantId,
            };
          }),
        ),
    ).pipe(Layer.provide(saveRevisionActionSchemaErrorLive)),
  ),
  serveApi(
    ChangeSelection,
    HttpApiBuilder.group(ChangeSelection, 'changeSelectionAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          record('change-selection', payload);
          return { changePosition: 2, version: 1 };
        }),
      ),
    ).pipe(Layer.provide(changeSelectionActionSchemaErrorLive)),
  ),
  serveApi(
    PublishRevision,
    HttpApiBuilder.group(PublishRevision, 'publishRevisionAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.gen(function* publishRevision() {
          record('publish-revision', payload);
          if (refusedOperation === 'publish') {
            return yield* Effect.fail(publishRefusal);
          }
          const article = articleOf(payload.contentId);
          if (publicationReply === 'unknown') {
            return yield* Effect.fail(
              PublishRevisionActionCommitIndeterminateProblemSchema.make({
                detail: 'Resolve before retrying.',
                invocationId: uuid(789),
                resolution: 'RESOLVE_COMMIT',
                retryCommand: false,
                status: 503,
                title: 'Unknown',
                type: 'urn:test:unknown',
              }),
            );
          }
          const changed = article?.publishedRevision !== payload.revisionId;
          if (article !== undefined && payload.pageAddress !== undefined) {
            article.slug = publicationReply === 'wrongAddress' ? 'jinde' : payload.pageAddress.destination.slug;
            article.selectedAt = DateTime.makeUnsafe('2026-12-20T10:00:00Z');
            article.draftSlug = null;
          }
          if (article !== undefined && changed) {
            article.state = 'PUBLISHED';
            article.publishedRevision = payload.revisionId;
            article.publishedAt = DateTime.makeUnsafe('2026-12-19T10:00:00Z');
            article.version += 1;
          }
          if (publicationReply !== null) {
            if (publicationReply === 'lost') {
              yield* Effect.promise(() => delayedReply.promise);
            }
            return yield* Effect.fail(
              PublishRevisionActionAlreadyCommittedProblemSchema.make({
                code: 'action_already_committed',
                detail: 'Refresh reads.',
                invocationId: uuid(789),
                resolution: 'REFRESH_GOVERNED_READS',
                retryCommand: false,
                status: 409,
                title: 'Already committed',
                type: 'urn:test:committed',
              }),
            );
          }
          return {
            ...(payload.pageAddress && { addressVersion: 1 }),
            ...(changed && { changePosition: 3 }),
            contentId: payload.contentId,
            publicationVersion: article?.version ?? 1,
            revisionId: payload.revisionId,
            variantId: payload.variantId,
          };
        }),
      ),
    ).pipe(Layer.provide(publishRevisionActionSchemaErrorLive)),
  ),
  serveApi(
    WithdrawPublication,
    HttpApiBuilder.group(WithdrawPublication, 'withdrawPublicationAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          record('withdraw-publication', payload);
          const article = found(payload.contentId);
          const revisionId = article.publishedRevision ?? article.head;
          article.state = 'WITHDRAWN';
          article.publishedRevision = null;
          article.version += 1;
          return {
            changePosition: 4,
            contentId: payload.contentId,
            publicationVersion: article.version,
            revisionId,
            variantId: payload.variantId,
          };
        }),
      ),
    ).pipe(Layer.provide(withdrawPublicationActionSchemaErrorLive)),
  ),
);

const mountList = Effect.gen(function* mountListPage() {
  yield* pinTestDocument;
  yield* mountInRoute(<ArticlesPage />, { language: 'cs', path: 'obsah/clanky', url: '/cs/obsah/clanky' });
  yield* networkIdle;
});
const mountNew = Effect.gen(function* mountNewArticle() {
  yield* pinTestDocument;
  yield* mountInRoute(<NewArticlePage />, {
    language: 'cs',
    path: 'obsah/clanky/novy',
    url: '/cs/obsah/clanky/novy',
  });
  yield* networkIdle;
});
const mountEdit = (id: string) =>
  Effect.gen(function* mountArticleEditor() {
    yield* pinTestDocument;
    yield* mountInRoute(
      <ArticleEditorPage routeParams={yield* Schema.decodeUnknownEffect(ArticleEditorRouteParams)({ id })} />,
      { language: 'cs', path: 'obsah/clanky/$id', url: `/cs/obsah/clanky/${id}` },
    );
    yield* networkIdle;
  });

const mountLegalPage = Effect.gen(function* mountLegalPageEditor() {
  yield* Layer.build(network);
  yield* pinTestDocument;
  const id = uuid(3);
  yield* mountInRoute(
    <SystemEditorPage routeParams={yield* Schema.decodeUnknownEffect(ArticleEditorRouteParams)({ id })} />,
    { language: 'cs', path: 'obsah/stranky/$id', url: `/cs/obsah/stranky/${id}` },
  );
  yield* networkIdle;
  yield* waitUntil(() => text().includes('Perex: Obchodní podmínky'));
});

const typeInto = (selector: string, value: string) =>
  acted(() => {
    const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (field === null) {
      throw new Error(`Missing field ${selector}`);
    }
    const prototype = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const pasteText = (index: number, value: string) =>
  Effect.gen(function* paste() {
    yield* waitUntil(() => document.querySelectorAll('[contenteditable="true"]').length > index);
    yield* acted(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      document
        .querySelectorAll('[contenteditable="true"]')
        .item(index)
        ?.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }));
    });
  });
const rowOf = (title: string) => {
  const row = [...document.querySelectorAll('tbody tr')].find((candidate) => candidate.textContent?.includes(title));
  if (row === undefined) {
    throw new Error(`No row for ${title}`);
  }
  return row;
};
const rowButton = (title: string, label: string) => {
  const button = [...rowOf(title).querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (button === undefined) {
    throw new Error(`No ${label} button in the row of ${title}`);
  }
  return button;
};

beforeEach(resetFixtures);
afterEach(unmountAll);

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=';
const chooseImage = (method: 'browse' | 'drop', bodyAlt?: string) =>
  Effect.gen(function* selectImage() {
    const apply = bodyAlt === undefined ? 'Použít obrázek' : 'Vložit obrázek';
    yield* acted(() => buttons(bodyAlt === undefined ? 'Vybrat obrázek' : 'Obrázek')[0]?.click());
    yield* waitUntil(() => buttons(apply).length > 0);
    yield* acted(() => {
      const file = new File([Uint8Array.fromBase64(png)], 'foto.png', { type: 'image/png' });
      if (method === 'drop') {
        for (const type of ['dragover', 'drop']) {
          const drop = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
            dataTransfer: {
              items: [{ getAsFile: () => file, kind: 'file', webkitGetAsEntry: () => ({ isFile: true }) }],
              types: ['Files'],
            },
          });
          document.querySelector('[data-part="dropzone"]')?.dispatchEvent(drop);
        }
        return;
      }
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const picker = Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>('input[type=file]')));
      picker.files = transfer.files;
      picker.dispatchEvent(new Event('input', { bubbles: true }));
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    yield* waitUntil(() => document.querySelector('[role=dialog] img') !== null);
    expect(buttons(apply)[0]?.disabled).toBe(true);
    yield* typeInto('input[id$="-alt"]', bodyAlt ?? 'Šroubek');
    yield* acted(() => buttons(apply)[0]?.click());
    yield* waitUntil(
      () =>
        document.querySelector(bodyAlt === undefined ? 'aside img[alt="Šroubek"]' : `figure img[alt="${bodyAlt}"]`) !==
        null,
    );
  });

it.live('cancelling an image edit and abandoning a new article leave the cover and body files local', () =>
  Effect.gen(function* abandon() {
    yield* Layer.build(network);
    yield* mountNew;
    yield* chooseImage('browse');
    yield* acted(() => buttons('Upravit nebo nahradit')[0]?.click());
    yield* typeInto('input[id$="-alt"]', 'Nepoužívat');
    yield* acted(() => buttons('Zavřít')[0]?.click());
    yield* waitUntil(() => document.querySelector('[role=dialog]') === null);
    expect(document.querySelector('aside img')?.getAttribute('alt')).toBe('Šroubek');
    yield* chooseImage('drop', 'Dílna');
    unmountAll();
    yield* networkIdle;
    expect(sent()).toEqual([]);
  }),
);

it.live('retries images on a saved draft and keeps edits made while the revision is in flight', () =>
  Effect.gen(function* savedCover() {
    yield* Layer.build(network);
    yield* mountEdit(uuid(2));
    yield* waitUntil(() => text().includes('Perex: Nerez'));
    yield* chooseImage('browse');
    yield* chooseImage('browse', 'Detail');
    expect(sent()).toEqual([]);
    expect(previews).toEqual([]);
    const save = () => buttons(editor('actions.save'))[0]?.click();
    refuseRevision = true;
    yield* acted(save);
    yield* waitUntil(() => text().includes(editor('errors.unavailable')));
    expect(document.querySelector('aside img[alt="Šroubek"]')?.getAttribute('src')).toContain(png);
    expect(document.querySelector('figure img[alt="Detail"]')?.getAttribute('src')).toContain(png);
    const gate = yield* Deferred.make<boolean>();
    revisionGate = Deferred.await(gate).pipe(Effect.asVoid);
    refuseRevision = false;
    yield* acted(save);
    yield* waitUntil(() => sent().filter((action) => action === 'save-revision').length === 2);
    yield* acted(() => buttons('Upravit obrázek')[0]?.click());
    yield* typeInto('input[id$="-alt"]', 'Nový detail');
    yield* acted(() => buttons('Uložit změny')[0]?.click());
    yield* acted(() => buttons('Upravit nebo nahradit')[0]?.click());
    yield* typeInto('input[id$="-alt"]', 'Nový popis');
    yield* acted(() => buttons('Použít obrázek')[0]?.click());
    yield* Deferred.succeed(gate, true);
    yield* networkIdle;
    yield* waitUntil(() => text().includes(editor('actions.newerEdits')));
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(true);
    yield* waitUntil(() => previews.length > 0);
    expect(previews[0]).toEqual({ assetId: uuid(73), preview: true, rendition: 'full', variantId: uuid(102) });
    expect(payloadOf('save-revision')).toMatchObject({
      contentId: uuid(2),
      coverUpload: { alt: 'Šroubek', image: { full: { contentBase64: png } } },
      expectedHeadRevisionId: uuid(52),
      variantId: uuid(102),
    });
    yield* acted(save);
    yield* networkIdle;
    expect(sent()).toEqual(['upload-article-image', 'save-revision', 'save-revision', 'save-revision']);
    expect(calls.at(-1)?.payload).toMatchObject({
      document: {
        blocks: expect.arrayContaining([expect.objectContaining({ alt: 'Nový detail', assetRef: coverAssetRef })]),
        coverImage: { alt: 'Nový popis', assetRef: coverAssetRef },
      },
      expectedHeadRevisionId: NEW_REVISION,
    });
    expect(calls.at(-1)?.payload).not.toHaveProperty('coverUpload');
  }),
);

it.live('uploads to the saved variant and reads private bytes through its staff preview', () =>
  Effect.gen(function* articleImage() {
    yield* Layer.build(network);
    yield* mountEdit(uuid(1));
    yield* waitUntil(() => text().includes('Perex: Jak vybrat správný šroub'));
    const owner = { contentId: NEW_ARTICLE, variantId: NEW_VARIANT };
    const image = { filename: 'dilna.jpg', full: { contentBase64: '/9j/', height: 100, width: 200 } };
    const ref = yield* storeImage(owner, image);
    expect(payloadOf('upload-article-image')).toEqual({ ...owner, image });
    const preview = yield* downloadImage(owner.variantId, ref.resourceId);
    expect(previews[0]).toEqual({ assetId: uuid(73), preview: true, rendition: 'full', variantId: NEW_VARIANT });
    expect(preview.type).toBe('image/jpeg');
    expect(preview.size).toBe(3);
  }),
);

it.live('the list shows the tenant articles with status, address and last change, and no other content', () =>
  Effect.gen(function* listsArticles() {
    yield* Layer.build(network);
    yield* mountList;
    yield* waitUntil(() => text().includes('Jak vybrat správný šroub'));
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(rowButton('Jak vybrat správný šroub', list('unpublish')).disabled).toBe(false);
    expect(rowButton('Nerez A2, nebo A4?', list('publish')).disabled).toBe(false);
    expect(buttons(list('newArticle'))).not.toHaveLength(0);
  }),
);

it.live('Articles renders data already prepared for that tenant, principal and composition', () =>
  Effect.gen(function* warmEditorialList() {
    yield* Layer.build(network);
    const props = {
      compositionRevision: 'article-list-warm-revision',
      routeParams: {},
      search: '',
      tenantContext: { principalId: 'article-list-warm-staff', tenantId: 'article-list-warm-tenant' },
    };
    yield* pinTestDocument;
    yield* Effect.promise(() => preloadArticles(props));
    // A cold read would be rejected. The mounted list must reuse its prepared, same-scope result.
    listRefused = true;
    yield* mountInRoute(<ArticlesPage {...props} />, { language: 'cs', path: 'obsah/clanky', url: '/cs/obsah/clanky' });
    yield* networkIdle;
    expect(text()).toContain('Jak vybrat správný šroub');
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2);
  }),
);

it.live('a prepared Pages result cannot appear under a different revision', () =>
  Effect.gen(function* obsoleteEditorialList() {
    yield* Layer.build(network);
    const props = {
      compositionRevision: 'system-pages-old-revision',
      routeParams: {},
      search: '',
      tenantContext: { principalId: 'system-pages-staff', tenantId: 'system-pages-tenant' },
    };
    yield* pinTestDocument;
    yield* Effect.promise(() => preloadSystemPages(props));
    listRefused = true;
    yield* mountInRoute(<SystemPage {...props} compositionRevision="system-pages-new-revision" />, {
      language: 'cs',
      path: 'obsah/stranky',
      url: '/cs/obsah/stranky',
    });
    yield* networkIdle;
    expect(text()).not.toContain('Obchodní podmínky');
    expect(document.querySelector('table')).toBeNull();
  }),
);

it.live('staff without the Content grant are refused instead of shown an empty list', () =>
  Effect.gen(function* refusesWithoutGrant() {
    yield* Layer.build(network);
    listRefused = true;
    yield* mountList;
    expect(document.querySelector('table')).toBeNull();
    expect(sent()).toEqual([]);
  }),
);

it.live(
  'unpublishing a published article sends the withdraw Action for its variant at the read publication version',
  () =>
    Effect.gen(function* unpublishes() {
      yield* Layer.build(network);
      yield* mountList;
      yield* waitUntil(() => text().includes('Jak vybrat správný šroub'));
      yield* acted(() => rowButton('Jak vybrat správný šroub', list('unpublish')).click());
      yield* networkIdle;
      expect(found(uuid(1)).publishedRevision).toBeNull();
      expect(sent()).toEqual(['withdraw-publication']);
      expect(payloadOf('withdraw-publication')).toEqual({
        contentId: uuid(1),
        expectedPublicationVersion: 3,
        variantId: variantOf(found(uuid(1))),
      });
    }),
);

it.live('publishing a draft sends the publish Action for its head revision', () =>
  Effect.gen(function* publishes() {
    yield* Layer.build(network);
    yield* mountList;
    yield* waitUntil(() => text().includes('Nerez A2, nebo A4?'));
    yield* acted(() => rowButton('Nerez A2, nebo A4?', list('publish')).click());
    yield* networkIdle;
    expect(found(uuid(2)).publishedRevision).toBe(found(uuid(2)).head);
    expect(sent()).toEqual(['publish-revision']);
    expect(payloadOf('publish-revision')).toEqual({
      contentId: uuid(2),
      expectedPublicationVersion: 0,
      revisionId: found(uuid(2)).head,
      variantId: variantOf(found(uuid(2))),
    });
  }),
);

it.live('saving an empty article shows the Czech validation and sends no Action', () =>
  Effect.gen(function* validates() {
    yield* Layer.build(network);
    yield* mountNew;
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    yield* networkIdle;
    expect(sent()).toEqual([]);
    yield* typeInto('#article-title', 'Nový článek o šroubech');
    yield* typeInto('#article-slug', 'Špatná adresa');
    yield* pasteText(0, 'Perex.');
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    expect(sent()).toEqual([]);
  }),
);

it.live('saving a new article creates the Content, its Tenant variant, the revision but not the blog selection', () =>
  Effect.gen(function* saves() {
    yield* Layer.build(network);
    yield* mountNew;
    yield* typeInto('#article-title', 'Nový článek o šroubech');
    yield* typeInto('#article-slug', 'novy-clanek-o-roubech');
    yield* pasteText(0, 'Krátký úvod článku.');
    yield* pasteText(1, 'Text prvního odstavce.');
    yield* chooseImage('drop');
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    yield* networkIdle;
    yield* waitUntil(() => buttons(editor('actions.publish'))[0]?.disabled === false);
    expect(sent()).toEqual(['create-content', 'create-variant', 'save-revision']);
    expect(payloadOf('create-content')).toEqual({ internalName: 'Nový článek o šroubech', kind: 'ARTICLE' });
    expect(payloadOf('create-variant')).toEqual({ contentId: NEW_ARTICLE, language: 'cs', scope: TENANT });
    expect(payloadOf('save-revision')).toMatchObject({
      contentId: NEW_ARTICLE,
      coverUpload: {
        alt: 'Šroubek',
        image: { filename: 'foto.png', full: { contentBase64: png, height: 1, width: 1 } },
      },
      document: {
        blocks: [
          { spans: [{ text: 'Krátký úvod článku.', type: 'text' }], type: 'paragraph' },
          { spans: [{ text: 'Text prvního odstavce.', type: 'text' }], type: 'paragraph' },
        ],
        title: 'Nový článek o šroubech',
      },
      variantId: NEW_VARIANT,
    });
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    yield* networkIdle;
    expect(calls.at(-1)?.payload).toMatchObject({
      document: { coverImage: { alt: 'Šroubek', assetRef: coverAssetRef } },
      expectedHeadRevisionId: NEW_REVISION,
    });
    expect(calls.at(-1)?.payload).not.toHaveProperty('coverUpload');
  }),
);

it.live('retries a failed first revision without creating another article or overwriting newer edits', () =>
  Effect.gen(function* retry() {
    yield* Layer.build(network);
    yield* mountNew;
    yield* typeInto('#article-title', 'Nový článek');
    yield* typeInto('#article-slug', 'novy-clanek');
    yield* pasteText(0, 'Perex nového článku.');
    refuseRevision = true;
    const save = () => buttons(editor('actions.save'))[0]?.click();
    yield* acted(() => {
      save();
      save();
    });
    yield* waitUntil(() => text().includes(editor('errors.unavailable')));
    yield* typeInto('#article-title', 'Upravený článek');
    refuseRevision = false;
    yield* acted(save);
    yield* networkIdle;
    expect(sent()).toEqual(['create-content', 'create-variant', 'save-revision', 'save-revision']);
    expect(calls.at(-1)?.payload).toEqual(payloadOf('save-revision'));
    expect(document.querySelector<HTMLInputElement>('#article-title')?.value).toBe('Upravený článek');
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(true);
  }),
);

it.live('publishing requires an explicit save and publishes exactly that revision', () =>
  Effect.gen(function* savesThenPublishes() {
    yield* Layer.build(network);
    yield* mountNew;
    yield* typeInto('#article-title', 'Nový článek');
    yield* typeInto('#article-slug', 'novy-clanek');
    yield* pasteText(0, 'Perex nového článku.');
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(true);
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    yield* networkIdle;
    yield* waitUntil(() => buttons(editor('actions.publish'))[0]?.disabled === false);
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    yield* waitUntil(() => buttons(editor('actions.unpublish')).length > 0);
    expect(sent()).toEqual([
      'create-content',
      'create-variant',
      'save-revision',
      'publish-revision',
      'change-selection',
    ]);
    expect(payloadOf('change-selection')).toMatchObject({
      use: { useKey: 'blog-novy-clanek' },
      variantId: NEW_VARIANT,
    });
    expect(payloadOf('publish-revision')).toEqual({
      contentId: NEW_ARTICLE,
      expectedPublicationVersion: 0,
      revisionId: NEW_REVISION,
      variantId: NEW_VARIANT,
    });
    expect(buttons(editor('actions.unpublish'))).not.toHaveLength(0);
  }),
);

it.live('an existing published article opens with its text and unpublishes through the withdraw Action', () =>
  Effect.gen(function* editsExisting() {
    yield* Layer.build(network);
    yield* mountEdit(uuid(1));
    yield* waitUntil(
      () => document.querySelector<HTMLInputElement>('#article-title')?.value === 'Jak vybrat správný šroub',
    );
    expect(document.querySelector<HTMLInputElement>('#article-slug')?.value).toBe('jak-vybrat-sroub');
    yield* waitUntil(() => text().includes('Perex: Jak vybrat správný šroub'));
    yield* acted(() => buttons(editor('actions.unpublish'))[0]?.click());
    yield* networkIdle;
    expect(found(uuid(1)).publishedRevision).toBeNull();
    expect(sent()).toEqual(['withdraw-publication']);
    expect(payloadOf('withdraw-publication')).toEqual({
      contentId: uuid(1),
      expectedPublicationVersion: 3,
      variantId: variantOf(found(uuid(1))),
    });
  }),
);

const mountPages = Effect.gen(function* listPages() {
  yield* Layer.build(network);
  yield* pinTestDocument;
  yield* mountInRoute(<SystemPage />, { language: 'cs', path: 'obsah/stranky', url: '/cs/obsah/stranky' });
  yield* networkIdle;
  yield* waitUntil(() => document.querySelectorAll('tbody tr').length === 1);
});
it.live('the Pages list publishes the saved revision and pending address together', () =>
  Effect.gen(function* listMove() {
    const page = found(uuid(3));
    Object.assign(page, { draftSlug: 'blog-text-100', publishedRevision: null, slug: 'puvodni', state: 'WITHDRAWN' });
    yield* mountPages;
    expect(rowOf(page.title).textContent).toContain('/cs/puvodni');
    const publish = () => acted(() => rowButton(page.title, list('publish')).click());
    refusedOperation = 'selection';
    yield* publish();
    yield* networkIdle;
    expect(sent()).toEqual([]);
    expect(text()).toContain(editor('errors.forbidden'));
    refusedOperation = null;
    yield* publish();
    yield* networkIdle;
    expect(payloadOf('publish-revision')).toMatchObject({
      pageAddress: {
        destination: { expectedVersion: 0, slug: 'blog-text-100' },
        language: 'cs',
        source: { expectedVersion: 1, slug: 'puvodni' },
      },
      revisionId: page.head,
      variantId: variantOf(page),
    });
    expect(page.publishedRevision).toBe(page.head);
    expect(page.draftSlug).toBeNull();
    expect(rowOf(page.title).textContent).toContain('/cs/blog-text-100');
  }),
);

it.live('publishes the saved page under its own root address without requiring a blog lead', () =>
  Effect.gen(function* publishPage() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<NewSystemPage />, {
      language: 'cs',
      path: 'obsah/stranky/nova',
      url: '/cs/obsah/stranky/nova',
    });
    yield* networkIdle;
    yield* typeInto('#article-title', 'O nás');
    yield* typeInto('#article-slug', 'o-nas');
    yield* pasteText(0, 'Historie firmy');
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    yield* networkIdle;
    expect(payloadOf('create-content')).toEqual({ internalName: 'O nás', kind: 'PAGE' });
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(payloadOf('publish-revision')).toMatchObject({
      pageAddress: { destination: { expectedVersion: 0, slug: 'o-nas' }, language: 'cs' },
      variantId: NEW_VARIANT,
    });
  }),
);

it.live('publishes the new revision after editing only the title of a published page', () =>
  Effect.gen(function* publishEditedTitle() {
    yield* mountLegalPage;
    refusedOperation = 'selection';
    const title = 'Obchodní podmínky fdas';
    yield* typeInto('#article-title', title);
    const [publish] = buttons(editor('actions.publish'));
    expect(publish?.disabled).toBe(false);
    yield* acted(() => publish?.click());
    yield* networkIdle;
    expect(payloadOf('save-revision')).toMatchObject({ document: { title }, expectedHeadRevisionId: uuid(53) });
    expect(payloadOf('publish-revision')).toEqual({
      contentId: uuid(3),
      expectedPublicationVersion: 3,
      revisionId: NEW_REVISION,
      variantId: variantOf(found(uuid(3))),
    });
    expect(text()).toContain(t('content.pages.system.actions.published'));
    expect(text()).toContain('19. 12. 2026');
    expect(publish?.disabled).toBe(true);
  }),
);

it.live('publishes the new revision after editing only the body of a published page', () =>
  Effect.gen(function* publishEditedBody() {
    yield* mountLegalPage;
    yield* pasteText(0, 'Test ');
    const [publish] = buttons(editor('actions.publish'));
    expect(publish?.disabled).toBe(false);
    yield* acted(() => publish?.click());
    yield* networkIdle;
    const { document } = yield* Schema.decodeUnknownEffect(SaveRevisionPayloadSchema)(payloadOf('save-revision'));
    const [paragraph, heading] = document.blocks;
    expect(paragraph?.type === 'paragraph' && spanText(paragraph.spans)).toBe('Test Perex: Obchodní podmínky');
    expect(heading).toMatchObject({ text: 'Nadpis článku' });
    expect(found(uuid(3)).publishedRevision).toBe(NEW_REVISION);
  }),
);

it.live('saving a draft leaves the published page unchanged', () =>
  Effect.gen(function* saveOnly() {
    yield* mountLegalPage;
    yield* pasteText(0, 'Test ');
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    yield* networkIdle;
    expect(sent()).toEqual(['save-revision']);
    expect(text()).toContain(t('content.pages.system.actions.saved'));
  }),
);

it.live('a refused save stops publication even when a previous draft exists', () =>
  Effect.gen(function* refuseSave() {
    found(uuid(3)).publishedRevision = uuid(52);
    refusedOperation = 'save';
    yield* mountLegalPage;
    yield* pasteText(0, 'Test ');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(sent()).toEqual(['save-revision']);
    expect(text()).toContain('Stránka nebyla zveřejněna.');
    expect(text()).not.toContain(t('content.pages.system.draftSaved'));
    expect(text()).toContain(editor('errors.forbidden'));
  }),
);

it.live('a refused publication keeps the new draft for retry and the old revision live', () =>
  Effect.gen(function* retryPublication() {
    refusedOperation = 'publish';
    const page = found(uuid(3));
    page.slug = 'puvodni';
    yield* mountLegalPage;
    yield* typeInto('#article-slug', 'nova');
    yield* pasteText(0, 'Test ');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(sent()).toEqual(['save-revision', 'publish-revision']);
    expect(page).toMatchObject({ draftSlug: 'nova', head: NEW_REVISION, publishedRevision: uuid(53), slug: 'puvodni' });
    expect(text()).toContain('Stránka nebyla zveřejněna.');
    expect(text()).toContain(editor('errors.forbidden'));
    expect(text()).toContain(t('content.pages.system.draftSaved'));
    expect(text()).not.toContain(t('content.pages.system.actions.published'));

    refusedOperation = null;
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(sent().filter((action) => action === 'save-revision')).toHaveLength(1);
    expect(page).toMatchObject({ draftSlug: null, publishedRevision: NEW_REVISION, slug: 'nova' });
    expect(text()).not.toContain(t('content.pages.system.draftSaved'));
  }),
);

it.live(
  'address refusal saves both edits without publishing and retries the saved head with the original URL intact',
  () =>
    Effect.gen(function* retryAddress() {
      const page = found(uuid(3));
      page.slug = 'puvodni';
      refusedOperation = 'selection';
      yield* mountLegalPage;
      yield* typeInto('#article-slug', 'nova');
      yield* pasteText(0, 'Test ');
      yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
      yield* networkIdle;
      expect(sent()).toEqual(['save-revision']);
      expect(page.publishedRevision).toBe(uuid(53));
      expect(page.slug).toBe('puvodni');
      expect(text()).toContain('Stránka nebyla zveřejněna.');
      expect(text()).toContain(editor('errors.forbidden'));
      expect(text()).toContain(t('content.pages.system.draftSaved'));
      expect(text()).toContain('5. 12. 2026');
      expect(text()).toContain('17. 12. 2026');
      refusedOperation = null;
      unmountAll();
      yield* mountLegalPage;
      expect(document.querySelector<HTMLInputElement>('#article-slug')?.value).toBe('nova');
      yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
      yield* networkIdle;
      expect(sent()).toEqual(['save-revision', 'publish-revision']);
      expect(payloadOf('publish-revision')).toMatchObject({
        pageAddress: {
          destination: { expectedVersion: 0, slug: 'nova' },
          source: { expectedVersion: 1, slug: 'puvodni' },
        },
        revisionId: NEW_REVISION,
      });
      expect(page.slug).toBe('nova');
      expect(text()).toContain(t('content.pages.system.actions.published'));
    }),
);

it.live('a slug-only change preserves the publication date and publishes no duplicate text', () =>
  Effect.gen(function* slugOnly() {
    const page = found(uuid(3));
    page.slug = 'stara';
    yield* mountLegalPage;
    yield* typeInto('#article-slug', 'nova');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(page.slug).toBe('nova');
    expect(text()).toContain('20. 12. 2026');
    expect(page.publishedRevision).toBe(uuid(53));
    expect(text()).toContain('5. 12. 2026');
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(true);
  }),
);

it.live('an occupied address is explained at the field, and a failed recheck leaves the page live', () =>
  Effect.gen(function* blockedAddress() {
    const page = found(uuid(3));
    page.slug = 'puvodni';
    refusedOperation = 'occupied';
    yield* mountLegalPage;
    yield* typeInto('#article-slug', 'obsazena');
    yield* acted(() => {
      document.querySelector('#article-slug')?.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
    yield* networkIdle;
    expect(text()).toContain(editor('errors.occupied'));
    expect(sent()).toEqual([]);
    yield* typeInto('#article-slug', 'jina');
    expect(text()).not.toContain(editor('errors.occupied'));
    refusedOperation = 'unavailable';
    yield* pasteText(0, 'Test ');
    rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      yield* acted(() => buttons(editor('actions.publish'))[0]?.click(), settleOnFakeTimers);
      yield* networkIdle;
      yield* passFakeTime('30 seconds', { between: networkIdle });
    } finally {
      rstest.useRealTimers();
    }
    expect(sent()).toEqual(['save-revision']);
    expect(page.publishedRevision).toBe(uuid(53));
    expect(page.slug).toBe('puvodni');
    expect(text()).toContain('Stránka nebyla zveřejněna.');
    expect(text()).toContain(editor('errors.unavailable'));
    expect(text()).toContain(t('content.pages.system.draftSaved'));
  }),
);

it.live('unchanged and reverted pages keep their dates and cannot publish', () =>
  Effect.gen(function* unchangedPage() {
    refusedOperation = 'selection';
    yield* mountLegalPage;
    const before = text();
    const [publish] = buttons(editor('actions.publish'));
    expect(publish?.disabled).toBe(true);
    yield* typeInto('#article-title', 'Nový název');
    expect(publish?.disabled).toBe(false);
    yield* typeInto('#article-title', ' Obchodní podmínky ');
    yield* typeInto('#article-slug', 'nove-podminky');
    yield* typeInto('#article-slug', 'obchodni-podminky');
    expect(publish?.disabled).toBe(true);
    yield* acted(() => publish?.click());
    yield* networkIdle;
    expect(sent()).toEqual([]);
    expect(text()).toBe(before);
  }),
);

it.live('a refused revision resumes after the confirmed rename and uses the latest edits', () =>
  Effect.gen(function* retryRename() {
    yield* mountLegalPage;
    refusedOperation = 'save';
    yield* typeInto('#article-title', 'Nové podmínky');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(found(uuid(3)).publishedRevision).toBe(uuid(53));
    refusedOperation = null;
    yield* pasteText(0, 'Oprava ');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(renames).toEqual([2]);
    const { document } = yield* Schema.decodeUnknownEffect(SaveRevisionPayloadSchema)(calls.at(-2)?.payload);
    expect(document.title).toBe('Nové podmínky');
    const [paragraph] = document.blocks;
    expect(paragraph?.type === 'paragraph' && spanText(paragraph.spans)).toBe('Oprava Perex: Obchodní podmínky');
    expect(found(uuid(3)).publishedRevision).toBe(NEW_REVISION);
  }),
);
it.live('a lost publication reply is confirmed by revision and address without overwriting newer edits', () =>
  Effect.gen(function* reconcile() {
    const page = found(uuid(3));
    page.slug = 'puvodni';
    yield* mountLegalPage;
    publicationReply = 'lost';
    yield* typeInto('#article-slug', 'a-2-248');
    yield* pasteText(0, 'Test ');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* waitUntil(() => page.publishedRevision === NEW_REVISION);
    yield* typeInto('#article-title', 'Další úprava');
    yield* acted(() => delayedReply.resolve(null));
    yield* networkIdle;
    expect(text()).toContain(t('content.pages.system.actions.published'));
    expect(text()).toContain('/cs/a-2-248');
    expect(text()).toContain('19. 12. 2026');
    expect(document.querySelector<HTMLInputElement>('#article-title')?.value).toBe('Další úprava');
    yield* typeInto('#article-title', page.title);
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(true);
    yield* acted(() => buttons(editor('actions.unpublish'))[0]?.click());
    yield* networkIdle;
    expect(payloadOf('withdraw-publication')).toMatchObject({ expectedPublicationVersion: 4 });
    expect(sent()).toEqual(['save-revision', 'publish-revision', 'withdraw-publication']);
  }),
);
const unresolvedPublication = (reply: 'wrongAddress' | 'unknown') => {
  it.live(`an unresolved publication (${reply}) never reports refusal or repeats the action`, () =>
    Effect.gen(function* uncertain() {
      found(uuid(3)).slug = 'puvodni';
      yield* mountLegalPage;
      publicationReply = reply;
      yield* typeInto('#article-slug', 'nova');
      yield* pasteText(0, 'Test ');
      const [publish] = buttons(editor('actions.publish'));
      yield* acted(() => publish?.click());
      yield* networkIdle;
      expect(text()).toContain('Výsledek publikování se nepodařilo ověřit.');
      expect(text()).not.toContain('Stránka nebyla zveřejněna.');
      expect(text()).not.toContain(t('content.pages.system.actions.published'));
      expect(publish?.disabled).toBe(true);
      yield* acted(() => publish?.click());
      expect(sent()).toEqual(['save-revision', 'publish-revision']);
    }),
  );
};
unresolvedPublication('wrongAddress');
unresolvedPublication('unknown');

it.live('a save completing after newer edits cannot publish the older text', () =>
  Effect.gen(function* saveBeforePublishing() {
    yield* mountLegalPage;
    delaySave = true;
    yield* pasteText(0, 'Test ');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* waitUntil(() => sent().includes('save-revision'));
    yield* typeInto('#article-title', 'Novější znění');
    yield* acted(() => delayedReply.resolve(null));
    yield* networkIdle;
    expect(sent()).toEqual(['save-revision']);
    expect(text()).toContain(editor('errors.newerEdits'));
    expect(document.querySelector<HTMLInputElement>('#article-title')?.value).toBe('Novější znění');
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(false);
  }),
);

it.live('recovery of an older page revision does not publish over edits or forget a pending URL', () =>
  Effect.gen(function* replayPage() {
    const page = found(uuid(3));
    page.slug = 'puvodni';
    yield* mountLegalPage;
    yield* typeInto('#article-title', 'První verze');
    yield* typeInto('#article-slug', 'nova');
    refuseRevision = true;
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    yield* typeInto('#article-title', 'Novější verze');
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(true);
    refuseRevision = false;
    yield* acted(() => buttons(editor('actions.save'))[0]?.click());
    yield* networkIdle;
    expect(sent()).toEqual(['save-revision', 'save-revision']);
    expect(calls.at(-1)?.payload).toEqual(payloadOf('save-revision'));
    expect(page.slug).toBe('puvodni');
    expect(page.publishedRevision).toBe(uuid(53));
    expect(page.draftSlug).toBe('nova');
    expect(document.querySelector<HTMLInputElement>('#article-title')?.value).toBe('Novější verze');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(calls.at(-2)?.payload).toMatchObject({
      document: { title: 'Novější verze' },
      pageAddress: { expectedDraftSlug: 'nova', slug: 'nova' },
    });
    expect(page.slug).toBe('nova');
    expect(renames).toEqual([2, 3]);
  }),
);

it.live('publishes a new inline image once and preserves its revision when only the address changes', () =>
  Effect.gen(function* inlineOnly() {
    const page = found(uuid(3));
    page.slug = 'puvodni';
    yield* mountLegalPage;
    yield* chooseImage('drop', 'Detail');
    const publishLabel = editor('actions.publish');
    yield* acted(() => buttons(publishLabel)[0]?.click());
    yield* networkIdle;
    expect(payloadOf('save-revision')).toMatchObject({ pageAddress: { addressOnly: false } });
    expect(page.publishedRevision).toBe(NEW_REVISION);
    expect(buttons(publishLabel)[0]?.disabled).toBe(true);

    const changeAlt = (alt: string) =>
      Effect.gen(function* changeInlineAlt() {
        yield* acted(() => buttons('Upravit obrázek')[0]?.click());
        yield* typeInto('input[id$="-alt"]', alt);
        yield* acted(() => buttons('Uložit změny')[0]?.click());
        yield* waitUntil(() => document.querySelector('figure img')?.getAttribute('alt') === alt);
      });
    yield* changeAlt('Jiný detail');
    expect(buttons(publishLabel)[0]?.disabled).toBe(false);
    yield* changeAlt('Detail');
    expect(buttons(publishLabel)[0]?.disabled).toBe(true);

    yield* typeInto('#article-slug', 'nova');
    yield* acted(() => buttons(publishLabel)[0]?.click());
    yield* networkIdle;
    expect(sent()).toEqual([
      'upload-article-image',
      'save-revision',
      'publish-revision',
      'save-revision',
      'publish-revision',
    ]);
    expect(calls.at(-2)?.payload).toMatchObject({ pageAddress: { addressOnly: true, slug: 'nova' } });
    expect(calls.at(-1)?.payload).toMatchObject({ revisionId: NEW_REVISION });
    expect(page.slug).toBe('nova');
  }),
);

it.live('publishing a page with cover and inline media and an address uses one resolved revision', () =>
  Effect.gen(function* mediaPage() {
    const page = found(uuid(3));
    page.slug = 'puvodni';
    yield* mountLegalPage;
    yield* chooseImage('browse');
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(false);
    yield* chooseImage('drop', 'Detail');
    yield* typeInto('#article-slug', 'nova');
    yield* acted(() => buttons(editor('actions.publish'))[0]?.click());
    yield* networkIdle;
    expect(sent()).toEqual(['upload-article-image', 'save-revision', 'publish-revision']);
    expect(payloadOf('save-revision')).toMatchObject({
      coverUpload: { alt: 'Šroubek' },
      pageAddress: { addressOnly: false, slug: 'nova' },
    });
    const { document } = yield* Schema.decodeUnknownEffect(SaveRevisionPayloadSchema)(payloadOf('save-revision'));
    expect(document.blocks).toContainEqual(expect.objectContaining({ alt: 'Detail', assetRef: coverAssetRef }));
    expect(payloadOf('publish-revision')).toMatchObject({
      pageAddress: { destination: { slug: 'nova' } },
      revisionId: NEW_REVISION,
    });
    expect(buttons(editor('actions.publish'))[0]?.disabled).toBe(true);
  }),
);
