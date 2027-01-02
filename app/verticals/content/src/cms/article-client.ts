import { SubjectKeySchema } from '@app/content-contracts/subject';
import type { PageAddressSwitchSchema } from '../../shared/action-contracts.ts';
import { pageRouteBlocked } from '../../shared/page-address.ts';
import type { PreparedImage } from './media/upload.ts';
import { isEditorialKind } from '@app/content-contracts/content';
import type { EditorialKind } from '@app/content-contracts/content';
import { ContentDocumentSchema } from '@app/content-contracts/document';
import type { ContentDocument } from '@app/content-contracts/document';
import { executeContentHistory } from '@app/content-contracts/content-history/client';
import { executeContentManagementDetail } from '@app/content-contracts/content-management-detail/client';
import type { ContentManagementDetailResponse } from '@app/content-contracts/content-management-detail';
import { executeContentManagementList } from '@app/content-contracts/content-management-list/client';
import type { ContentManagementListResponse } from '@app/content-contracts/content-management-list';
import { FIRST_CONTENT_REVISION_SEQUENCE } from '@app/content-contracts/content-revision-preview';
import { executeContentRevisionPreview } from '@app/content-contracts/content-revision-preview/client';
import { executeContentSelectionList } from '@app/content-contracts/content-selection-list/client';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import type { ActionProposalAccepted } from '@app/core-runtime/http/action-proposal';
import { Array as Arr, DateTime, Effect, Option, Predicate, Random, Record, Result, Schema, Stream } from 'effect';

import { executeChangeSelection } from '../api/change-selection-action-client.ts';
import { executeCreateContent } from '../api/create-content-action-client.ts';
import { executeCreateVariant } from '../api/create-variant-action-client.ts';
import { executePublishRevision } from '../api/publish-revision-action-client.ts';
import { executeRenameContent } from '../api/rename-content-action-client.ts';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import type { MediaImageUpload } from '@app/core-runtime/media/image-contract';
import { executeSaveRevision, executeUploadArticleImage } from '../api/save-revision-action-client.ts';
import { executeWithdrawPublication } from '../api/withdraw-publication-action-client.ts';
import {
  ARTICLE_KIND,
  articleSlugForVariant,
  editorialSelection,
  articleSlugOfUseKey,
  articleStatusOf,
  articleUseKey,
  prefixFor,
  documentFromDraft,
  withArticleImage,
  latestInstant,
} from './article-model.ts';
import type { ArticleDraft, ArticleSelectionState, ArticleStatus, ArticleVariantState } from './article-model.ts';

const TENANT_TARGET = { kind: 'TENANT' } as const;

export const ArticleFailureSchema = Schema.Literals([
  'forbidden',
  'conflict',
  'invalid',
  'notFound',
  'unavailable',
  'occupied',
  'publicationUnknown',
  'newerEdits',
  'reserved',
]);
/** What staff need to know about a failed call: never the raw transport or problem. */
export type ArticleFailure = typeof ArticleFailureSchema.Type;

const DENIED_CODES = new Set([
  'action_permission_denied',
  'content_context_forbidden',
  'module_state_denied',
  'operation_context_denied',
  'operation_context_invalid',
]);
const CONFLICT_CODES = new Set(['stale_revision', 'stale_version']);

/** The HTTP status and owner code a Content problem carries; transport failures carry neither. */
const statusAndCodeOf = <E extends object>(error: E) => ({
  code: Predicate.hasProperty(error, 'code') && Predicate.isString(error.code) ? error.code : '',
  status: Predicate.hasProperty(error, 'status') && Predicate.isNumber(error.status) ? error.status : 0,
});

const failureOf = <E extends object>(error: E): ArticleFailure => {
  const { code, status } = statusAndCodeOf(error);
  if (code === 'page_address_occupied') {
    return 'occupied';
  }
  if (code === 'page_address_reserved') {
    return 'reserved';
  }
  if (status === 401 || status === 403 || DENIED_CODES.has(code)) {
    return 'forbidden';
  }
  if (status === 409 || CONFLICT_CODES.has(code)) {
    return 'conflict';
  }
  if (status === 404) {
    return 'notFound';
  }
  return status === 400 || status === 422 ? 'invalid' : 'unavailable';
};

/** An Action result that was applied. A parked proposal is never asked for here, so one is a failure, not a save. */
const committed = <Applied extends object>(result: Applied | ActionProposalAccepted) =>
  Schema.is(ActionProposalAcceptedSchema)(result) ? Effect.fail(result) : Effect.succeed(result);

