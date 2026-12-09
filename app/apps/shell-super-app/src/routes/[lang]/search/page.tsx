/* eslint-disable no-negated-condition, unicorn/no-negated-condition -- Closed route states read most clearly as error-versus-ready branches. expires: 2026-12-31. */
import { Link as LocalizedLink, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';

import type { OntosSearchResult } from '../../../../shared/browser-api.ts';
import { ShellContentLayout } from '../../shell-content-layout.tsx';
import { useShellControls } from '../../use-shell-controls.ts';
import type { SearchPageModel } from './search-page-model.ts';

const SearchResultItem = ({
  currentTenantId,
  result,
}: {
  readonly currentTenantId: string;
  readonly result: OntosSearchResult;
}) => {
  const { t } = useModernI18n();
  return (
    <li className="grid gap-150">
      <LinkButton
        as={LocalizedLink}
        params={{
          moduleId: result.ref.moduleId,
          resourceId: result.ref.resourceId,
          resourceType: result.ref.resourceType,
        }}
        severity="secondary"
        to="/resources/$moduleId/$resourceType/$resourceId"
      >
        {result.title ?? t('shell.search.name_hidden')}
      </LinkButton>
      <div className="flex flex-wrap gap-150">
        <Badge appearance="outline" severity="neutral" size="sm">
          {result.ref.resourceType}
        </Badge>
      </div>
      <p className="text-sm">
        {`${result.ref.tenantId ?? currentTenantId}:${result.ref.moduleId}:${result.ref.resourceType}:${result.ref.resourceId}`}
      </p>
    </li>
  );
};

const SearchPage = () => {
  const { t } = useModernI18n();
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
  const currentTenantId = model.shell.identity.tenantId;
  const content =
    model.state !== 'ready' ? (
      <StatusText aria-live="polite" showIcon status="error">
        {t(`shell.search.${model.state}`)}
      </StatusText>
    ) : (
      <section aria-labelledby="search-results-title" className="grid w-full max-w-5xl gap-300">
        <h2 className="text-2xl" id="search-results-title">
          {t('shell.search.title')}
        </h2>
        {model.response.partial ? (
          <StatusText aria-live="polite" showIcon status="warning">
            {t('shell.search.partial')}
          </StatusText>
        ) : null}
        {model.response.results.length === 0 ? (
          <StatusText status="default">{t('shell.search.empty')}</StatusText>
        ) : (
          <ul className="grid gap-150">
            {model.response.results.map((result) => (
              <SearchResultItem
                currentTenantId={currentTenantId}
                key={`${result.ref.moduleId}:${result.ref.resourceType}:${result.ref.resourceId}`}
                result={result}
              />
            ))}
          </ul>
        )}
      </section>
    );
  return (
    <ShellContentLayout controls={controls} shell={model.shell} title={t('shell.search.title')}>
      {content}
    </ShellContentLayout>
  );
};

export default SearchPage;
