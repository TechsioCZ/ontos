import { Clock, DateTime, Effect, Option, Redacted, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { CreateMarketPayloadSchema } from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import { executeCreateMarketWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/create-market-action-client.ts';
import { AddProductCategoryAssignmentPayloadSchema } from '../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { ConfirmGtinPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-gtin.ts';
import { RetireGtinPayloadSchema } from '../../verticals/catalog/shared/actions/retire-gtin.ts';
import { CreateProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-category.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import { CreateVariantPayloadSchema } from '../../verticals/catalog/shared/actions/create-variant.ts';
import {
  SetProductLocalizedFactsPayloadSchema,
  SetVariantLocalizedFactsPayloadSchema,
} from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { RenameProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/rename-product-category.ts';
import { RenameSkuPayloadSchema } from '../../verticals/catalog/shared/actions/rename-sku.ts';
import { RetireProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product-category.ts';
import { RetireProductPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product.ts';
import { executeAddProductCategoryAssignmentWithAuthorization } from '../../verticals/catalog/src/api/add-product-category-assignment-action-client.ts';
import { executeAssignSkuWithAuthorization } from '../../verticals/catalog/src/api/assign-sku-action-client.ts';
import { executeConfirmGtinWithAuthorization } from '../../verticals/catalog/src/api/confirm-gtin-action-client.ts';
import { executeRetireGtinWithAuthorization } from '../../verticals/catalog/src/api/retire-gtin-action-client.ts';
import { executeCreateProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/create-product-category-action-client.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeCreateVariantWithAuthorization } from '../../verticals/catalog/src/api/create-variant-action-client.ts';
import { executeRenameProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/rename-product-category-action-client.ts';
import { executeRenameSkuWithAuthorization } from '../../verticals/catalog/src/api/rename-sku-action-client.ts';
import { executeRetireProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/retire-product-category-action-client.ts';
import { executeRetireProductWithAuthorization } from '../../verticals/catalog/src/api/retire-product-action-client.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { executeSetVariantLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-variant-localized-facts-action-client.ts';
import {
  CreateContentPayloadSchema,
  CreateVariantPayloadSchema as CreateContentVariantPayloadSchema,
  PublishRevisionPayloadSchema,
  RenameContentPayloadSchema,
  SaveRevisionPayloadSchema,
} from '../../verticals/content/shared/action-contracts.ts';
import { executeCreateContentWithAuthorization } from '../../verticals/content/src/api/create-content-action-client.ts';
import { executeCreateVariantWithAuthorization as executeCreateContentVariantWithAuthorization } from '../../verticals/content/src/api/create-variant-action-client.ts';
import { executePublishRevisionWithAuthorization } from '../../verticals/content/src/api/publish-revision-action-client.ts';
import { executeRenameContentWithAuthorization } from '../../verticals/content/src/api/rename-content-action-client.ts';
import { executeSaveRevisionWithAuthorization } from '../../verticals/content/src/api/save-revision-action-client.ts';
import {
  ArchivePartyPayloadSchema,
  CreatePartyPayloadSchema,
  UpdatePartyPayloadSchema,
} from '../../verticals/party-registry/shared/command-api.ts';
import {
  archivePartyWithAuthorization,
  createPartyWithAuthorization,
  updatePartyWithAuthorization,
} from '../../verticals/party-registry/src/api/party-command-client.ts';
import { CreatePaymentTermPayloadSchema } from '../../verticals/payment-term-catalog/shared/actions/create-payment-term.ts';
import { RetirePaymentTermPayloadSchema } from '../../verticals/payment-term-catalog/shared/actions/retire-payment-term.ts';
import { executeCreatePaymentTermWithAuthorization } from '../../verticals/payment-term-catalog/src/api/create-payment-term-action-client.ts';
import { executeRetirePaymentTermWithAuthorization } from '../../verticals/payment-term-catalog/src/api/retire-payment-term-action-client.ts';
import { CreatePriceGroupPayloadSchema } from '../../verticals/price-group-catalog/shared/actions/create-price-group.ts';
import { RetirePriceGroupPayloadSchema } from '../../verticals/price-group-catalog/shared/actions/retire-price-group.ts';
import { executeCreatePriceGroupWithAuthorization } from '../../verticals/price-group-catalog/src/api/create-price-group-action-client.ts';
import { executePriceGroupCatalogHeadWithAuthorization } from '../../verticals/price-group-catalog/src/api/price-group-catalog-head-client.ts';
import { executeRetirePriceGroupWithAuthorization } from '../../verticals/price-group-catalog/src/api/retire-price-group-action-client.ts';
import { ArchiveProjectPayloadSchema } from '../../verticals/projects/shared/actions/archive-project.ts';
import { CreateProjectPayloadSchema } from '../../verticals/projects/shared/actions/create-project.ts';
import { UpdateProjectPayloadSchema } from '../../verticals/projects/shared/actions/update-project.ts';
import { executeArchiveProjectWithAuthorization } from '../../verticals/projects/src/api/archive-project-action-client.ts';
import { executeCreateProjectWithAuthorization } from '../../verticals/projects/src/api/create-project-action-client.ts';
import { executeUpdateProjectWithAuthorization } from '../../verticals/projects/src/api/update-project-action-client.ts';
import { CreateTaxRulePayloadSchema } from '../../packages/tax-contracts/src/actions/tax-governance.ts';
import { executeCreateTaxRuleWithAuthorization } from '../../verticals/tax/src/api/create-tax-rule-action-client.ts';
import { missingCapability } from './capabilities.mts';
import type { SearchLocalCapabilityKey } from './capabilities.mts';
import { governedAction } from './owner-call.mts';
import type { GovernedActionOptions } from './owner-call.mts';
import { capabilityMissing, describeFailure, ownerRefused, passed, stepFailed } from './outcomes.mts';
import { runStep } from './recorder.mts';
import type { HarnessStepError } from './outcomes.mts';
import { REALISTIC_SEED, SEED_LOCALES, longText, recordMarker, tokenSeed, worstCaseCodes } from './seed-data.mts';
import { ownerCallContext } from './session.mts';
import type { StaffSession } from './session.mts';
import { activateProduct } from './storefront-setup.mts';
import type { StorefrontMarket, StorefrontProductSeed } from './storefront-setup.mts';

/*
 * Seeds one run through the owners' governed Actions, as the Local Tenant's owner: parties, categories, realistic
 * products, the worst-case Product, projects, content, a payment term, a price group, a tax rule and a market. Each
 * searchable record is returned with the word that finds it and, where the owner publishes them, its rename and its
 * archive (retire), so the staff checks can prove the corpus changes with the owner's own commit.
 */

const PHASE = 'seed';
const CATALOG = 'catalog';
const PARTY_REGISTRY = 'party-registry';
const CATALOG_MODULE = 'commerce.catalog';
const STAFF_PHASE = 'staff-search';
const PAYMENT_TERM_STEP = 'payment term';
const PRICE_GROUP_STEP = 'price group';
const PRICE_GROUP_OWNER = 'price-group-catalog';

export type OwnerClientServices = HttpClient.HttpClient;

export interface SeedContext {
  readonly legalEntityId: string;
  readonly runId: string;
  readonly session: StaffSession;
  readonly token: string;
  readonly worstCaseMembers: number;
}

export const SearchableKindSchema = Schema.Literals([
  'category',
  'content',
  'party',
  'payment-term',
  'price-group',
  'product',
  'project',
  'tax-rule',
]);
export type SearchableKind = typeof SearchableKindSchema.Type;

type OwnerStep = Effect.Effect<unknown, HarnessStepError, OwnerClientServices>;

export interface SearchableRecord {
  /** Archives (retires) the record through the owner's own Action; it must leave search in the same commit. */
  readonly archive: Option.Option<OwnerStep>;
  readonly kind: SearchableKind;
  readonly marker: string;
  readonly moduleId: string;
  readonly ordinal: number;
  /** Renames the record so that its title carries `marker` instead, through the owner's own Action. */
  readonly rename: Option.Option<(marker: string) => OwnerStep>;
  readonly resourceId: string;
  readonly resourceType: string;
}

/** A storefront Product the run renames in Catalog once its lane serves, to see the rename reach the served lane. */
export interface StorefrontRenameProbe {
  readonly marker: string;
  readonly productId: string;
  readonly rename: OwnerStep;
  readonly renamedMarker: string;
}

export interface SeedResult {
  readonly market: Option.Option<StorefrontMarket>;
  readonly records: readonly SearchableRecord[];
  readonly renameProbe: Option.Option<StorefrontRenameProbe>;
  /** The realistic Products as Catalog created them, for the storefront to publish. */
  readonly storefrontProducts: readonly StorefrontProductSeed[];
  readonly worstCase: Option.Option<StorefrontProductSeed>;
  readonly worstCaseProductId: Option.Option<string>;
}

const idempotencyKey = (context: SeedContext, step: string) => `search-local:${context.runId}:${step}`.slice(0, 200);
const reason = (context: SeedContext) => `Local search harness run ${context.runId}`;
const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));
/** A minute from now: an owner that refuses an effective time before its own trusted operation time accepts it. */
const isoSoon = Clock.currentTimeMillis.pipe(
  Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis + 60_000))),
);

const catalogRef = (context: SeedContext, resourceType: string, resourceId: string) => ({
  moduleId: CATALOG_MODULE,
  resourceId,
  resourceType,
  tenantId: context.session.tenantId,
});

export const reportMissing = (step: string, key: SearchLocalCapabilityKey) => {
  const { capability, owner } = missingCapability(key);
  return runStep(Effect.fail(capabilityMissing(PHASE, step, owner, capability)), () => passed(PHASE, step));
};

/** Party Registry's command client takes the correlation inside its options; this adapts it to one call shape. */
const partyCommand =
  <Payload, Success, Failure, Requirements>(
    command: (
      payload: Payload,
      header: string,
      options: GovernedActionOptions & { readonly correlationId: string },
    ) => Effect.Effect<Success, Failure, Requirements>,
  ) =>
  (payload: Payload, header: string, requestCorrelation: string, options: GovernedActionOptions) =>
    command(payload, header, { ...options, correlationId: requestCorrelation });

type PartySeed =
  | { readonly businessName: string; readonly kind: 'ORGANIZATION' }
  | { readonly firstName: string; readonly kind: 'PERSON'; readonly lastName: string };

/** The name fields of a party whose searchable name ends with `marker`. */
const partyNames = (party: PartySeed, marker: string) =>
  party.kind === 'ORGANIZATION'
    ? { businessName: `${party.businessName} ${marker}` }
    : { firstName: party.firstName, lastName: `${party.lastName} ${marker}` };

const seedParties = (context: SeedContext, offset: number) =>
  Effect.gen(function* parties() {
    const records: SearchableRecord[] = [];
    const candidates: readonly PartySeed[] = [
      ...REALISTIC_SEED.organizations.map((businessName): PartySeed => ({ businessName, kind: 'ORGANIZATION' })),
      ...REALISTIC_SEED.people.map(([firstName, lastName]): PartySeed => ({ firstName, kind: 'PERSON', lastName })),
    ];
    for (const [index, candidate] of candidates.entries()) {
      const ordinal = offset + index;
      const marker = recordMarker(context.token, ordinal);
      const named = partyNames(candidate, marker);
      const step = `party ${String(index)}`;
      const validFrom = yield* isoNow;
      const created = yield* runStep(
        governedAction({
          audience: PARTY_REGISTRY,
          candidate: {
            candidate: {
              ...named,
              evidenceRefs: [],
              officialIdentifiers: [],
              partyType: candidate.kind,
              provenance: { method: 'manual', source: 'search-local harness' },
              // The owner admits a manual Party only on the acting staff person's attestation of one concrete subject.
              subjectEvidence: [
                {
                  basis: 'REVIEWED_DOCUMENT',
                  evidenceRef: `search-local/${marker}`,
                  kind: 'ACTOR_ATTESTATION',
                  observedSubject: candidate.kind,
                  statement: 'Reviewed by the search-local harness',
                  subjectKey: `search-local-${marker}`,
                },
              ],
              validFrom,
            },
          },
          execute: partyCommand(createPartyWithAuthorization),
          idempotencyKey: idempotencyKey(context, step),
          phase: PHASE,
          schema: CreatePartyPayloadSchema,
          session: context.session,
          step,
        }).pipe(
          Effect.flatMap((outcome) =>
            outcome.outcome === 'AMBIGUOUS'
              ? Effect.fail(stepFailed(PHASE, step, 'CREATED', 'AMBIGUOUS duplicate candidate'))
              : Effect.succeed(outcome.partyRef),
          ),
        ),
        (partyRef) => passed(PHASE, step, partyRef.resourceId),
      );
      if (Option.isSome(created)) {
        const partyRef = created.value;
        // A new Party is at revision 1; the rename answers the revision the archive must expect.
        const revision = yield* Ref.make(1);
        records.push({
          archive: Option.some(
            Ref.get(revision).pipe(
              Effect.flatMap((expectedRevision) =>
                governedAction({
                  audience: PARTY_REGISTRY,
                  candidate: { expectedRevision, partyRef, reason: reason(context) },
                  execute: partyCommand(archivePartyWithAuthorization),
                  idempotencyKey: idempotencyKey(context, `${step} archive`),
                  phase: STAFF_PHASE,
                  schema: ArchivePartyPayloadSchema,
                  session: context.session,
                  step: `${step} archive`,
                }),
              ),
            ),
          ),
          kind: 'party',
          marker,
          moduleId: 'party.registry',
          ordinal,
          rename: Option.some((renamed: string) =>
            isoNow.pipe(
              Effect.flatMap((renamedFrom) =>
                governedAction({
                  audience: PARTY_REGISTRY,
                  candidate: {
                    ...partyNames(candidate, renamed),
                    expectedRevision: 1,
                    partyRef,
                    provenanceMethod: 'manual',
                    provenanceSource: 'search-local harness',
                    validFrom: renamedFrom,
                  },
                  execute: partyCommand(updatePartyWithAuthorization),
                  idempotencyKey: idempotencyKey(context, `${step} rename`),
                  phase: STAFF_PHASE,
                  schema: UpdatePartyPayloadSchema,
                  session: context.session,
                  step: `${step} rename`,
                }),
              ),
              Effect.tap((updated) => Ref.set(revision, updated.revision)),
            ),
          ),
          resourceId: partyRef.resourceId,
          resourceType: partyRef.resourceType,
        });
      }
    }
    return records;
  });

const seedCategories = (context: SeedContext, offset: number) =>
  Effect.gen(function* categories() {
    const records: SearchableRecord[] = [];
    let parentRef: Option.Option<ReturnType<typeof catalogRef>> = Option.none();
    for (const [index, name] of REALISTIC_SEED.categories.entries()) {
      const ordinal = offset + index;
      const marker = recordMarker(context.token, ordinal);
      const step = `category ${String(index)}`;
      const created = yield* runStep(
        governedAction({
          audience: CATALOG,
          candidate: Option.match(parentRef, {
            onNone: () => ({ name: `${name} ${marker}`, reason: reason(context) }),
            onSome: (parent) => ({ name: `${name} ${marker}`, parentRef: parent, reason: reason(context) }),
          }),
          execute: executeCreateProductCategoryWithAuthorization,
          idempotencyKey: idempotencyKey(context, step),
          phase: PHASE,
          schema: CreateProductCategoryPayloadSchema,
          session: context.session,
          step,
        }),
        (result) => passed(PHASE, step, result.category.categoryRef.resourceId),
      );
      if (Option.isSome(created)) {
        const { categoryRef } = created.value.category;
        const revision = yield* Ref.make(created.value.category.revision);
        parentRef = Option.some(catalogRef(context, categoryRef.resourceType, categoryRef.resourceId));
        records.push({
          archive: Option.some(
            Ref.get(revision).pipe(
              Effect.flatMap((expectedRevision) =>
                governedAction({
                  audience: CATALOG,
                  candidate: { categoryRef, expectedRevision, reason: reason(context) },
                  execute: executeRetireProductCategoryWithAuthorization,
                  idempotencyKey: idempotencyKey(context, `${step} retire`),
                  phase: STAFF_PHASE,
                  schema: RetireProductCategoryPayloadSchema,
                  session: context.session,
                  step: `${step} retire`,
                }),
              ),
            ),
          ),
          kind: 'category',
          marker,
          moduleId: CATALOG_MODULE,
          ordinal,
          rename: Option.some((renamed: string) =>
            Ref.get(revision).pipe(
              Effect.flatMap((expectedRevision) =>
                governedAction({
                  audience: CATALOG,
                  candidate: { categoryRef, expectedRevision, name: `${name} ${renamed}`, reason: reason(context) },
                  execute: executeRenameProductCategoryWithAuthorization,
                  idempotencyKey: idempotencyKey(context, `${step} rename`),
                  phase: STAFF_PHASE,
                  schema: RenameProductCategoryPayloadSchema,
                  session: context.session,
                  step: `${step} rename`,
                }),
              ),
              Effect.tap((renamedCategory) => Ref.set(revision, renamedCategory.category.revision)),
            ),
          ),
          resourceId: categoryRef.resourceId,
          resourceType: categoryRef.resourceType,
        });
      }
    }
    return records;
  });

/** Creates one Product with long localized facts in every seed locale; returns its ref and initial Variant id. */
export const createProduct = (context: SeedContext, step: string, name: string, seed: number) =>
  Effect.gen(function* product() {
    const created = yield* governedAction({
      audience: CATALOG,
      candidate: {
        classification: { kind: 'INDEPENDENT_PRODUCT' },
        description: longText('cs-CZ', seed, 1000),
        name,
        reason: reason(context),
      },
      execute: executeCreateProductWithAuthorization,
      idempotencyKey: idempotencyKey(context, step),
      phase: PHASE,
      schema: CreateProductPayloadSchema,
      session: context.session,
      step,
    });
    const { productRef } = created.product;
    for (const locale of SEED_LOCALES) {
      yield* governedAction({
        audience: CATALOG,
        candidate: {
          evidenceRefs: [`search-local:${context.runId}`],
          expectedRevision: 0,
          facts: { description: longText(locale, seed, 4000), name: `${name} ${longText(locale, seed, 120)}` },
          locale,
          productRef,
          reason: reason(context),
        },
        execute: executeSetProductLocalizedFactsWithAuthorization,
        idempotencyKey: idempotencyKey(context, `${step} facts ${locale}`),
        phase: PHASE,
        schema: SetProductLocalizedFactsPayloadSchema,
        session: context.session,
        step: `${step} facts ${locale}`,
      });
    }
    return { productRef, revision: created.product.revision, variantId: created.variantId };
  });

const seedProducts = (context: SeedContext, offset: number, categoryIds: readonly string[]) =>
  Effect.gen(function* products() {
    const records: SearchableRecord[] = [];
    const storefront: StorefrontProductSeed[] = [];
    const probes: StorefrontRenameProbe[] = [];
    for (const [index, name] of REALISTIC_SEED.products.entries()) {
      const ordinal = offset + index;
      const marker = recordMarker(context.token, ordinal);
      const step = `product ${String(index)}`;
      const categoryId = categoryIds[index % Math.max(1, categoryIds.length)];
      const created = yield* runStep(
        Effect.gen(function* productWithCategory() {
          const product = yield* createProduct(context, step, `${name} ${marker}`, ordinal);
          const { productRef } = product;
          if (categoryId !== undefined) {
            yield* governedAction({
              audience: CATALOG,
              candidate: {
                categoryRef: catalogRef(context, 'commerce.catalog.product-category', categoryId),
                productRef,
                reason: reason(context),
              },
              execute: executeAddProductCategoryAssignmentWithAuthorization,
              idempotencyKey: idempotencyKey(context, `${step} category`),
              phase: PHASE,
              schema: AddProductCategoryAssignmentPayloadSchema,
              session: context.session,
              step: `${step} category`,
            });
          }
          return product;
        }),
        ({ productRef }) => passed(PHASE, step, productRef.resourceId),
      );
      if (Option.isSome(created)) {
        const { productRef, revision: createdRevision, variantId } = created.value;
        const revision = yield* Ref.make(createdRevision);
        storefront.push({ productId: productRef.resourceId, revision, step, variantId });
        const renamedMarker = recordMarker(context.token, ordinal, true);
        probes.push({
          marker,
          productId: productRef.resourceId,
          // The storefront language's facts carry the new marker; their first set was revision 0.
          rename: governedAction({
            audience: CATALOG,
            candidate: {
              evidenceRefs: [`search-local:${context.runId}`],
              expectedRevision: 1,
              facts: {
                description: longText('cs-CZ', ordinal, 4000),
                name: `${name} ${renamedMarker} ${longText('cs-CZ', ordinal, 120)}`,
              },
              locale: 'cs-CZ',
              productRef,
              reason: reason(context),
            },
            execute: executeSetProductLocalizedFactsWithAuthorization,
            idempotencyKey: idempotencyKey(context, `${step} storefront rename`),
            phase: PHASE,
            schema: SetProductLocalizedFactsPayloadSchema,
            session: context.session,
            step: `${step} storefront rename`,
          }),
          renamedMarker,
        });
        records.push({
          archive: Option.some(
            Ref.get(revision).pipe(
              Effect.flatMap((expectedRevision) =>
                governedAction({
                  audience: CATALOG,
                  candidate: { expectedRevision, productRef, reason: reason(context) },
                  execute: executeRetireProductWithAuthorization,
                  idempotencyKey: idempotencyKey(context, `${step} retire`),
                  phase: STAFF_PHASE,
                  schema: RetireProductPayloadSchema,
                  session: context.session,
                  step: `${step} retire`,
                }),
              ),
            ),
          ),
          kind: 'product',
          marker,
          moduleId: CATALOG_MODULE,
          ordinal,
          rename: Option.none(),
          resourceId: productRef.resourceId,
          resourceType: productRef.resourceType,
        });
      }
    }
    return { probe: Option.fromUndefinedOr(probes[0]), records, storefront };
  });

/** The four codes of one member: a SKU renamed once and a GTIN replaced once (current + historical of each). */
const seedMemberCodes = (context: SeedContext, member: number, variantId: string) =>
  Effect.gen(function* memberCodes() {
    const codes = worstCaseCodes(context.token, member, tokenSeed(context.token) % 10_000);
    const target = { kind: 'VARIANT', tenantId: context.session.tenantId, variantId };
    const evidenceRefs = [`search-local:${context.runId}`];
    const effectiveAt = yield* isoNow;
    const prefix = `worst-case member ${String(member)}`;
    yield* governedAction({
      audience: CATALOG,
      candidate: { code: codes.historicalSku, evidenceRefs, expectedRevision: 0, reason: reason(context), target },
      execute: executeAssignSkuWithAuthorization,
      idempotencyKey: idempotencyKey(context, `${prefix} sku`),
      phase: PHASE,
      schema: AssignSkuPayloadSchema,
      session: context.session,
      step: `${prefix} sku`,
    });
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        code: codes.currentSku,
        evidenceRefs,
        expectedRevision: 1,
        oldCode: codes.historicalSku,
        reason: reason(context),
        target,
      },
      execute: executeRenameSkuWithAuthorization,
      idempotencyKey: idempotencyKey(context, `${prefix} sku rename`),
      phase: PHASE,
      schema: RenameSkuPayloadSchema,
      session: context.session,
      step: `${prefix} sku rename`,
    });
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        attributionEvidenceRef: evidenceRefs[0],
        code: codes.historicalGtin,
        effectiveAt,
        expectedRevision: 0,
        reason: reason(context),
        target,
      },
      execute: executeConfirmGtinWithAuthorization,
      idempotencyKey: idempotencyKey(context, `${prefix} gtin`),
      phase: PHASE,
      schema: ConfirmGtinPayloadSchema,
      session: context.session,
      step: `${prefix} gtin`,
    });
    // A GTIN correction moves one code to another target; the member's current GTIN is a second confirmed code, and
    // the first one is retired, so it stays in the member's GTIN history and leaves search.
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        attributionEvidenceRef: evidenceRefs[0],
        code: codes.currentGtin,
        effectiveAt,
        expectedRevision: 0,
        reason: reason(context),
        target,
      },
      execute: executeConfirmGtinWithAuthorization,
      idempotencyKey: idempotencyKey(context, `${prefix} current gtin`),
      phase: PHASE,
      schema: ConfirmGtinPayloadSchema,
      session: context.session,
      step: `${prefix} current gtin`,
    });
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        attributionEvidenceRef: `search-local:${context.runId}:retired`,
        code: codes.historicalGtin,
        effectiveAt: yield* isoNow,
        expectedRevision: 1,
        previousTarget: target,
        reason: reason(context),
        supersededEvidenceRef: evidenceRefs[0],
      },
      execute: executeRetireGtinWithAuthorization,
      idempotencyKey: idempotencyKey(context, `${prefix} gtin retire`),
      phase: PHASE,
      schema: RetireGtinPayloadSchema,
      session: context.session,
      step: `${prefix} gtin retire`,
    });
  });

