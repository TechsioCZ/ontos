import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
import { symmyIntegrationI18nResources } from '../../../../i18n/resources';

import { Button } from '@techsio/ui-kit/atoms/button';
import { DateTime, Effect, Fiber, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { useEffect, useMemo, useState } from 'react';
import { SymmyImportsForbiddenProblemSchema } from '../../../../../shared/apis/symmy-imports.ts';
import type { SymmyImportsRequest, SymmyImportsResponse } from '../../../../../shared/apis/symmy-imports.ts';
import { executeSymmyImports } from '../../../../api/symmy-imports-client.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';

const prefix = 'symmy-integration.pages.imports';
const ImportsPageContent = () => {
  const { language, t } = useModernI18n();
  const [query, setQuery] = useState<SymmyImportsRequest>({ page: 1, route: 'all', state: 'all' });
  const [data, setData] = useState<SymmyImportsResponse | 'failed' | 'forbidden' | null>(null);
  const load = (next: SymmyImportsRequest) => {
    setData(null);
    setQuery(next);
  };
  useEffect(() => {
    let current = true;
    const fiber = browserRuntime.runFork(
      SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.flatMap((correlation) => executeSymmyImports(query, correlation)),
        Effect.timeout('20 seconds'),
        Effect.match({
          onFailure: (failure) => {
            if (current) {
              setData(Schema.is(SymmyImportsForbiddenProblemSchema)(failure) ? 'forbidden' : 'failed');
            }
          },
          onSuccess: (response) => {
            if (current) {
              setData(response);
            }
          },
        }),
      ),
    );
    return () => {
      current = false;
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [query]);
  const time = useMemo(
    () =>
      new Intl.DateTimeFormat(language ?? 'cs', {
        dateStyle: 'medium',
        timeStyle: 'medium',
        timeZone: 'Europe/Prague',
      }),
    [language],
  );
  return (
    <>
      <UltramodernRouteHead />
      <section
        aria-labelledby="imports-heading"
        className="mx-auto w-full max-w-6xl px-300 py-400 text-fg-primary sm:px-500"
      >
        <div className="flex flex-wrap items-center justify-between gap-300">
          <h1 className="text-3xl font-bold" id="imports-heading">
            {t(`${prefix}.title`)}
          </h1>
          <Button
            appearance="outline"
            disabled={data === null}
            onClick={() => load({ ...query })}
            severity="secondary"
            size="sm"
            type="button"
          >
            {t(`${prefix}.refresh`)}
          </Button>
        </div>
        <p className="my-250 text-sm text-fg-secondary">{t(`${prefix}.description`)}</p>
        <div className="my-400 flex flex-wrap gap-400">
          {(['route', 'state'] as const).map((field) => (
            <fieldset
              aria-label={t(`${prefix}.${field === 'route' ? 'route' : 'status'}`)}
              className="flex flex-wrap gap-100"
              key={field}
            >
              {(field === 'route'
                ? (['all', 'customersBatch', 'productsBatch'] as const)
                : (['all', 'unfinished', 'completed'] as const)
              ).map((value) => (
                <Button
                  appearance={query[field] === value ? 'solid' : 'outline'}
                  aria-pressed={query[field] === value}
                  key={value}
                  onClick={() => load({ ...query, [field]: value, page: 1 })}
                  severity={query[field] === value ? 'primary' : 'secondary'}
                  size="sm"
                  type="button"
                >
                  {t(`${prefix}.${value}`)}
                </Button>
              ))}
            </fieldset>
          ))}
        </div>
        {data === null || data === 'failed' || data === 'forbidden' ? (
          <output>{t(`${prefix}.${data ?? 'loading'}`)}</output>
        ) : (
          <>
            {data.jobs.length === 0 ? (
              <output>{t(`${prefix}.empty`)}</output>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      {['admittedAt', 'route', 'status', 'job'].map((key) => (
                        <th className="px-200 py-250 text-fg-secondary" key={key} scope="col">
                          {t(`${prefix}.${key}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.jobs.map((job) => (
                      <tr className="border-t border-border-primary" key={job.jobId}>
                        <td className="whitespace-nowrap px-200 py-250">
                          <time dateTime={DateTime.formatIso(job.admittedAt)}>
                            {DateTime.formatIntl(job.admittedAt, time)}
                          </time>
                        </td>
                        <td className="px-200 py-250">{t(`symmy-integration.integrationRoutes.route.${job.route}`)}</td>
                        <td className="px-200 py-250 font-semibold">{t(`${prefix}.${job.status}`)}</td>
                        <td className="px-200 py-250 font-mono text-xs text-fg-secondary">{job.jobId}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="mt-400 flex items-center justify-between gap-200">
              <Button
                appearance="outline"
                disabled={query.page === 1}
                onClick={() => load({ ...query, page: query.page - 1 })}
                severity="secondary"
                size="sm"
                type="button"
              >
                {t(`${prefix}.previous`)}
              </Button>
              <span>
                {t(`${prefix}.page`)} {query.page}
              </span>
              <Button
                appearance="outline"
                disabled={!data.hasMore}
                onClick={() => load({ ...query, page: query.page + 1 })}
                severity="secondary"
                size="sm"
                type="button"
              >
                {t(`${prefix}.next`)}
              </Button>
            </div>
          </>
        )}
      </section>
    </>
  );
};

export const ImportsPage = () => (
  <FederatedI18nBoundary
    defaultNamespace="symmy-integration"
    fallbackLanguage="en"
    resources={symmyIntegrationI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <ImportsPageContent />
  </FederatedI18nBoundary>
);

export default ImportsPage;
