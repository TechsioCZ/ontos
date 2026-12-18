/*
 * A strict reader for the documents the feed builders write, used only by tests to read a generated document back as a
 * tree. It accepts exactly what the writer produces (a declaration, elements with quoted attributes, text with the five
 * predefined entities and numeric character references) and rejects a stray `&`, `<` in text, an unclosed or mismatched
 * tag, an unquoted attribute, a character XML 1.0 does not allow and content after the root. It is a reader, not an
 * independent validator: what it accepts is what the writer writes. The proof that a document is well formed XML 1.0
 * comes from `xmllint` (`xmllint.ts`).
 */

export interface ParsedElement {
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly ParsedElement[];
  readonly name: string;
  readonly text: string;
}

const NAME = /^[A-Za-z_][\w.:-]*$/u;
const ENTITY = /&(?:(?<named>amp|lt|gt|quot|apos)|#(?<decimal>\d+)|#x(?<hex>[0-9a-fA-F]+));/gu;
const NAMED = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['quot', '"'],
]);

const XML_CHAR_RANGES = [
  [0x9, 0x9],
  [0xa, 0xa],
  [0xd, 0xd],
  [0x20, 0xd7_ff],
  [0xe0_00, 0xff_fd],
  [0x1_00_00, 0x10_ff_ff],
] as const;

const isChar = (cp: number): boolean => XML_CHAR_RANGES.some(([low, high]) => cp >= low && cp <= high);

const decode = (raw: string): string => {
  if (raw.includes('<')) {
    throw new Error('a raw "<" in text or an attribute value');
  }
  const withoutEntities = raw.replaceAll(ENTITY, '');
  if (withoutEntities.includes('&')) {
    throw new Error('a raw "&" that starts no entity');
  }
  let decoded = '';
  let from = 0;
  for (const reference of raw.matchAll(ENTITY)) {
    const { decimal, hex, named } = reference.groups ?? {};
    let replacement: string;
    if (named === undefined) {
      const cp = decimal === undefined ? Number.parseInt(hex ?? '0', 16) : Math.trunc(Number(decimal));
      if (!isChar(cp)) {
        throw new Error(`character reference to a code point XML 1.0 does not allow (${String(cp)})`);
      }
      replacement = String.fromCodePoint(cp);
    } else {
      replacement = NAMED.get(named) ?? '';
    }
    decoded += raw.slice(from, reference.index) + replacement;
    from = reference.index + reference[0].length;
  }
  return decoded + raw.slice(from);
};

const attributesOf = (element: string, parts: readonly string[]) =>
  Object.fromEntries(
    parts.map((part) => {
      const match = /^ (?<key>[A-Za-z_:][\w.:-]*)="(?<value>[^"]*)"$/u.exec(part);
      if (match?.groups === undefined) {
        throw new Error(`a malformed attribute in <${element}>`);
      }
      return [match.groups['key'] ?? '', decode(match.groups['value'] ?? '')] as const;
    }),
  );

export const parseXml = (document: string): ParsedElement => {
  for (const character of document) {
    if (!isChar(character.codePointAt(0) ?? -1)) {
      throw new Error('the document holds a character that XML 1.0 does not allow');
    }
  }
  const declaration = '<?xml version="1.0" encoding="UTF-8"?>\n';
  if (!document.startsWith(declaration)) {
    throw new Error('the document has no XML declaration');
  }
  let position = declaration.length;
  const readElement = (): ParsedElement => {
    if (document[position] !== '<') {
      throw new Error(`expected an element at ${String(position)}`);
    }
    const close = document.indexOf('>', position);
    if (close === -1) {
      throw new Error('an unterminated tag');
    }
    const selfClosing = document[close - 1] === '/';
    const inside = document.slice(position + 1, selfClosing ? close - 1 : close);
    const [name = '', ...rest] = inside.split(/(?= [A-Za-z_:][\w.:-]*=")/u);
    if (!NAME.test(name)) {
      throw new Error(`a malformed element name "${name}"`);
    }
    const attributes = attributesOf(name, rest);
    position = close + 1;
    if (selfClosing) {
      return { attributes, children: [], name, text: '' };
    }
    const children: ParsedElement[] = [];
    let text = '';
    for (;;) {
      if (document.startsWith('</', position)) {
        const end = document.indexOf('>', position);
        if (document.slice(position + 2, end) !== name) {
          throw new Error(`</${document.slice(position + 2, end)}> closes <${name}>`);
        }
        position = end + 1;
        break;
      }
      if (document[position] === '<') {
        children.push(readElement());
      } else {
        const next = document.indexOf('<', position);
        if (next === -1) {
          throw new Error(`<${name}> is never closed`);
        }
        const chunk = document.slice(position, next);
        text += children.length === 0 ? decode(chunk) : '';
        if (children.length > 0 && chunk.trim() !== '') {
          throw new Error(`mixed content in <${name}>`);
        }
        position = next;
      }
    }
    // Only a leaf keeps its text exactly; an element with children has indentation as text.
    return { attributes, children, name, text: children.length === 0 ? text : '' };
  };
  const root = readElement();
  if (document.slice(position).trim() !== '') {
    throw new Error('content after the root element');
  }
  return root;
};

export const childrenNamed = (element: ParsedElement, name: string): readonly ParsedElement[] =>
  element.children.filter((child) => child.name === name);

export const textOf = (element: ParsedElement, name: string): string | undefined =>
  childrenNamed(element, name)[0]?.text;

/** The one child of that name, or a failure of the test that names what is missing. */
export const childNamed = (element: ParsedElement, name: string): ParsedElement => {
  const [child] = childrenNamed(element, name);
  if (child === undefined) {
    throw new Error(`<${element.name}> has no <${name}>`);
  }
  return child;
};

/** The offers of a generated feed document: `item` of a Google channel, `SHOPITEM` of the other two. */
export const feedItemsOf = (document: string): readonly ParsedElement[] => {
  const root = parseXml(document);
  return root.name === 'rss' ? childrenNamed(childNamed(root, 'channel'), 'item') : childrenNamed(root, 'SHOPITEM');
};

export const tagsOf = (element: ParsedElement): readonly string[] => element.children.map((child) => child.name);

/** The first offer of a generated feed document, or a failure of the test when it lists none. */
export const firstFeedItem = (document: string): ParsedElement => {
  const [item] = feedItemsOf(document);
  if (item === undefined) {
    throw new Error('the document lists no offer');
  }
  return item;
};
