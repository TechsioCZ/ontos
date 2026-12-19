/* eslint-disable no-negated-condition, unicorn/no-negated-condition -- Closed route states read most clearly as error-versus-ready branches. expires: 2026-12-31. */
import { Link as LocalizedLink, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Link } from '@techsio/ui-kit/atoms/link';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';

import type { OntosSearchResult } from '../../../../shared/browser-api.ts';
import { recordLink } from '../../record-link.ts';
import { ShellContentLayout } from '../../shell-content-layout.tsx';
import { useShellControls } from '../../use-shell-controls.ts';
import { groupSearchResults, incompleteSearchNotice } from './search-page-model.ts';
import type { SearchPageModel, SearchResultGroup } from './search-page-model.ts';

const SearchResultItem = ({
  result,
  typeLabel,
}: {
  readonly result: OntosSearchResult;
  readonly typeLabel: string;
}) => {
  const { t } = useModernI18n();
  const link = recordLink(result);
  const title = result.title ?? t('shell.search.name_hidden');
  return (
    <li className="grid gap-50 py-100">
      <div className="flex flex-wrap items-center justify-between gap-100">
        {link === undefined ? (
          <span className="font-medium">{title}</span>
        ) : (
          <Link as={LocalizedLink} className="font-medium wrap-anywhere" size="current" {...link}>
            {title}
          </Link>
        )}
        <Badge appearance="outline" severity="neutral" size="sm">
          {typeLabel}
        </Badge>
      </div>
      {result.context === undefined ? null : <p className="text-fg-secondary text-sm">{result.context}</p>}
    </li>
  );
};

const SearchTypeGroup = ({ group }: { readonly group: SearchResultGroup }) => {
  const { t } = useModernI18n();
  const typeLabel = group.label ?? t('shell.search.type_unknown');
  const headingId = `search-type-${group.moduleId}-${group.resourceType}`;
  return (
    <section aria-labelledby={headingId} className="grid gap-100">
      <h2 className="font-semibold text-lg" id={headingId}>
        {typeLabel} <span className="font-normal text-fg-secondary">({group.results.length})</span>
      </h2>
      <ul className="grid divide-y divide-border-primary border-border-primary border-y">
        {group.results.map((result) => (
          <SearchResultItem
            key={`${result.ref.resourceType}:${result.ref.resourceId}`}
            result={result}
            typeLabel={typeLabel}
          />
        ))}
      </ul>
    </section>
  );
};

const IncompleteNotice = ({ model }: { readonly model: Extract<SearchPageModel, { state: 'ready' }> }) => {
  const { language, t } = useModernI18n();
  const labels = new Map<string, string>(
    model.shell.state === 'authenticated'
      ? model.shell.navigation.items.map(({ label, moduleId }) => [
          moduleId,
          language?.startsWith('en') ? label.en : label.cs,
        ])
      : [],
  );
  const { names, preparing } = incompleteSearchNotice(model.response.reports, language, (moduleId) =>
    labels.get(moduleId),
  );
  return (
    <StatusText aria-live="polite" showIcon status="warning">
      {t(preparing ? 'shell.search.partial_preparing' : 'shell.search.partial', { names: names.join(', ') })}
    </StatusText>
  );
};

const SearchPage = () => {
  const { language, t } = useModernI18n();
  const model: SearchPageModel = useLoaderData({ from: '/$lang/search', structuralSharing: false });
  const controls = useShellControls(model.shell.state === 'authenticated' ? model.shell : undefined);
  if (model.state === 'reload_required' || model.shell.state === 'reload_required' || controls.reloadRequired) {
    return (
      <main className="mx-auto grid w-full max-w-5xl gap-300 px-200 py-400">
        <StatusText aria-live="polite" showIcon status="error">
          {t('shell.moduleTarget.reload_required')}
        </StatusText>
      </main>
    );
  }
  if (model.shell.state !== 'authenticated') {
    return (
      <main className="mx-auto grid w-full max-w-5xl gap-300 px-200 py-400">
        <StatusText aria-live="polite" showIcon status="error">
          {t(model.shell.state === 'unavailable' ? 'shell.dashboard.unavailable' : 'shell.search.selection_required')}
        </StatusText>
      </main>
    );
  }
  const content =
    model.state !== 'ready' ? (
      <StatusText aria-live="polite" showIcon status="error">
        {t(`shell.search.${model.state}`)}
      </StatusText>
    ) : (
      <div className="grid w-full max-w-5xl gap-300">
        {model.response.partial ? <IncompleteNotice model={model} /> : null}
        {model.response.results.length === 0 ? (
          <StatusText status="default">{t('shell.search.empty')}</StatusText>
        ) : (
          groupSearchResults(model.response.results, language).map((group) => (
            <SearchTypeGroup group={group} key={`${group.moduleId}:${group.resourceType}`} />
          ))
        )}
        {model.nextPageHref === undefined ? null : (
          <LinkButton href={model.nextPageHref} severity="secondary">
            {t('shell.search.next_page')}
          </LinkButton>
        )}
      </div>
    );
  return (
    <ShellContentLayout controls={controls} shell={model.shell} title={t('shell.search.title')}>
      {content}
    </ShellContentLayout>
  );
};

export default SearchPage;
