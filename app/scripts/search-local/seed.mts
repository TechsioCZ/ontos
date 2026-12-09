import { Clock, DateTime, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { CreateMarketPayloadSchema } from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import { executeCreateMarketWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/create-market-action-client.ts';
import { AddProductCategoryAssignmentPayloadSchema } from '../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { ConfirmGtinPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-gtin.ts';
import { CorrectGtinPayloadSchema } from '../../verticals/catalog/shared/actions/correct-gtin.ts';
import { CreateProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-category.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import { CreateVariantPayloadSchema } from '../../verticals/catalog/shared/actions/create-variant.ts';
import {
  SetProductLocalizedFactsPayloadSchema,
  SetVariantLocalizedFactsPayloadSchema,
} from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { RenameProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/rename-product-category.ts';
import { RenameSkuPayloadSchema } from '../../verticals/catalog/shared/actions/rename-sku.ts';
import { executeAddProductCategoryAssignmentWithAuthorization } from '../../verticals/catalog/src/api/add-product-category-assignment-action-client.ts';
import { executeAssignSkuWithAuthorization } from '../../verticals/catalog/src/api/assign-sku-action-client.ts';
import { executeConfirmGtinWithAuthorization } from '../../verticals/catalog/src/api/confirm-gtin-action-client.ts';
import { executeCorrectGtinWithAuthorization } from '../../verticals/catalog/src/api/correct-gtin-action-client.ts';
import { executeCreateProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/create-product-category-action-client.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeCreateVariantWithAuthorization } from '../../verticals/catalog/src/api/create-variant-action-client.ts';
import { executeRenameProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/rename-product-category-action-client.ts';
import { executeRenameSkuWithAuthorization } from '../../verticals/catalog/src/api/rename-sku-action-client.ts';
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
  CreatePartyPayloadSchema,
  UpdatePartyPayloadSchema,
} from '../../verticals/party-registry/shared/command-api.ts';
import {
  createPartyWithAuthorization,
  updatePartyWithAuthorization,
} from '../../verticals/party-registry/src/api/party-command-client.ts';
import { CreatePaymentTermPayloadSchema } from '../../verticals/payment-term-catalog/shared/actions/create-payment-term.ts';
import { executeCreatePaymentTermWithAuthorization } from '../../verticals/payment-term-catalog/src/api/create-payment-term-action-client.ts';
import { CreatePriceGroupPayloadSchema } from '../../verticals/price-group-catalog/shared/actions/create-price-group.ts';
import { executeCreatePriceGroupWithAuthorization } from '../../verticals/price-group-catalog/src/api/create-price-group-action-client.ts';
import { CreateProjectPayloadSchema } from '../../verticals/projects/shared/actions/create-project.ts';
import { UpdateProjectPayloadSchema } from '../../verticals/projects/shared/actions/update-project.ts';
import { executeCreateProjectWithAuthorization } from '../../verticals/projects/src/api/create-project-action-client.ts';
import { executeUpdateProjectWithAuthorization } from '../../verticals/projects/src/api/update-project-action-client.ts';
import { CreateTaxRulePayloadSchema } from '../../verticals/tax/shared/actions/tax-governance.ts';
import { executeCreateTaxRuleWithAuthorization } from '../../verticals/tax/src/api/create-tax-rule-action-client.ts';
import { missingCapability } from './capabilities.mts';
import type { SearchLocalCapabilityKey } from './capabilities.mts';
import { governedAction } from './owner-call.mts';
import type { GovernedActionOptions } from './owner-call.mts';
import { capabilityMissing, passed, stepFailed } from './outcomes.mts';
import { runStep } from './recorder.mts';
import type { HarnessStepError } from './outcomes.mts';
import { REALISTIC_SEED, SEED_LOCALES, longText, recordMarker, tokenSeed, worstCaseCodes } from './seed-data.mts';
import type { StaffSession } from './session.mts';

/*
 * Seeds one run through the owners' governed Actions, as the Local Tenant's owner: parties, categories, realistic
 * products, the worst-case Product, projects, content, a payment term, a price group, a tax rule and a market. Each
 * searchable record is returned with the word that finds it and, where the owner publishes a rename, the rename
 * itself, so the staff checks can prove the corpus changes with the owner's own commit.
 */

const PHASE = 'seed';
const CATALOG = 'catalog';
const CATALOG_MODULE = 'commerce.catalog';
const STAFF_PHASE = 'staff-search';
const PAYMENT_TERM_STEP = 'payment term';
const PRICE_GROUP_STEP = 'price group';

export type OwnerClientServices = HttpClient.HttpClient;

export interface SeedContext {
  readonly legalEntityId: string;
  readonly runId: string;
  readonly session: StaffSession;
  readonly token: string;
  readonly worstCaseMembers: number;
}

export const SearchableKindSchema = Schema.Literals(['category', 'content', 'party', 'product', 'project']);
export type SearchableKind = typeof SearchableKindSchema.Type;

export interface SearchableRecord {
  readonly kind: SearchableKind;
  readonly marker: string;
  readonly moduleId: string;
  readonly ordinal: number;
  /** Renames the record so that its title carries `marker` instead, through the owner's own Action. */
  readonly rename: Option.Option<(marker: string) => Effect.Effect<unknown, HarnessStepError, OwnerClientServices>>;
  readonly resourceId: string;
}

export interface SeedResult {
  readonly marketId: Option.Option<string>;
  readonly records: readonly SearchableRecord[];
  readonly worstCaseProductId: Option.Option<string>;
}

const idempotencyKey = (context: SeedContext, step: string) => `search-local:${context.runId}:${step}`.slice(0, 200);
const reason = (context: SeedContext) => `Local search harness run ${context.runId}`;
const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));

const catalogRef = (context: SeedContext, resourceType: string, resourceId: string) => ({
  moduleId: CATALOG_MODULE,
  resourceId,
  resourceType,
  tenantId: context.session.tenantId,
});

const reportMissing = (step: string, key: SearchLocalCapabilityKey) => {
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
          audience: 'party-registry',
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
        records.push({
          kind: 'party',
          marker,
          moduleId: 'party.registry',
          ordinal,
          rename: Option.some((renamed: string) =>
            isoNow.pipe(
              Effect.flatMap((renamedFrom) =>
                governedAction({
                  audience: 'party-registry',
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
            ),
          ),
          resourceId: partyRef.resourceId,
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
        const { categoryRef, revision } = created.value.category;
        parentRef = Option.some(catalogRef(context, categoryRef.resourceType, categoryRef.resourceId));
        records.push({
          kind: 'category',
          marker,
          moduleId: CATALOG_MODULE,
          ordinal,
          rename: Option.some((renamed: string) =>
            governedAction({
              audience: CATALOG,
              candidate: {
                categoryRef,
                expectedRevision: revision,
                name: `${name} ${renamed}`,
                reason: reason(context),
              },
              execute: executeRenameProductCategoryWithAuthorization,
              idempotencyKey: idempotencyKey(context, `${step} rename`),
              phase: STAFF_PHASE,
              schema: RenameProductCategoryPayloadSchema,
              session: context.session,
              step: `${step} rename`,
            }),
          ),
          resourceId: categoryRef.resourceId,
        });
      }
    }
    return records;
  });

/** Creates one Product with long localized facts in every seed locale; returns its ref and initial Variant id. */
const createProduct = (context: SeedContext, step: string, name: string, seed: number) =>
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
    return { productRef, variantId: created.variantId };
  });

const seedProducts = (context: SeedContext, offset: number, categoryIds: readonly string[]) =>
  Effect.gen(function* products() {
    const records: SearchableRecord[] = [];
    for (const [index, name] of REALISTIC_SEED.products.entries()) {
      const ordinal = offset + index;
      const marker = recordMarker(context.token, ordinal);
      const step = `product ${String(index)}`;
      const categoryId = categoryIds[index % Math.max(1, categoryIds.length)];
      const created = yield* runStep(
        Effect.gen(function* productWithCategory() {
          const { productRef } = yield* createProduct(context, step, `${name} ${marker}`, ordinal);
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
          return productRef;
        }),
        (productRef) => passed(PHASE, step, productRef.resourceId),
      );
      if (Option.isSome(created)) {
        records.push({
          kind: 'product',
          marker,
          moduleId: CATALOG_MODULE,
          ordinal,
          rename: Option.none(),
          resourceId: created.value.resourceId,
        });
      }
    }
    return records;
  });

/** The four codes of one member: a SKU renamed once and a GTIN corrected once (current + historical of each). */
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
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        attributionEvidenceRef: evidenceRefs[0],
        code: codes.currentGtin,
        effectiveAt,
        expectedRevision: 1,
        previousTarget: target,
        reason: reason(context),
        supersededEvidenceRef: `search-local:${context.runId}:superseded`,
        target,
      },
      execute: executeCorrectGtinWithAuthorization,
      idempotencyKey: idempotencyKey(context, `${prefix} gtin correct`),
      phase: PHASE,
      schema: CorrectGtinPayloadSchema,
      session: context.session,
      step: `${prefix} gtin correct`,
    });
  });

