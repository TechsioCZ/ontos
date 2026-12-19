/*
 * Which characters XML 1.0 can carry (#1728). The sitemap check is its own, small copy of the predicate the feed writer
 * uses: the sitemap must not break, or silently weaken, when the feed module is changed, and the character test of
 * `tests/unit/sitemap/document.test.ts` pins the ranges of the XML 1.0 `Char` production. It is a second line of defence:
 * every address already is a canonical, percent-encoded `PublicHttpsUrl` that holds none of these characters.
 */

/** XML 1.0 `Char`: tab, line feed, carriage return and the Unicode ranges outside controls, surrogates and U+FFFE/F. */
const isXmlCharacter = (codePoint: number): boolean =>
  codePoint === 0x9 ||
  codePoint === 0xa ||
  codePoint === 0xd ||
  (codePoint >= 0x20 && codePoint <= 0xd7_ff) ||
  (codePoint >= 0xe0_00 && codePoint <= 0xff_fd) ||
  (codePoint >= 0x1_00_00 && codePoint <= 0x10_ff_ff);

/** A lone surrogate iterates as one code point in the surrogate range, which is no XML character. */
export const isXmlRepresentable = (value: string): boolean => {
  for (const character of value) {
    if (!isXmlCharacter(character.codePointAt(0) ?? -1)) {
      return false;
    }
  }
  return true;
};