/**
 * The worst case: one Product with `worstCaseMembers` Variants (1,000 by default), each with long names in every
 * seed locale. The members are written one by one through the owner. Catalog assigns codes only to an ACTIVE Variant of
 * an ACTIVE Product, so the Product is then activated with its initial Variant, the one the storefront offers, and that
 * Variant gets its four codes. The outcome records the member count and the elapsed time.
 */
const seedWorstCase = (context: SeedContext) =>
  runStep(
    Effect.gen(function* worstCase() {
      const startedAt = yield* Clock.currentTimeMillis;
      const step = 'worst-case product';
      const { productRef, revision, variantId } = yield* createProduct(
        context,
        step,
        `Sada nářadí ${longText('cs-CZ', 3, 80)} ${context.token}`,
        3,
      );
      const evidenceRefs = [`search-local:${context.runId}`];
      for (let member = 0; member < context.worstCaseMembers; member += 1) {
        const memberVariantId = member === 0 ? variantId : yield* newId;
        const variantRef = catalogRef(context, 'commerce.catalog.variant', memberVariantId);
        if (member > 0) {
          yield* governedAction({
            audience: CATALOG,
            candidate: {
              classification: {
                affectsOpenSelection: true,
                evidenceRefs,
                kind: 'NEW_REALIZATION',
                newVariantRef: variantRef,
                productRef,
                reason: reason(context),
              },
              evidenceRefs,
              expectedProductRevision: 1,
              productRef,
              reason: reason(context),
              variantRef,
            },
            execute: executeCreateVariantWithAuthorization,
            idempotencyKey: idempotencyKey(context, `worst-case member ${String(member)}`),
            phase: PHASE,
            schema: CreateVariantPayloadSchema,
            session: context.session,
            step: `worst-case member ${String(member)}`,
          });
        }
        for (const locale of SEED_LOCALES) {
          yield* governedAction({
            audience: CATALOG,
            candidate: {
              evidenceRefs,
              expectedRevision: 0,
              facts: {
                description: longText(locale, member, 2000),
                name: `${longText(locale, member, 200)} ${String(member)}`,
              },
              locale,
              productRef,
              reason: reason(context),
              variantRef,
            },
            execute: executeSetVariantLocalizedFactsWithAuthorization,
            idempotencyKey: idempotencyKey(context, `worst-case member ${String(member)} facts ${locale}`),
            phase: PHASE,
            schema: SetVariantLocalizedFactsPayloadSchema,
            session: context.session,
            step: `worst-case member ${String(member)} facts ${locale}`,
          });
        }
      }
      const storefront = {
        productId: productRef.resourceId,
        revision: yield* Ref.make(revision),
        step,
        variantId,
      } satisfies StorefrontProductSeed;
      yield* activateProduct({ runId: context.runId, session: context.session }, storefront);
      yield* seedMemberCodes(context, 0, variantId);
      const endedAt = yield* Clock.currentTimeMillis;
      return { elapsedMs: endedAt - startedAt, productId: productRef.resourceId, storefront };
    }),
    ({ elapsedMs, productId }) =>
      passed(
        PHASE,
        'worst-case product',
        `${productId}: ${String(context.worstCaseMembers)} variants, 4 codes on the ACTIVE initial Variant, ${String(SEED_LOCALES.length)} locales in ${String(elapsedMs)} ms`,
      ),
  );

