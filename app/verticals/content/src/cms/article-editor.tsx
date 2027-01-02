import { ContentDocumentSchema } from '@app/content-contracts/document';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { PAGE_KINDS } from '@app/content-contracts/content';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { ArticleImages } from './media/article-images.tsx';
import { ArticleMediaOwner } from './media/media-dialog.tsx';
import { EmptyState, PageHeader, SectionCard } from '@app/admin-ui';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import type { DateTime } from 'effect';
import { Effect, Fiber, Option, Result, Schema } from 'effect';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import {
  checkPageAddress,
  loadArticleEditor,
  newArticleWorkspace,
  publishArticle,
  articleSaveSession,
  slugOfVariant,
  withdrawVariant,
} from './article-client.ts';
import type { ArticleFailure, ArticleWorkspace, EditorData, SavedArticle } from './article-client.ts';
import { editorKey, failureKey } from './article-copy.ts';
import { ArticleForm } from './article-form.tsx';
import {
  articleDraftIssues,
  publicPath,
  articleLanguagesFor,
  articleSlugOfSelections,
  articleStatusOf,
  documentFromDraft,
  draftFromDocument,
  emptyArticleDraft,
  formatContentDate,
  withArticleImage,
} from './article-model.ts';
import type { ArticleDraft, ArticleStatus, ArticleVariantState } from './article-model.ts';
import { ArticleStatusBadge } from './article-status-badge.tsx';

const BusySchema = Schema.Literals(['save', 'publish', 'withdraw']);
type Busy = typeof BusySchema.Type;

interface Notice {
  readonly detailKey?: string;
  readonly kind: 'error' | 'success';
  readonly messageKey: string;
}

interface EditorState {
  readonly busy: Busy | null;
  readonly drafts: Readonly<Record<string, ArticleDraft>>;
  readonly language: string;
  readonly lastChange: Option.Option<DateTime.Utc>;
  readonly lastPublishedAt: Option.Option<DateTime.Utc>;
  readonly notice: Notice | null;
  readonly savedDrafts: Readonly<Record<string, ArticleDraft>>;
  readonly saver: ReturnType<typeof articleSaveSession>;
  readonly submitted: boolean;
  readonly unresolved: readonly string[];
  readonly workspace: ArticleWorkspace;
}

const emptyEditorData: EditorData = {
  documents: new Map(),
  lastChange: Option.none(),
  lastPublishedAt: Option.none(),
  workspace: newArticleWorkspace,
};

const draftsOf = (data: EditorData): Readonly<Record<string, ArticleDraft>> =>
  Object.fromEntries(
    data.workspace.variants.map((variant) => {
      const document = Option.fromNullishOr(data.documents.get(variant.variantId));
      const base = Option.match(document, {
        onNone: emptyArticleDraft,
        onSome: (value) => draftFromDocument(value, data.workspace.kind),
      });
      return [
        variant.language,
        { ...base, slug: variant.draftSlug ?? Option.getOrElse(slugOfVariant(data.workspace, variant), () => '') },
      ];
    }),
  );

const initialLanguageOf = (variants: readonly ArticleVariantState[]): string =>
  (variants.find((variant) => variant.language === 'cs') ?? variants[0])?.language ?? 'cs';

const initialStateOf = (data: EditorData): EditorState => {
  const drafts = draftsOf(data);
  return {
    busy: null,
    drafts,
    language: initialLanguageOf(data.workspace.variants),
    lastChange: data.lastChange,
    lastPublishedAt: data.lastPublishedAt,
    notice: null,
    savedDrafts: drafts,
    saver: articleSaveSession(),
    submitted: false,
    unresolved: [],
    workspace: data.workspace,
  };
};

const upsertVariant = (variants: readonly ArticleVariantState[], next: ArticleVariantState) =>
  variants.some((variant) => variant.variantId === next.variantId)
    ? variants.map((variant) => (variant.variantId === next.variantId ? next : variant))
    : [...variants, next];

