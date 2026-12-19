import { EmptyState, PageHeader } from '@app/admin-ui';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Table } from '@techsio/ui-kit/organisms/table';
import { Effect, Fiber, Option } from 'effect';
import { useEffect, useState } from 'react';

import { listArticles, toggleArticlePublication } from '../../../../cms/article-client.ts';
import type { ArticleFailure, ArticleSummary } from '../../../../cms/article-client.ts';
import { failureKey, listKey } from '../../../../cms/article-copy.ts';
import { formatContentDate, publicPath } from '../../../../cms/article-model.ts';
import { ArticleStatusBadge } from '../../../../cms/article-status-badge.tsx';
import { contentI18nResources } from '../../../../i18n/resources';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';

type LoadState =
  | { readonly articles: readonly ArticleSummary[]; readonly status: 'ready' }
  | { readonly failure: ArticleFailure; readonly status: 'failed' }
  | { readonly status: 'loading' };

interface Notice {
  readonly kind: 'error' | 'success';
  readonly messageKey: string;
}

const ArticleRow = ({
  article,
  busy,
  onEdit,
  onToggle,
}: {
  readonly article: ArticleSummary;
  readonly busy: boolean;
  readonly onEdit: () => void;
  readonly onToggle: () => void;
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
          onSome: (slug) => publicPath(article.kind, slug),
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
            disabled={busy || !canPublish}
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
}: {
  readonly articles: readonly ArticleSummary[];
  readonly busyId: string | null;
  readonly onEdit: (article: ArticleSummary) => void;
  readonly onToggle: (article: ArticleSummary) => void;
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
          />
        ))}
      </Table.Body>
    </Table>
  );
};

const ArticleList = ({
  onNotice,
  onSettled,
  pages,
}: {
  readonly onNotice: (notice: Notice) => void;
  /** The list changed under the staff's hands, so the page reads it again. */
  readonly onSettled: () => void;
  readonly pages: boolean;
}) => {
  const { language, t } = useModernI18n();
  const navigate = useNavigate();
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const fiber = browserRuntime.runFork(
      listArticles(pages).pipe(
        Effect.match({
          onFailure: (failure) => setLoad({ failure, status: 'failed' }),
          onSuccess: (articles) => setLoad({ articles, status: 'ready' }),
        }),
      ),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [pages]);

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
            onNotice({ kind: 'error', messageKey: failureKey(failure) });
          },
          onSuccess: () => {
            onNotice({
              kind: 'success',
              messageKey: pages
                ? `content.pages.system.actions.${article.status === 'published' ? 'withdrawn' : 'published'}`
                : listKey(article.status === 'published' ? 'withdrawn' : 'published'),
            });
            onSettled();
          },
        }),
      ),
    );
  };

  if (load.status === 'loading') {
    return <StatusText aria-live="polite">{t(pages ? 'content.pages.system.loading' : listKey('loading'))}</StatusText>;
  }
  if (load.status === 'failed') {
    return load.failure === 'forbidden' ? (
      <EmptyState title={t(pages ? 'content.pages.system.forbidden' : listKey('forbidden'))} />
    ) : (
      <EmptyState
        action={
          <Button appearance="outline" onClick={onSettled} severity="secondary" size="sm" type="button">
            {t(listKey('retry'))}
          </Button>
        }
        title={t(pages ? 'content.pages.system.unavailable' : listKey('unavailable'))}
      />
    );
  }
  if (load.articles.length === 0) {
    return (
      <EmptyState
        description={t(pages ? 'content.pages.system.emptyDescription' : listKey('emptyDescription'))}
        title={t(pages ? 'content.pages.system.emptyTitle' : listKey('emptyTitle'))}
      />
    );
  }
  return (
    <ArticleTable
      articles={load.articles}
      busyId={busyId}
      onEdit={(article) => {
        void navigate({ to: `/${language}/obsah/${pages ? 'stranky' : 'clanky'}/${article.contentId}` });
      }}
      onToggle={toggle}
    />
  );
};

const ArticlesScreen = ({ pages }: { readonly pages: boolean }) => {
  const { language, t } = useModernI18n();
  const navigate = useNavigate();
  const [generation, setGeneration] = useState(0);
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
      <ArticleList
        key={generation}
        onNotice={setNotice}
        onSettled={() => setGeneration((value) => value + 1)}
        pages={pages}
      />
    </div>
  );
};

export const EditorialList = ({ pages }: { readonly pages: boolean }) => (
  <FederatedI18nBoundary
    defaultNamespace="content"
    fallbackLanguage="en"
    resources={contentI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <UltramodernRouteHead />
    <ArticlesScreen pages={pages} />
  </FederatedI18nBoundary>
);

export const ArticlesPage = () => <EditorialList pages={false} />;
export default ArticlesPage;
