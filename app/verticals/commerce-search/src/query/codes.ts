import { isCoreSearchPostgresText } from '@app/core-runtime/search/structured/contracts';

/** One to 240 Unicode scalar values: the exact code probe domain Core compares (the Catalog SKU domain). */
const codeScalars = /^[^]{1,240}$/u;

/**
 * Exact candidate strings only, normalized as Catalog normalizes a code: trimmed and uppercased.
 * Internal control characters other than NUL stay, as Catalog allows them. Core confirms
 * owner-attributed codes in the admitted slice.
 */
export const detectCodes = (text: string): readonly string[] => {
  const probe = text.trim().toUpperCase();
  return isCoreSearchPostgresText(probe) && codeScalars.test(probe) ? [probe] : [];
};
