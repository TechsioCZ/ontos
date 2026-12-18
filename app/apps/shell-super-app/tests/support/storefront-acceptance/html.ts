import { Option, Schema } from 'effect';
import { Window } from 'happy-dom';

/*
 * What a crawler or a browser reads out of the first HTML response, without running any of it: the head metadata,
 * canonical and alternates, JSON-LD, Open Graph, the scripts and hydration state, and the links. The document is parsed
 * with JavaScript evaluation and every file load switched off, so inspecting a hostile page can run nothing.
 */

export interface PageFacts {
  readonly alternates: readonly { readonly href: string; readonly hreflang: string }[];
  readonly canonical: readonly string[];
  readonly description: readonly string[];
  /** JSON documents embedded in non-executable script elements: hydration state and structured data. */
  readonly embeddedJson: readonly { readonly raw: string; readonly type: string; readonly valid: boolean }[];
  readonly eventHandlerAttributes: readonly string[];
  readonly executableScripts: number;
  readonly h1: readonly string[];
  readonly headings: readonly string[];
  readonly jsonLd: readonly unknown[];
  /** The language the document states of itself. */
  readonly language: string;
  readonly links: readonly string[];
  readonly metaRobots: readonly string[];
  readonly openGraph: Readonly<Record<string, string>>;
  readonly scriptSources: readonly string[];
  readonly title: readonly string[];
  readonly visibleText: string;
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const EXECUTABLE_SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript']);

export const readPage = (html: string): PageFacts => {
  const window = new Window({
    settings: {
      disableComputedStyleRendering: true,
      enableCSSFileLoading: false,
      enableIframePageLoading: false,
      enableJavaScriptEvaluation: false,
      handleDisabledFileLoadingAsSuccess: true,
    },
  });
  const { document } = window;
  document.write(html);
  const texts = (selector: string) =>
    [...document.querySelectorAll(selector)].map((element) => (element.textContent ?? '').trim());
  const attributes = (selector: string, attribute: string) =>
    [...document.querySelectorAll(selector)].map((element) => element.getAttribute(attribute) ?? '');
  const scripts = [...document.querySelectorAll('script')];
  const embeddedJson = scripts
    .filter((script) => !EXECUTABLE_SCRIPT_TYPES.has((script.getAttribute('type') ?? '').toLowerCase()))
    .map((script) => {
      const raw = script.textContent ?? '';
      return { raw, type: script.getAttribute('type') ?? '', valid: Option.isSome(decodeJson(raw)) };
    });
  const jsonLd = scripts
    .filter((script) => (script.getAttribute('type') ?? '').toLowerCase() === 'application/ld+json')
    .flatMap((script) => Option.toArray(decodeJson(script.textContent ?? '')));
  const openGraph: Record<string, string> = {};
  for (const meta of document.querySelectorAll('meta[property^="og:"]')) {
    openGraph[meta.getAttribute('property') ?? ''] = meta.getAttribute('content') ?? '';
  }
  const eventHandlerAttributes: string[] = [];
  for (const element of document.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      if (/^on/iu.test(attribute.name)) {
        eventHandlerAttributes.push(`${element.tagName.toLowerCase()}[${attribute.name}]`);
      }
    }
  }
  const { body } = document;
  const facts: PageFacts = {
    alternates: [...document.querySelectorAll('link[rel="alternate"][hreflang]')].map((link) => ({
      href: link.getAttribute('href') ?? '',
      hreflang: link.getAttribute('hreflang') ?? '',
    })),
    canonical: attributes('link[rel="canonical"]', 'href'),
    description: attributes('meta[name="description"]', 'content'),
    embeddedJson,
    eventHandlerAttributes,
    executableScripts: scripts.filter((script) =>
      EXECUTABLE_SCRIPT_TYPES.has((script.getAttribute('type') ?? '').toLowerCase()),
    ).length,
    h1: texts('h1'),
    headings: texts('h1, h2, h3, h4, h5, h6'),
    jsonLd,
    language: document.documentElement.getAttribute('lang') ?? '',
    links: attributes('a[href]', 'href'),
    metaRobots: attributes('meta[name="robots"]', 'content'),
    openGraph,
    scriptSources: attributes('script[src]', 'src'),
    title: texts('title'),
    visibleText: (body.textContent ?? '').replaceAll(/\s+/gu, ' ').trim(),
  };
  window.close();
  return facts;
};