/**
 * The worst case: one Product with `worstCaseMembers` Variants (1,000 by default), each with long names in every
 * seed locale and four codes, so the Product carries 4,000 codes. The members are written one by one through the
 * owner; the outcome records the member count, the code count and the elapsed time.
 */
const seedWorstCase = (context: SeedContext) =>
  runStep(
    Effect.gen(function* worstCase() {
      const startedAt = yield* Clock.currentTimeMillis;
      const step = 'worst-case product';
      const { productRef, variantId } = yield* createProduct(
        context,
        step,
        `Sada nářadí ${longText('cs-CZ', 3, 160)} ${context.token}`,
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
        yield* seedMemberCodes(context, member, memberVariantId);
      }
      const endedAt = yield* Clock.currentTimeMillis;
      return { elapsedMs: endedAt - startedAt, productId: productRef.resourceId };
    }),
    ({ elapsedMs, productId }) =>
      passed(
        PHASE,
        'worst-case product',
        `${productId}: ${String(context.worstCaseMembers)} variants, ${String(context.worstCaseMembers * 4)} codes, ${String(SEED_LOCALES.length)} locales in ${String(elapsedMs)} ms`,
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
        });
      }
    }
    return records;
  });

/** Payment term, price group, tax rule and market: the commerce facts a storefront lane is built over. */
const seedCommerceFacts = (context: SeedContext) =>
  Effect.gen(function* commerceFacts() {
    const now = yield* isoNow;
    const code = context.token.toUpperCase();
    yield* runStep(
      governedAction({
        audience: 'payment-term-catalog',
        candidate: {
          activeFrom: now,
          code: `${code}_NET30`,
          description: longText('cs-CZ', 11, 2000),
          name: `Splatnost 30 dní ${context.token}`,
          reason: reason(context),
          semantics: {
            calculationRuleVersion: 2,
            calendarRule: 'CALENDAR_DAYS',
            days: 30,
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
    yield* runStep(
      governedAction({
        audience: 'price-group-catalog',
        candidate: {
          businessCode: `${code}_VIP`,
          classificationPurpose: 'Velkoobchodní zákazníci pro lokální test vyhledávání',
          compatibilityContracts: [{ contractId: 'commerce.pricing.price-group', version: 1 }],
          description: longText('cs-CZ', 13, 1500),
          displayName: `VIP ${context.token}`,
          effectiveFrom: now,
          effectiveTo: null,
          expectedCatalogRevision: 0,
          reason: reason(context),
        },
        execute: executeCreatePriceGroupWithAuthorization,
        idempotencyKey: idempotencyKey(context, PRICE_GROUP_STEP),
        phase: PHASE,
        schema: CreatePriceGroupPayloadSchema,
        session: context.session,
        step: PRICE_GROUP_STEP,
      }),
      () => passed(PHASE, PRICE_GROUP_STEP),
    );
    yield* runStep(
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
          stableCode: `vat-${context.token}`,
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
    const marketId = yield* newId;
    return yield* runStep(
      governedAction({
        audience: 'commerce-market-catalog',
        candidate: {
          channels: ['B2C'],
          effectivePeriod: { startsAt: now },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: `${code}_B2C`,
          marketId,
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
      }).pipe(Effect.as(marketId)),
      (id) => passed(PHASE, 'market', id),
    );
  });

export const seedRun = (context: SeedContext) =>
  Effect.gen(function* seed() {
    yield* reportMissing('fresh tenant', 'freshTenant');
    yield* reportMissing('activate contributing modules', 'moduleActivation');
    const parties = yield* seedParties(context, 0);
    const categories = yield* seedCategories(context, 10);
    const products = yield* seedProducts(
      context,
      20,
      categories.map(({ resourceId }) => resourceId),
    );
    const worstCase = yield* seedWorstCase(context);
    const projects = yield* seedProjects(context, 30);
    const contents = yield* seedContents(context, 40);
    const marketId = yield* seedCommerceFacts(context);
    yield* reportMissing('storefront application', 'storefrontApplication');
    yield* reportMissing('storefront assortment', 'assortmentPublication');
    return {
      marketId,
      records: [...parties, ...categories, ...products, ...projects, ...contents],
      worstCaseProductId: worstCase.pipe(Option.map(({ productId }) => productId)),
    } satisfies SeedResult;
  });
