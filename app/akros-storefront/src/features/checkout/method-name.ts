import type { Dictionary } from "@/i18n";

type MethodNames = Dictionary["checkout"]["methods"];

/**
 * The name a shopper reads for a shipping or payment method, in the market's language, by its method code. OntOS
 * names methods (and stores them on the order, for the ERP) in Czech; only a method this dictionary does not know
 * shows that name.
 */
export const methodName = (
  names: MethodNames,
  kind: keyof MethodNames,
  method: string,
  ownerName: string,
): string => {
  const known: Readonly<Record<string, string>> = names[kind];
  return Object.hasOwn(known, method) ? (known[method] ?? ownerName) : ownerName;
};
