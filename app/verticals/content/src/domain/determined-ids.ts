/** The ids a changed determination names, each present only when it exists. */
interface DeterminedIds {
  contentId?: string;
  previousVariantId?: string;
  variantId?: string;
}

/**
 * The ids a changed determination names. An id that does not exist is an absent member, so a signal, a feed entry and
 * the audit evidence never carry a null or an empty one.
 */
export const determinedIds = ({
  contentId,
  previousVariantId,
  variantId,
}: {
  readonly contentId?: string | undefined;
  readonly previousVariantId: string | null;
  readonly variantId: string | null;
}) => {
  const ids: DeterminedIds = {};
  if (contentId !== undefined) {
    ids.contentId = contentId;
  }
  if (previousVariantId !== null) {
    ids.previousVariantId = previousVariantId;
  }
  if (variantId !== null) {
    ids.variantId = variantId;
  }
  return ids;
};
