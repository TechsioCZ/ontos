import { Match, Result, Schema } from 'effect';

import type { FeedOutputSchema } from '../domain/outputs.ts';
import { GOOGLE_NAMESPACE } from '../feeds/google.ts';
import { ZBOZI_NAMESPACE } from '../feeds/zbozi.ts';
import { SITEMAP_NAMESPACE } from '../sitemap/document.ts';
import { carriesCredential } from './credential-text.ts';
import { publicLinkVerdict } from './public-links.ts';
import type { LinkRefusal } from './public-links.ts';

/*
 * What a public document may contain (#1725). The allowlist is the only way a field, an element or an address reaches a
 * sitemap or a feed: a name that is not listed is refused, whatever its value and whoever may read it internally. A
 * worker's right to read a value is not the recipient's right to receive it, so no authority and no "authorized read"
 * appears anywhere in this module. Listing an element is a decision with a disclosure basis, not a convenience; a new
 * field of a recipient format is refused until someone names the owner statement that makes it public.
 *
 * A document is judged by position as well as by name: an element is listed under the parents the format gives it, an
 * attribute only on the root with the one value its format states, and text only in elements that carry data. The check of
 * a finished document fails closed: it reads a strict subset of XML 1.0 (elements, attributes in single or
 * double quotes, text, the five named and the numeric character references, and the one UTF-8 declaration at the very
 * start) and refuses everything else, so a comment, CDATA, DOCTYPE, a processing instruction, an unknown entity or any
 * markup it cannot read is a finding and never a skipped part of the document.
 */

type Output = 'SITEMAP' | typeof FeedOutputSchema.Type;

/** The owner statement that makes the field public. `STRUCTURE` is the document's own frame and carries no data. */
const DisclosureBasisSchema = Schema.Literals([
  'STRUCTURE',
  'ROUTE_DISCLOSURE',
  'CANONICAL_ADDRESS',
  'OFFER_IDENTITY',
  'OFFER_DISCLOSURE',
  'PUBLIC_PRICE',
  'PUBLIC_AVAILABILITY',
  'PUBLIC_DISPATCH',
  'PUBLIC_MEDIA',
  'OWNER_CHANGE_EVIDENCE',
]);
type DisclosureBasis = typeof DisclosureBasisSchema.Type;

const elementsOf = (listed: Readonly<Record<string, DisclosureBasis>>): ReadonlyMap<string, DisclosureBasis> =>
  new Map(Object.entries(listed));

const SITEMAP_ELEMENTS = elementsOf({
  lastmod: 'OWNER_CHANGE_EVIDENCE',
  loc: 'CANONICAL_ADDRESS',
  sitemap: 'STRUCTURE',
  sitemapindex: 'STRUCTURE',
  url: 'STRUCTURE',
  urlset: 'STRUCTURE',
});

/** What a Google Merchant item carries. `g:` names Google's vocabulary; shipping and groups are never mapped. */
const GOOGLE_ELEMENTS = elementsOf({
  channel: 'STRUCTURE',
  description: 'OFFER_DISCLOSURE',
  'g:additional_image_link': 'PUBLIC_MEDIA',
  'g:availability': 'PUBLIC_AVAILABILITY',
  'g:brand': 'OFFER_DISCLOSURE',
  'g:condition': 'OFFER_DISCLOSURE',
  'g:google_product_category': 'OFFER_DISCLOSURE',
  'g:gtin': 'OFFER_DISCLOSURE',
  'g:id': 'OFFER_IDENTITY',
  'g:image_link': 'PUBLIC_MEDIA',
  'g:is_bundle': 'OFFER_DISCLOSURE',
  'g:multipack': 'OFFER_DISCLOSURE',
  'g:price': 'PUBLIC_PRICE',
  'g:sale_price': 'PUBLIC_PRICE',
  item: 'STRUCTURE',
  link: 'CANONICAL_ADDRESS',
  rss: 'STRUCTURE',
  title: 'OFFER_DISCLOSURE',
});