const EditorHeader = ({
  busy,
  canPublish,
  canWithdraw,
  isNew,
  onBack,
  onPublish,
  onSave,
  onWithdraw,
  pages,
}: {
  readonly busy: Busy | null;
  readonly canPublish: boolean;
  readonly canWithdraw: boolean;
  readonly isNew: boolean;
  readonly onBack: () => void;
  readonly onPublish: () => void;
  readonly onSave: () => void;
  readonly onWithdraw: () => void;
  readonly pages: boolean;
}) => {
  const { t } = useModernI18n();
  return (
    <PageHeader
      actions={
        <div className="flex flex-wrap items-center gap-100">
          <Button
            appearance="ghost"
            disabled={busy !== null}
            onClick={onBack}
            severity="secondary"
            size="sm"
            type="button"
          >
            {t(pages ? 'content.pages.system.editor.backToList' : editorKey('backToList'))}
          </Button>
          {canWithdraw ? (
            <Button
              appearance="outline"
              disabled={busy !== null}
              isLoading={busy === 'withdraw'}
              loadingText={t(editorKey('actions.withdrawing'))}
              onClick={onWithdraw}
              severity="danger"
              size="sm"
              type="button"
            >
              {t(editorKey('actions.unpublish'))}
            </Button>
          ) : null}
          <Button
            appearance="outline"
            disabled={busy !== null}
            isLoading={busy === 'save'}
            loadingText={t(editorKey('actions.saving'))}
            onClick={onSave}
            severity="secondary"
            size="sm"
            type="button"
          >
            {t(editorKey('actions.save'))}
          </Button>
          <Button
            appearance="solid"
            disabled={busy !== null || !canPublish}
            isLoading={busy === 'publish'}
            loadingText={t(editorKey('actions.publishing'))}
            onClick={onPublish}
            severity="primary"
            size="sm"
            type="button"
          >
            {t(editorKey('actions.publish'))}
          </Button>
        </div>
      }
      description={t(pages ? 'content.pages.system.editor.description' : editorKey('description'))}
      title={
        isNew
          ? t(pages ? 'content.pages.system.editor.newTitle' : editorKey('newTitle'))
          : t(pages ? 'content.pages.system.editor.title' : editorKey('title'))
      }
    />
  );
};

const MetadataRow = ({ children, label }: { readonly children: ReactNode; readonly label: string }) => (
  <div className="flex flex-col gap-50">
    <dt className="text-fg-secondary text-xs">{label}</dt>
    <dd className="break-words font-medium">{children}</dd>
  </div>
);

const ArticleMetadata = ({
  hasDraft,
  kind,
  language,
  lastChange,
  lastPublishedAt,
  slug,
  status,
  uiLanguage,
}: {
  readonly hasDraft: boolean;
  readonly kind: ArticleWorkspace['kind'];
  readonly language: string;
  readonly lastChange: Option.Option<DateTime.Utc>;
  readonly lastPublishedAt: Option.Option<DateTime.Utc>;
  readonly slug: string;
  readonly status: ArticleStatus;
  readonly uiLanguage: string;
}) => {
  const { t } = useModernI18n();
  return (
    <SectionCard title={t(kind === 'ARTICLE' ? editorKey('metadata.title') : 'content.pages.system.metadata')}>
      <dl className="flex flex-col gap-150 text-sm">
        <MetadataRow label={t(editorKey('metadata.status'))}>
          <ArticleStatusBadge status={status} />
          {hasDraft && <StatusText>{t('content.pages.system.draftSaved')}</StatusText>}
        </MetadataRow>
        <MetadataRow label={t(editorKey('metadata.language'))}>
          {t(`content.languages.${language}`, { defaultValue: language })}
        </MetadataRow>
        <MetadataRow label={t(editorKey('metadata.slugPreview'))}>
          {slug === '' ? t(editorKey('metadata.slugPreviewEmpty')) : publicPath(kind, slug, language)}
        </MetadataRow>
        <MetadataRow label={t(editorKey('metadata.lastPublished'))}>
          {Option.isNone(lastPublishedAt)
            ? t(editorKey('metadata.neverPublished'))
            : formatContentDate(lastPublishedAt, uiLanguage)}
        </MetadataRow>
        <MetadataRow label={t(editorKey('metadata.lastChange'))}>
          {formatContentDate(lastChange, uiLanguage)}
        </MetadataRow>
      </dl>
    </SectionCard>
  );
};

