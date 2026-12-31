import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import type { ProductCategoryRef } from '@app/catalog-selection-contracts/resources/product-category';
import { RelationshipAccess } from '@app/core-runtime/search/relations/access';
import { OwnerRelationshipSchema, RelationshipBudgetSchema } from '@app/core-runtime/search/relations/contract';
import type {
  OwnerRelationship,
  RelationshipBudget,
  RelationshipContext,
  RelationshipRegistration,
} from '@app/core-runtime/search/relations/contract';
import { makeRelationshipTraversal } from '@app/core-runtime/search/relations/runtime';
import type { RetrievalCompleteRead } from '@app/core-runtime/search/retrieval/ports';
import { Clock, Context, Effect, Match, Option, Schema } from 'effect';

import { DiscoveryCatalogProductRefSchema } from '@app/commerce-search-contracts/domain/target-hint';
import { readNow } from '../read-clock.ts';
import { decodeDiscoveryDirectCategoryIds, discoveryClassificationDigest } from '../../projection/document/build.ts';
import type { VerifiedDiscoveryRelease } from '../release.ts';

import type { CommerceCompleteReader } from './complete-read.ts';

const commerceConsumer = 'commerce-search';
export const commerceClassificationRelation = 'public-product-category';
const purpose = 'storefront-discovery';
const productType = DiscoveryCatalogProductRefSchema.fields.resourceType.literal;
const categoryType = ProductCategoryRefSchema.fields.resourceType.literal;
const catalog = ProductCategoryRefSchema.fields.moduleId.literal;
const catalogOwner = Schema.decodeUnknownOption(OwnerRelationshipSchema.fields.ownerModuleId)(catalog);
const isProduct = Schema.is(DiscoveryCatalogProductRefSchema);
const isCategory = Schema.is(ProductCategoryRefSchema);
const decodeEdges = Schema.decodeUnknownOption(Schema.Array(Schema.toType(OwnerRelationshipSchema)));
const traversal = makeRelationshipTraversal();
const callName = 'indexed-public-classification';
const unavailable = { kind: 'unavailable' } as const;

/** Category disclosure is independent of the existence of an edge. */
export interface SealedClassificationIndex {
  readonly allowsCategory: (ref: ProductCategoryRef) => boolean;
  readonly result: RetrievalCompleteRead;
}

export interface ClassificationRequest {
  readonly reader: CommerceCompleteReader;
  readonly scope: RelationshipContext['scope'];
  readonly sliceBinding: string;
}

type CoreSearchResourceRef = OwnerRelationship['source'];
type RelationshipService = typeof RelationshipAccess.Service;
type BoundAccess = RelationshipService & {
  readonly allowsSource: (ref: CoreSearchResourceRef) => boolean;
  readonly proof: VerifiedDiscoveryRelease;
};

const decision = (allowed: boolean) => Effect.succeed(allowed ? ('allowed' as const) : ('denied' as const));
const proofDecision = (proof: VerifiedDiscoveryRelease) =>
  readNow.pipe(Effect.map((at) => (proof.allowsReleaseAt(at) ? ('allowed' as const) : ('unavailable' as const))));