const CZECH_SHOP_ELEMENTS = elementsOf({
  CATEGORYTEXT: 'OFFER_DISCLOSURE',
  DELIVERY_DATE: 'PUBLIC_DISPATCH',
  DESCRIPTION: 'OFFER_DISCLOSURE',
  EAN: 'OFFER_DISCLOSURE',
  IMGURL: 'PUBLIC_MEDIA',
  IMGURL_ALTERNATIVE: 'PUBLIC_MEDIA',
  ITEM_ID: 'OFFER_IDENTITY',
  MANUFACTURER: 'OFFER_DISCLOSURE',
  PRICE_VAT: 'PUBLIC_PRICE',
  PRODUCTNAME: 'OFFER_DISCLOSURE',
  SHOP: 'STRUCTURE',
  SHOPITEM: 'STRUCTURE',
  URL: 'CANONICAL_ADDRESS',
});

/** Zbozi.cz alone has a field for the price before a reduction. */
const ZBOZI_ELEMENTS: ReadonlyMap<string, DisclosureBasis> = new Map([
  ...CZECH_SHOP_ELEMENTS,
  ['PRICE_BEFORE_DISCOUNT', 'PUBLIC_PRICE'],
]);

export const PUBLIC_ELEMENTS = {
  GOOGLE_MERCHANT: GOOGLE_ELEMENTS,
  HEUREKA: CZECH_SHOP_ELEMENTS,
  SITEMAP: SITEMAP_ELEMENTS,
  ZBOZI: ZBOZI_ELEMENTS,
} as const satisfies Readonly<Record<Output, ReadonlyMap<string, DisclosureBasis>>>;

/**
 * Where an element may stand: the children each parent has in the format, `''` being the document itself. A leaf has no
 * entry, so nothing stands inside it. Names are judged by `PUBLIC_ELEMENTS` first; this is only their position.
 */
const DOCUMENT = '';

const childrenOf = (listed: Readonly<Record<string, readonly string[]>>): ReadonlyMap<string, ReadonlySet<string>> =>
  new Map(Object.entries(listed).map(([parent, children]) => [parent, new Set(children)]));

const dataElementsOf = (elements: ReadonlyMap<string, DisclosureBasis>): readonly string[] =>
  [...elements].flatMap(([name, basis]) => (basis === 'STRUCTURE' ? [] : [name]));

const CZECH_SHOP_STRUCTURE = childrenOf({
  [DOCUMENT]: ['SHOP'],
  SHOP: ['SHOPITEM'],
  SHOPITEM: dataElementsOf(CZECH_SHOP_ELEMENTS),
});

export const PUBLIC_STRUCTURE = {
  GOOGLE_MERCHANT: childrenOf({
    channel: ['title', 'link', 'description', 'item'],
    [DOCUMENT]: ['rss'],
    item: dataElementsOf(GOOGLE_ELEMENTS),
    rss: ['channel'],
  }),
  HEUREKA: CZECH_SHOP_STRUCTURE,
  SITEMAP: childrenOf({
    [DOCUMENT]: ['urlset', 'sitemapindex'],
    sitemap: ['loc', 'lastmod'],
    sitemapindex: ['sitemap'],
    url: ['loc', 'lastmod'],
    urlset: ['url'],
  }),
  ZBOZI: childrenOf({
    [DOCUMENT]: ['SHOP'],
    SHOP: ['SHOPITEM'],
    SHOPITEM: dataElementsOf(ZBOZI_ELEMENTS),
  }),
} as const satisfies Readonly<Record<Output, ReadonlyMap<string, ReadonlySet<string>>>>;

/**
 * Attributes are frame and namespace only, on the root, each with the one value its format states; nothing else carries
 * data. The sitemap builder writes no alternate-language link.
 */
export const PUBLIC_ATTRIBUTES = {
  GOOGLE_MERCHANT: new Map([
    ['version', '2.0'],
    ['xmlns:g', GOOGLE_NAMESPACE],
  ]),
  HEUREKA: new Map<string, string>(),
  SITEMAP: new Map([['xmlns', SITEMAP_NAMESPACE]]),
  ZBOZI: new Map([['xmlns', ZBOZI_NAMESPACE]]),
} as const satisfies Readonly<Record<Output, ReadonlyMap<string, string>>>;

