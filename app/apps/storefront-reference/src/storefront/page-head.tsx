import { jsonForScript } from '@app/storefront-foundation/render/view';
import type { RenderHead } from '@app/storefront-foundation/render/view';
import { Helmet } from '@modern-js/runtime/head';
import { constVoid } from 'effect/Function';
import { useEffect, useSyncExternalStore } from 'react';

const noIndex = (robots: RenderHead['robots']): boolean => robots !== 'index,follow';

/*
 * The framework's server rendering writes the head into `<head>`, each tag marked `data-rh`, and renders nothing where
 * the head component stands. So a browser renders nothing there either while it takes the page over, or React would
 * throw the server's page away and render it anew; its own tags come after, and the server's are dropped for them.
 * Every server tag is dropped, so this is the one head component of a page: a second one would lose its server copy.
 */
const neverChanges = () => constVoid;
const inBrowser = () => true;
/** What React reads both in the server's rendering and while a browser takes that page over. */
const isServer = () => globalThis.document === undefined;

const dropServerTags = (): void => {
  for (const written of document.head.querySelectorAll(':scope > [data-rh]')) {
    written.remove();
  }
};

/**
 * The head of a page, written from the one verified view: title, description, robots, the canonical address, every verified
 * language alternate, Open Graph and structured data. Nothing here is read from anywhere else, so the head and the body
 * state the same page at the same address revision. Structured data is encoded for a script, so no text of an owner can end it.
 */
export const PageHead = ({ head }: { readonly head: RenderHead }) => {
  const rendered = useSyncExternalStore(neverChanges, inBrowser, isServer);
  // Once the browser's own tags are committed. The server runs no effect.
  useEffect(() => {
    if (rendered) {
      dropServerTags();
    }
  }, [rendered]);
  if (!rendered) {
    return null;
  }
  return (
    <Helmet htmlAttributes={{ lang: head.language }}>
      <title>{head.title}</title>
      {head.description === undefined ? null : <meta content={head.description} name="description" />}
      <meta content={head.robots} name="robots" />
      {head.canonical === undefined ? null : <link href={head.canonical} rel="canonical" />}
      {head.alternates.map(({ href, hreflang }) => (
        <link href={href} hrefLang={hreflang} key={hreflang} rel="alternate" />
      ))}
      {head.xDefault === undefined ? null : <link href={head.xDefault} hrefLang="x-default" rel="alternate" />}
      {head.openGraph === undefined || noIndex(head.robots) ? null : (
        <>
          <meta content={head.openGraph.title} property="og:title" />
          <meta content={head.openGraph.type} property="og:type" />
          <meta content={head.openGraph.locale} property="og:locale" />
          {head.openGraph.description === undefined ? null : (
            <meta content={head.openGraph.description} property="og:description" />
          )}
          {head.openGraph.siteName === undefined ? null : (
            <meta content={head.openGraph.siteName} property="og:site_name" />
          )}
          {head.openGraph.url === undefined ? null : <meta content={head.openGraph.url} property="og:url" />}
        </>
      )}
      {head.jsonLd.map((entry) => {
        const text = jsonForScript(entry);
        return (
          <script key={text} type="application/ld+json">
            {text}
          </script>
        );
      })}
    </Helmet>
  );
};
