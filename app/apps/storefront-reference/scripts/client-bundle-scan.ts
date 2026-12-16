/** One thing no file a browser can fetch may contain. Only its label is ever reported, never the text. */
export interface ForbiddenTerm {
  readonly label: string;
  readonly text: string;
}

export interface ScannedFile {
  readonly path: string;
  readonly text: string;
}

export interface BundleFinding {
  readonly label: string;
  readonly path: string;
}

const encoder = new TextEncoder();
const graphemes = new Intl.Segmenter();
const BACKSLASH = String.fromCodePoint(0x5c);

const base64Of = (bytes: Uint8Array): string => btoa(String.fromCodePoint(...bytes));

/**
 * The base64 spellings of a text as they appear inside a longer base64 string: the text may start at any of the three
 * alignments, and only the characters that the text alone decides are kept (the first and last characters of each
 * alignment also depend on the bytes next to the text).
 */
const base64Spellings = (text: string): readonly string[] => {
  const bytes = encoder.encode(text);
  return [0, 1, 2].flatMap((offset) => {
    const shifted = new Uint8Array(offset + bytes.length);
    shifted.set(bytes, offset);
    const encoded = base64Of(shifted).replaceAll('=', '');
    const start = [0, 2, 3][offset] ?? 0;
    const end = shifted.length % 3 === 0 ? encoded.length : encoded.length - 1;
    const spelled = encoded.slice(start, end);
    return spelled.length === 0 ? [] : [spelled, spelled.replaceAll('+', '-').replaceAll('/', '_')];
  });
};

const hex = (code: number, width: number): string => code.toString(16).padStart(width, '0');

/** The text with every character (or only the non-ASCII ones) spelled as a unicode escape, as a minifier or an author may. */
const unicodeEscapes = (text: string, onlyNonAscii: boolean): string => {
  let escaped = '';
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (onlyNonAscii && code < 0x80) {
      escaped += character;
    } else {
      escaped += code > 0xff_ff ? `${BACKSLASH}u{${hex(code, 1)}}` : `${BACKSLASH}u${hex(code, 4)}`;
    }
  }
  return escaped;
};

const htmlEscaped = (text: string): readonly string[] => [
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;'),
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;'),
];

/** The text as the inside of a JSON string: quotes and backslashes escaped, and every control character a unicode escape. */
const jsonEscaped = (text: string): string => {
  let escaped = '';
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '"' || character === BACKSLASH) {
      escaped += `${BACKSLASH}${character}`;
    } else {
      escaped += code < 0x20 ? `${BACKSLASH}u${hex(code, 4)}` : character;
    }
  }
  return escaped;
};

/** The text as a string literal of source code is spelled: with double quotes, with single quotes, or with escapes. */
const sourceLiterals = (text: string): readonly string[] => [
  text,
  jsonEscaped(text),
  text.replaceAll(BACKSLASH, `${BACKSLASH}${BACKSLASH}`).replaceAll("'", `${BACKSLASH}'`),
  unicodeEscapes(text, true),
  unicodeEscapes(text, false),
  unicodeEscapes(text, false).toUpperCase().replaceAll(`${BACKSLASH}U`, `${BACKSLASH}u`),
];

/**
 * The text as a list of its bytes, which `String.fromCharCode(...)`, an array literal or a typed array spells it as: in
 * decimal or in hex (`0x73`), separated by a comma with or without a space. (A program that builds the list another way,
 * or from code points above 0xff of a non-UTF-8 text, is not found.)
 */
const byteListSpellings = (text: string): readonly string[] => {
  const bytes = [...encoder.encode(text)];
  return [',', ', '].flatMap((separator) => [
    bytes.map(String).join(separator),
    bytes.map((byte) => `0x${hex(byte, 2)}`).join(separator),
    bytes.map((byte) => `0x${hex(byte, 1)}`).join(separator),
  ]);
};

/**
 * Every way a text can appear in a file that a browser fetches: as itself, as a literal of source code, escaped once more
 * where that source is itself in JSON (a source map), HTML-escaped, URL-encoded, in hex, or inside a longer base64.
 */
export const spellingsOf = (text: string): readonly string[] => {
  if (text === '') {
    return [];
  }
  const literals = sourceLiterals(text);
  const spellings = [
    ...literals,
    ...literals.map(jsonEscaped),
    ...htmlEscaped(text),
    encodeURIComponent(text),
    new URLSearchParams({ v: text }).toString().slice(2),
    [...encoder.encode(text)].map((byte) => hex(byte, 2)).join(''),
    ...base64Spellings(text),
    ...byteListSpellings(text),
    Array.from(graphemes.segment(text), ({ segment }) => segment)
      .toReversed()
      .join(''),
  ];
  return [...new Set(spellings)].filter((spelling) => spelling !== '');
};

/** Quotes, `+`, `.concat(` and commas between two string literals, as a minifier or an author may split a string. */
const SPLIT_LITERALS = /["'`]\s*(?:\+|,|\.concat\()\s*["'`]/gu;

/** A string literal written inside a template literal's `${...}`, which joins it to the text around it. */
const LITERAL_IN_TEMPLATE = /\$\{\s*["'`]|["'`]\s*\}/gu;

/**
 * Every file that contains a forbidden term in any of its spellings, with the term's label: also when the file spells
 * the text as JSON, HTML, a URL, unicode escapes, hex or base64, as a list of its bytes (decimal or hex), reversed, or
 * splits it into string literals that are joined by `+`, `.concat(` or a template literal's `${"..."}`. The text itself is
 * never in a finding, so a report of a leaked secret cannot leak it a second time. An empty term matches nothing.
 *
 * What it cannot find, and does not claim to: a secret that a program assembles from pieces held in variables (a template
 * literal such as `${prefix}ret`), by arithmetic on character codes, by a cipher or reversal combined with any other
 * encoding, or that a program fetches or derives at run time. Reading the files cannot decide those. What stands behind it
 * is the server-only marker, the absence of any import of server code from client code, and the build's own canary
 * values, which a bundler that inlines the environment would have spelled out for this scan to find.
 */
export const scanForForbiddenTerms = (
  files: readonly ScannedFile[],
  terms: readonly ForbiddenTerm[],
): readonly BundleFinding[] => {
  const spelled = terms.map(({ label, text }) => ({ label, spellings: spellingsOf(text) }));
  return files.flatMap(({ path, text }) => {
    const joined = text.replaceAll(SPLIT_LITERALS, '').replaceAll(LITERAL_IN_TEMPLATE, '');
    return spelled.flatMap(({ label, spellings }) =>
      spellings.some((spelling) => text.includes(spelling) || joined.includes(spelling)) ? [{ label, path }] : [],
    );
  });
};
