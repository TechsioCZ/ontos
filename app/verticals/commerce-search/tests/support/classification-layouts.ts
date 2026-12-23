import type { CoreSearchMetadataField } from '@app/core-runtime';

/*
 * The two classification stamps a serving generation can hold after the per-Product digest release: `v3`, the
 * digest of the Product's own public classification, and `v2`, the tenant-wide counters projected before it. A
 * generation keeps documents of both until the periodic reconcile pass has rebuilt its lane once. No serving
 * reader may depend on either, so reader tests serve generations that mix them.
 */

const v3Digest = 'commerce.classification.v3.digest';
const v3Direct = 'commerce.classification.v3.direct.';
const v2Basis = 'commerce.classification.v2.basis';
const v2Direct = 'commerce.classification.v2.direct.';

/** The classification metadata of a document without DISPLAY direct Categories, in either layout. */
export const classificationMetadata = (layout: 'v2' | 'v3'): CoreSearchMetadataField[] =>
  layout === 'v3'
    ? [
        { key: v3Digest, kind: 'string', value: `PRESENT:${'c'.repeat(64)}` },
        { key: `${v3Direct}0`, kind: 'strings', value: [] },
      ]
    : [
        { key: v2Basis, kind: 'string', value: 'assignments:1;hierarchy:1' },
        { key: `${v2Direct}0`, kind: 'strings', value: [] },
      ];

/** Alternating layouts by position, so every generation of two or more documents mixes both. */
export const mixedClassificationMetadata = (position: number) =>
  classificationMetadata(position % 2 === 0 ? 'v3' : 'v2');

/** A projected document re-stamped as the previous release projected it: same ids, tenant counters as the stamp. */
export const withPreviousClassificationLayout = <
  Document extends { readonly metadata: readonly CoreSearchMetadataField[] },
>(
  document: Document,
): Document => ({
  ...document,
  metadata: document.metadata.map((field): CoreSearchMetadataField => {
    if (field.key === v3Digest && field.kind === 'string') {
      return { ...field, key: v2Basis, value: 'assignments:1;hierarchy:1' };
    }
    return field.key.startsWith(v3Direct) ? { ...field, key: `${v2Direct}${field.key.slice(v3Direct.length)}` } : field;
  }),
});