const token = Effect.fn('ArticleClient.token')(function* tokenOf(scope: string) {
  const [first, second] = yield* Effect.all([Random.nextInt, Random.nextInt], { concurrency: 1 });
  return `${scope}:${first}:${second}`;
});

/** Allocate once per logical mutation. */
const actionAuth = Effect.fn('ArticleClient.actionAuth')(function* actionAuthOf(scope: string) {
  return yield* Effect.all(
    { idempotencyKey: token(`${scope}:key`), requestCorrelation: token(`${scope}:call`) },
    { concurrency: 1 },
  );
});

type DetailVariant = ContentManagementDetailResponse['variants'][number];
type ListedContent = ContentManagementListResponse['contents'][number];

const variantOfDetail = (variant: DetailVariant): ArticleVariantState => ({
  draftSlug: variant.draftSlug ?? null,
  headRevisionId: variant.headRevisionId ?? null,
  language: variant.language,
  publication: {
    publishedRevisionId: variant.publication.publishedRevisionId ?? null,
    state: variant.publication.state,
    version: variant.publication.version,
  },
  scope: variant.scope,
  variantId: variant.variantId,
});

/** The article's Tenant variants; a variant for a company or market is not part of a blog article. */
const tenantVariants = (detail: ContentManagementDetailResponse): readonly ArticleVariantState[] =>
  Arr.filterMap(detail.variants, (variant) =>
    variant.scope.kind === 'TENANT' ? Result.succeed(variantOfDetail(variant)) : Result.failVoid,
  );

const tenantSelections = (
  detail: Pick<ContentManagementDetailResponse, 'selections'>,
): readonly ArticleSelectionState[] =>
  Arr.filterMap(detail.selections, (selection) =>
    selection.target.kind === 'TENANT' && selection.use.subject === undefined
      ? Result.succeed({
          language: selection.language,
          target: selection.target,
          useKey: selection.use.useKey,
          variantId: selection.variantId,
          version: selection.version,
        })
      : Result.failVoid,
  );

const loadDetail = Effect.fn('ArticleClient.loadDetail')(function* loadDetailOf(contentId: string) {
  const requestCorrelation = yield* token('content:article-detail');
  return yield* executeContentManagementDetail({ contentId }, requestCorrelation);
});

const loadHistory = Effect.fn('ArticleClient.loadHistory')(function* loadHistoryOf(
  contentId: string,
  afterPosition: number,
) {
  const requestCorrelation = yield* token('content:article-history');
  return yield* executeContentHistory({ contentId, ...(afterPosition > 0 && { afterPosition }) }, requestCorrelation);
});

const loadPreview = Effect.fn('ArticleClient.loadPreview')(function* loadPreviewOf(
  contentId: string,
  variantId: string,
  revisionId: string,
) {
  const requestCorrelation = yield* token('content:article-preview');
  return yield* executeContentRevisionPreview(
    { contentId, revisionId, revisionsBeforeSequence: FIRST_CONTENT_REVISION_SEQUENCE, variantId },
    requestCorrelation,
  );
});

const publicationHistory = (contentId: string) =>
  Stream.paginate(0, (after: number) =>
    loadHistory(contentId, after).pipe(
      Effect.map(({ events, nextAfterPosition }) => [events, Option.fromUndefinedOr(nextAfterPosition)] as const),
    ),
  ).pipe(Stream.runCollect);

/** One article's saved texts: the head revision of each Tenant variant that has one, with its activity. */
interface ArticleRead {
  readonly documents: ReadonlyMap<string, ContentDocument>;
  readonly internalName: string;
  readonly kind: EditorialKind;
  readonly lastChange: Option.Option<DateTime.Utc>;
  readonly lastPublishedAt: Option.Option<DateTime.Utc>;
  readonly selections: readonly ArticleSelectionState[];
  readonly variants: readonly ArticleVariantState[];
  readonly version: number;
}

const readArticle = Effect.fn('ArticleClient.readArticle')(function* readArticleOf(contentId: string) {
  const [detail, history] = yield* Effect.all([loadDetail(contentId), publicationHistory(contentId)], {
    concurrency: 2,
  });
  if (!isEditorialKind(detail.kind) || detail.subject !== undefined) {
    return yield* Effect.fail({ status: 404 });
  }
  const variants = tenantVariants(detail);
  const previews = yield* Effect.forEach(
    variants,
    (variant) =>
      variant.headRevisionId === null
        ? Effect.succeed(Option.none())
        : loadPreview(contentId, variant.variantId, variant.headRevisionId).pipe(
            Effect.map((preview) => Option.some({ preview, variantId: variant.variantId })),
          ),
    { concurrency: 4 },
  );
  const found = Arr.getSomes(previews);
  const publishedAt = history.flatMap((event) =>
    event.type === 'PUBLICATION' && event.kind === 'PUBLISHED' ? [event.recordedAt] : [],
  );
  return {
    documents: new Map(found.map(({ preview, variantId }) => [variantId, preview.revision.document])),
    internalName: detail.internalName,
    kind: detail.kind,
    lastChange: latestInstant([
      detail.createdAt,
      ...found.map(({ preview }) => preview.revision.createdAt),
      ...history.map((event) => event.recordedAt),
    ]),
    lastPublishedAt: latestInstant(publishedAt),
    selections: tenantSelections(detail),
    variants,
    version: detail.version,
  } satisfies ArticleRead;
});