export const commerceRelationshipAccess = Effect.fn('CommerceSearch.bindClassification')(function* bindClassification(
  request: ClassificationRequest,
  index: SealedClassificationIndex,
  limit: number,
): Effect.fn.Return<Option.Option<BoundAccess>> {
  const verified = yield* request.reader.verifiedListingFor(index.result);
  if (Option.isNone(verified)) {
    return Option.none();
  }
  const { listing, proof, scope } = verified.value;
  const { seal } = listing.observation.evidence;
  if (
    Option.isNone(catalogOwner) ||
    request.scope !== scope ||
    request.sliceBinding !== seal.sliceBasisKey ||
    !proof.allowsReleaseAt(yield* readNow)
  ) {
    return Option.none();
  }
  const documents = new Map(listing.observation.page.hits.map(({ document }) => [document.ref.resourceId, document]));
  const sourceDocument = (ref: CoreSearchResourceRef) =>
    isProduct(ref) && ref.tenantId === scope.tenantId ? documents.get(ref.resourceId) : undefined;
  const allowedProduct = (ref: CoreSearchResourceRef) => sourceDocument(ref) !== undefined;
  /*
   * The basis an edge holds under is the classification digest Catalog stated for its source Product and
   * the sealed document carries, checked against that document on every authorization. The lane seal
   * verified above decides that the document is current; no tenant-wide counter is attested.
   */
  const sourceBasisOf = (ref: CoreSearchResourceRef) => {
    const document = sourceDocument(ref);
    return document === undefined ? undefined : discoveryClassificationDigest(document);
  };
  const allowedCategory = (ref: CoreSearchResourceRef | ProductCategoryRef) =>
    isCategory(ref) && ref.tenantId === scope.tenantId && index.allowsCategory(ref);
  const context: RelationshipContext = {
    consumer: commerceConsumer,
    consumerScope: request.sliceBinding,
    purpose,
    scope,
  };
  const registration: RelationshipRegistration = {
    callName,
    consumers: [commerceConsumer],
    direction: 'forward',
    kind: 'local',
    ownerModuleId: catalogOwner.value,
    purposes: [purpose],
    read: Effect.fn('CommerceSearch.readClassification')(function* readClassification(input) {
      const document = sourceDocument(input.source);
      if (
        input.consumer !== commerceConsumer ||
        input.consumerScope !== context.consumerScope ||
        input.direction !== 'forward' ||
        input.purpose !== purpose ||
        input.relation !== commerceClassificationRelation ||
        document === undefined ||
        !proof.allowsReleaseAt(yield* readNow)
      ) {
        return unavailable;
      }
      const ids = decodeDiscoveryDirectCategoryIds(document);
      const sourceBasis = sourceBasisOf(document.ref);
      if (ids === undefined || sourceBasis === undefined) {
        return unavailable;
      }
      const candidates = ids.flatMap((id) => {
        const target = { moduleId: catalog, resourceId: id, resourceType: categoryType, tenantId: scope.tenantId };
        if (!allowedCategory(target)) {
          return [];
        }
        return [
          {
            fields: [],
            ownerModuleId: catalogOwner.value,
            relation: commerceClassificationRelation,
            relationId: id,
            revision: document.sourceRevision,
            source: document.ref,
            sourceBasis,
            target,
            validFrom: seal.validFrom,
            validTo: seal.validUntil,
          },
        ];
      });
      const edges = decodeEdges(candidates);
      if (candidates.length > limit || Option.isNone(edges)) {
        return unavailable;
      }
      return { edges: edges.value, exhausted: true, kind: 'current' as const };
    }),
    relation: commerceClassificationRelation,
    sourceType: productType,
    targetType: categoryType,
  };
  const allowedEdge = (edge: OwnerRelationship) =>
    edge.ownerModuleId === catalog &&
    edge.relation === commerceClassificationRelation &&
    edge.sourceBasis === sourceBasisOf(edge.source) &&
    edge.fields.length === 0 &&
    sourceDocument(edge.source)?.sourceRevision === edge.revision &&
    allowedCategory(edge.target);
  return Option.some<BoundAccess>({
    allowsSource: allowedProduct,
    context,
    policy: {
      authorizeCurrent: (target, authority) => {
        if (authority !== context) {
          return decision(false);
        }
        return Match.value(target).pipe(
          Match.discriminatorsExhaustive('kind')({
            edge: ({ edge }) => decision(allowedEdge(edge)),
            field: () => decision(false),
            operation: ({ registration: candidate, source }) =>
              decision(candidate === registration && allowedProduct(source)),
            'owner-basis': ({ edge }) => (allowedEdge(edge) ? proofDecision(proof) : decision(false)),
            resource: ({ ref }) => decision(allowedProduct(ref) || allowedCategory(ref)),
          }),
        );
      },
    },
    proof,
    registrations: [registration],
  });
});

/** Optional enrichment only. Return no paths, omissions, partial results or complete relationship claim. */
export const traverseCommerceClassification = Effect.fn('CommerceSearch.traverseClassification')(function* traverse(
  request: ClassificationRequest,
  index: SealedClassificationIndex,
  roots: readonly CoreSearchResourceRef[],
  budget: RelationshipBudget,
) {
  const run = Effect.gen(function* readClassification() {
    const started = yield* Clock.currentTimeMillis;
    const access = yield* commerceRelationshipAccess(request, index, budget.fanout);
    if (Option.isNone(access) || !roots.every(access.value.allowsSource)) {
      return unavailable;
    }
    const outcome = yield* traversal
      .traverse({
        // Core must visit the terminal Category frontier without flagging it as truncated.
        // The only installed operation accepts a Product source, so no second hop is possible.
        budget: { ...budget, depth: Math.min(budget.depth, 2) },
        operations: [callName],
        roots,
      })
      .pipe(
        Effect.updateContext((base: Context.Context<never>) => Context.add(base, RelationshipAccess, access.value)),
        Effect.catchTag('RelationshipInvalid', () => Effect.succeed(unavailable)),
      );
    if (outcome.kind !== 'bounded') {
      return unavailable;
    }
    const categories = outcome.hits.flatMap(({ ref }) => (isCategory(ref) ? [ref] : []));
    // A synchronous final disclosure check can overrun before the interrupting timeout gets to run.
    if (
      !access.value.proof.allowsReleaseAt(yield* readNow) ||
      (yield* Clock.currentTimeMillis) - started >= budget.durationMs
    ) {
      return unavailable;
    }
    return { categories, kind: 'available' } as const;
  });
  if (!Schema.is(RelationshipBudgetSchema)(budget)) {
    return unavailable;
  }
  return Option.getOrElse(yield* run.pipe(Effect.timeoutOption(budget.durationMs)), () => unavailable);
});
