import { expect, it } from "@rstest/core";

import { spelledAs } from "@/ontos/search-typos";

it.each([
  ["a name's own word before a longer one", ["Šrouby DIN 933", "ŠROUB M6"], "sroub", "šroub"],
  ["the start of a longer word", ["Podložky", "Šrouby DIN 933"], "sroub", "šroub"],
  ["the folded word when no name has it", ["Matice"], "sroub", "sroub"],
])("spells a corrected word by %s", (_rule, names, folded, expected) => {
  expect(spelledAs(names, folded)).toBe(expected);
});