/** Elements whose text is an address a recipient fetches or follows, and so is checked as one. */
const IMAGE_ELEMENTS = new Set(['g:additional_image_link', 'g:image_link', 'IMGURL', 'IMGURL_ALTERNATIVE']);
const ADDRESS_ELEMENTS = new Set([...IMAGE_ELEMENTS, 'link', 'loc', 'URL']);

export interface DocumentRules {
  /** The addresses the target's own eligible items publish. An address outside it, such as a hidden alias, is a leak. */
  readonly approvedAddresses?: ReadonlySet<string>;
  /** The hosts the target's application publishes its pages under. */
  readonly pageHosts?: readonly string[];
}

const LeakKindSchema = Schema.Literals([
  'ELEMENT_NOT_ALLOWED',
  /** A listed element in a place its format does not give it, or inside an element that carries data. */
  'ELEMENT_OUT_OF_PLACE',
  'ATTRIBUTE_NOT_ALLOWED',
  /** A listed attribute with another value than its format states (a namespace that is not the format's). */
  'ATTRIBUTE_VALUE_NOT_ALLOWED',
  /** Text that is not blank in a frame element, which carries no data. */
  'TEXT_NOT_ALLOWED',
  'ADDRESS_REFUSED',
  'ADDRESS_NOT_APPROVED',
  'CREDENTIAL_IN_TEXT',
  /** A comment, CDATA section, DOCTYPE or processing instruction: markup that carries data the allowlist cannot judge. */
  'CONSTRUCT_NOT_ALLOWED',
  /** Markup the strict reader cannot read. A document that cannot be read cannot be shown to be free of a leak. */
  'DOCUMENT_NOT_WELL_FORMED',
]);

/** The item of a document a finding sits in: its number in the document, and what names it when the document does. */
export interface LeakItem {
  address?: string;
  id?: string;
  readonly ordinal: number;
}

export interface PublicLeak {
  readonly item?: LeakItem;
  readonly kind: typeof LeakKindSchema.Type;
  readonly name: string;
  readonly refusal?: LinkRefusal;
}

/** The element that is one item of an output, and the elements of an item that name it. */
const ITEM_ELEMENTS = new Set(['item', 'SHOPITEM', 'sitemap', 'url']);
const ITEM_ID_ELEMENTS = new Set(['g:id', 'ITEM_ID']);

/** A root page a feed names as its channel: public by being the root of a host that has an approved address. */
const isRootPageOfApproved = (value: string, approved: ReadonlySet<string>): boolean =>
  URL.canParse(value) &&
  [...approved].some((address) => URL.canParse(address) && `${new URL(address).origin}/` === value);

const addressLeaks = (
  element: { readonly name: string; readonly parent: string | undefined },
  value: string,
  rules: DocumentRules,
): readonly PublicLeak[] => {
  const { name, parent } = element;
  const isImage = IMAGE_ELEMENTS.has(name);
  const verdict = publicLinkVerdict(value, isImage || rules.pageHosts === undefined ? {} : { hosts: rules.pageHosts });
  if (Result.isFailure(verdict)) {
    return [{ kind: 'ADDRESS_REFUSED', name, refusal: verdict.failure }];
  }
  const { approvedAddresses } = rules;
  const isChannelLink = name === 'link' && parent === 'channel';
  const isApproved =
    approvedAddresses === undefined ||
    approvedAddresses.has(value) ||
    (isChannelLink && isRootPageOfApproved(value, approvedAddresses));
  return isImage || isApproved ? [] : [{ kind: 'ADDRESS_NOT_APPROVED', name }];
};

/** The tokens of the strict reader. */
const TokenSchema = Schema.Union([
  Schema.TaggedStruct('Close', { name: Schema.String }),
  Schema.TaggedStruct('Construct', { name: Schema.String }),
  Schema.TaggedStruct('Malformed', {}),
  Schema.TaggedStruct('Open', {
    attributes: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    name: Schema.String,
    selfClosing: Schema.Boolean,
  }),
  Schema.TaggedStruct('Text', { value: Schema.String }),
]);
type Token = typeof TokenSchema.Type;