/** Runs one Action sequence for the editor: busy while it runs, a notice for how it ended. */
const useEditorRunner = (patch: (change: Partial<EditorState>) => void) => {
  const running = useRef(false);
  return <A,>(busy: Busy, work: Effect.Effect<A, ArticleFailure>, onDone: (value: A) => void) => {
    if (running.current) {
      return;
    }
    running.current = true;
    patch({ busy, notice: null });
    void browserRuntime.runPromise(
      work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            running.current = false;
          }),
        ),
        Effect.match({
          onFailure: (failure) => {
            patch({ busy: null, notice: { kind: 'error', messageKey: failureKey(failure) } });
          },
          onSuccess: onDone,
        }),
      ),
    );
  };
};

const equivalence = Schema.toEquivalence(ContentDocumentSchema);
const sameDocument = (baseline: ArticleDraft, draft: ArticleDraft) => {
  if (draft.pendingCover !== null) {
    return false;
  }
  const before = documentFromDraft(baseline);
  const after = documentFromDraft(draft);
  return (
    Schema.is(ContentDocumentSchema)(before) && Schema.is(ContentDocumentSchema)(after) && equivalence(before, after)
  );
};

const publicationState = (state: EditorState, draft: ArticleDraft, variant: ArticleVariantState | null) => {
  const { language, workspace } = state;
  const pages = workspace.kind !== 'ARTICLE';
  const blocked = articleDraftIssues(draft, pages).length > 0;

  const baseline = state.savedDrafts[language];
  const hasRevision = variant !== null && variant.headRevisionId !== null;
  const slug = draft.slug.trim();
  const documentSaved =
    baseline !== undefined && (baseline === draft || sameDocument(baseline, state.saver.resolveImages(draft)));
  const saved = pages ? documentSaved && baseline?.slug.trim() === slug : baseline === draft;
  const addressChanged = variant !== null && !Option.contains(slugOfVariant(workspace, variant), slug);
  const unpublished = hasRevision && variant.headRevisionId !== variant.publication.publishedRevisionId;
  const canPublish = !blocked && hasRevision && (pages ? unpublished || !documentSaved || addressChanged : saved);
  const hasDraft = pages && saved && hasRevision && (unpublished || Boolean(variant.draftSlug));
  return {
    addressChanged,
    addressOnly: pages && hasRevision && documentSaved,
    blocked,
    canPublish,
    hasDraft,
    saved,
    slug,
  };
};

