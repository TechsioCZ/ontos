/**
 * The encodings a published text needs before it is placed anywhere other than a React text node. Editorial text is
 * data (C2-F25): it is never HTML, never a script and never a URL it was not allowed to be. React escapes text and
 * attribute values itself; what it cannot do is escape the two places this storefront writes a string of its own into
 * markup, a `<script>` whose content is JSON and a `href` that came from a Content link.
 */
import { Result, Schema } from 'effect';

/** JSON never carries a raw control character, so these are the only ones left that a script parser could act on. */
const SCRIPT_UNSAFE_CHARACTERS = /[&<>\u2028\u2029]/gu;

const HEX_RADIX = 16;
const ESCAPE_DIGITS = 4;

const escaped = (character: string): string =>
  String.raw`\u` + (character.codePointAt(0) ?? 0).toString(HEX_RADIX).padStart(ESCAPE_DIGITS, '0');

const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));

/**
 * JSON as the content of a `<script>`: the characters that can end the element, open a comment or be read as a line
 * break by a script parser are written as escapes, which a JSON parser reads back as the same characters. A text such as
 * `</script><script>alert(1)</script>` is therefore data in the JSON-LD, in the hydrated state and anywhere else this is
 * used, and its meaning is unchanged.
 */
export const jsonForScript = <Value>(value: Value): string =>
  Result.getOrThrow(encodeJson(value)).replaceAll(SCRIPT_UNSAFE_CHARACTERS, escaped);

const LAST_CONTROL = 0x20;
const FIRST_DELETE = 0x7f;
const LAST_C1_CONTROL = 0x9f;
const MAXIMUM_HREF_LENGTH = 2048;

const hasForbiddenCharacter = (value: string): boolean => {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= LAST_CONTROL || (code >= FIRST_DELETE && code <= LAST_C1_CONTROL) || character === '\\') {
      return true;
    }
  }
  return false;
};

/**
 * Whether a string may be the `href` of a link in a Content page: an `https` or `http` address, or an absolute path of
 * this storefront. Every other scheme (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`), a scheme-relative `//host`,
 * a backslash, a space or a control character is refused, so nothing the editor wrote can run when the link is followed.
 */
export const isSafeHref = (value: string): boolean => {
  if (value.length === 0 || value.length > MAXIMUM_HREF_LENGTH || !value.isWellFormed()) {
    return false;
  }
  if (hasForbiddenCharacter(value)) {
    return false;
  }
  if (value.startsWith('/')) {
    return !value.startsWith('//');
  }
  if (!URL.canParse(value)) {
    return false;
  }
  const { password, protocol, username } = new URL(value);
  return (protocol === 'https:' || protocol === 'http:') && username === '' && password === '';
};

/** The link to use for a string, or none. */
export const safeHref = (value: string | undefined): string | undefined =>
  value !== undefined && isSafeHref(value) ? value : undefined;
