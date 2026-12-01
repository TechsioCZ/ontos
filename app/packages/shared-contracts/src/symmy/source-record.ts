import { Effect } from 'effect';

const MAX_SOURCE_RECORD_LENGTH = 300;

/**
 * The source record id of an identifier a product body names: the literal identifier, or its digest when no record id
 * can hold it. The product admission plan writes it, and the read of what Catalog holds for it asks by it.
 */
export const symmyNamedSourceRecordId = <E>(
  entity: 'product' | 'variant',
  identifier: { readonly type: string; readonly value: string },
  digest: (value: string) => Effect.Effect<string, E>,
): Effect.Effect<string, E> => {
  const named = `${entity}:${identifier.type}:${identifier.value}`;
  return named.length <= MAX_SOURCE_RECORD_LENGTH && named === named.trim()
    ? Effect.succeed(named)
    : digest(named).pipe(Effect.map((hash) => `symmy-${entity}:${hash}`));
};
