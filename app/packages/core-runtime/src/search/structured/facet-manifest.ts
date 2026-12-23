import { Result, Schema } from 'effect';

import {
  CORE_SEARCH_MAX_COUNT_TARGETS,
  CORE_SEARCH_MAX_TERM_BUCKETS,
  CoreSearchDigestSchema,
  CoreSearchFacetDictionaryEntrySchema,
} from './contracts.ts';
import type { CoreSearchStructuredDocument } from './contracts.ts';

type Dictionary = CoreSearchStructuredDocument['facetDictionary'];
const maxTerms = CORE_SEARCH_MAX_COUNT_TARGETS * CORE_SEARCH_MAX_TERM_BUCKETS;
/** Also bound the bytes rewritten with a page; a large vocabulary must not prevent Product reads. */
const maxBytes = 2 * 1024 * 1024;
const rowSchema = Schema.Struct({
  ...CoreSearchFacetDictionaryEntrySchema.fields,
  documents: Schema.Int.check(Schema.isGreaterThan(0)),
});
type Row = typeof rowSchema.Type;
const rowsSchema = Schema.Array(rowSchema).check(Schema.isMaxLength(maxTerms));
const encodeRows = Schema.encodeResult(Schema.fromJsonString(rowsSchema));
const entriesOf = (dictionary: Dictionary) => dictionary?.entries ?? [];
const keyOf = ({ facet, term }: Pick<Row, 'facet' | 'term'>) => `${facet}\u0000${term}`;

/** A generation's live vocabulary. Overflow retains its layout pin so it does not trigger a rebuild loop. */
export const FacetManifestSchema = Schema.Union([
  Schema.Struct({ binding: CoreSearchDigestSchema, kind: Schema.Literal('ready'), rows: rowsSchema }),
  Schema.Struct({ binding: CoreSearchDigestSchema, kind: Schema.Literal('overflow') }),
  Schema.Struct({ kind: Schema.Literal('invalid') }),
]);
export type FacetManifest = typeof FacetManifestSchema.Type;
export const emptyFacetManifest = (binding: string): FacetManifest => ({ binding, kind: 'ready', rows: [] });

/** Each document lists a term once across all members. Remove replaced documents before adding their successors.
 * A missing or inconsistent manifest cannot be repaired by a partial update. Only a fresh generation can seed it. */
export const updateFacetManifest = (
  prior: FacetManifest,
  removed: readonly Dictionary[],
  added: readonly Dictionary[],
): FacetManifest => {
  if (prior.kind === 'invalid') {
    return prior;
  }
  const { binding } = prior;
  if (removed.some((item) => item?.binding !== binding) || added.some((item) => item?.binding !== binding)) {
    return { kind: 'invalid' };
  }
  if (prior.kind === 'overflow') {
    return prior;
  }
  const live = new Map(prior.rows.map((row) => [keyOf(row), row]));
  for (const dictionary of removed) {
    for (const entry of entriesOf(dictionary)) {
      const key = keyOf(entry);
      const held = live.get(key);
      if (held?.payload !== entry.payload) {
        return { kind: 'invalid' };
      }
      if (held.documents === 1) {
        live.delete(key);
      } else {
        live.set(key, { ...held, documents: held.documents - 1 });
      }
    }
  }
  for (const dictionary of added) {
    for (const entry of entriesOf(dictionary)) {
      const key = keyOf(entry);
      const held = live.get(key);
      if (held !== undefined && held.payload !== entry.payload) {
        return { kind: 'invalid' };
      }
      live.set(key, { ...entry, documents: (held?.documents ?? 0) + 1 });
      if (live.size > maxTerms) {
        return { binding, kind: 'overflow' };
      }
    }
  }
  const rows = [...live.values()];
  const encoded = encodeRows(rows);
  if (Result.isFailure(encoded)) {
    return { kind: 'invalid' };
  }
  return new TextEncoder().encode(encoded.success).byteLength > maxBytes
    ? { binding, kind: 'overflow' }
    : { binding, kind: 'ready', rows };
};

/** Frequencies maintain membership only. Prospective counts always come from Core's filtered paths. */
export const facetManifestEntries = (manifest: FacetManifest | null | undefined, binding: string) =>
  manifest?.kind === 'ready' && manifest.binding === binding
    ? manifest.rows.map(({ facet, payload, term }) => ({ facet, payload, term }))
    : null;