type EditorialAddresses = Pick<ArticleWorkspace, 'kind' | 'selections'>;

export interface ArticleSummary extends EditorialAddresses {
  readonly contentId: string;
  readonly language: string;
  readonly lastChange: Option.Option<DateTime.Utc>;
  readonly slug: Option.Option<string>;
  readonly status: ArticleStatus;
  readonly title: string;
  readonly variants: readonly ArticleVariantState[];
}

/** The list row of one article or page; the owner states its overview in the list itself. */
const summaryOf = ({ contentId, internalName, kind, overview }: ListedContent): Option.Option<ArticleSummary> => {
  if (overview === undefined || !isEditorialKind(kind)) {
    return Option.none();
  }
  const variants = overview.variants.map(variantOfDetail);
  const primary = Option.orElse(
    Arr.findFirst(overview.variants, (variant) => variant.language === 'cs'),
    () => Arr.head(overview.variants),
  );
  const preferred = Option.match(primary, { onNone: () => 'cs', onSome: (variant) => variant.language });
  const selections = tenantSelections(overview);
  const address = editorialSelection(selections, preferred, kind);
  const slug = address.pipe(Option.flatMap((item) => articleSlugOfUseKey(item.useKey, kind)));
  const language = Option.match(address, { onNone: () => preferred, onSome: (item) => item.language });
  return Option.some({
    contentId,
    kind,
    language,
    lastChange: Option.some(overview.lastChangedAt),
    selections,
    slug,
    status: articleStatusOf(variants),
    title: primary.pipe(
      Option.flatMapNullishOr(({ title }) => title),
      Option.getOrElse(() => internalName),
    ),
    variants,
  });
};

const firstPage: string | null = null;

const loadListPage = Effect.fn('ArticleClient.loadListPage')(function* loadListPageAfter(
  afterContentId: string | null,
) {
  const requestCorrelation = yield* token('content:article-list');
  const page = yield* executeContentManagementList(
    { ...Record.getSomes({ afterContentId: Option.fromNullOr(afterContentId) }), overview: true },
    requestCorrelation,
  );
  return [page.contents, Option.fromNullishOr(page.nextAfterContentId)] as const;
});

/** The Tenant's articles, or its pages: one read per page of its Content, whatever the number of articles. */
export const listArticles = (pages: boolean) =>
  Stream.paginate(firstPage, loadListPage).pipe(
    Stream.runCollect,
    Effect.map((contents) =>
      contents.flatMap((content) =>
        Option.toArray(summaryOf(content)).filter(({ kind }) => (kind !== ARTICLE_KIND) === pages),
      ),
    ),
    Effect.mapError(failureOf),
  );

/** What the editor knows about the article it works on; a new article has no Content yet. */
export interface ArticleWorkspace {
  readonly contentId: string | null;
  readonly contentVersion: number;
  readonly internalName: string | null;
  readonly kind: EditorialKind;
  readonly selections: readonly ArticleSelectionState[];
  readonly variants: readonly ArticleVariantState[];
}

export const newArticleWorkspace: ArticleWorkspace = {
  contentId: null,
  contentVersion: 0,
  internalName: null,
  kind: ARTICLE_KIND,
  selections: [],
  variants: [],
};

/** The article as the editor opens it: one Content with its Tenant variants, their texts and blog addresses. */
export interface EditorData {
  readonly documents: ReadonlyMap<string, ContentDocument>;
  readonly lastChange: Option.Option<DateTime.Utc>;
  readonly lastPublishedAt: Option.Option<DateTime.Utc>;
  readonly workspace: ArticleWorkspace;
}

