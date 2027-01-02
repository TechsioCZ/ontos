import { EmptyState, PageHeader } from '@app/admin-ui';
import {
  definePageData,
  modulePagePreload,
  pageDataPending,
  pageDataScopeKey,
  pageDataTenantScopeKey,
} from '@app/shared-contracts/page-data';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Table } from '@techsio/ui-kit/organisms/table';
import { Effect, Option, Result, Schema } from 'effect';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';

import { listArticles, toggleArticlePublication } from '../../../../cms/article-client.ts';
import type { ArticleSummary } from '../../../../cms/article-client.ts';
import { failureKey, listKey } from '../../../../cms/article-copy.ts';
import { formatContentDate, publicPath } from '../../../../cms/article-model.ts';
import { ArticleStatusBadge } from '../../../../cms/article-status-badge.tsx';
import { contentI18nResources } from '../../../../i18n/resources';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';

const encodeEditorialScope = Schema.encodeResult(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])));
const encodeEditorialReadKey = Schema.encodeResult(
  Schema.fromJsonString(Schema.Tuple([Schema.Boolean, Schema.String])),
);

const editorialScope = (props: Partial<ModulePageProps>): string | undefined => {
  const identity =
    pageDataScopeKey(props.context, 'commerce.content') ??
    pageDataTenantScopeKey(props.tenantContext, 'commerce.content');
  return identity === undefined || props.compositionRevision === undefined
    ? undefined
    : Result.getOrThrow(encodeEditorialScope([identity, props.compositionRevision]));
};

interface EditorialRead {
  readonly pages: boolean;
  readonly scope: string;
}

const editorialListData = definePageData({
  changesFrom: ['content'],
  key: ({ pages, scope }: EditorialRead) => Result.getOrThrow(encodeEditorialReadKey([pages, scope])),
  load: ({ pages }: EditorialRead) => listArticles(pages),
  maxEntries: 12,
  retainStale: false,
  runtime: browserRuntime,
});

export const prepareEditorialList = (pages: boolean) =>
  modulePagePreload((props) => {
    const scope = editorialScope(props);
    return scope === undefined ? Effect.void : editorialListData.preload({ pages, scope });
  });

export const preloadPage = prepareEditorialList(false);

interface Notice {
  readonly kind: 'error' | 'success';
  readonly messageKey: string;
}

const ArticleRow = ({
  article,
  busy,
  onEdit,
  onToggle,
  unresolved,
}: {
  readonly article: ArticleSummary;
  readonly busy: boolean;
  readonly onEdit: () => void;
  readonly onToggle: () => void;
  readonly unresolved: boolean;
}) => {
  const { language, t } = useModernI18n();
  const published = article.status === 'published';
  const canPublish =
    published ||
    ((article.kind === 'ARTICLE' || Option.isSome(article.slug)) &&
      article.variants.some((variant) => variant.headRevisionId !== null));
  return (
    <Table.Row>
      <Table.Cell>
        <span className="font-medium text-fg-primary">{article.title}</span>
      </Table.Cell>
      <Table.Cell>
        <ArticleStatusBadge status={article.status} />
      </Table.Cell>
      <Table.Cell className="text-fg-secondary">
        {Option.match(article.slug, {
          onNone: () => t(listKey('noSlug')),
          onSome: (slug) => publicPath(article.kind, slug, article.language),
        })}
      </Table.Cell>
      <Table.Cell className="text-fg-secondary">{formatContentDate(article.lastChange, language)}</Table.Cell>
      <Table.Cell>
        <div className="flex flex-wrap items-center gap-100">
          <Button appearance="ghost" disabled={busy} onClick={onEdit} size="sm" type="button">
            {t(listKey('edit'))}
          </Button>
          <Button
            appearance="outline"
            disabled={busy || unresolved || !canPublish}
            isLoading={busy}
            loadingText={t(listKey(published ? 'withdrawing' : 'publishing'))}
            onClick={onToggle}
            severity={published ? 'danger' : 'primary'}
            size="sm"
            type="button"
          >
            {t(listKey(published ? 'unpublish' : 'publish'))}
          </Button>
        </div>
      </Table.Cell>
    </Table.Row>
  );
};

const COLUMNS = ['title', 'status', 'slug', 'lastChange', 'actions'] as const;

const ArticleTable = ({
  articles,
  busyId,
  onEdit,
  onToggle,
  unresolved,
}: {
  readonly articles: readonly ArticleSummary[];
  readonly busyId: string | null;
  readonly onEdit: (article: ArticleSummary) => void;
  readonly onToggle: (article: ArticleSummary) => void;
  readonly unresolved: ReadonlySet<string>;
}) => {
  const { t } = useModernI18n();
  return (
    <Table appearance="line" size="sm">
      <Table.Header>
        <Table.Row>
          {COLUMNS.map((column) => (
            <Table.ColumnHeader key={column}>{t(listKey(`columns.${column}`))}</Table.ColumnHeader>
          ))}
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {articles.map((article) => (
          <ArticleRow
            article={article}
            busy={busyId === article.contentId}
            key={article.contentId}
            onEdit={() => onEdit(article)}
            onToggle={() => onToggle(article)}
            unresolved={unresolved.has(article.contentId)}
          />
        ))}
      </Table.Body>
    </Table>
  );
};

