/*
 * The four owners that admit a signed-in customer's purchase candidate (E29 Q2) are asked on the customer's own first
 * hop, so the access engine decides them on the customer's own granted capability: a Retail or Buyer customer of a world
 * holds these beside the Cart's, or no admission is written for it.
 */
export const ADMISSION_OWNERS = ['assortment', 'availability', 'pricing', 'tax'] as const;

export const ADMISSION_CAPABILITIES = ADMISSION_OWNERS.map(
  (owner) => `commerce.${owner}.admit-purchase-candidate.read`,
);
