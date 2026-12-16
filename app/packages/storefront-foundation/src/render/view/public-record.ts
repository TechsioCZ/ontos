import { Option } from 'effect';

import type { PageView, PageViewKind, RenderAlternate, RenderRobots } from './page-view.ts';

/**
 * What a publication of public pages (a sitemap or a feed, D27) may state of one page: the address the page itself
 * declares, the verified alternates it declares and the revision they were made at. It is read from the verified view and
 * from nothing else, so a publication never makes an address, a language or an indexing decision of its own; a page that
 * declares no canonical, or is not for indexing, has no record.
 */
export interface PublicPageRecord {
  readonly alternates: readonly RenderAlternate[];
  readonly canonical: string;
  readonly kind: PageViewKind;
  readonly language: string;
  readonly revision: number;
  readonly xDefault?: string | undefined;
}

const INDEXED: RenderRobots = 'index,follow';

/** The record of a page for a publication, or none when the page is not one it may list. */
export const publicRecordOf = (view: PageView): Option.Option<PublicPageRecord> => {
  const { alternates, canonical, robots, xDefault } = view.head;
  return canonical === undefined || robots !== INDEXED
    ? Option.none()
    : Option.some({
        alternates,
        canonical,
        kind: view.kind,
        language: view.language,
        revision: view.revision,
        xDefault,
      });
};
