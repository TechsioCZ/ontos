import { FederatedI18nBoundary } from '@modern-js/plugin-i18n/runtime/consumer';
import { useParams } from '@modern-js/plugin-tanstack/runtime';
import { Option, Result, Schema } from 'effect';

import { ArticleEditor } from '../../../../../cms/article-editor.tsx';
import { contentI18nResources } from '../../../../../i18n/resources';
import { UltramodernRouteHead } from '../../../../ultramodern-route-head';

export const ArticleEditorRouteParams = Schema.Struct({
  id: Schema.String.pipe(Schema.brand('ArticleEditorIdRouteParameter')),
});
export type ArticleEditorRouteParameters = typeof ArticleEditorRouteParams.Type;
export const ArticleEditorRouteParamsStandardSchema = Schema.toStandardSchemaV1(ArticleEditorRouteParams);

const emptyRouteParams = Result.getOrThrow(Schema.decodeResult(ArticleEditorRouteParams)({ id: '' }));

/** One existing article of the Tenant, addressed by its Content id; an id that is no article reads as not found. */
export const SystemEditorPage = ({ routeParams }: { readonly routeParams: ArticleEditorRouteParameters }) => (
  <FederatedI18nBoundary
    defaultNamespace="content"
    fallbackLanguage="en"
    resources={contentI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <UltramodernRouteHead />
    <ArticleEditor contentId={routeParams.id} key={routeParams.id} pages />
  </FederatedI18nBoundary>
);

const ArticleEditorRoute = ({ routeParams: supplied }: { readonly routeParams?: ArticleEditorRouteParameters }) => {
  const params: unknown = useParams({ from: '/$lang/obsah/stranky/$id', shouldThrow: false });
  const decoded = Schema.decodeUnknownOption(ArticleEditorRouteParams)(params);
  return <SystemEditorPage routeParams={supplied ?? Option.getOrElse(decoded, () => emptyRouteParams)} />;
};

export default ArticleEditorRoute;
