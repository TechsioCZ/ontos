import { shellRecordPageLocation } from '@app/core-runtime';
import type { OntosResourceType } from '@app/core-runtime';

import type { ShellRecordDestination } from '../../shared/browser-api.ts';

interface RecordRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
}

type RecordPage = Parameters<typeof shellRecordPageLocation>[0];

/** The part of a captured release that says where records open. */
export interface ShellRecordCatalog {
  readonly contracts: readonly {
    readonly manifest: {
      readonly module: { readonly id: string };
      readonly publicSurface: {
        readonly resourceTypes: readonly Pick<OntosResourceType, 'key' | 'recordPage'>[];
        readonly shellContributions: {
          readonly pages: readonly { readonly contributionKey: string; readonly routePath: string }[];
          readonly resourceDetails: readonly { readonly resourceType: string }[];
        };
      };
    };
  }[];
}
type Destination =
  | { readonly kind: 'page'; readonly recordPage: RecordPage; readonly routePath: string }
  | { readonly kind: 'record-view' };

const destinationsOf = (catalog: ShellRecordCatalog): ReadonlyMap<string, Destination> => {
  const destinations = new Map<string, Destination>();
  for (const { manifest } of catalog.contracts) {
    const { pages, resourceDetails } = manifest.publicSurface.shellContributions;
    for (const resource of manifest.publicSurface.resourceTypes) {
      const key = `${manifest.module.id}\u0000${resource.key}`;
      const { recordPage } = resource;
      if (recordPage !== undefined && 'pageKey' in recordPage) {
        // The manifest proved this page is the module's own and takes exactly the record parameter.
        const page = pages.find(({ contributionKey }) => contributionKey === recordPage.pageKey);
        if (page !== undefined) {
          destinations.set(key, { kind: 'page', recordPage, routePath: page.routePath });
        }
      } else if (resourceDetails.some(({ resourceType }) => resourceType === resource.key)) {
        destinations.set(key, { kind: 'record-view' });
      }
    }
  }
  return destinations;
};

/**
 * Where a record of the release opens, as its owner declared it: the record page of its resource type, or, for a type
 * without one, the Shell's record view when the owner contributes its detail read. A type with neither opens nowhere.
 */
const destinationOf = (
  destinations: ReadonlyMap<string, Destination>,
  ref: RecordRef,
): ShellRecordDestination | undefined => {
  const destination = destinations.get(`${ref.moduleId}\u0000${ref.resourceType}`);
  if (destination?.kind !== 'page') {
    return destination;
  }
  const location = shellRecordPageLocation(destination.recordPage, destination.routePath, ref.resourceId);
  return location === undefined ? undefined : { kind: 'page', ...location };
};

/** The hits of one answer, each with where its owner opens it. */
export const withRecordDestinations = <Hit extends { readonly ref: RecordRef }>(
  catalog: ShellRecordCatalog,
  hits: readonly Hit[],
): readonly (Hit & { readonly opens?: ShellRecordDestination })[] => {
  const destinations = destinationsOf(catalog);
  return hits.map((hit) => {
    const opens = destinationOf(destinations, hit.ref);
    return opens === undefined ? hit : { ...hit, opens };
  });
};