export const loadArticleEditor = (contentId: string, pages: boolean) =>
  readArticle(contentId).pipe(
    Effect.flatMap((read) =>
      (read.kind !== ARTICLE_KIND) === pages ? Effect.succeed(read) : Effect.fail({ status: 404 }),
    ),
    Effect.map(
      (read) =>
        ({
          documents: read.documents,
          lastChange: read.lastChange,
          lastPublishedAt: read.lastPublishedAt,
          workspace: {
            contentId,
            contentVersion: read.version,
            internalName: read.internalName,
            kind: read.kind,
            selections: read.selections,
            variants: read.variants,
          },
        }) satisfies EditorData,
    ),
    Effect.mapError(failureOf),
  );

/** The slug an opened variant is addressed by, none when it has no blog use yet. */
export const slugOfVariant = (workspace: EditorialAddresses, variant: ArticleVariantState): Option.Option<string> =>
  articleSlugForVariant(workspace.selections, variant.variantId, variant.language, workspace.kind);

const findSelection = Effect.fn('ArticleClient.findSelection')(function* findSelectionOf(
  useKey: string,
  language: string,
) {
  const requestCorrelation = yield* token('content:selection-read');
  const response = yield* executeContentSelectionList(
    { language, subjectKey: SubjectKeySchema.make(''), target: TENANT_TARGET, useKey },
    requestCorrelation,
  );
  return Arr.findFirst(
    response.selections,
    (selection) =>
      selection.use.subject === undefined &&
      selection.use.useKey === useKey &&
      selection.language === language &&
      selection.target.kind === 'TENANT',
  );
});

export interface SaveArticleDraftInput {
  readonly addressOnly?: boolean;
  readonly draft: ArticleDraft;
  readonly language: string;
  readonly workspace: ArticleWorkspace;
}

export interface SavedArticle {
  readonly draft: ArticleDraft;
  readonly savedAt: Option.Option<DateTime.Utc>;
  readonly submitted: ArticleDraft;
  readonly variant: ArticleVariantState;
  readonly workspace: ArticleWorkspace & { readonly contentId: string };
}

export interface MediaOwner {
  readonly contentId: string;
  readonly variantId: string;
}
export const storeImage = Effect.fn('ArticleClient.storeImage')(function* storeArticleImage(
  owner: MediaOwner,
  image: MediaImageUpload,
) {
  const auth = yield* actionAuth('upload-article-image');
  const saved = yield* executeUploadArticleImage({ ...owner, image }, auth.requestCorrelation, {
    idempotencyKey: auth.idempotencyKey,
  }).pipe(Effect.mapError(failureOf));
  return saved.mediaAssetRef;
});

const unsetSelection = Effect.fn('ArticleClient.unsetSelection')(function* unsetSelectionOf(
  selection: ArticleSelectionState,
) {
  const auth = yield* actionAuth('unset-selection');
  return yield* executeChangeSelection(
    {
      choice: 'UNSET',
      expectedVersion: selection.version,
      language: selection.language,
      target: TENANT_TARGET,
      use: { useKey: selection.useKey },
    },
    auth.requestCorrelation,
    { idempotencyKey: auth.idempotencyKey },
  ).pipe(Effect.flatMap(committed));
});

/** The article's blog use in this language names this variant, and no other blog use of it does. */
const selectEditorialUse = Effect.fn('ArticleClient.selectEditorialUse')(function* selectEditorialUseOf(
  workspace: EditorialAddresses,
  variant: ArticleVariantState,
  slug: string,
) {
  const useKey = articleUseKey(slug, workspace.kind);
  const stale = workspace.selections.filter(
    (selection) =>
      selection.language === variant.language &&
      selection.target.kind === 'TENANT' &&
      selection.useKey.startsWith(prefixFor(workspace.kind)) &&
      selection.useKey !== useKey,
  );
  yield* Effect.forEach(stale, unsetSelection, { concurrency: 1, discard: true });
  const existing = yield* findSelection(useKey, variant.language);
  const base = {
    language: variant.language,
    target: TENANT_TARGET,
    useKey,
    variantId: variant.variantId,
  } as const;
  if (
    Option.isSome(existing) &&
    existing.value.choice === 'VARIANT' &&
    existing.value.variantId === variant.variantId
  ) {
    return { ...base, version: existing.value.version } satisfies ArticleSelectionState;
  }
  const auth = yield* actionAuth('change-selection');
  const changed = yield* executeChangeSelection(
    {
      choice: 'VARIANT',
      expectedVersion: Option.match(existing, { onNone: () => 0, onSome: (found) => found.version }),
      language: variant.language,
      target: TENANT_TARGET,
      use: { useKey },
      variantId: variant.variantId,
    },
    auth.requestCorrelation,
    { idempotencyKey: auth.idempotencyKey },
  ).pipe(Effect.flatMap(committed));
  return { ...base, version: changed.version } satisfies ArticleSelectionState;
});

