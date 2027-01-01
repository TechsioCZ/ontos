import { EmptyState, PageHeader } from '@app/admin-ui';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import csResource from '../../../../../locales/cs/merchandise.json';
import enResource from '../../../../../locales/en/merchandise.json';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';

const merchandiseI18nResources = { cs: { merchandise: csResource }, en: { merchandise: enResource } };

const HomepageSectionsRoute = () => {
  const { t } = useModernI18n();
  return (
    <main>
      <UltramodernRouteHead />
      <PageHeader title={t('merchandise.pages.homepageSections.title')} />
      <EmptyState title={t('merchandise.pages.homepageSections.empty')} />
    </main>
  );
};

export const HomepageSectionsPage = (_props: Partial<ModulePageProps>) => (
  <FederatedI18nBoundary
    defaultNamespace="merchandise"
    fallbackLanguage="en"
    resources={merchandiseI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <HomepageSectionsRoute />
  </FederatedI18nBoundary>
);

export default HomepageSectionsPage;