const ArticleWorkbench = ({ initial }: { readonly initial: EditorData }) => {
  const { language: uiLanguage, t } = useModernI18n();
  const navigate = useNavigate();
  const toast = useToast();
  const addressCheck = useRef(0);
  const edits = useRef(new Map<string, ArticleDraft>());
  const [addressIssue, setAddressIssue] = useState<string | null>(null);
  const [state, setState] = useState<EditorState>(() => initialStateOf(initial));
  const patch = (change: Partial<EditorState>) => setState((current) => ({ ...current, ...change }));
  const run = useEditorRunner(patch);
  const { drafts, language, saver, workspace } = state;
  const pages = workspace.kind !== 'ARTICLE';
  const draft = drafts[language] ?? emptyArticleDraft();
  const variant = workspace.variants.find((candidate) => candidate.language === language) ?? null;
  const mediaOwner =
    workspace.contentId === null || variant === null
      ? null
      : { contentId: workspace.contentId, variantId: variant.variantId };
  const status = variant === null ? 'draft' : articleStatusOf([variant]);
  const { addressChanged, addressOnly, blocked, canPublish, hasDraft, saved, slug } = publicationState(
    state,
    draft,
    variant,
  );
  const unresolved = state.unresolved.includes(language);
  const pending = saver.hasPending();
  const checkAddress = () => {
    if (!pages) {
      return;
    }
    const issue = articleDraftIssues(draft, pages).find(({ field }) => field === 'slug');
    if (issue !== undefined) {
      setAddressIssue(editorKey(`validation.${issue.code}`));
      return;
    }
    if (!addressChanged || variant === null) {
      return;
    }
    addressCheck.current += 1;
    const check = addressCheck.current;
    void browserRuntime.runPromise(
      checkPageAddress(workspace, variant, slug).pipe(
        Effect.match({
          onFailure: (failure) => {
            if (check === addressCheck.current) {
              setAddressIssue(failureKey(failure));
            }
          },
          onSuccess: () => {
            if (check === addressCheck.current) {
              setAddressIssue(null);
            }
          },
        }),
      ),
    );
  };
  const clearAddressIssue = () => {
    addressCheck.current += 1;
    setAddressIssue(null);
  };
  const updateDraft = (next: ArticleDraft) => {
    edits.current.set(language, next);
    patch({ drafts: { ...drafts, [language]: next } });
  };
  const applySaved = (revision: SavedArticle) =>
    setState((current) => {
      const key = revision.variant.language;
      const currentDraft = current.drafts[key] ?? revision.submitted;
      let next = currentDraft === revision.submitted ? revision.draft : saver.resolveImages(currentDraft);
      if (
        next.pendingCover !== null &&
        next.pendingCover.file === revision.submitted.pendingCover?.file &&
        revision.draft.extra.coverImage !== undefined
      ) {
        next = withArticleImage(next, 'coverImage', {
          alt: next.pendingCover.alt,
          assetRef: revision.draft.extra.coverImage.assetRef,
        });
      }
      const messageKey = pages ? 'content.pages.system.actions.saved' : editorKey('actions.saved');
      return {
        ...current,
        drafts: { ...current.drafts, [key]: next },
        lastChange: Option.isSome(revision.savedAt) ? revision.savedAt : current.lastChange,
        notice: { kind: 'success', messageKey: next === revision.draft ? messageKey : editorKey('actions.newerEdits') },
        savedDrafts: { ...current.savedDrafts, [key]: revision.draft },
        workspace: revision.workspace,
      };
    });
  const saveDraft = saver.saveArticleDraft(
    { addressOnly, draft, language, workspace },
    (confirmed) => patch({ workspace: confirmed }),
    applySaved,
  );

  const save = () => {
    patch({ submitted: true });
    if (!blocked) {
      run('save', saveDraft, () => patch({ busy: null }));
    }
  };

  const publish = () => {
    patch({ submitted: true });
    if (pending || unresolved || !canPublish || workspace.contentId === null || variant === null) {
      return;
    }
    clearAddressIssue();
    const check = addressCheck.current;
    const whenSubmitted = edits.current.get(language);
    let draftCommitted = hasDraft;
    const work = saved
      ? publishArticle(workspace, workspace.contentId, variant, slug)
      : saveDraft.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              draftCommitted = true;
            }),
          ),
          Effect.flatMap((revision) =>
            revision.submitted === draft && edits.current.get(language) === whenSubmitted
              ? publishArticle(revision.workspace, revision.workspace.contentId, revision.variant, slug)
              : Effect.fail('newerEdits' as const),
          ),
        );
    run('publish', Effect.result(work), (result) => {
      if (Result.isFailure(result)) {
        const { failure } = result;
        if (failure === 'publicationUnknown') {
          patch({ busy: null, unresolved: [...state.unresolved, language] });
          return;
        }
        if (pages) {
          const messageKey = 'content.pages.system.publishFailed';
          const detailKey = failureKey(failure);
          if (check === addressCheck.current && (failure === 'occupied' || failure === 'reserved')) {
            setAddressIssue(detailKey);
          }
          toast.create({
            description:
              draftCommitted && failure !== 'newerEdits'
                ? t('content.pages.system.savedFailure', { detail: t(detailKey) })
                : t(detailKey),
            title: t(messageKey),
            type: 'error',
          });
          patch({ busy: null, notice: { detailKey, kind: 'error', messageKey } });
        } else {
          patch({ busy: null, notice: { kind: 'error', messageKey: failureKey(failure) } });
        }
        return;
      }
      const { addressFailure, at, lastChange, published, selections } = result.success;
      setState((current) => ({
        ...current,
        busy: null,
        lastChange: Option.isSome(lastChange) ? lastChange : current.lastChange,
        lastPublishedAt: Option.isSome(at) ? at : current.lastPublishedAt,
        notice:
          addressFailure === null
            ? {
                kind: 'success',
                messageKey: pages ? 'content.pages.system.actions.published' : editorKey('actions.published'),
              }
            : { detailKey: failureKey(addressFailure), kind: 'error', messageKey: editorKey('errors.address') },
        workspace: { ...current.workspace, selections, variants: upsertVariant(current.workspace.variants, published) },
      }));
    });
  };

  const withdraw = () => {
    if (workspace.contentId === null || variant === null) {
      return;
    }
    run('withdraw', withdrawVariant(workspace.contentId, variant), (withdrawn) =>
      setState((current) => ({
        ...current,
        busy: null,
        notice: {
          kind: 'success',
          messageKey: pages ? 'content.pages.system.actions.withdrawn' : editorKey('actions.withdrawn'),
        },
        workspace: { ...current.workspace, variants: upsertVariant(current.workspace.variants, withdrawn) },
      })),
    );
  };

  const changeLanguage = (next: string) =>
    setState((current) => ({
      ...current,
      drafts:
        current.drafts[next] === undefined
          ? {
              ...current.drafts,
              [next]: {
                ...emptyArticleDraft(),
                slug: Option.getOrElse(
                  articleSlugOfSelections(current.workspace.selections, 'cs', current.workspace.kind),
                  () => '',
                ),
              },
            }
          : current.drafts,
      language: next,
      submitted: false,
    }));

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-250 px-200 py-400 sm:px-400 lg:px-550">
      <EditorHeader
        busy={state.busy}
        canPublish={!pending && canPublish && !unresolved}
        canWithdraw={!pending && !unresolved && workspace.contentId !== null && status === 'published'}
        isNew={workspace.contentId === null}
        onBack={() => {
          void navigate({ to: `/${uiLanguage}/obsah/${pages ? 'stranky' : 'clanky'}` });
        }}
        onPublish={publish}
        onSave={save}
        onWithdraw={withdraw}
        pages={pages}
      />
      {unresolved && (
        <StatusText aria-live="polite" showIcon status="error">
          {t(failureKey('publicationUnknown'))}
        </StatusText>
      )}
      {state.notice === null ? null : (
        <StatusText aria-live="polite" showIcon status={state.notice.kind}>
          {t(state.notice.messageKey)}
          {state.notice.detailKey !== undefined && ` ${t(state.notice.detailKey)}`}
        </StatusText>
      )}
      <div className="grid grid-cols-1 items-start gap-300 lg:grid-cols-3">
        <ArticleMediaOwner value={mediaOwner}>
          <ArticleForm
            draft={draft}
            issuesShown={state.submitted}
            language={language}
            languages={articleLanguagesFor(workspace.variants.map((candidate) => candidate.language))}
            onDraftChange={(next) => {
              if (next.slug !== draft.slug) {
                clearAddressIssue();
              }
              updateDraft(next);
            }}
            onLanguageChange={(next) => {
              clearAddressIssue();
              changeLanguage(next);
            }}
            onSlugBlur={checkAddress}
            pages={pages}
            slugIssue={addressIssue === null ? '' : t(addressIssue)}
          />
          <aside className="flex min-w-0 flex-col gap-250">
            {pages && (
              <SelectTemplate
                disabled={pending || workspace.contentId !== null || state.busy !== null}
                items={PAGE_KINDS.map((value) => ({ label: t(`content.pages.system.${value}`), value }))}
                label={t('content.pages.system.kind')}
                name="page-kind"
                onValueChange={({ value }) => {
                  const kind = PAGE_KINDS.find((item) => item === value[0]);
                  if (kind !== undefined && workspace.contentId === null) {
                    patch({ workspace: { ...workspace, kind } });
                  }
                }}
                value={[workspace.kind]}
              />
            )}
            <ArticleMetadata
              hasDraft={hasDraft}
              kind={workspace.kind}
              language={language}
              lastChange={state.lastChange}
              lastPublishedAt={state.lastPublishedAt}
              slug={draft.slug.trim()}
              status={status}
              uiLanguage={uiLanguage}
            />
            <ArticleImages draft={draft} key={language} onChange={updateDraft} />
          </aside>
        </ArticleMediaOwner>
      </div>
    </div>
  );
};