type ConfirmedStep = ArticleWorkspace | SavedArticle;
type ActionAuth = Effect.Success<ReturnType<typeof actionAuth>>;

const rejected = <E extends object>(error: E) => {
  const { code, status } = statusAndCodeOf(error);
  return status === 400 || status === 403 || status === 422 || CONFLICT_CODES.has(code);
};

const createVariant = (workspace: SavedArticle['workspace'], language: string) => (auth: ActionAuth) =>
  executeCreateVariant(
    { contentId: workspace.contentId, language, scope: TENANT_TARGET },
    auth.requestCorrelation,
    auth,
  ).pipe(
    Effect.flatMap(committed),
    Effect.map((created) => {
      const variant: ArticleVariantState = {
        headRevisionId: null,
        language,
        publication: { publishedRevisionId: null, state: 'NEVER_PUBLISHED', version: created.publicationVersion },
        scope: TENANT_TARGET,
        variantId: created.variantId,
      };
      return { ...workspace, variants: [...workspace.variants, variant] };
    }),
  );

const revisionDocument = (draft: ArticleDraft) =>
  Schema.decodeUnknownEffect(ContentDocumentSchema, { onExcessProperty: 'error' })(
    documentFromDraft(draft.pendingCover === null ? draft : withArticleImage(draft, 'coverImage', null)),
  ).pipe(Effect.mapError((cause) => failureOf({ cause, status: 422 })));

const saveRevision =
  (
    input: SaveArticleDraftInput,
    variant: ArticleVariantState,
    resolved: ArticleDraft,
    payload: Parameters<typeof executeSaveRevision>[0],
  ) =>
  (auth: ActionAuth) =>
    executeSaveRevision(payload, auth.requestCorrelation, auth).pipe(
      Effect.flatMap(committed),
      Effect.flatMap(
        Effect.fnUntraced(function* confirm(saved) {
          const { draft, workspace } = input;
          const cover = draft.pendingCover;
          let savedDraft = resolved;
          if (cover !== null) {
            if (saved.coverAssetRef === undefined) {
              return yield* Effect.fail({ status: 503 });
            }
            savedDraft = withArticleImage(resolved, 'coverImage', { alt: cover.alt, assetRef: saved.coverAssetRef });
          }
          const next = { ...variant, draftSlug: payload.pageAddress?.slug ?? null, headRevisionId: saved.revisionId };
          return {
            draft: savedDraft,
            savedAt: Option.fromNullishOr(saved.savedAt).pipe(Option.flatMap(DateTime.make)),
            submitted: draft,
            variant: next,
            workspace: {
              ...workspace,
              contentId: payload.contentId,
              variants: workspace.variants.map((item) => (item.variantId === next.variantId ? next : item)),
            },
          } satisfies SavedArticle;
        }),
      ),
    );

