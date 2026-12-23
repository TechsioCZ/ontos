import { sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { searchIndexEntries } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { compareCoreSearchText, CoreSearchDigestSchema, CoreSearchFacetDictionarySchema } from './contracts.ts';
import { emptyFacetManifest, updateFacetManifest } from './facet-manifest.ts';
import type { FacetManifest } from './facet-manifest.ts';
import { executeStructured, structuredRowsDecoder, structuredUnavailable } from './persistence.ts';
import type { StructuredScope } from './persistence.ts';
import { structuredScopeParam, structuredTenantParam, structuredUuidArray } from './sql/candidates.ts';

const decodeRows = structuredRowsDecoder(Schema.Struct({ dictionary: Schema.Unknown, entry_id: Schema.String }));
const decodeDictionary = Schema.decodeUnknownOption(CoreSearchFacetDictionarySchema);
const isBinding = Schema.is(CoreSearchDigestSchema);

/** Only the generation's layout pin is shared. Recount vocabulary from the approved snapshot alone. */
export const readAuthorizedFacetManifest = Effect.fnUntraced(function* readAuthorizedFacetManifest(
  transaction: CoreTransaction,
  scope: StructuredScope,
  binding: string,
) {
  const ids = scope.approvedEntryIds;
  if (ids === undefined || !isBinding(binding)) {
    return yield* structuredUnavailable();
  }
  const pending = new Set(ids);
  if (pending.size !== ids.length) {
    return yield* structuredUnavailable();
  }
  const initial = emptyFacetManifest(binding);
  if (ids.length === 0) {
    return initial;
  }
  const rows = yield* executeStructured(
    transaction,
    sql`select i.search_index_entry_id as entry_id, i.facets_json->'facetDictionary' as dictionary
    from unnest(${structuredUuidArray(ids)}) approved(entry_id)
    join ${searchIndexEntries} i on i.search_index_entry_id = approved.entry_id
    where i.tenant_id = ${structuredTenantParam(scope)} and i.structured_scope_id = ${structuredScopeParam(scope)}
      and not i.deleted`,
  ).pipe(Effect.flatMap(decodeRows));
  const dictionaries: (typeof CoreSearchFacetDictionarySchema.Type)[] = [];
  for (const { dictionary: evidence, entry_id } of rows) {
    if (!pending.delete(entry_id)) {
      return yield* structuredUnavailable();
    }
    const dictionary = Option.getOrUndefined(decodeDictionary(evidence));
    if (dictionary === undefined) {
      return null;
    }
    const terms = new Set(dictionary.entries.map(({ facet, term }) => `${facet}\u0000${term}`));
    if (terms.size !== dictionary.entries.length) {
      return null;
    }
    dictionaries.push(dictionary);
  }
  if (pending.size !== 0) {
    return yield* structuredUnavailable();
  }
  const manifest: FacetManifest = updateFacetManifest(initial, [], dictionaries);
  if (manifest.kind !== 'ready') {
    return manifest.kind === 'overflow' ? manifest : null;
  }
  return {
    ...manifest,
    rows: manifest.rows.toSorted(
      (a, b) => compareCoreSearchText(a.facet, b.facet) || compareCoreSearchText(a.term, b.term),
    ),
  };
});