const seedProjects = (context: SeedContext, offset: number) =>
  Effect.gen(function* projects() {
    const records: SearchableRecord[] = [];
    for (const [index, name] of REALISTIC_SEED.projects.entries()) {
      const ordinal = offset + index;
      const marker = recordMarker(context.token, ordinal);
      const step = `project ${String(index)}`;
      const prefix = `${context.token.slice(2, 5)}${String.fromCodePoint(0x61 + index)}`.toUpperCase();
      const created = yield* runStep(
        governedAction({
          audience: 'projects',
          candidate: { name: `${name} ${marker}`, ownerPrincipalId: context.session.principalId, prefix },
          execute: executeCreateProjectWithAuthorization,
          idempotencyKey: idempotencyKey(context, step),
          phase: PHASE,
          schema: CreateProjectPayloadSchema,
          session: context.session,
          step,
        }),
        (project) => passed(PHASE, step, project.projectId),
      );
      if (Option.isSome(created)) {
        const { projectId } = created.value;
        records.push({
          archive: Option.some(
            governedAction({
              audience: 'projects',
              candidate: { projectId },
              execute: executeArchiveProjectWithAuthorization,
              idempotencyKey: idempotencyKey(context, `${step} archive`),
              phase: STAFF_PHASE,
              schema: ArchiveProjectPayloadSchema,
              session: context.session,
              step: `${step} archive`,
            }),
          ),
          kind: 'project',
          marker,
          moduleId: 'projects',
          ordinal,
          rename: Option.some((renamed: string) =>
            governedAction({
              audience: 'projects',
              candidate: { name: `${name} ${renamed}`, projectId },
              execute: executeUpdateProjectWithAuthorization,
              idempotencyKey: idempotencyKey(context, `${step} rename`),
              phase: STAFF_PHASE,
              schema: UpdateProjectPayloadSchema,
              session: context.session,
              step: `${step} rename`,
            }),
          ),
          resourceId: projectId,
          resourceType: 'projects.project',
        });
      }
    }
    return records;
  });

