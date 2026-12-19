/*
 * Which text XML 1.0 can carry. A recipient registration key becomes a channel title or an element of a feed, and a
 * canonical key component, so it is refused at its boundary when it holds a character XML cannot carry; it is never
 * repaired or stripped (#1732).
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
