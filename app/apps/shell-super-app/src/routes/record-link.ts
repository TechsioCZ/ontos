import type { OntosSearchResult, ShellRecordDestination } from '../../shared/browser-api.ts';

const recordViewRoute = '/resources/$moduleId/$resourceType/$resourceId';

const pageLink = ({ path, search }: Extract<ShellRecordDestination, { readonly kind: 'page' }>) =>
  search === undefined ? { to: path } : { search, to: path };

/** The localized link props that open a hit where its owner declared, or none for a record kind no page opens. */
export const recordLink = ({ opens, ref }: OntosSearchResult) => {
  if (opens?.kind === 'page') {
    return pageLink(opens);
  }
  return opens?.kind === 'record-view'
    ? ({
        params: { moduleId: ref.moduleId, resourceId: ref.resourceId, resourceType: ref.resourceType },
        to: recordViewRoute,
      } as const)
    : undefined;
};
