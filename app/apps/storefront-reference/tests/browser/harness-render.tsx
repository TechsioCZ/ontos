import type { PageView } from '@app/storefront-foundation/render/view';
import { jsonForScript } from '@app/storefront-foundation/render/view';
import { renderToString } from 'react-dom/server';

import { StorefrontPage } from '../../src/storefront/storefront-page.tsx';

/**
 * The head the framework's server rendering writes into `<head>`, each tag marked `data-rh`, beside whatever the page's
 * components render themselves in the browser. No value of the harness's head needs HTML escaping.
 */
const serverHead = ({
  alternates,
  canonical,
  description,
  jsonLd,
  openGraph,
  robots,
  title,
  xDefault,
}: PageView['head']): string =>
  [
    `<title data-rh="true">${title}</title>`,
    canonical === undefined ? '' : `<link data-rh="true" href="${canonical}" rel="canonical"/>`,
    description === undefined ? '' : `<meta data-rh="true" content="${description}" name="description"/>`,
    `<meta data-rh="true" content="${robots}" name="robots"/>`,
    ...alternates.map(
      ({ href, hreflang }) => `<link data-rh="true" href="${href}" hreflang="${hreflang}" rel="alternate"/>`,
    ),
    xDefault === undefined ? '' : `<link data-rh="true" href="${xDefault}" hreflang="x-default" rel="alternate"/>`,
    ...Object.entries(openGraph ?? {}).map(
      ([property, content]) => `<meta data-rh="true" content="${content}" property="og:${property}"/>`,
    ),
    ...jsonLd.map((entry) => `<script data-rh="true" type="application/ld+json">${jsonForScript(entry)}</script>`),
  ].join('');

/** The first HTML of the harness's page: the body of the real components and the view the browser hydrates. */
export const documentOf = (view: PageView): string =>
  [
    '<!doctype html>',
    `<html lang="${view.language}"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>`,
    '<link rel="stylesheet" href="/styles.css"/><link rel="stylesheet" href="/theme.css"/>',
    `${serverHead(view.head)}</head>`,
    `<body><div id="root">${renderToString(<StorefrontPage view={view} />)}</div>`,
    `<script id="view" type="application/json">${jsonForScript(view)}</script>`,
    '<script src="/client.js" defer></script></body></html>',
  ].join('');