const ArticleList = ({
  onNotice,
  pages,
  scope,
}: {
  readonly onNotice: (notice: Notice) => void;
  readonly pages: boolean;
  readonly scope: string | undefined;
}) => {
  const { language, t } = useModernI18n();
  const navigate = useNavigate();
  const standaloneScope = useId();
  const readScope = scope ?? standaloneScope;
  const input = { pages, scope: readScope };
  const load = useSyncExternalStore(
    (listener) => editorialListData.subscribe(listener, input),
    () => editorialListData.snapshot(input),
    () => pageDataPending,
  );
  const [unresolved, setUnresolved] = useState<ReadonlySet<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    editorialListData.ensure({ pages, scope: readScope });
  }, [pages, readScope]);

  const refresh = () => {
    browserRuntime.runFork(editorialListData.refresh(input));
  };

  const toggle = (article: ArticleSummary) => {
    if (busyId !== null) {
      return;
    }
    setBusyId(article.contentId);
    void browserRuntime.runPromise(
      toggleArticlePublication(article).pipe(
        Effect.match({
          onFailure: (failure) => {
            setBusyId(null);
            if (failure === 'publicationUnknown') {
              setUnresolved((ids) => new Set(ids).add(article.contentId));
            }
            onNotice({ kind: 'error', messageKey: failureKey(failure) });
          },
          onSuccess: () => {
            onNotice({
              kind: 'success',
              messageKey: pages
                ? `content.pages.system.actions.${article.status === 'published' ? 'withdrawn' : 'published'}`
                : listKey(article.status === 'published' ? 'withdrawn' : 'published'),
            });
            setBusyId(null);
            refresh();
          },
        }),
      ),
    );
  };

  if (load.state === 'pending') {
    return <StatusText aria-live="polite">{t(pages ? 'content.pages.system.loading' : listKey('loading'))}</StatusText>;
  }
  if (load.state === 'failed') {
    return load.error === 'forbidden' ? (
      <EmptyState title={t(pages ? 'content.pages.system.forbidden' : listKey('forbidden'))} />
    ) : (
      <EmptyState
        action={
          <Button appearance="outline" onClick={refresh} severity="secondary" size="sm" type="button">
            {t(listKey('retry'))}
          </Button>
        }
        title={t(pages ? 'content.pages.system.unavailable' : listKey('unavailable'))}
      />
    );
  }
  if (load.value.length === 0) {
    return (
      <EmptyState
        description={t(pages ? 'content.pages.system.emptyDescription' : listKey('emptyDescription'))}
        title={t(pages ? 'content.pages.system.emptyTitle' : listKey('emptyTitle'))}
      />
    );
  }
  return (
    <ArticleTable
      articles={load.value}
      busyId={busyId}
      onEdit={(article) => {
        void navigate({ to: `/${language}/obsah/${pages ? 'stranky' : 'clanky'}/${article.contentId}` });
      }}
      onToggle={toggle}
      unresolved={unresolved}
    />
  );
};

const ArticlesScreen = ({ pages, scope }: { readonly pages: boolean; readonly scope: string | undefined }) => {
  const { language, t } = useModernI18n();
  const navigate = useNavigate();
  const [notice, setNotice] = useState<Notice | null>(null);
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-250 px-200 py-400 sm:px-400 lg:px-550">
      <PageHeader
        actions={
          <Button
            icon="icon-[mdi--plus]"
            onClick={() => {
              void navigate({ to: `/${language}/obsah/${pages ? 'stranky/nova' : 'clanky/novy'}` });
            }}
            severity="primary"
            size="sm"
            type="button"
          >
            {t(pages ? 'content.pages.system.newArticle' : listKey('newArticle'))}
          </Button>
        }
        description={t(pages ? 'content.pages.system.description' : listKey('description'))}
        title={t(pages ? 'content.pages.system.title' : listKey('title'))}
      />
      {notice === null ? null : (
        <StatusText aria-live="polite" showIcon status={notice.kind}>
          {t(notice.messageKey)}
        </StatusText>
      )}
      <ArticleList onNotice={setNotice} pages={pages} scope={scope} />
    </div>
  );
};

export const EditorialList = ({ pages, ...props }: { readonly pages: boolean } & Partial<ModulePageProps>) => (
  <FederatedI18nBoundary
    defaultNamespace="content"
    fallbackLanguage="en"
    resources={contentI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <UltramodernRouteHead />
    <ArticlesScreen pages={pages} scope={editorialScope(props)} />
  </FederatedI18nBoundary>
);

export const ArticlesPage = (props: Partial<ModulePageProps>) => <EditorialList {...props} pages={false} />;
export default ArticlesPage;
