import { applySafeHeaders } from '@app/storefront-foundation/bff';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';

import { labelsOf } from '../storefront/labels.ts';
import type { StorefrontSecurity } from './storefront-security.ts';

/** The typed state a request meets on a storefront that does not have that page: stated in a header and in words. */
export const NOT_AVAILABLE_STATE = 'NOT_AVAILABLE_ON_THIS_STOREFRONT';

/**
 * The answer of a B2B deployment to an address of the B2C page pipeline (homepage, product, article, category): that
 * pipeline reads routes the Storefront API publishes for the B2C Channel only, and a B2B deployment never asks them, so
 * the visitor is told the page is not available here (404, never indexed), not shown a refused Channel.
 */
export const notAvailableOnStorefront = (
  profile: Pick<StorefrontDeploymentProfile, 'defaultLanguage' | 'languages'>,
  method: string,
  security: StorefrontSecurity['Service'],
): Response => {
  const language = profile.defaultLanguage ?? profile.languages[0].language;
  const sentence = labelsOf(language).b2bProduct.notAvailableOnStorefront;
  const page = [
    `<!doctype html><html lang="${language}"><head><meta charset="utf-8"/>`,
    '<meta name="robots" content="noindex"/>',
    `<title>${sentence}</title></head><body><p>${sentence}</p></body></html>`,
  ].join('');
  const headers = applySafeHeaders(
    new Headers({
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'x-robots-tag': 'noindex',
      'x-storefront-state': NOT_AVAILABLE_STATE,
    }),
    security,
  );
  headers.set('content-length', String(new TextEncoder().encode(page).byteLength));
  return new Response(method.toUpperCase() === 'HEAD' ? null : page, { headers, status: 404 });
};