const DECLARATION = /<\?xml version="1\.0" encoding="UTF-8"(?: standalone="(?:yes|no)")?\?>/uy;
const NAME = /[A-Za-z_][\w.:-]*/uy;
const BLANK = /\s+/uy;
const ATTRIBUTE = /(?<name>[A-Za-z_][\w.:-]*)\s*=\s*(?:"(?<double>[^"<]*)"|'(?<single>[^'<]*)')/uy;
const REFERENCE = /&(?:#(?<decimal>\d{1,7})|#x(?<hex>[\da-fA-F]{1,6})|(?<named>amp|lt|gt|quot|apos));/gu;
const NAMED = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['quot', '"'],
]);
const MAX_CODE_POINT = 1_114_111;
/** The characters XML 1.0 allows in a document. */
const XML_CHARACTER = /^[\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]$/u;

const characterOf = (decimal: string | undefined, hex: string | undefined): string | undefined => {
  const code = decimal === undefined ? Number.parseInt(hex ?? '', 16) : Math.trunc(Number(decimal));
  const character = code > MAX_CODE_POINT ? undefined : String.fromCodePoint(code);
  return character !== undefined && XML_CHARACTER.test(character) ? character : undefined;
};

/** The text with its references decoded, or nothing when one is unknown or no character (no DTD can define another). */
const decoded = (raw: string): string | undefined => {
  if (raw.replaceAll(REFERENCE, '').includes('&')) {
    return undefined;
  }
  let valid = true;
  const value = raw.replaceAll(REFERENCE, (_whole, decimal?: string, hex?: string, named?: string) => {
    const text = named === undefined ? characterOf(decimal, hex) : NAMED.get(named);
    valid &&= text !== undefined;
    return text ?? '';
  });
  return valid ? value : undefined;
};

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** What a stretch of markup is: the tokens it gives, and where reading goes on (nothing: it cannot go on). */
type Markup = readonly [readonly Token[], number | undefined];

const MALFORMED: Markup = [[{ _tag: 'Malformed' }], undefined];

/** A closing tag starting at `at`, and where it ends. */
const closingTagAt = (document: string, at: number): Markup => {
  const name = matchAt(NAME, document, at + 2);
  if (name === null) {
    return MALFORMED;
  }
  const afterName = at + 2 + name[0].length;
  const blank = matchAt(BLANK, document, afterName);
  const end = blank === null ? afterName : afterName + blank[0].length;
  return document[end] === '>' ? [[{ _tag: 'Close', name: name[0] }], end + 1] : MALFORMED;
};

/** An opening tag starting at `at`: attributes in single or double quotes, each after a blank, and where it ends. */
const openingTagAt = (document: string, at: number): Markup => {
  const name = matchAt(NAME, document, at + 1);
  if (name === null) {
    return MALFORMED;
  }
  const attributes = new Map<string, string>();
  let cursor = at + 1 + name[0].length;
  for (;;) {
    const blank = matchAt(BLANK, document, cursor);
    const next = blank === null ? cursor : cursor + blank[0].length;
    if (document.startsWith('/>', next) || document[next] === '>') {
      const selfClosing = document[next] === '/';
      return [
        [{ _tag: 'Open', attributes: [...attributes], name: name[0], selfClosing }],
        next + (selfClosing ? 2 : 1),
      ];
    }
    const attribute = blank === null ? null : matchAt(ATTRIBUTE, document, next);
    const attributeName = attribute?.groups?.['name'];
    const value = attribute?.groups?.['double'] ?? attribute?.groups?.['single'];
    if (attribute === null || attributeName === undefined || value === undefined || attributes.has(attributeName)) {
      return MALFORMED;
    }
    attributes.set(attributeName, value);
    cursor = next + attribute[0].length;
  }
};

