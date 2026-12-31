import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { Schema } from 'effect';

/**
 * The invocation id the owner rows of one item carry. The single Action writes one receipt per Core invocation; the
 * items of a bulk call share one, so each gets an id of its own that only this invocation and this item can have.
 */
export const bulkOwnerActionItemInvocationId = (actionInvocationId: string, itemKey: string): string => {
  const digest = computeCanonicalValueHash({ actionInvocationId, itemKey });
  const variant = ['8', '9', 'a', 'b'][Number.parseInt(digest[16] ?? '0', 16) % 4] ?? '8';
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};

/** The hash of every completed item's own audit evidence under its key, in request order. */
export const bulkOwnerActionItemEvidenceHash = (
  answers: readonly { readonly itemKey: string; readonly outcome: string }[],
  evidence: ReadonlyMap<string, Readonly<Record<string, Schema.Json>>>,
): string =>
  computeCanonicalValueHash(
    answers.flatMap(({ itemKey, outcome }) =>
      outcome === 'COMPLETED' ? [{ evidence: evidence.get(itemKey) ?? {}, itemKey }] : [],
    ),
  );