/** One editor owns one outstanding invocation. Re-run its exact payload and key before considering newer input. */
export const articleSaveSession = () => {
  let pending: Effect.Effect<ConfirmedStep, ArticleFailure> | null = null;
  // TipTap can restore a local node from history even after a successful save.
  const uploaded = new Map<string, MediaAssetRef>();

  const step = Effect.fn('ArticleClient.step')(function* runStep<E extends object>(
    scope: string,
    invoke: (auth: ActionAuth) => Effect.Effect<ConfirmedStep, E>,
  ) {
    const auth = yield* actionAuth(scope);
    pending = invoke(auth).pipe(
      Effect.matchEffect({
        onFailure: (failure) => {
          if (rejected(failure)) {
            pending = null;
          }
          return Effect.fail(failureOf(failure));
        },
        onSuccess: (confirmed) => {
          pending = null;
          return Effect.succeed(confirmed);
        },
      }),
    );
    return yield* pending;
  });

  const resolveImages = (draft: ArticleDraft): ArticleDraft => ({
    ...draft,
    body: draft.body.map((block) => {
      if (!('pending' in block)) {
        return block;
      }
      const { pending: file, ...placement } = block;
      const assetRef = uploaded.get(file.uploadId);
      return assetRef === undefined ? block : { ...placement, assetRef };
    }),
  });

  const upload = (file: PreparedImage, workspace: ArticleWorkspace, owner: MediaOwner) => (auth: ActionAuth) =>
    executeUploadArticleImage({ ...owner, image: file.image }, auth.requestCorrelation, auth).pipe(
      Effect.map(({ mediaAssetRef }) => {
        uploaded.set(file.uploadId, mediaAssetRef);
        return workspace;
      }),
    );
  const uploadBody = (draft: ArticleDraft, workspace: ArticleWorkspace, owner: MediaOwner) =>
    Effect.forEach(
      draft.body,
      (block) =>
        'pending' in block && !uploaded.has(block.pending.uploadId)
          ? step('upload-article-image', upload(block.pending, workspace, owner))
          : Effect.void,
      { concurrency: 1, discard: true },
    );

  const saveArticleDraft = Effect.fn('ArticleClient.saveArticleDraft')(function* saveArticleDraftOf(
    input: SaveArticleDraftInput,
    checkpoint: (workspace: ArticleWorkspace) => void,
    onSaved: (saved: SavedArticle) => void,
  ) {
    const { draft, language } = input;
    let { workspace } = input;
    const advance = (confirmed: ConfirmedStep) => {
      if ('workspace' in confirmed) {
        ({ workspace } = confirmed);
        onSaved(confirmed);
      } else {
        workspace = confirmed;
        checkpoint(workspace);
      }
    };
    if (pending !== null) {
      const confirmed = yield* pending;
      advance(confirmed);
      if ('workspace' in confirmed && confirmed.variant.language === language) {
        return confirmed;
      }
    }
    const existing = resolveImages(draft);
    const needsUpload = existing.body.some((block) => 'pending' in block);
    const checked = yield* revisionDocument(
      needsUpload ? { ...existing, body: existing.body.filter((block) => !('pending' in block)) } : existing,
    );
    const title = draft.title.trim();
    const { contentId: currentId, contentVersion, internalName, kind } = workspace;
    if (currentId === null) {
      advance(
        yield* step('create-content', (auth) =>
          executeCreateContent({ internalName: title, kind }, auth.requestCorrelation, auth).pipe(
            Effect.flatMap(committed),
            Effect.map((created) => ({
              ...workspace,
              contentId: created.contentId,
              contentVersion: created.version,
              internalName: title,
            })),
          ),
        ),
      );
    } else if (input.addressOnly !== true && internalName !== title) {
      advance(
        yield* step('rename-content', (auth) =>
          executeRenameContent(
            { contentId: currentId, expectedVersion: contentVersion, internalName: title },
            auth.requestCorrelation,
            auth,
          ).pipe(
            Effect.flatMap(committed),
            Effect.map((renamed) => ({ ...workspace, contentVersion: renamed.version, internalName: title })),
          ),
        ),
      );
    }
    const contentId = Option.getOrThrow(Option.fromNullOr(workspace.contentId));
    const findVariant = () => workspace.variants.find((variant) => variant.language === language);
    if (findVariant() === undefined) {
      advance(yield* step('create-variant', createVariant({ ...workspace, contentId }, language)));
    }
    const variant = Option.getOrThrow(Option.fromUndefinedOr(findVariant()));
    const { headRevisionId, variantId } = variant;
    yield* uploadBody(draft, workspace, { contentId, variantId });
    const resolved = needsUpload ? resolveImages(draft) : existing;
    const cover = draft.pendingCover;
    const document = needsUpload ? yield* revisionDocument(resolved) : checked;
    const publicSlug = Option.getOrNull(slugOfVariant(workspace, variant));
    const pageAddress =
      kind === ARTICLE_KIND
        ? undefined
        : {
            addressOnly: input.addressOnly ?? false,
            ...Record.getSomes({ expectedDraftSlug: Option.fromNullishOr(variant.draftSlug) }),
            ...(draft.slug.trim() !== publicSlug && { slug: draft.slug.trim() }),
          };
    const payload = {
      contentId,
      ...(pageAddress && { pageAddress }),
      document,
      variantId,
      ...(cover && { coverUpload: { alt: cover.alt, image: cover.file.image } }),
      ...Record.getSomes({ expectedHeadRevisionId: Option.fromNullOr(headRevisionId) }),
    };
    const saved = yield* step('save-revision', saveRevision({ ...input, workspace }, variant, resolved, payload));
    if (!('workspace' in saved)) {
      return yield* Effect.fail('unavailable' as const);
    }
    advance(saved);
    return saved;
  });
  return { hasPending: () => pending !== null, resolveImages, saveArticleDraft };
};

type AddressSwitch = typeof PageAddressSwitchSchema.Type;