/** Markup that is refused whole (a comment, CDATA, a processing instruction), or nothing when it is none of them. */
const constructAt = (document: string, at: number): Markup | undefined => {
  const refused = (name: string, close: string): Markup => {
    const index = document.indexOf(close, at);
    const construct: Token = { _tag: 'Construct', name };
    return index === -1 ? [[construct, { _tag: 'Malformed' }], undefined] : [[construct], index + close.length];
  };
  if (document.startsWith('<!--', at)) {
    return refused('comment', '-->');
  }
  if (document.startsWith('<![CDATA[', at)) {
    return refused('CDATA', ']]>');
  }
  if (document.startsWith('<?', at)) {
    return refused('processing-instruction', '?>');
  }
  // A DOCTYPE can define entities that change what the rest of the document says, so nothing after it is read.
  return document.startsWith('<!', at) ? [[{ _tag: 'Construct', name: 'DOCTYPE' }], document.length] : undefined;
};

/** The markup at `at` (`document[at]` is `<`). */
const markupAt = (document: string, at: number): Markup =>
  constructAt(document, at) ??
  (document.startsWith('</', at) ? closingTagAt(document, at) : openingTagAt(document, at));

/** The tokens of a document, ending at the first markup the reader cannot read. */
const tokensOf = (document: string): readonly Token[] => {
  const tokens: Token[] = [];
  let at = matchAt(DECLARATION, document, 0) === null ? 0 : DECLARATION.lastIndex;
  while (at < document.length) {
    if (document[at] === '<') {
      const [found, next] = markupAt(document, at);
      tokens.push(...found);
      if (next === undefined) {
        return tokens;
      }
      at = next;
    } else {
      const next = document.indexOf('<', at);
      const end = next === -1 ? document.length : next;
      tokens.push({ _tag: 'Text', value: document.slice(at, end) });
      at = end;
    }
  }
  return tokens;
};

/** The text that is no XML white space; the frame of a document may hold white space and nothing else. */
const hasContent = (text: string): boolean => /[^\t\n\r ]/u.test(text);

/** What an element says once its tag is read: the leaks of its name, place, attributes and text. */
const elementLeaks = (
  output: Output,
  element: {
    readonly attributes: readonly (readonly [string, string])[];
    readonly name: string;
    readonly parent: string | undefined;
    readonly text: string;
  },
  rules: DocumentRules,
): readonly PublicLeak[] => {
  const { attributes, name, parent, text } = element;
  const leaks: PublicLeak[] = [];
  const basis = PUBLIC_ELEMENTS[output].get(name);
  if (basis === undefined) {
    leaks.push({ kind: 'ELEMENT_NOT_ALLOWED', name });
  } else if (PUBLIC_STRUCTURE[output].get(parent ?? DOCUMENT)?.has(name) !== true) {
    leaks.push({ kind: 'ELEMENT_OUT_OF_PLACE', name: parent === undefined ? name : `${parent}>${name}` });
  }
  const allowed: ReadonlyMap<string, string> = PUBLIC_ATTRIBUTES[output];
  for (const [attribute, raw] of attributes) {
    const value = decoded(raw);
    const qualified = `${name}@${attribute}`;
    if (!allowed.has(attribute) || parent !== undefined) {
      leaks.push({ kind: 'ATTRIBUTE_NOT_ALLOWED', name: qualified });
    } else if (value !== undefined && value !== allowed.get(attribute)) {
      leaks.push({ kind: 'ATTRIBUTE_VALUE_NOT_ALLOWED', name: qualified });
    }
    if (value === undefined) {
      leaks.push({ kind: 'DOCUMENT_NOT_WELL_FORMED', name: qualified });
    } else if (carriesCredential(value)) {
      leaks.push({ kind: 'CREDENTIAL_IN_TEXT', name: qualified });
    }
  }
  const value = decoded(text);
  if (value === undefined) {
    leaks.push({ kind: 'DOCUMENT_NOT_WELL_FORMED', name });
    return leaks;
  }
  if (basis === 'STRUCTURE' && hasContent(value)) {
    leaks.push({ kind: 'TEXT_NOT_ALLOWED', name });
  }
  const addressProblems = ADDRESS_ELEMENTS.has(name) ? addressLeaks({ name, parent }, value, rules) : [];
  leaks.push(...addressProblems);
  if (addressProblems.length === 0 && carriesCredential(value)) {
    leaks.push({ kind: 'CREDENTIAL_IN_TEXT', name });
  }
  return leaks;
};

