/**
 * The countries a market's REGION jurisdiction stands for. A market names its jurisdictions as COUNTRY codes
 * (ISO 3166-1 alpha-2) or as a REGION code (`EU`); a REGION is defined here once, for every reader that needs its
 * countries (the storefront's billing and delivery countries).
 *
 * `EU`: the 27 member states of the European Union, effective as of 2026-12-17 (no accession or withdrawal is in
 * force or scheduled). ISO codes, so Greece is `GR`, not the EU's own `EL`.
 */
const regionCountries: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'EU',
    [
      'AT',
      'BE',
      'BG',
      'CY',
      'CZ',
      'DE',
      'DK',
      'EE',
      'ES',
      'FI',
      'FR',
      'GR',
      'HR',
      'HU',
      'IE',
      'IT',
      'LT',
      'LU',
      'LV',
      'MT',
      'NL',
      'PL',
      'PT',
      'RO',
      'SE',
      'SI',
      'SK',
    ],
  ],
]);

/** The member countries of a REGION jurisdiction code; none for a region this platform does not define. */
export const countriesOfRegion = (code: string): readonly string[] => regionCountries.get(code.toUpperCase()) ?? [];
