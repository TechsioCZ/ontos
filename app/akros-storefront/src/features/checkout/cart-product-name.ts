// Standards, materials and units stay capitalised: DIN, ISO, EN, ANSI, ASTM, AISI, ČSN, DN, PN, KM, MB and A1–A5.
const standardDesignation =
  /(?<![\p{L}\p{N}])(?:din|iso|en|ansi|astm|aisi|čsn|dn|pn|km|mb|a[1245])(?=[\d\s/.,()-]|$)/gu;
// A dimension letter (H 90°, M8, D 20) is capitalised before its number.
const dimensionLetter = /(?<![\p{L}\p{N}])[hrdml](?=\s*\d)/gu;
const upper = (designation: string) => designation.toLocaleUpperCase("cs-CZ");

/** Catalogue headings arrive in capitals; checkout uses sentence case from the design. */
export const formatCartProductName = (name: string): string => {
  if (name !== name.toLocaleUpperCase("cs-CZ")) {
    return name;
  }

  const readable = name
    .toLocaleLowerCase("cs-CZ")
    .replaceAll(standardDesignation, upper)
    .replaceAll(dimensionLetter, upper);
  return readable.replace(/^\s*\p{L}/u, (start) => start.toLocaleUpperCase("cs-CZ"));
};
