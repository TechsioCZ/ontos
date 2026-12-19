import { FederatedI18nBoundary } from '@modern-js/plugin-i18n/runtime/consumer';

import { ArticleEditor } from '../../../../../cms/article-editor.tsx';
import { contentI18nResources } from '../../../../../i18n/resources';
import { UltramodernRouteHead } from '../../../../ultramodern-route-head';

/** A new article: the editor without a Content, which the first save creates. */
export const NewSystemPage = () => (
  <FederatedI18nBoundary
    defaultNamespace="content"
    fallbackLanguage="en"
    resources={contentI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <UltramodernRouteHead />
    <ArticleEditor contentId={null} pages />
  </FederatedI18nBoundary>
);

export default NewSystemPage;
