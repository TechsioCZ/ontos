import { Context, Effect } from 'effect';

import type { ExtractedTextFragment } from './contracts.ts';
import { extractionFailure } from './extraction-error.ts';
import { representationFragmentLocus } from './fragment-locus.ts';

/** The host supplies HTML tokenization. Core owns visibility, budgets and source attribution. */
interface HtmlEvents {
  readonly onclosetag: (name: string, implied: boolean) => void;
  readonly onerror: () => void;
  readonly onopentag: (name: string, attributes: Readonly<Record<string, string>>) => void;
  readonly ontext: (data: string) => void;
}

interface HtmlTokenStream {
  readonly end: () => void;
  /** Inclusive UTF-16 offsets into the original input, not into decoded text. */
  readonly endIndex: number;
  readonly pause: () => void;
  readonly startIndex: number;
  readonly write: (chunk: string) => void;
}

export class RepresentationHtmlTokenizer extends Context.Service<
  RepresentationHtmlTokenizer,
  { readonly open: (events: HtmlEvents) => HtmlTokenStream }
>()('@app/core-runtime/search/representations/html-extraction/RepresentationHtmlTokenizer') {}

// Bound the parser's ancestor scans independently of the source size. Yield between slices for the host deadline.
const maxDepth = 128;
const sliceSize = 16_384;

// Only static document content. Raw text, foreign content, controls, templates and unknown subtrees stay opaque.
const textContainers = new Set(
  (
    'html body main article section aside header footer address nav div p h1 h2 h3 h4 h5 h6 hgroup ' +
    'ol ul li dl dt dd menu blockquote pre figure figcaption table caption thead tbody tfoot tr th td ' +
    'a abbr b bdi bdo cite code data dfn em i kbd mark q ruby rt s samp small span strong sub sup time u var ' +
    'del ins center font strike big tt details summary dialog'
  ).split(' '),
);

const visibleContainer = (name: string, attributes: Readonly<Record<string, string>>) =>
  textContainers.has(name) &&
  !Object.hasOwn(attributes, 'hidden') &&
  !Object.hasOwn(attributes, 'inert') &&
  !Object.hasOwn(attributes, 'popover') &&
  !Object.hasOwn(attributes, 'style') &&
  (attributes['aria-hidden'] ?? 'false').trim().toLowerCase() === 'false' &&
  ((name !== 'details' && name !== 'dialog') || Object.hasOwn(attributes, 'open'));

const stylesheet = (name: string, attributes: Readonly<Record<string, string>>) =>
  name === 'style' || (name === 'link' && (attributes['rel'] ?? '').toLowerCase().includes('stylesheet'));

interface HtmlRun {
  readonly elementRef: string;
  end: number;
  readonly start: number;
  text: string;
}

