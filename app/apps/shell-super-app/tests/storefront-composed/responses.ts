import type { Page, Response } from '@playwright/test';

import type { Surface } from '../support/storefront-acceptance/recorder.ts';

/*
 * Every response a page is sent, its headers and its body, read as it arrives: what the leak scanner reads of a visit. A
 * body that cannot be read fails the test that asks for it and is never taken for an empty one; only a redirect has none.
 */

/**
 * Collects the responses of a page from now on. Asked, which a test does before it leaves a document, it gives their surfaces and the origins that answered an ask for a
 * Variant made by the page's script, so a test can tell that the answer it is about was among what it scanned.
 */
export const collectResponses = (page: Page) => {
  const reads: Promise<readonly Surface[]>[] = [];
  const answeredAsks = new Set<string>();
  const read = async (response: Response): Promise<readonly Surface[]> => {
    const { origin, pathname, searchParams } = new URL(response.url());
    if (response.request().resourceType() === 'fetch' && searchParams.has('variant')) {
      answeredAsks.add(origin);
    }
    const status = response.status();
    const body = status >= 300 && status < 400 ? '' : await response.text();
    return [
      { name: `response headers ${pathname}`, text: JSON.stringify(await response.allHeaders()) },
      { name: `response body ${pathname}`, text: body },
    ];
  };
  page.on('response', (response) => {
    reads.push(read(response));
  });
  return async () => {
    const surfaces = await Promise.all(reads);
    return { answeredAsks: [...answeredAsks].toSorted(), surfaces: surfaces.flat() };
  };
};