const LoadFailure = ({ failure, onRetry }: { readonly failure: ArticleFailure; readonly onRetry: () => void }) => {
  const { t } = useModernI18n();
  if (failure === 'forbidden') {
    return <EmptyState title={t(editorKey('forbidden'))} />;
  }
  if (failure === 'notFound') {
    return <EmptyState title={t(editorKey('notFound'))} />;
  }
  return (
    <EmptyState
      action={
        <Button appearance="outline" onClick={onRetry} severity="secondary" size="sm" type="button">
          {t(editorKey('retry'))}
        </Button>
      }
      title={t(editorKey('unavailable'))}
    />
  );
};

type LoadState =
  | { readonly status: 'loading' }
  | { readonly data: EditorData; readonly status: 'ready' }
  | { readonly failure: ArticleFailure; readonly status: 'failed' };

const ArticleLoader = ({
  contentId,
  onRetry,
  pages,
}: {
  readonly contentId: string;
  readonly onRetry: () => void;
  readonly pages: boolean;
}) => {
  const { language, t } = useModernI18n();
  const navigate = useNavigate();
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });

  useEffect(() => {
    const fiber = browserRuntime.runFork(
      loadArticleEditor(contentId, pages).pipe(
        Effect.match({
          onFailure: (failure) => setLoad({ failure, status: 'failed' }),
          onSuccess: (data) => setLoad({ data, status: 'ready' }),
        }),
      ),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [contentId, pages]);

  if (load.status === 'ready') {
    return <ArticleWorkbench initial={load.data} />;
  }
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-250 px-200 py-400 sm:px-400 lg:px-550">
      {load.status === 'loading' ? (
        <StatusText aria-live="polite">
          {t(pages ? 'content.pages.system.editor.loading' : editorKey('loading'))}
        </StatusText>
      ) : (
        <>
          <PageHeader
            actions={
              <Button
                appearance="ghost"
                onClick={() => {
                  void navigate({ to: `/${language}/obsah/${pages ? 'stranky' : 'clanky'}` });
                }}
                severity="secondary"
                size="sm"
                type="button"
              >
                {t(pages ? 'content.pages.system.editor.backToList' : editorKey('backToList'))}
              </Button>
            }
            title={t(pages ? 'content.pages.system.editor.title' : editorKey('title'))}
          />
          <LoadFailure failure={load.failure} onRetry={onRetry} />
        </>
      )}
    </div>
  );
};

/** The editor of one article, or of a new one when `contentId` is null. */
export const ArticleEditor = ({
  contentId,
  pages = false,
}: {
  readonly contentId: string | null;
  readonly pages?: boolean;
}) => {
  const [attempt, setAttempt] = useState(0);
  if (contentId === null) {
    return (
      <ArticleWorkbench
        initial={pages ? { ...emptyEditorData, workspace: { ...newArticleWorkspace, kind: 'PAGE' } } : emptyEditorData}
      />
    );
  }
  return (
    <ArticleLoader
      contentId={contentId}
      key={`${contentId}:${attempt}`}
      onRetry={() => setAttempt((value) => value + 1)}
      pages={pages}
    />
  );
};
