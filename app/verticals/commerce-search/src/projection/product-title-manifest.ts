import { CatalogProductInventoryEpochSchema } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  coreSearchGenerationDigest,
  coreSearchGenerationPageFingerprint,
} from '@app/core-runtime';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { Effect, Order, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import { ProductTitleProjectionLanguageSchema } from '../../shared/actions/rebuild-product-title-projection.ts';
import type { ProductTitleTuple } from '../services/product-title-observations.ts';

const digestSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const sourceRevisionSchema = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,9}$/u));
const titleSchema = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(240));

const tuplesSchema = Schema.Array(
  Schema.Tuple([ProductRefSchema.fields.resourceId, sourceRevisionSchema, titleSchema]),
).check(Schema.isMaxLength(10_000));
const tuplesJson = Schema.fromJsonString(tuplesSchema);

export const ProductTitleCoverageSchema = Schema.Struct({
  epoch: CatalogProductInventoryEpochSchema,
  kind: Schema.Literal('catalog_identity_lifecycle_epoch_with_observed_titles'),
  languageTag: ProductTitleProjectionLanguageSchema,
  tupleCount: Schema.Int.check(Schema.isBetween({ maximum: 10_000, minimum: 0 })),
  tupleDigest: digestSchema,
  tuples: tuplesSchema,
});

export const productTitleProjectionInvalid = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionInvalid({ cause, code: 'core_search_projection_invalid', reason });

export const productTitleTupleDigest = Effect.fn('CommerceSearch.digestProductTitleTuples')(
  function* digestProductTitleTuples(tuples: readonly ProductTitleTuple[]) {
    const encoded = yield* Schema.encodeEffect(tuplesJson)(tuples).pipe(
      Effect.mapError((cause) => productTitleProjectionInvalid('Product title tuples cannot be encoded', cause)),
    );
    return yield* sha256Bytes(globalThis.crypto, new TextEncoder().encode(encoded), '5 seconds').pipe(
      Effect.map(Hex.encode),
      Effect.mapError((cause) => productTitleProjectionInvalid('Product title tuple digest failed', cause)),
    );
  },
);

const pageSize = 100;

/** A pure manifest of exactly the Core documents to stage, in a fixed page order. */
export const stageProductTitleManifest = Effect.fn('CommerceSearch.stageProductTitleManifest')(
  function* stageProductTitleManifest({
    observations,
    rebuildVersion,
    tenantId,
  }: {
    readonly observations: readonly ProductTitleTuple[];
    readonly rebuildVersion: string;
    readonly tenantId: string;
  }) {
    const tuples = observations.toSorted(([left], [right]) => Order.String(left, right));
    const seen = new Set<string>();
    for (const [productId] of tuples) {
      const id = productId.toLowerCase();
      if (seen.has(id)) {
        return yield* productTitleProjectionInvalid('Product title manifest repeats a Product identity');
      }
      seen.add(id);
    }
    const documents = yield* Schema.decodeUnknownEffect(Schema.Array(CoreSearchProjectionDocumentSchema))(
      tuples.map(([productId, sourceRevision, title]) => ({
        archived: false,
        facets: [],
        metadata: [],
        projectionVersion: rebuildVersion,
        ref: {
          moduleId: 'commerce.catalog',
          resourceId: productId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
        searchableText: [title],
        sourceRevision,
        title,
      })),
    ).pipe(
      Effect.mapError((cause) =>
        productTitleProjectionInvalid('Product title cannot be represented in Core Search', cause),
      ),
    );
    const pages = Array.from({ length: Math.ceil(documents.length / pageSize) }, (_, index) =>
      documents.slice(index * pageSize, (index + 1) * pageSize),
    );
    let digest = CORE_SEARCH_EMPTY_GENERATION_DIGEST;
    for (const page of pages) {
      digest = coreSearchGenerationDigest(digest, coreSearchGenerationPageFingerprint(page));
    }
    return { digest, pages, tuples };
  },
);