export const checkPageAddress = Effect.fn('ArticleClient.checkPageAddress')(function* checkPageAddressOf(
  workspace: EditorialAddresses,
  variant: ArticleVariantState,
  slug: string,
) {
  const prior = Option.getOrUndefined(slugOfVariant(workspace, variant));
  if (pageRouteBlocked(slug, prior)) {
    return yield* Effect.fail('reserved' as const);
  }
  const source = workspace.selections.find(
    (item) =>
      item.variantId === variant.variantId &&
      item.language === variant.language &&
      item.useKey === articleUseKey(prior ?? '', workspace.kind),
  );
  const destination = yield* findSelection(articleUseKey(slug, workspace.kind), variant.language).pipe(
    Effect.mapError(failureOf),
  );
  const row = Option.getOrNull(destination);
  if (row?.choice === 'NONE' || (row?.choice === 'VARIANT' && row.variantId !== variant.variantId)) {
    return yield* Effect.fail('occupied' as const);
  }
  return {
    destination: { expectedVersion: row?.version ?? 0, slug },
    language: variant.language,
    ...(prior !== undefined && source !== undefined && { source: { expectedVersion: source.version, slug: prior } }),
  } satisfies AddressSwitch;
});

// The detail read observes publication and selections at one change position. Do not
// refresh the editable documents or advance a local head to another editor's revision.
const reconcilePublication = Effect.fn('ArticleClient.reconcilePublication')(function* reconcile(
  contentId: string,
  variant: ArticleVariantState,
  address: AddressSwitch | undefined,
  expectedKey: string | undefined,
) {
  const unknown = 'publicationUnknown' as const;
  const refreshed = yield* Effect.result(loadDetail(contentId));
  if (Result.isFailure(refreshed)) {
    return yield* Effect.fail(unknown);
  }
  const detail = refreshed.success;
  const current = tenantVariants(detail).find(
    (item) => item.variantId === variant.variantId && item.language === variant.language,
  );
  const selections = tenantSelections(detail).filter(
    (item) => item.variantId === variant.variantId && item.language === variant.language,
  );
  const destination = selections.find((item) => item.useKey === expectedKey);
  const prior = address?.source;
  if (
    detail.contentId !== contentId ||
    current?.publication.state !== 'PUBLISHED' ||
    current.publication.publishedRevisionId !== variant.headRevisionId ||
    (expectedKey !== undefined && destination === undefined) ||
    (prior !== undefined &&
      (detail.nextAfterSelectionId !== undefined || selections.some((item) => item.useKey === `page-${prior.slug}`)))
  ) {
    return yield* Effect.fail(unknown);
  }
  return {
    addressVersion: destination?.version,
    changePosition: null,
    published: { ...variant, draftSlug: null, publication: current.publication },
  };
});

const publishVariant = Effect.fn('ArticleClient.publishVariant')(function* publishVariantOf(
  contentId: string,
  variant: ArticleVariantState,
  pageAddress?: AddressSwitch,
  expectedKey?: string,
) {
  const { headRevisionId, publication } = variant;
  if (
    headRevisionId === null ||
    (pageAddress === undefined &&
      publication.state === 'PUBLISHED' &&
      publication.publishedRevisionId === headRevisionId)
  ) {
    return { changePosition: null, published: variant };
  }
  const auth = yield* actionAuth('publish-revision');
  const reply = yield* executePublishRevision(
    {
      contentId,
      expectedPublicationVersion: publication.version,
      ...(pageAddress && { pageAddress }),
      revisionId: headRevisionId,
      variantId: variant.variantId,
    },
    auth.requestCorrelation,
    // reconcilePublication below reads the outcome.
    { gateway: { uncertainCommit: 'caller' }, idempotencyKey: auth.idempotencyKey },
  ).pipe(Effect.flatMap(committed), Effect.result);
  if (Result.isFailure(reply)) {
    const { code, status } = statusAndCodeOf(reply.failure);
    if (code === 'action_already_committed' || status === 0 || status >= 500) {
      return yield* reconcilePublication(contentId, variant, pageAddress, expectedKey);
    }
    return yield* Effect.fail(failureOf(reply.failure));
  }
  const result = reply.success;
  if (pageAddress !== undefined && result.addressVersion === undefined) {
    return yield* reconcilePublication(contentId, variant, pageAddress, expectedKey);
  }
  return {
    addressVersion: result.addressVersion,
    changePosition: result.changePosition ?? null,
    published: {
      ...variant,
      draftSlug: null,
      publication: {
        publishedRevisionId: result.revisionId,
        state: 'PUBLISHED',
        version: result.publicationVersion,
      },
    } satisfies ArticleVariantState,
  };
});