const seedContents = (context: SeedContext, offset: number) =>
  Effect.gen(function* contents() {
    const records: SearchableRecord[] = [];
    for (const [index, name] of REALISTIC_SEED.contents.entries()) {
      const ordinal = offset + index;
      const marker = recordMarker(context.token, ordinal);
      const step = `content ${String(index)}`;
      const created = yield* runStep(
        Effect.gen(function* publishedContent() {
          const content = yield* governedAction({
            audience: 'content',
            candidate: { internalName: `${name} ${marker}`, kind: 'ARTICLE' },
            execute: executeCreateContentWithAuthorization,
            idempotencyKey: idempotencyKey(context, step),
            phase: PHASE,
            schema: CreateContentPayloadSchema,
            session: context.session,
            step,
          });
          const variant = yield* governedAction({
            audience: 'content',
            candidate: { contentId: content.contentId, language: 'cs', scope: { channel: 'B2C', kind: 'CHANNEL' } },
            execute: executeCreateContentVariantWithAuthorization,
            idempotencyKey: idempotencyKey(context, `${step} variant`),
            phase: PHASE,
            schema: CreateContentVariantPayloadSchema,
            session: context.session,
            step: `${step} variant`,
          });
          const revision = yield* governedAction({
            audience: 'content',
            candidate: {
              contentId: content.contentId,
              document: {
                blocks: [
                  {
                    blockId: 'uvod',
                    spans: [{ text: longText('cs-CZ', ordinal, 2000), type: 'text' }],
                    type: 'paragraph',
                  },
                ],
                title: `${name} ${marker}`,
              },
              variantId: variant.variantId,
            },
            execute: executeSaveRevisionWithAuthorization,
            idempotencyKey: idempotencyKey(context, `${step} revision`),
            phase: PHASE,
            schema: SaveRevisionPayloadSchema,
            session: context.session,
            step: `${step} revision`,
          });
          yield* governedAction({
            audience: 'content',
            candidate: {
              contentId: content.contentId,
              expectedPublicationVersion: variant.publicationVersion,
              revisionId: revision.revisionId,
              variantId: variant.variantId,
            },
            execute: executePublishRevisionWithAuthorization,
            idempotencyKey: idempotencyKey(context, `${step} publish`),
            phase: PHASE,
            schema: PublishRevisionPayloadSchema,
            session: context.session,
            step: `${step} publish`,
          });
          return content;
        }),
        (content) => passed(PHASE, step, content.contentId),
      );
      if (Option.isSome(created)) {
        const { contentId, version } = created.value;
        records.push({
          // No Content is ever deleted or archived, so no owner Action takes its entry out of the corpus.
          archive: Option.none(),
          kind: 'content',
          marker,
          moduleId: 'commerce.content',
          ordinal,
          rename: Option.some((renamed: string) =>
            governedAction({
              audience: 'content',
              candidate: { contentId, expectedVersion: version, internalName: `${name} ${renamed}` },
              execute: executeRenameContentWithAuthorization,
              idempotencyKey: idempotencyKey(context, `${step} rename`),
              phase: STAFF_PHASE,
              schema: RenameContentPayloadSchema,
              session: context.session,
              step: `${step} rename`,
            }),
          ),
          resourceId: contentId,
          resourceType: 'commerce.content.content',
        });
      }
    }
    return records;
  });

