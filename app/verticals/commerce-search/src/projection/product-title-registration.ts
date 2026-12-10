import { isVerifiedOutboxWorkerHandlerContext } from '@app/core-runtime';
import type {
  CoreSearchCoverageValidation,
  CoreSearchProjectionRegistration,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import {
  outboxProducerModuleKey,
  outboxTopic,
} from '../../shared/outbox/commerce-search-product-title-projection-rebuild-requested-v1.ts';
import { productTitleCatalogSourceForWorker } from '../services/product-title-catalog-source.ts';
import { confirmProductInventoryEpoch } from '../services/product-title-observations.ts';
import { PRODUCT_TITLE_PROJECTION_KEY } from './product-title-identity.ts';
import {
  stageProductTitleManifest,
  ProductTitleCoverageSchema,
  productTitleProjectionInvalid,
  productTitleTupleDigest,
} from './product-title-manifest.ts';

import { atProductTitleRebuildStage } from './product-title-rebuild-diagnostics.ts';

export const PRODUCT_TITLE_REBUILD_WORKER_KEY = 'commerce.search.rebuild-product-title-projection-worker';
export const productTitleProjectionSource = { moduleId: 'commerce.catalog', resourceType: 'commerce.catalog.product' };

export const isProductTitleRebuildDelivery = (context: OutboxWorkerHandlerContext) =>
  isVerifiedOutboxWorkerHandlerContext(context) &&
  context.consumerModuleKey === outboxProducerModuleKey &&
  context.producerModuleKey === outboxProducerModuleKey &&
  context.workerKey === PRODUCT_TITLE_REBUILD_WORKER_KEY &&
  context.topic === outboxTopic &&
  context.legalEntityScope === 'forbidden';

export const validateProductTitleManifest = Effect.fn('CommerceSearch.validateProductTitleManifest')(
  function* validateManifest(input: CoreSearchCoverageValidation) {
    if (input.kind !== 'activate') {
      return yield* productTitleProjectionInvalid('Product titles only admit complete generation activation');
    }
    const proof = yield* Schema.decodeUnknownEffect(ProductTitleCoverageSchema, { onExcessProperty: 'error' })(
      input.coverage,
    ).pipe(Effect.mapError((cause) => productTitleProjectionInvalid('Product title coverage proof is invalid', cause)));
    if (
      input.moduleId !== productTitleProjectionSource.moduleId ||
      input.resourceType !== productTitleProjectionSource.resourceType ||
      input.projection.projectionKey !== PRODUCT_TITLE_PROJECTION_KEY ||
      input.projection.writerModuleKey !== outboxProducerModuleKey ||
      input.projection.sliceKey !== proof.languageTag ||
      input.documentCount !== proof.tupleCount ||
      input.expectedDocumentCount !== proof.tupleCount ||
      proof.tuples.length !== proof.tupleCount
    ) {
      return yield* productTitleProjectionInvalid('Product title coverage does not match the staged scope and count');
    }

    const manifest = yield* stageProductTitleManifest({
      observations: proof.tuples,
      rebuildVersion: input.rebuildVersion,
      tenantId: input.tenantId,
    });
    const tupleDigest = yield* productTitleTupleDigest(manifest.tuples);
    if (tupleDigest !== proof.tupleDigest || manifest.digest !== input.expectedDigest) {
      return yield* productTitleProjectionInvalid('Product title tuples do not match the exact staged manifest');
    }
    return { epoch: proof.epoch, tenantId: input.tenantId };
  },
);

export const productTitleProjectionRegistration: CoreSearchProjectionRegistration = {
  projectionKey: PRODUCT_TITLE_PROJECTION_KEY,
  requiresTitleEvidence: true,
  sources: [productTitleProjectionSource],
  validateCoverage: Effect.fn('CommerceSearch.validateProductTitleCoverage')(
    function* validateCoverage(input, context) {
      if (
        !isProductTitleRebuildDelivery(context) ||
        context.tenantId !== input.tenantId ||
        context.tenantSequenceNo.toString() !== input.rebuildVersion
      ) {
        return yield* productTitleProjectionInvalid(
          'Product title activation requires the exact committed rebuild delivery',
        );
      }
      const basis = yield* validateProductTitleManifest(input).pipe(
        atProductTitleRebuildStage(context, 'verify-manifest'),
      );
      // The title tuples were individually observed. The final owner check attests only the
      // population/lifecycle epoch, not a simultaneous Catalog title-revision cut.
      return yield* confirmProductInventoryEpoch(productTitleCatalogSourceForWorker(context), basis).pipe(
        atProductTitleRebuildStage(context, 'verify-catalog-epoch'),
      );
    },
  ),
  workers: [
    { producerModuleKey: outboxProducerModuleKey, topic: outboxTopic, workerKey: PRODUCT_TITLE_REBUILD_WORKER_KEY },
  ],
  writerModuleKey: outboxProducerModuleKey,
};
