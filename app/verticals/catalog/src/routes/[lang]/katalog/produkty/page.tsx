import { staffDirectories } from '@app/shared-contracts/staff-addresses';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Link } from '@techsio/ui-kit/atoms/link';

import { catalogI18nResources } from '../../../../i18n/resources';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
/** What the Shell passes the page; a standalone render of the remote passes nothing. */
type ProductsPageProps = Partial<Pick<ModulePageProps, 'context' | 'search'>>;

/** The governed Catalog entrypoint offers a link, but does not own the staff page or navigate on mount. */
const ProductsLink = () => {
  const { language, t } = useModernI18n();
  const target = `/${language ?? 'cs'}${staffDirectories.products}`;
  return (
    <p className="text-fg-secondary text-sm">
      <Link href={target}>{t('catalog.pages.products.moved')}</Link>
    </p>
  );
};

export const ProductsPage = (_props: ProductsPageProps) => (
  <FederatedI18nBoundary
    defaultNamespace="catalog"
    fallbackLanguage="en"
    resources={catalogI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <UltramodernRouteHead />
    <ProductsLink />
  </FederatedI18nBoundary>
);

export default ProductsPage;