/**
 * The Tenant's Price Group ledger head: a create must name it exactly, and every earlier run in the Tenant advanced it.
 */
const priceGroupCatalogHead = (context: SeedContext) =>
  Effect.gen(function* catalogHead() {
    const owner = yield* ownerCallContext(context.session, PHASE, PRICE_GROUP_STEP, PRICE_GROUP_OWNER);
    const head = yield* executePriceGroupCatalogHeadWithAuthorization(
      {},
      Redacted.value(owner.credential),
      yield* newId,
      { baseUrl: owner.baseUrl, compositionRevision: owner.compositionRevision },
    ).pipe(
      Effect.mapError((error) => ownerRefused(PHASE, PRICE_GROUP_STEP, PRICE_GROUP_OWNER, describeFailure(error))),
    );
    return head.catalogRevision;
  });

/**
 * The Payment Term, the Price Group and the Tax Rule of the run, each a searchable record whose title carries its
 * word and, where the owner publishes one, its retirement. Each is new in the Tenant on every run: the codes carry the
 * run token, the Payment Term's day count is the run's own (Payment Term Catalog refuses equal semantics), and the
 * Price Group names the ledger head it reads first.
 */
const seedGovernanceRecords = (context: SeedContext, offset: number) =>
  Effect.gen(function* governanceRecords() {
    const now = yield* isoNow;
    const code = context.token.toUpperCase();
    const records: SearchableRecord[] = [];
    const paymentTermMarker = recordMarker(context.token, offset);
    const paymentTermDays = 30 + tokenSeed(context.token);
    const paymentTerm = yield* runStep(
      governedAction({
        audience: 'payment-term-catalog',
        candidate: {
          activeFrom: now,
          code: `${code}_NET30`,
          description: longText('cs-CZ', 11, 2000),
          name: `Splatnost ${String(paymentTermDays)} dní ${paymentTermMarker}`,
          reason: reason(context),
          semantics: {
            calculationRuleVersion: 2,
            calendarRule: 'CALENDAR_DAYS',
            days: paymentTermDays,
            dueDateAnchor: 'INVOICE_ISSUE_DATE',
            kind: 'NET_DAYS',
          },
        },
        execute: executeCreatePaymentTermWithAuthorization,
        idempotencyKey: idempotencyKey(context, PAYMENT_TERM_STEP),
        phase: PHASE,
        schema: CreatePaymentTermPayloadSchema,
        session: context.session,
        step: PAYMENT_TERM_STEP,
      }),
      (result) => passed(PHASE, PAYMENT_TERM_STEP, result.paymentTermRef.resourceId),
    );
    if (Option.isSome(paymentTerm)) {
      const { metadataRevision, paymentTermRef } = paymentTerm.value;
      records.push({
        archive: Option.some(
          isoNow.pipe(
            Effect.flatMap((retiredAt) =>
              governedAction({
                audience: 'payment-term-catalog',
                candidate: {
                  affectedUseAssessment: {
                    currentCustomerEntitlementCount: 0,
                    evidenceReference: `search-local:${context.runId}`,
                    observedAt: retiredAt,
                    openPurchaseCount: 0,
                  },
                  affectedUseDisposition: { kind: 'REJECT_IF_IN_USE' },
                  effectiveAt: retiredAt,
                  expectedMetadataRevision: metadataRevision,
                  paymentTermRef,
                  reason: reason(context),
                },
                execute: executeRetirePaymentTermWithAuthorization,
                idempotencyKey: idempotencyKey(context, `${PAYMENT_TERM_STEP} retire`),
                phase: STAFF_PHASE,
                schema: RetirePaymentTermPayloadSchema,
                session: context.session,
                step: `${PAYMENT_TERM_STEP} retire`,
              }),
            ),
          ),
        ),
        kind: 'payment-term',
        marker: paymentTermMarker,
        moduleId: paymentTermRef.moduleId,
        ordinal: offset,
        rename: Option.none(),
        resourceId: paymentTermRef.resourceId,
        resourceType: paymentTermRef.resourceType,
      });
    }
    const priceGroupMarker = recordMarker(context.token, offset + 1);
    const priceGroup = yield* runStep(
      Effect.gen(function* createPriceGroup() {
        const expectedCatalogRevision = yield* priceGroupCatalogHead(context);
        return yield* governedAction({
          audience: PRICE_GROUP_OWNER,
          candidate: {
            businessCode: `${code}_VIP`,
            classificationPurpose: `Velkoobchodní zákazníci pro lokální test vyhledávání ${code}`,
            compatibilityContracts: [{ contractId: 'commerce.pricing.price-group', version: 1 }],
            description: longText('cs-CZ', 13, 1500),
            displayName: `VIP ${priceGroupMarker}`,
            effectiveFrom: yield* isoSoon,
            effectiveTo: null,
            expectedCatalogRevision,
            reason: reason(context),
          },
          execute: executeCreatePriceGroupWithAuthorization,
          idempotencyKey: idempotencyKey(context, PRICE_GROUP_STEP),
          phase: PHASE,
          schema: CreatePriceGroupPayloadSchema,
          session: context.session,
          step: PRICE_GROUP_STEP,
        });
      }),
      (result) =>
        passed(PHASE, PRICE_GROUP_STEP, 'acceptance' in result ? result.acceptance.priceGroupRef.resourceId : ''),
    );
    // A replayed creation answers no acceptance; a fresh run never replays, so it simply has no Price Group record.
    if (Option.isSome(priceGroup) && 'acceptance' in priceGroup.value) {
      const { acceptance } = priceGroup.value;
      records.push({
        archive: Option.some(
          isoSoon.pipe(
            Effect.flatMap((retiredAt) =>
              governedAction({
                audience: PRICE_GROUP_OWNER,
                candidate: {
                  effectiveAt: retiredAt,
                  expectedCurrent: {
                    catalogRevision: acceptance.acceptedCatalogRevision,
                    definitionRevisionId: acceptance.definitionRevisionId,
                    definitionRevisionNumber: acceptance.definitionRevisionNumber,
                    meaningFingerprint: acceptance.meaningFingerprint,
                    priceGroupRef: acceptance.priceGroupRef,
                  },
                  reason: reason(context),
                },
                execute: executeRetirePriceGroupWithAuthorization,
                idempotencyKey: idempotencyKey(context, `${PRICE_GROUP_STEP} retire`),
                phase: STAFF_PHASE,
                schema: RetirePriceGroupPayloadSchema,
                session: context.session,
                step: `${PRICE_GROUP_STEP} retire`,
              }),
            ),
          ),
        ),
        kind: 'price-group',
        marker: priceGroupMarker,
        moduleId: acceptance.priceGroupRef.moduleId,
        ordinal: offset + 1,
        rename: Option.none(),
        resourceId: acceptance.priceGroupRef.resourceId,
        resourceType: acceptance.priceGroupRef.resourceType,
      });
    }
    // The Tax Rule's title is its stable code, so the code is the record's word itself.
    const taxRuleMarker = recordMarker(context.token, offset + 2);
    const taxRule = yield* runStep(
      governedAction({
        audience: 'tax',
        candidate: {
          initialRevision: {
            compositionKind: 'EXCLUSIVE',
            effectiveFrom: now,
            jurisdiction: 'CZ_DOMESTIC',
            ratePercent: '21',
            taxClassificationCode: `standard-${context.token}`,
            treatmentCategory: 'TAXABLE',
          },
          meaningKind: 'VAT_RATE',
          provenanceRef: `search-local:${context.runId}`,
          reason: reason(context),
          stableCode: taxRuleMarker,
        },
        execute: executeCreateTaxRuleWithAuthorization,
        idempotencyKey: idempotencyKey(context, 'tax rule'),
        phase: PHASE,
        schema: CreateTaxRulePayloadSchema,
        session: context.session,
        step: 'tax rule',
      }),
      (result) => passed(PHASE, 'tax rule', result.taxRuleRef.resourceId),
    );
    if (Option.isSome(taxRule)) {
      const { taxRuleRef } = taxRule.value;
      records.push({
        // A Tax Rule is never archived: ending a revision keeps the rule and needs its basis fingerprint.
        archive: Option.none(),
        kind: 'tax-rule',
        marker: taxRuleMarker,
        moduleId: taxRuleRef.moduleId,
        ordinal: offset + 2,
        rename: Option.none(),
        resourceId: taxRuleRef.resourceId,
        resourceType: taxRuleRef.resourceType,
      });
    }
    return records;
  });

