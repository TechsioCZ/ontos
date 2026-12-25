import { FormRegistry } from '@app/core-runtime/ui/form';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { Effect } from 'effect';
import { useMemo } from 'react';
import type { ProviderAlert } from '../../../../../shared/domain/provider.ts';
import { executeDeliveryHealth } from '../../../../api/delivery-health-client.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
import { deliveryI18nResources } from '../../../../i18n/resources';
import { dateFormatter, rowKey, deliveryRead, requestKey } from '../../../delivery-admin.tsx';

const Health = deliveryRead(requestKey.pipe(Effect.flatMap((key) => executeDeliveryHealth({}, key))));
const Alert = ({ alert: a }: { readonly alert: ProviderAlert }) => {
  const { language, t } = useModernI18n();
  const time = useMemo(() => dateFormatter(language), [language]);
  return (
    <article className="flex flex-col gap-100 rounded-lg bg-surface p-200">
      <h2 className="text-xl font-bold">
        {t(`delivery.${a.outcome}`)} · {a.serviceRef} · {t(`delivery.operation.${a.operation}`)}
      </h2>
      <p>
        {a.methodRef} · {a.marketId} · {a.storefrontId} · {a.channel} · {a.country} · {a.environment}
      </p>
      <p>
        {a.routeRef} · {a.accountRef} · {a.path} · {a.sourceRef} · {t(`delivery.origin.${a.origin}`)}
      </p>
      <p>
        {t(`delivery.coverage.${a.coverage}`)} {a.directoryReason && t(`delivery.reason.${a.directoryReason}`)}
      </p>
      <p>
        {t('delivery.opened')} {time.format(a.openedAt)} · {t('delivery.observed')} {time.format(a.observedAt)} ·{' '}
        {t('delivery.until')} {time.format(a.validUntil)} UTC
      </p>
      <p>
        {t(`delivery.next.${a.nextStep}`)} {t(a.retryable ? 'delivery.retryable' : 'delivery.noRetry')}
      </p>
      <p className="text-fg-secondary">
        {t('delivery.correlation')} {a.correlationRef}
      </p>
    </article>
  );
};
const DiagnosticsPageContent = ({ connected }: { readonly connected: boolean }) => {
  const { t } = useModernI18n();
  return (
    <>
      <UltramodernRouteHead page="diagnostics" />
      <section
        aria-labelledby="diagnostics-heading"
        className="mx-auto flex w-full max-w-5xl flex-col gap-200 px-200 py-400"
        data-modern-mf-expose="./PageDiagnostics"
      >
        <h1 className="text-3xl font-bold" id="diagnostics-heading">
          {t('delivery.pages.diagnostics.title')}
        </h1>
        <p>{t('delivery.pages.diagnostics.description')}</p>
        {connected && (
          <Health>
            {({ alerts }) =>
              alerts.length > 0 ? (
                alerts.map((alert) => (
                  <Alert
                    alert={alert}
                    key={rowKey([
                      alert.routeRef,
                      alert.sourceRef,
                      alert.operation,
                      alert.serviceRef,
                      alert.marketId,
                      alert.storefrontId,
                      alert.channel,
                      alert.country,
                      alert.environment,
                      alert.methodRef,
                      alert.accountRef,
                      alert.family,
                      alert.kind,
                      alert.path,
                    ])}
                  />
                ))
              ) : (
                <p>{t('delivery.emptyAlerts')}</p>
              )
            }
          </Health>
        )}
      </section>
    </>
  );
};
const DiagnosticsPage = ({ target }: { readonly target?: { readonly writable: boolean } }) =>
  target === undefined ? (
    <DiagnosticsPageContent connected={false} />
  ) : (
    <FederatedI18nBoundary
      defaultNamespace="delivery"
      fallbackLanguage="en"
      resources={deliveryI18nResources}
      supportedLanguages={['en', 'cs']}
    >
      <FormRegistry>
        <DiagnosticsPageContent connected />
      </FormRegistry>
    </FederatedI18nBoundary>
  );
export default DiagnosticsPage;
