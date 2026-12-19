import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import type { JSX } from 'react';

import csResource from '../locales/cs/content.json';
import enResource from '../locales/en/content.json';

const federatedI18nLanguages = ['en', 'cs'];
const federatedI18nResources = {
  cs: { content: csResource },
  en: { content: enResource },
};

const ContentRouteContent = () => {
  const { t } = useModernI18n();

  return (
    <section
      className="rounded-lg bg-surface p-250 shadow-xl"
      data-modern-boundary-id="verticalContent"
      data-modern-mf-expose="./Route"
    >
      <p className="text-fg-secondary">{t('content.routeSurface')}</p>
    </section>
  );
};

const ContentRoute = (_props: Record<string, never>): JSX.Element => (
  <FederatedI18nBoundary
    defaultNamespace="content"
    fallbackLanguage="en"
    resources={federatedI18nResources}
    supportedLanguages={federatedI18nLanguages}
  >
    <ContentRouteContent />
  </FederatedI18nBoundary>
);

export default ContentRoute;