const publishPage = Effect.fn('ArticleClient.publishPage')(function* publishPageOf(
  workspace: EditorialAddresses,
  contentId: string,
  variant: ArticleVariantState,
  slug: string,
) {
  const changed = !Option.contains(slugOfVariant(workspace, variant), slug);
  const address = changed ? yield* checkPageAddress(workspace, variant, slug) : undefined;
  const key = articleUseKey(slug, workspace.kind);
  const { addressVersion, changePosition, published } = yield* publishVariant(contentId, variant, address, key);
  const selections =
    addressVersion === undefined
      ? workspace.selections
      : [
          ...workspace.selections.filter(
            (item) =>
              item.variantId !== variant.variantId ||
              item.language !== variant.language ||
              (item.useKey !== key && item.useKey !== articleUseKey(address?.source?.slug ?? '', workspace.kind)),
          ),
          {
            language: variant.language,
            target: TENANT_TARGET,
            useKey: key,
            variantId: variant.variantId,
            version: addressVersion,
          },
        ];
  return { changePosition, published, selections };
});

const publicationDates = Effect.fn('ArticleClient.publicationDates')(function* dates(
  contentId: string,
  changePosition: number | null,
  published: ArticleVariantState,
) {
  const events = yield* (
    changePosition === null
      ? publicationHistory(contentId)
      : loadHistory(contentId, changePosition - 1).pipe(Effect.map((history) => history.events))
  ).pipe(Effect.orElseSucceed(() => []));
  return {
    at: latestInstant(
      events.flatMap((event) =>
        event.type === 'PUBLICATION' &&
        event.kind === 'PUBLISHED' &&
        event.variantId === published.variantId &&
        event.revisionId === published.publication.publishedRevisionId &&
        (changePosition === null || event.changePosition === changePosition)
          ? [event.recordedAt]
          : [],
      ),
    ),
    lastChange: latestInstant(events.map((event) => event.recordedAt)),
  };
});

export const publishArticle = Effect.fn('ArticleClient.publishArticle')(function* publishArticleOf(
  workspace: ArticleWorkspace,
  contentId: string,
  variant: ArticleVariantState,
  slug: string,
) {
  if (workspace.kind !== ARTICLE_KIND) {
    const page = yield* publishPage(workspace, contentId, variant, slug);
    const dates = yield* publicationDates(contentId, page.changePosition, page.published);
    const addressOnly = variant.publication.publishedRevisionId === variant.headRevisionId;
    return { ...page, ...dates, addressFailure: null, at: addressOnly ? Option.none<DateTime.Utc>() : dates.at };
  }
  const { changePosition, published } = yield* publishVariant(contentId, variant);
  const dates = yield* publicationDates(contentId, changePosition, published);
  if (Option.contains(slugOfVariant(workspace, variant), slug)) {
    return { addressFailure: null, ...dates, published, selections: workspace.selections };
  }
  const selection = yield* Effect.result(selectEditorialUse(workspace, published, slug));
  if (Result.isFailure(selection)) {
    return { addressFailure: failureOf(selection.failure), ...dates, published, selections: workspace.selections };
  }
  const selections = [
    ...workspace.selections.filter(
      (item) => item.language !== variant.language || !item.useKey.startsWith(prefixFor(workspace.kind)),
    ),
    selection.success,
  ];
  return { addressFailure: null, ...dates, published, selections };
});

/** Withdraws the variant from the shop; a variant that is not published is left as it is. */
export const withdrawVariant = Effect.fn('ArticleClient.withdrawVariant')(function* withdrawVariantOf(
  contentId: string,
  variant: ArticleVariantState,
) {
  if (variant.publication.state !== 'PUBLISHED') {
    return variant;
  }
  const auth = yield* actionAuth('withdraw-publication');
  const withdrawn = yield* executeWithdrawPublication(
    { contentId, expectedPublicationVersion: variant.publication.version, variantId: variant.variantId },
    auth.requestCorrelation,
    { idempotencyKey: auth.idempotencyKey },
  ).pipe(Effect.flatMap(committed));
  return {
    ...variant,
    publication: { publishedRevisionId: null, state: 'WITHDRAWN', version: withdrawn.publicationVersion },
  } satisfies ArticleVariantState;
}, Effect.mapError(failureOf));

/** The list's one button: a published article leaves the shop in every language, any other is published in all. */
export const toggleArticlePublication = (article: ArticleSummary) =>
  Effect.forEach(
    article.variants,
    (variant) => {
      if (article.status === 'published') {
        return withdrawVariant(article.contentId, variant);
      }
      if (article.kind === ARTICLE_KIND || variant.headRevisionId === null) {
        return publishVariant(article.contentId, variant).pipe(Effect.map(({ published }) => published));
      }
      const slug = variant.draftSlug ?? Option.getOrNull(slugOfVariant(article, variant));
      return slug === null
        ? Effect.fail('invalid' as const)
        : publishPage(article, article.contentId, variant, slug).pipe(Effect.map(({ published }) => published));
    },
    { concurrency: 1 },
  );