const htmlParser = (source: string, maxFragments: number, tokenizer: typeof RepresentationHtmlTokenizer.Service) => {
  const fragments: ExtractedTextFragment[] = [];
  const stack: { readonly elementRef: string | undefined; readonly openingEnd: number }[] = [];
  let run: HtmlRun | undefined;
  let failure: ReturnType<typeof extractionFailure> | undefined;
  let afterClose = 0;
  const flush = () => {
    if (run !== undefined && run.text.trim() !== '') {
      if (fragments.length >= maxFragments) {
        failure = extractionFailure('fragment_limit');
        return;
      }
      const { elementRef, end, start, text } = run;
      fragments.push({
        interpretation: 'unverified',
        kind: 'extracted_text',
        locator: representationFragmentLocus({ elementRef, end, kind: 'html_text', start }),
        provenance: 'machine_extraction',
        text,
      });
    }
  };
  const parser: HtmlTokenStream = tokenizer.open({
    onclosetag(name, implied) {
      if (failure !== undefined) {
        return;
      }
      const frame = stack.pop();
      if (frame === undefined) {
        failure = extractionFailure('malformed_html');
      } else if (
        implied &&
        frame.elementRef === undefined &&
        frame.openingEnd !== parser.endIndex &&
        parser.endIndex < source.length &&
        name !== 'head' &&
        (stack.length === 0 || stack.at(-1)?.elementRef !== undefined)
      ) {
        // Never resume extraction after an ambiguous implicit exit from a suppressed subtree.
        failure = extractionFailure('html_visibility_unknown');
      } else if (name === 'script' && source.slice(frame.openingEnd + 1, parser.startIndex).includes('<!--')) {
        // A double-escaped script can contain an apparent closing tag that is still script data in HTML.
        failure = extractionFailure('malformed_html');
      } else if (!implied && source[parser.endIndex] !== '>') {
        // A tokenizer can report a close at the end of the name, before optional whitespace and '>'.
        const delimiter = source.indexOf('>', parser.endIndex);
        if (delimiter === -1 || source.slice(parser.endIndex, delimiter).trim() !== '') {
          failure = extractionFailure('malformed_html');
        }
        afterClose = delimiter + 1;
      }
      if (failure !== undefined) {
        parser.pause();
      }
    },
    onerror() {
      failure = extractionFailure('malformed_html');
      parser.pause();
    },
    onopentag(name, attributes) {
      if (stack.length >= maxDepth) {
        failure = extractionFailure('html_depth_limit');
        parser.pause();
        return;
      }
      // Stylesheets can hide earlier siblings or the entire document. Never load one or guess at the cascade.
      if (stylesheet(name, attributes)) {
        failure = extractionFailure('html_visibility_unknown');
        parser.pause();
        return;
      }
      const allowed = stack.length === 0 || stack.at(-1)?.elementRef !== undefined;
      const opening = Math.max(afterClose, parser.startIndex);
      if (source[opening] !== '<') {
        failure = extractionFailure('malformed_html');
        parser.pause();
        return;
      }
      stack.push({
        elementRef: allowed && visibleContainer(name, attributes) ? `element@${opening}` : undefined,
        openingEnd: parser.endIndex,
      });
    },
    ontext(data) {
      const elementRef = stack.length === 0 ? 'document' : stack.at(-1)?.elementRef;
      if (elementRef === undefined) {
        return;
      }
      const start = Math.max(afterClose, parser.startIndex);
      const end = parser.endIndex + 1;
      if (start !== end && end - start !== data.length && source[start] !== '&') {
        failure = extractionFailure('malformed_html');
        parser.pause();
        return;
      }
      // Entity decoding and chunk boundaries may emit multiple callbacks for one contiguous text node.
      if (run?.end === start && run.elementRef === elementRef) {
        run.text += data;
        run.end = end;
        return;
      }
      flush();
      if (failure !== undefined) {
        parser.pause();
        return;
      }
      const bom = start === 0 && source.startsWith('\uFEFF') ? 1 : 0;
      run = { elementRef, end, start: start + bom, text: data.slice(bom) };
    },
  });
  return {
    fragments,
    write(chunk: string, last: boolean) {
      parser.write(chunk);
      if (last && failure === undefined) {
        parser.end();
        if (Math.max(afterClose, parser.startIndex) !== source.length) {
          return extractionFailure('malformed_html');
        }
        flush();
      }
      return failure;
    },
  };
};

/** Source is already size-bounded, integrity-checked and strictly decoded UTF-8. Never construct a DOM. */
export const extractHtml = Effect.fn('Representations.extractHtml')(function* extractHtml(
  source: string,
  maxFragments: number,
  tokenizer: typeof RepresentationHtmlTokenizer.Service,
) {
  if (source.includes('\0')) {
    return yield* extractionFailure('malformed_html');
  }
  const parser = yield* Effect.try({
    catch: (cause) => extractionFailure('malformed_html', cause),
    try: () => htmlParser(source, maxFragments, tokenizer),
  });
  const writeSlice = Effect.fnUntraced(function* writeSlice(start: number) {
    const end = start + sliceSize;
    const failure = yield* Effect.try({
      catch: (cause) => extractionFailure('malformed_html', cause),
      try: () => parser.write(source.slice(start, end), end >= source.length),
    });
    if (failure !== undefined) {
      return yield* failure;
    }
    if (end < source.length) {
      yield* Effect.yieldNow;
    }
    return end;
  });
  let offset = 0;
  yield* Effect.whileLoop({
    body: () => writeSlice(offset),
    step: (next) => {
      offset = next;
    },
    while: () => offset < source.length,
  });
  if (parser.fragments.length === 0) {
    return yield* extractionFailure('no_visible_html_text');
  }
  return parser.fragments;
});