/** The market the storefront lane is built over. */
const seedCommerceFacts = (context: SeedContext) =>
  Effect.gen(function* commerceFacts() {
    const now = yield* isoNow;
    const code = context.token.toUpperCase();
    return yield* runStep(
      governedAction({
        audience: 'commerce-market-catalog',
        candidate: {
          channels: ['B2C'],
          effectivePeriod: { startsAt: now },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: `${code}_B2C`,
          marketId: yield* newId,
          purpose: `Local search harness market ${context.token}`,
          reason: reason(context),
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: context.legalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId: context.session.tenantId,
          },
          supportedLocales: ['cs-CZ'],
        },
        execute: executeCreateMarketWithAuthorization,
        idempotencyKey: idempotencyKey(context, 'market'),
        phase: PHASE,
        schema: CreateMarketPayloadSchema,
        session: context.session,
        step: 'market',
      }),
      ({ marketRef }) => passed(PHASE, 'market', marketRef.resourceId),
    );
  });

/** The ordinal of the first realistic Product: its record's marker and its title's position in `REALISTIC_SEED`. */
export const REALISTIC_PRODUCT_OFFSET = 20;

export const seedRun = (context: SeedContext) =>
  Effect.gen(function* seed() {
    const parties = yield* seedParties(context, 0);
    const categories = yield* seedCategories(context, 10);
    // The leaf Category takes no Product, so the archive check can retire it (a Category with assignments cannot be).
    const products = yield* seedProducts(
      context,
      REALISTIC_PRODUCT_OFFSET,
      categories.slice(0, -1).map(({ resourceId }) => resourceId),
    );
    const worstCase = yield* seedWorstCase(context);
    const projects = yield* seedProjects(context, 30);
    const contents = yield* seedContents(context, 40);
    const governance = yield* seedGovernanceRecords(context, 50);
    const market = yield* seedCommerceFacts(context);
    return {
      market,
      records: [...parties, ...categories, ...products.records, ...projects, ...contents, ...governance],
      renameProbe: products.probe,
      storefrontProducts: products.storefront,
      worstCase: worstCase.pipe(Option.map(({ storefront }) => storefront)),
      worstCaseProductId: worstCase.pipe(Option.map(({ productId }) => productId)),
    } satisfies SeedResult;
  });
