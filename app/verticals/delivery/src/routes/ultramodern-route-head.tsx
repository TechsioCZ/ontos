import { Helmet } from '@modern-js/runtime/head';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';

export const UltramodernRouteHead = ({ page }: { readonly page: 'tariffs' | 'diagnostics' }) => {
  const { t } = useModernI18n();
  return (
    <Helmet>
      <title>{t(`delivery.pages.${page}.title`)}</title>
      <meta content={t(`delivery.pages.${page}.description`)} name="description" />
      <meta content="noindex, nofollow" name="robots" />
    </Helmet>
  );
};