interface OpenElement {
  readonly attributes: readonly (readonly [string, string])[];
  readonly name: string;
  /** The element this one stands in, or nothing for the root. */
  readonly parent: string | undefined;
  text: string;
}

/** What the reading of one document has met so far. */
interface Reading {
  /** The item being read, and how many the document has opened so far. */
  item: LeakItem | null;
  items: number;
  readonly open: OpenElement[];
  readonly output: Output;
  roots: number;
  readonly rules: DocumentRules;
}

const notWellFormed = (name: string): PublicLeak => ({ kind: 'DOCUMENT_NOT_WELL_FORMED', name });

/** Leaks tied to the item being read; the item object is shared, so a key read after a leak still names it. */
const inItem = (item: LeakItem | null, leaks: readonly PublicLeak[]): readonly PublicLeak[] =>
  item === null ? leaks : leaks.map((leak) => ({ ...leak, item }));

/** Judges an element whose tag is read, notes what names its item, and ends the item with its own element. */
const closeElement = (reading: Reading, element: OpenElement): readonly PublicLeak[] => {
  const { item } = reading;
  const { name, parent, text } = element;
  if (item !== null) {
    const value = decoded(text);
    if (ITEM_ID_ELEMENTS.has(name) && value !== undefined) {
      item.id = value;
    }
    const isItemAddress = ADDRESS_ELEMENTS.has(name) && !IMAGE_ELEMENTS.has(name) && ITEM_ELEMENTS.has(parent ?? '');
    if (isItemAddress && value !== undefined) {
      item.address = value;
    }
  }
  const leaks = inItem(item, elementLeaks(reading.output, element, reading.rules));
  if (ITEM_ELEMENTS.has(name)) {
    reading.item = null;
  }
  return leaks;
};

/** One token of the document, in order, and the leaks it adds. A closing tag has to close the element opened last. */
const consume = (reading: Reading, token: Token): readonly PublicLeak[] => {
  const { open } = reading;
  const top = open.at(-1);
  return Match.value(token).pipe(
    Match.tagsExhaustive({
      Close: ({ name }): readonly PublicLeak[] => {
        if (top?.name !== name) {
          return [notWellFormed(name)];
        }
        open.pop();
        return closeElement(reading, top);
      },
      Construct: ({ name }): readonly PublicLeak[] => inItem(reading.item, [{ kind: 'CONSTRUCT_NOT_ALLOWED', name }]),
      Malformed: (): readonly PublicLeak[] => [notWellFormed('markup')],
      Open: ({ attributes, name, selfClosing }): readonly PublicLeak[] => {
        reading.roots += top === undefined ? 1 : 0;
        const element: OpenElement = { attributes, name, parent: top?.name, text: '' };
        if (ITEM_ELEMENTS.has(name)) {
          reading.items += 1;
          reading.item = { ordinal: reading.items };
        }
        if (!selfClosing) {
          open.push(element);
        }
        return [
          ...(reading.roots > 1 ? [notWellFormed('second-root')] : []),
          ...(selfClosing ? closeElement(reading, element) : []),
        ];
      },
      Text: ({ value }): readonly PublicLeak[] => {
        if (top !== undefined) {
          top.text += value;
          return [];
        }
        return value.trim() === '' ? [] : [notWellFormed('text-outside-root')];
      },
    }),
  );
};

/**
 * Every way a finished public document breaks the allowlist. An empty result is the only admissible one. A document the
 * strict reader cannot read to its end (a stray or unclosed tag, text outside the root, a second root, an unknown
 * entity) is reported as not well-formed, whatever else it says.
 */
export const publicDocumentLeaks = (
  output: Output,
  document: string,
  rules: DocumentRules = {},
): readonly PublicLeak[] => {
  const reading: Reading = { item: null, items: 0, open: [], output, roots: 0, rules };
  const leaks = tokensOf(document).flatMap((token) => consume(reading, token));
  return reading.open.length === 0 ? leaks : [...leaks, notWellFormed('unclosed')];
};
