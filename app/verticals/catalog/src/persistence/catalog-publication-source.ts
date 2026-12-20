/*
 * What the Catalog says is for sale and what it is, for a publisher of public offers (D27, #1722, #1729, #1730).
 *
 * Validity is never decided here: every candidate is judged by the Selection current-basis rules. What they do not
 * confirm is not for sale: a Catalog record that is unfinished keeps out its own Selection and no other, while a failed
 * read fails the whole answer. A Product Configuration is never enumerated. A fact the Catalog does not hold is left
 * out. Every answer is bound to the basis read before it and verified after it, so a concurrent change answers
 * `restart` and never a mixed page.
 */
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Match, Option, Result, Schema } from 'effect';
import { getSomes } from 'effect/Array';

import { CatalogDefinitionOriginSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type {
  CatalogPublicationBasis,
  CatalogPublicationCategoryAssignment,
  CatalogPublicationCursor,
  CatalogPublicationFacts,
  CatalogPublicationOffer,
  CatalogPublicationPosition,
  CatalogPublicationQuantityBasis,
  CatalogPublicationSelection,
  CatalogPublicationSelectionMeaning,
  CatalogPublicationSourceRequest,
  CatalogPublicationSourceResponse,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import { validateGtin } from '../../shared/domain/commercial-code.ts';
import { normalizePurchaseQuantity } from '../../shared/domain/purchase-quantity.ts';
import {
  packageContentRevisions,
  packageDefinitions,
  packageUnitDivisibility,
  productCategories,
  productConfigurationDefinitionRevisions,
  productUnitRuleRevisions,
  productUnits,
  productVariants,
  products,
  publicationSourceEpochs,
  setCompositionRevisions,
  setCompositions,
  variantUnitDivisibility,
} from '../database/schema.ts';
import { readPackageOptionName } from './package-option-name-persistence.ts';
import { brandReadsForScope } from './brand-reads.ts';
import { catalogMediaReadsForScope } from './catalog-media-reads.ts';
import { catalogSearchCodeStatements } from './catalog-search-code-facts.ts';
import type { CatalogSearchCodeRow, CatalogSearchSkuRow } from './catalog-search-code-facts.ts';
import { captureCatalogSearchReadInstant } from './catalog-search-currentness.ts';
import { catalogSelectionCurrentBasisForScope } from './catalog-selection-current-basis.ts';
import { loadCatalogSelectionRows } from './catalog-selection-rows-load.ts';
import { categoryClassificationPersistenceForScope } from './category-classification-persistence.ts';
import { hiddenCategorySubtree } from './hidden-categories.ts';
import { localizedFactsReadsForScope } from './localized-facts-reads.ts';
import { resolveEffectiveRevision } from './package-persistence.ts';
import { productConfigurationPersistenceForScope } from './product-configuration-persistence.ts';
import { setCompositionPersistenceForScope } from './set-composition-persistence.ts';
import { readVariantItemCondition } from './variant-text-attribute.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export class CatalogPublicationSourceUnavailable extends Schema.TaggedError<CatalogPublicationSourceUnavailable>()(
  'CatalogPublicationSourceUnavailable',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}

const unavailable = <Cause>(cause: Cause) => new CatalogPublicationSourceUnavailable({ cause });

const MODULE_ID = 'commerce.catalog';
const ACTIVE = 'ACTIVE';
/** The purpose whose basis needs no classification: a Product without a Category is still for sale. */
const PURPOSE = 'AVAILABILITY_ELIGIBILITY';

/*
 * The ids this read issues for one immutable revision. Catalog numbers its revisions; a publisher's identity needs one
 * opaque id for "this content of this record", so it is derived from both and resolved back only among the revisions of
 * the Product or Variant the request names.
 */
/** The id the Catalog gives one content revision, which names that exact pack, set or configuration meaning. */
export const revisionRecordId = (kind: 'configuration' | 'package' | 'set', recordId: SQL, revision: SQL) => {
  const scheme = `${kind}:`;
  // A digest is shaped as a UUIDv8, the version RFC 9562 leaves to the issuer.
  return sql<string>`overlay(overlay(md5(${scheme}::text || ${recordId}::text || ':' || ${revision}::text)
    placing '8' from 13) placing '8' from 17)::uuid::text`;
};

const ref = <ResourceType extends string>(resourceType: ResourceType, resourceId: string, tenantId: string) => ({
  moduleId: MODULE_ID,
  resourceId,
  resourceType,
  tenantId,
});

type Snapshot = CatalogPublicationPosition &
  Pick<Extract<CatalogPublicationSourceResponse, { readonly kind: 'restart' }>, 'observedAt'>;

/** The one spelling of an instant here, to the microsecond, so text order is time order. */
const utcSpelling = (edge: SQL) =>
  sql<string | null>`to_char(${edge} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const readPosition = Effect.fn('CatalogPublicationSource.position')(function* readPosition(
  transaction: ScopedTransaction,
  tenantId: string,
  at: DateTime.Utc,
) {
  const millisecondSpelling = DateTime.formatIso(at);
  const instant = sql`${millisecondSpelling}::timestamptz`;
  const rows = yield* transaction
    .select({
      discoveryEpoch: sql<string>`basis.epoch::text`,
      discoveryIncarnation: sql<string>`basis.incarnation::text`,
      publicationEpoch: sql<string>`coalesce(${publicationSourceEpochs.epoch}, 0)::text`,
      validUntil: utcSpelling(sql`least(
        "catalog"."search_source_next_boundary"(${tenantId}::uuid, ${instant}),
        (select min(edge) from (
          select ${setCompositionRevisions.effectiveFrom} as edge from ${setCompositionRevisions}
            where ${setCompositionRevisions.tenantId} = ${tenantId}::uuid
          union all select ${setCompositionRevisions.effectiveTo} from ${setCompositionRevisions}
            where ${setCompositionRevisions.tenantId} = ${tenantId}::uuid
          union all select ${productConfigurationDefinitionRevisions.effectiveFrom}
            from ${productConfigurationDefinitionRevisions}
            where ${productConfigurationDefinitionRevisions.tenantId} = ${tenantId}::uuid
          union all select ${productConfigurationDefinitionRevisions.effectiveTo}
            from ${productConfigurationDefinitionRevisions}
            where ${productConfigurationDefinitionRevisions.tenantId} = ${tenantId}::uuid
        ) as edges where edge > ${instant}))`),
    })
    .from(sql`"catalog"."search_source_basis"() as basis`)
    .leftJoin(publicationSourceEpochs, eq(publicationSourceEpochs.tenantId, tenantId))
    .pipe(Effect.mapError(unavailable));
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    return yield* new CatalogPublicationSourceUnavailable({});
  }
  const { validUntil, ...epochs } = row;
  const observedAt = `${millisecondSpelling.slice(0, -1)}000Z`;
  const snapshot: Snapshot = { basis: { ...epochs, tenantId }, observedAt };
  return validUntil === null ? snapshot : { ...snapshot, validUntil };
});

const sameBasis = (left: CatalogPublicationBasis, right: CatalogPublicationBasis): boolean =>
  left.tenantId === right.tenantId &&
  left.discoveryIncarnation === right.discoveryIncarnation &&
  left.discoveryEpoch === right.discoveryEpoch &&
  left.publicationEpoch === right.publicationEpoch;

const passed = (validUntil: string | undefined, observedAt: string): boolean =>
  validUntil !== undefined && validUntil <= observedAt;

interface Reading {
  readonly at: DateTime.Utc;
  readonly scope: OperationalScope;
  readonly transaction: ScopedTransaction;
}

/* ---------------------------------------------------------------------------------------------- judging candidates */

interface Candidate {
  readonly offer: CatalogPublicationSelection;
  readonly selection: CatalogSelection;
}

type Judged =
  | { readonly kind: 'NOT_ESTABLISHED' | 'NOT_SELLABLE' | 'UNIT_NOT_AVAILABLE' }
  | {
      readonly kind: 'SELLABLE';
      readonly offer: CatalogPublicationOffer;
      readonly quantityBasis: CatalogPublicationQuantityBasis;
    };

/**
 * The smallest quantity of the Unit that is one or more and a whole number of its steps. An indivisible target has one
 * only where that quantity is whole.
 */
const smallestQuantity = (
  tenantId: string,
  unitId: string,
  { divisible, targetId }: { readonly divisible: boolean; readonly targetId: string },
  step: string,
  revision: number,
) => {
  const result = normalizePurchaseQuantity(
    { amount: '1', divisible: true, targetId, tenantId, unitId },
    { revision, rounding: 'UP', step, tenantId, unitId },
    'PREPARE',
  );
  return result.status === 'VALID' && (divisible || !result.resulting.includes('.'))
    ? Option.some(result.resulting)
    : Option.none<string>();
};

/** The sold thing whose Unit and divisibility apply: the Package Option, else the Variant. */
const targetOf = ({ packageOption, variantRef }: CatalogSelection): string =>
  packageOption?.optionRef.resourceId ?? variantRef.resourceId;

/** Whether each of these targets may be split; a target nobody has given a Unit is absent. */
const readDivisibility = Effect.fn('CatalogPublicationSource.divisibility')(function* readDivisibility(
  { scope: { tenantId }, transaction }: Reading,
  candidates: readonly Candidate[],
) {
  if (candidates.length === 0) {
    return new Map<string, boolean>();
  }
  const targets = candidates.map(({ selection }) => targetOf(selection));
  const [variants, packages] = yield* Effect.all(
    [
      transaction
        .select({ divisible: variantUnitDivisibility.divisible, targetId: variantUnitDivisibility.variantId })
        .from(variantUnitDivisibility)
        .where(and(eq(variantUnitDivisibility.tenantId, tenantId), inArray(variantUnitDivisibility.variantId, targets)))
        .pipe(Effect.mapError(unavailable)),
      transaction
        .select({
          divisible: packageUnitDivisibility.divisible,
          targetId: packageUnitDivisibility.packageDefinitionId,
        })
        .from(packageUnitDivisibility)
        .where(
          and(
            eq(packageUnitDivisibility.tenantId, tenantId),
            inArray(packageUnitDivisibility.packageDefinitionId, targets),
          ),
        )
        .pipe(Effect.mapError(unavailable)),
    ],
    { concurrency: 1 },
  );
  return new Map([...variants, ...packages].map(({ divisible, targetId }) => [targetId, divisible]));
});

const unitRuleOf = (facts: CatalogSelectionCurrentFacts) =>
  facts.basis.find((fact) => fact.role === 'UNIT_RULE' && fact.subject === undefined)?.source;

const readUnits = Effect.fn('CatalogPublicationSource.units')(function* readUnits(
  { scope: { tenantId }, transaction }: Reading,
  unitIds: readonly string[],
) {
  if (unitIds.length === 0) {
    return { codes: new Map<string, string>(), steps: new Map<string, string>() };
  }
  const [units, rules] = yield* Effect.all(
    [
      transaction
        .select({ code: productUnits.code, unitId: productUnits.unitId })
        .from(productUnits)
        .where(and(eq(productUnits.tenantId, tenantId), inArray(productUnits.unitId, [...unitIds])))
        .pipe(Effect.mapError(unavailable)),
      transaction
        .select({
          revision: productUnitRuleRevisions.revision,
          step: productUnitRuleRevisions.step,
          unitId: productUnitRuleRevisions.unitId,
        })
        .from(productUnitRuleRevisions)
        .where(
          and(eq(productUnitRuleRevisions.tenantId, tenantId), inArray(productUnitRuleRevisions.unitId, [...unitIds])),
        )
        .pipe(Effect.mapError(unavailable)),
    ],
    { concurrency: 1 },
  );
  return {
    codes: new Map(units.map(({ code, unitId }) => [unitId, code])),
    steps: new Map(rules.map(({ revision, step, unitId }) => [`${unitId}:${revision}`, step])),
  };
});

const judge = Effect.fn('CatalogPublicationSource.judge')(function* judge(
  reading: Reading,
  candidates: readonly Candidate[],
) {
  const { scope, transaction } = reading;
  const requests = candidates.map(({ selection }) => ({ purpose: PURPOSE, selection }));
  const rows = yield* loadCatalogSelectionRows(transaction, scope, requests).pipe(Effect.mapError(unavailable));
  const rules = catalogSelectionCurrentBasisForScope(transaction, scope, rows);
  const assessed = yield* Effect.forEach(
    requests,
    (request) => rules.read(request).pipe(Effect.mapError(unavailable)),
    { concurrency: 1 },
  );
  const unitIds = [
    ...new Set(
      assessed.flatMap((facts) => {
        const rule = unitRuleOf(facts);
        return rule === undefined ? [] : [rule.resourceRef.resourceId];
      }),
    ),
  ];
  const [units, divisibility] = yield* Effect.all(
    [readUnits(reading, unitIds), readDivisibility(reading, candidates)],
    { concurrency: 1 },
  );
  return candidates.map((candidate, index): Judged => {
    const facts = assessed[index];
    if (facts?.status === 'INVALID') {
      return { kind: 'NOT_SELLABLE' };
    }
    const targetId = targetOf(candidate.selection);
    const divisible = divisibility.get(targetId);
    if (divisible === undefined) {
      return { kind: 'UNIT_NOT_AVAILABLE' };
    }
    if (facts?.status !== 'OBSERVED' || !facts.dependentFactsComplete) {
      return { kind: 'NOT_ESTABLISHED' };
    }
    const rule = unitRuleOf(facts);
    const unitId = rule?.resourceRef.resourceId;
    const code = unitId === undefined ? undefined : units.codes.get(unitId);
    const step = rule === undefined ? undefined : units.steps.get(`${rule.resourceRef.resourceId}:${rule.revision}`);
    if (rule === undefined || unitId === undefined || code === undefined || step === undefined) {
      return { kind: 'UNIT_NOT_AVAILABLE' };
    }
    const amount = smallestQuantity(scope.tenantId, unitId, { divisible, targetId }, step, rule.revision);
    if (Option.isNone(amount)) {
      return { kind: 'UNIT_NOT_AVAILABLE' };
    }
    const offer = { ...candidate.offer, quantity: { amount: amount.value, unit: code } };
    const basis = { divisible, step, unitId, unitRuleRevision: rule.revision };
    const { packageOption } = candidate.selection;
    return {
      kind: 'SELLABLE',
      offer,
      quantityBasis: packageOption === undefined ? basis : { ...basis, packageDefinitionId: targetId },
    };
  });
});

/* ------------------------------------------------------------------------------------------------------- listing */

interface VariantKey {
  readonly productId: string;
  readonly variantId: string;
}

const readVariantPage = ({ scope: { tenantId }, transaction }: Reading, after: VariantKey | undefined, limit: number) =>
  transaction
    .select({ productId: productVariants.productId, variantId: productVariants.variantId })
    .from(productVariants)
    .innerJoin(
      products,
      and(eq(products.tenantId, productVariants.tenantId), eq(products.productId, productVariants.productId)),
    )
    .where(
      and(
        eq(productVariants.tenantId, tenantId),
        eq(productVariants.lifecycleState, ACTIVE),
        eq(products.lifecycleState, ACTIVE),
        after === undefined
          ? undefined
          : or(
              gt(productVariants.productId, after.productId),
              and(eq(productVariants.productId, after.productId), gt(productVariants.variantId, after.variantId)),
            ),
      ),
    )
    .orderBy(asc(productVariants.productId), asc(productVariants.variantId))
    .limit(limit)
    .pipe(Effect.mapError(unavailable));

/** The selectable Package Options of these Variants with their effective content and the id of that content. */
const readPackageOptions = Effect.fn('CatalogPublicationSource.packageOptions')(function* readPackageOptions(
  { at, scope: { tenantId }, transaction }: Reading,
  variantIds: readonly string[],
) {
  if (variantIds.length === 0) {
    return [];
  }
  const rows = yield* transaction
    .select({
      amount: packageContentRevisions.amount,
      definedBy: packageContentRevisions.definedBy,
      effectiveAt: packageContentRevisions.effectiveAt,
      identicalItemCount: packageContentRevisions.identicalItemCount,
      optionState: packageDefinitions.optionState,
      packageDefinitionId: packageDefinitions.packageDefinitionId,
      revision: packageContentRevisions.revision,
      revisionRecordId: revisionRecordId(
        'package',
        sql`${packageContentRevisions.packageDefinitionId}`,
        sql`${packageContentRevisions.revision}`,
      ),
      setCompositionResourceId: packageContentRevisions.setCompositionResourceId,
      setCompositionRevision: packageContentRevisions.setCompositionRevision,
      unitResourceId: packageContentRevisions.unitResourceId,
      variantId: packageDefinitions.variantId,
    })
    .from(packageDefinitions)
    .innerJoin(
      packageContentRevisions,
      and(
        eq(packageContentRevisions.tenantId, packageDefinitions.tenantId),
        eq(packageContentRevisions.packageDefinitionId, packageDefinitions.packageDefinitionId),
      ),
    )
    .where(
      and(
        eq(packageDefinitions.tenantId, tenantId),
        inArray(packageDefinitions.variantId, [...variantIds]),
        eq(packageDefinitions.lifecycleState, ACTIVE),
      ),
    )
    .orderBy(asc(packageDefinitions.packageDefinitionId), asc(packageContentRevisions.revision))
    .pipe(Effect.mapError(unavailable));
  const byDefinition = Map.groupBy(rows, (row) => row.packageDefinitionId);
  return [...byDefinition.values()].map((revisions) => {
    const effective = resolveEffectiveRevision(revisions, DateTime.toDateUtc(at));
    const content =
      'revision' in effective ? revisions.find(({ revision }) => revision === effective.revision) : undefined;
    return { content, optionState: revisions[0]?.optionState, revisions, variantId: revisions[0]?.variantId ?? '' };
  });
});

type PackageContent = NonNullable<Effect.Success<ReturnType<typeof readPackageOptions>>[number]['content']>;

/*
 * A Set's id names what it delivers, so a correction of its evidence keeps it (#1729 rules 5 and 7): it is the id of the
 * last revision up to this one that the Catalog did not record as an evidence correction.
 */
const materialSetRevision = sql`(select max(material.revision) from ${setCompositionRevisions} as material
  where material.tenant_id = ${setCompositionRevisions.tenantId}
    and material.composition_id = ${setCompositionRevisions.compositionId}
    and material.revision <= ${setCompositionRevisions.revision}
    and material.change_kind <> 'EVIDENCE_CORRECTION')`;

/** The revisions of the Set Compositions these Variants own, each with the id of its content. */
const readSetRevisions = ({ scope: { tenantId }, transaction }: Reading, variantIds: readonly string[]) =>
  variantIds.length === 0
    ? Effect.succeed([])
    : transaction
        .select({
          compositionId: setCompositions.compositionId,
          definedBy: setCompositionRevisions.definedBy,
          revision: setCompositionRevisions.revision,
          revisionRecordId: revisionRecordId('set', sql`${setCompositionRevisions.compositionId}`, materialSetRevision),
          variantId: setCompositions.variantId,
        })
        .from(setCompositions)
        .innerJoin(
          setCompositionRevisions,
          and(
            eq(setCompositionRevisions.tenantId, setCompositions.tenantId),
            eq(setCompositionRevisions.compositionId, setCompositions.compositionId),
          ),
        )
        .where(and(eq(setCompositions.tenantId, tenantId), inArray(setCompositions.variantId, [...variantIds])))
        .orderBy(asc(setCompositionRevisions.compositionId), asc(setCompositionRevisions.revision))
        .pipe(Effect.mapError(unavailable));

type SetRevisionRow = Effect.Success<ReturnType<typeof readSetRevisions>>[number];

/** An exact Selection before the owner's Schema has checked it. */
interface SelectionDraft {
  configuration?: object;
  packageOption?: object;
  readonly productRef: object;
  setComposition?: object;
  readonly variantRef: object;
}

const baseSelection = ({ productId, variantId }: VariantKey, tenantId: string): SelectionDraft => ({
  productRef: ref('commerce.catalog.product', productId, tenantId),
  variantRef: ref('commerce.catalog.variant', variantId, tenantId),
});

const decodeSelection = (selection: SelectionDraft) =>
  Schema.decodeUnknownEffect(CatalogSelectionSchema)(selection).pipe(Effect.mapError(unavailable));

const setRef = ({ compositionId, revision }: SetRevisionRow, tenantId: string) => ({
  resourceRef: ref('commerce.catalog.set-composition', compositionId, tenantId),
  revision,
});

/** The revision of one Composition that is Current now; none for a draft, a future or an ended one. */
const currentSetRevision = ({ at, scope, transaction }: Reading, compositionId: string) =>
  setCompositionPersistenceForScope(transaction, scope)
    .readCurrent({ at: DateTime.toDateUtc(at), compositionId })
    .pipe(Effect.map(Option.map(({ revision }) => revision.reference.revision)), Effect.mapError(unavailable));

/**
 * The package option and, where its content is bound to a Set, the pinned Composition revision of the candidate. None
 * while that Composition has no Current revision: there is nothing to sell yet.
 */
const packageCandidate = Effect.fn('CatalogPublicationSource.packageCandidate')(function* packageCandidate(
  reading: Reading,
  variant: VariantKey,
  content: PackageContent,
  sets: readonly SetRevisionRow[],
) {
  const { tenantId } = reading.scope;
  const optionRef = ref('commerce.catalog.package-definition', content.packageDefinitionId, tenantId);
  const bound = sets.find(
    (row) => row.compositionId === content.setCompositionResourceId && row.revision === content.setCompositionRevision,
  );
  const draft = baseSelection(variant, tenantId);
  draft.packageOption = { contentRevision: { resourceRef: optionRef, revision: content.revision }, optionRef };
  let offer: CatalogPublicationSelection = { ...variant, packageOptionRevisionId: content.revisionRecordId };
  if (bound !== undefined) {
    if (Option.isNone(yield* currentSetRevision(reading, bound.compositionId))) {
      return Option.none<Candidate>();
    }
    draft.setComposition = setRef(bound, tenantId);
    offer = { ...offer, setCompositionRevisionId: bound.revisionRecordId };
  }
  const selection = yield* decodeSelection(draft);
  return Option.some<Candidate>({ offer, selection });
});

/** The Variant itself, or its Current Set where it owns one; none while no revision of the Set is Current. */
const variantCandidate = Effect.fn('CatalogPublicationSource.variantCandidate')(function* variantCandidate(
  reading: Reading,
  variant: VariantKey,
  sets: readonly SetRevisionRow[],
) {
  const { tenantId } = reading.scope;
  const own = sets.filter((row) => row.variantId === variant.variantId);
  const [composition] = own;
  if (composition === undefined) {
    const selection = yield* decodeSelection(baseSelection(variant, tenantId));
    return Option.some<Candidate>({ offer: variant, selection });
  }
  const current = yield* currentSetRevision(reading, composition.compositionId);
  const pinned = own.find((row) => Option.contains(current, row.revision));
  if (pinned === undefined) {
    return Option.none<Candidate>();
  }
  const draft = baseSelection(variant, tenantId);
  draft.setComposition = setRef(pinned, tenantId);
  const selection = yield* decodeSelection(draft);
  return Option.some<Candidate>({
    offer: { ...variant, setCompositionRevisionId: pinned.revisionRecordId },
    selection,
  });
});

/** Every candidate of one page of Variants: the Variant or its Current Set, and each selectable Package Option. */
const candidatesOf = Effect.fn('CatalogPublicationSource.candidates')(function* candidatesOf(
  reading: Reading,
  variants: readonly VariantKey[],
) {
  const variantIds = variants.map(({ variantId }) => variantId);
  const [options, sets] = yield* Effect.all(
    [readPackageOptions(reading, variantIds), readSetRevisions(reading, variantIds)],
    { concurrency: 1 },
  );
  const perVariant = yield* Effect.forEach(
    variants,
    Effect.fn('CatalogPublicationSource.variantCandidates')(function* variantCandidates(variant: VariantKey) {
      const selectable = options.filter(
        (option) => option.variantId === variant.variantId && option.optionState === ACTIVE,
      );
      // An option without content effective now offers no pack yet.
      const packaged = yield* Effect.forEach(
        selectable,
        ({ content }) =>
          content === undefined
            ? Effect.succeed(Option.none<Candidate>())
            : packageCandidate(reading, variant, content, sets),
        { concurrency: 1 },
      );
      return getSomes([yield* variantCandidate(reading, variant, sets), ...packaged]);
    }),
    { concurrency: 1 },
  );
  return perVariant.flat();
});

/** The definition revisions of these Products, each with the id this read issues for it. */
const readDefinitionRevisions = ({ scope: { tenantId }, transaction }: Reading, productIds: readonly string[]) =>
  productIds.length === 0
    ? Effect.succeed([])
    : transaction
        .select({
          definitionId: productConfigurationDefinitionRevisions.definitionId,
          effectiveFrom: productConfigurationDefinitionRevisions.effectiveFrom,
          productId: productConfigurationDefinitionRevisions.productId,
          revision: productConfigurationDefinitionRevisions.revision,
          revisionRecordId: revisionRecordId(
            'configuration',
            sql`${productConfigurationDefinitionRevisions.definitionId}`,
            sql`${productConfigurationDefinitionRevisions.revision}`,
          ),
        })
        .from(productConfigurationDefinitionRevisions)
        .where(
          and(
            eq(productConfigurationDefinitionRevisions.tenantId, tenantId),
            inArray(productConfigurationDefinitionRevisions.productId, [...productIds]),
          ),
        )
        .orderBy(
          asc(productConfigurationDefinitionRevisions.definitionId),
          asc(productConfigurationDefinitionRevisions.revision),
        )
        .pipe(Effect.mapError(unavailable));

/** The row of one revision of one definition, with the id this read issues for it. */
const revisionOf = (
  revisions: Effect.Success<ReturnType<typeof readDefinitionRevisions>>,
  definitionId: string,
  revision: number | undefined,
) => revisions.find((row) => row.definitionId === definitionId && row.revision === revision);

/**
 * The Current revision of one definition. None also where its recorded facts can no longer be read, for instance after
 * a Unit it is pinned to was revised or retired: that concerns this definition only. A failed query still fails the read,
 * because its transaction is lost.
 */
const currentDefinition = (
  persistence: ReturnType<typeof productConfigurationPersistenceForScope>,
  input: { readonly at: Date; readonly definitionId: string; readonly productId: string },
) =>
  persistence
    .readCurrent(input)
    .pipe(Effect.catchTag('ProductConfigurationPersistenceUnavailable', () => Effect.succeedNone));

/** The Current definitions of these Products: what can be configured beside the listed Selections. */
const readConfigurable = Effect.fn('CatalogPublicationSource.configurable')(function* readConfigurable(
  reading: Reading,
  productIds: readonly string[],
) {
  const { at, scope, transaction } = reading;
  const revisions = yield* readDefinitionRevisions(reading, productIds);
  const persistence = productConfigurationPersistenceForScope(transaction, scope);
  const definitions = new Map(revisions.map((row) => [row.definitionId, row.productId]));
  const configurable = yield* Effect.forEach(
    [...definitions],
    ([definitionId, productId]) =>
      currentDefinition(persistence, { at: DateTime.toDateUtc(at), definitionId, productId }).pipe(
        Effect.map((current) => {
          const record = revisionOf(revisions, definitionId, Option.getOrUndefined(current)?.revision);
          return record === undefined ? [] : [{ definitionId, meaningRevisionId: record.revisionRecordId, productId }];
        }),
      ),
    { concurrency: 1 },
  );
  return configurable.flat();
});

const list = Effect.fn('CatalogPublicationSource.list')(function* list(
  reading: Reading,
  before: Snapshot,
  { cursor, limit }: { readonly cursor?: CatalogPublicationCursor | undefined; readonly limit: number },
) {
  const after =
    cursor === undefined ? undefined : { productId: cursor.afterProductId, variantId: cursor.afterVariantId };
  const rows = yield* readVariantPage(reading, after, limit + 1);
  const variants = rows.slice(0, limit);
  const candidates = yield* candidatesOf(reading, variants);
  const judged = yield* judge(reading, candidates);
  const entries: CatalogPublicationOffer[] = [];
  const unconfirmed: Extract<CatalogPublicationSourceResponse, { kind: 'page' }>['unconfirmed'][number][] = [];
  for (const [index, result] of judged.entries()) {
    const offer = candidates[index]?.offer;
    if (result.kind === 'SELLABLE') {
      entries.push(result.offer);
    } else if (result.kind !== 'NOT_SELLABLE' && offer !== undefined) {
      const { productId, variantId } = offer;
      unconfirmed.push({ productId, reason: result.kind, variantId });
    }
  }
  // Every Product of the page: one that needs a configuration has no listed Selection of its own.
  const configurable = yield* readConfigurable(reading, [...new Set(variants.map(({ productId }) => productId))]);
  const page = { ...before, configurable, entries, kind: 'page' as const, unconfirmed };
  const last = variants.at(-1);
  if (rows.length <= limit || last === undefined) {
    return page;
  }
  const next: CatalogPublicationCursor = {
    afterProductId: last.productId,
    afterVariantId: last.variantId,
    basis: before.basis,
  };
  return { ...page, next: before.validUntil === undefined ? next : { ...next, validUntil: before.validUntil } };
});

/* -------------------------------------------------------------------------------------------- one named Selection */

interface Resolved extends Candidate {
  readonly configurationRevisionId?: string | undefined;
  readonly packageContent?: PackageContent | undefined;
  readonly setRevision?: SetRevisionRow | undefined;
}

const refused = <Kind extends 'indeterminate' | 'not_found' | 'not_sellable'>(kind: Kind) => ({
  kind,
  resolved: Option.none<Resolved>(),
});

const readActiveVariant = (reading: Reading, { productId, variantId }: VariantKey) =>
  reading.transaction
    .select({ variantId: productVariants.variantId })
    .from(productVariants)
    .where(
      and(
        eq(productVariants.tenantId, reading.scope.tenantId),
        eq(productVariants.productId, productId),
        eq(productVariants.variantId, variantId),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));

type DefinitionRevision = Option.Option.Value<
  Effect.Success<ReturnType<ReturnType<typeof productConfigurationPersistenceForScope>['readCurrent']>>
>;

/** What one revision states a chosen value means; nothing when it does not offer the choice or the option. */
const statedAs = (
  { choices, units }: DefinitionRevision,
  { choiceKey, value }: NonNullable<CatalogPublicationSelection['configuration']>['choices'][number],
) => {
  const choice = choices.find((candidate) => candidate.choiceKey === choiceKey);
  const option = choice?.options?.find(({ optionKey }) => optionKey === value);
  const unit = units.find((candidate) => candidate.ref.resourceId === choice?.unitId);
  if (choice === undefined || (choice.kind === 'SINGLE_CHOICE' ? option === undefined : unit === undefined)) {
    return [];
  }
  return [choice.kind, choice.meaning, choice.unitId, option?.meaning, unit?.revision];
};

/** Every chosen choice, option and Unit is stated with the same meaning by both revisions. */
const sameMeaning = (
  named: DefinitionRevision,
  current: DefinitionRevision,
  choices: NonNullable<CatalogPublicationSelection['configuration']>['choices'],
): boolean =>
  choices.every((chosen) => {
    const before = statedAs(named, chosen);
    const after = statedAs(current, chosen);
    return before.length > 0 && before.length === after.length && before.every((part, index) => part === after[index]);
  });

/**
 * The exact Catalog Selection a configured publication Selection names, judged against the Current definition. A
 * Selection stated under an earlier revision is that same Selection only while its choices mean what they meant then;
 * otherwise it is left undecided rather than translated.
 */
const resolveConfiguration = Effect.fn('CatalogPublicationSource.resolveConfiguration')(function* resolveConfiguration(
  { at, scope, transaction }: Reading,
  { configuration, productId }: CatalogPublicationSelection,
  variant: SelectionDraft,
) {
  if (configuration === undefined) {
    return { kind: 'resolved' as const, value: Option.none<{ readonly id: string; readonly selected: object }>() };
  }
  const { tenantId } = scope;
  const revisions = yield* readDefinitionRevisions({ at, scope, transaction }, [productId]);
  const named = revisions.find((row) => row.revisionRecordId === configuration.meaningRevisionId);
  if (named === undefined) {
    return { kind: 'not_found' as const };
  }
  const persistence = productConfigurationPersistenceForScope(transaction, scope);
  const read = (instant: Date) =>
    currentDefinition(persistence, { at: instant, definitionId: named.definitionId, productId });
  const current = yield* at.pipe(DateTime.toDateUtc, read);
  // No definition is in force: nothing can be configured under it now.
  if (Option.isNone(current)) {
    return { kind: 'not_sellable' as const };
  }
  const currentRecord = revisionOf(revisions, named.definitionId, current.value.revision);
  if (currentRecord === undefined) {
    return { kind: 'indeterminate' as const };
  }
  if (currentRecord !== named) {
    const stated = yield* read(named.effectiveFrom);
    if (
      Option.isNone(stated) ||
      stated.value.revision !== named.revision ||
      !sameMeaning(stated.value, current.value, configuration.choices)
    ) {
      return { kind: 'indeterminate' as const };
    }
  }
  const choices = configuration.choices.map(({ choiceKey, unitId, value }) => {
    const unit = current.value.units.find((candidate) => candidate.ref.resourceId === unitId);
    return {
      complete: unitId === undefined || unit !== undefined,
      selected:
        unit === undefined
          ? { choiceKey, value }
          : { choiceKey, unit: { resourceRef: unit.ref, revision: unit.revision }, value },
    };
  });
  if (!choices.every(({ complete }) => complete)) {
    return { kind: 'not_sellable' as const };
  }
  return {
    kind: 'resolved' as const,
    value: Option.some({
      id: currentRecord.revisionRecordId,
      selected: {
        choices: choices.map(({ selected }) => selected),
        definition: {
          resourceRef: ref('commerce.catalog.configuration-definition', named.definitionId, tenantId),
          revision: current.value.revision,
        },
        productRef: variant.productRef,
        variantRef: variant.variantRef,
      },
    }),
  };
});

/** The revision a named Set means: the one the pack's content binds, else the Current one. */
const namedSetRevision = Effect.fn('CatalogPublicationSource.namedSet')(function* namedSetRevision(
  reading: Reading,
  named: readonly SetRevisionRow[],
  content: PackageContent | undefined,
) {
  const [first] = named;
  const bound = named.find(
    (row) => row.compositionId === content?.setCompositionResourceId && row.revision === content.setCompositionRevision,
  );
  if (first === undefined || bound !== undefined) {
    return bound;
  }
  const current = yield* currentSetRevision(reading, first.compositionId);
  // Where none of them is Current the rules refuse the last one.
  return named.find((row) => Option.contains(current, row.revision)) ?? named.at(-1);
});

const resolve = Effect.fn('CatalogPublicationSource.resolve')(function* resolve(
  reading: Reading,
  requested: CatalogPublicationSelection,
) {
  const {
    scope: { tenantId },
  } = reading;
  const [variant] = yield* readActiveVariant(reading, requested);
  if (variant === undefined) {
    return refused('not_found');
  }
  const [options, sets] = yield* Effect.all(
    [readPackageOptions(reading, [requested.variantId]), readSetRevisions(reading, [requested.variantId])],
    { concurrency: 1 },
  );
  // One id can name several revisions: those that differ in their evidence only.
  const named = sets.filter((row) => row.revisionRecordId === requested.setCompositionRevisionId);
  if (requested.setCompositionRevisionId !== undefined && named.length === 0) {
    return refused('not_found');
  }
  const option = options.find(({ revisions }) =>
    revisions.some((row) => row.revisionRecordId === requested.packageOptionRevisionId),
  );
  const content = option?.revisions.find((row) => row.revisionRecordId === requested.packageOptionRevisionId);
  if (requested.packageOptionRevisionId !== undefined && content === undefined) {
    return refused('not_found');
  }
  const base = baseSelection(requested, tenantId);
  const configuration = yield* resolveConfiguration(reading, requested, base);
  if (configuration.kind !== 'resolved') {
    return refused(configuration.kind);
  }
  if (content !== undefined) {
    const optionRef = ref('commerce.catalog.package-definition', content.packageDefinitionId, tenantId);
    base.packageOption = { contentRevision: { resourceRef: optionRef, revision: content.revision }, optionRef };
  }
  const set = yield* namedSetRevision(reading, named, content);
  if (set !== undefined) {
    base.setComposition = setRef(set, tenantId);
  }
  const configured = Option.getOrUndefined(configuration.value);
  if (configured !== undefined) {
    base.configuration = configured.selected;
  }
  const selection = yield* decodeSelection(base);
  return {
    kind: 'resolved' as const,
    resolved: Option.some<Resolved>({
      configurationRevisionId: configured?.id,
      offer: requested,
      packageContent: content,
      selection,
      setRevision: set,
    }),
  };
});

const sourceRows = <Row>({ transaction }: Reading, statement: SQL) =>
  transaction
    .select({ row: sql<Row>`to_jsonb(source_family)` })
    .from(sql`(${statement}) as source_family`)
    .pipe(
      Effect.map((rows) => rows.map(({ row }) => row)),
      Effect.mapError(unavailable),
    );

/** Only one Current attribution of exactly this level is a code of the Selection; two or none state nothing. */
const onlyCode = <Row extends CatalogSearchCodeRow>(
  rows: readonly Row[],
  variantId: string,
  packageDefinitionId: string | null,
): Option.Option<Row> => {
  const own = rows.filter((row) => row.variantId === variantId && row.packageDefinitionId === packageDefinitionId);
  const [only] = own;
  return own.length === 1 && only !== undefined && only.complete && only.eligible ? Option.some(only) : Option.none();
};

/** A configured Selection has no code of its own, and the codes of its Variant do not identify the configured thing. */
const readCodes = Effect.fn('CatalogPublicationSource.codes')(function* readCodes(
  reading: Reading,
  { offer, packageContent }: Resolved,
) {
  if (offer.configuration !== undefined) {
    return {};
  }
  const statements = catalogSearchCodeStatements({
    productIds: [offer.productId],
    tenantId: reading.scope.tenantId,
  });
  const [skus, gtins] = yield* Effect.all(
    [
      sourceRows<CatalogSearchSkuRow>(reading, statements.skus),
      sourceRows<CatalogSearchCodeRow>(reading, statements.gtins),
    ],
    { concurrency: 1 },
  );
  const packageDefinitionId = packageContent?.packageDefinitionId ?? null;
  const sku = onlyCode(
    skus.filter((row) => row.state === 'CURRENT'),
    offer.variantId,
    packageDefinitionId,
  ).pipe(Option.filter((row) => !row.ambiguous));
  const gtin = onlyCode(gtins, offer.variantId, packageDefinitionId).pipe(
    Option.filter((row) => validateGtin(row.code).status === 'VALID'),
  );
  const codes: { -readonly [Key in 'gtin' | 'sku']?: CatalogPublicationFacts[Key] } = {};
  if (Option.isSome(sku)) {
    codes.sku = sku.value.displayCode;
  }
  if (Option.isSome(gtin)) {
    codes.gtin = { level: packageDefinitionId === null ? 'VARIANT' : 'PACKAGE', value: gtin.value.code };
  }
  return codes;
});

const readBrandName = Effect.fn('CatalogPublicationSource.brand')(function* readBrandName(
  { scope, transaction }: Reading,
  productRef: CatalogSelection['productRef'],
) {
  const brands = brandReadsForScope(transaction, scope);
  const claim = yield* brands.productCurrent(productRef).pipe(Effect.mapError(unavailable));
  if (Option.isNone(claim) || claim.value.assignment.kind !== 'brand') {
    return {};
  }
  const brand = yield* brands.current(claim.value.assignment.brandRef).pipe(Effect.mapError(unavailable));
  return Option.isSome(brand) && brand.value.lifecycleState === ACTIVE ? { brandName: brand.value.name } : {};
});

const readMedia = Effect.fn('CatalogPublicationSource.media')(function* readMedia(
  { scope, transaction }: Reading,
  variantRef: CatalogSelection['variantRef'],
) {
  const selected = yield* catalogMediaReadsForScope(transaction, scope)
    .current(variantRef)
    .pipe(Effect.mapError(unavailable));
  if (Option.isNone(selected) || selected.value.ordered.length === 0) {
    return {};
  }
  return {
    media: {
      representation:
        selected.value.source === 'VARIANT' ? ('EXACT_VARIANT' as const) : ('ILLUSTRATIVE_PRODUCT' as const),
      resources: selected.value.ordered.map(({ resourceRef }) => resourceRef),
    },
  };
});

/** An unstated or unknown origin is left out; nobody assumes a manufacturer or a merchant. */
const originOf = (definedBy: string | null) => {
  const stated = Schema.decodeUnknownOption(CatalogDefinitionOriginSchema)(definedBy);
  return Option.isSome(stated) ? { definedBy: stated.value } : {};
};

const readPack = Effect.fn('CatalogPublicationSource.pack')(function* readPack(
  reading: Reading,
  content: PackageContent | undefined,
) {
  if (content === undefined) {
    return {};
  }
  const { codes } = yield* readUnits(reading, [content.unitResourceId]);
  const unit = codes.get(content.unitResourceId);
  const { amount, definedBy, identicalItemCount } = content;
  const count = identicalItemCount === null ? {} : { identicalItemCount };
  const pack = { amount, ...originOf(definedBy), ...count };
  return { pack: unit === undefined ? pack : { ...pack, unit } };
});

const setFact = (revision: SetRevisionRow | undefined) =>
  revision === undefined ? {} : { set: originOf(revision.definedBy) };

/** The Variant's own name where it has one in this language; a name that does not repeat the Product's follows it. */
const nameOf = (productName: string | undefined, variantName: string | undefined): string | undefined => {
  if (productName === undefined || variantName === undefined) {
    return variantName ?? productName;
  }
  return variantName.toLocaleLowerCase('und').includes(productName.toLocaleLowerCase('und'))
    ? variantName
    : `${productName} ${variantName}`;
};

/** A pack an operator named keeps the Variant's name and adds its own, as a Variant adds to its Product's. */
const namedPack = Effect.fn('CatalogPublicationSource.packName')(function* namedPack<
  Text extends { readonly name: string },
>(
  { scope, transaction }: Reading,
  content: PackageContent | undefined,
  language: string,
  text: Text,
  { pack }: { readonly pack?: CatalogPublicationFacts['pack'] },
) {
  if (content === undefined || pack === undefined) {
    return text;
  }
  const stated = yield* readPackageOptionName(
    transaction,
    scope,
    content.packageDefinitionId,
    content.revision,
    language,
  ).pipe(Effect.mapError(unavailable));
  return stated === undefined
    ? { ...text, pack }
    : { ...text, name: nameOf(text.name, stated.name) ?? text.name, pack: { ...pack, name: stated.name } };
});

const readText = Effect.fn('CatalogPublicationSource.text')(function* readText(
  { scope, transaction }: Reading,
  { productRef, variantRef }: CatalogSelection,
  language: string,
) {
  const localized = localizedFactsReadsForScope(transaction, scope);
  const [product, variant] = yield* Effect.all(
    [localized.currentProduct(productRef, language), localized.currentVariant(productRef, variantRef, language)],
    { concurrency: 1 },
  ).pipe(Effect.mapError(unavailable));
  const productText = product.kind === 'PRESENT' ? product : undefined;
  const variantText = variant.kind === 'PRESENT' ? variant : undefined;
  const name = nameOf(productText?.name, variantText?.name);
  const description = variantText?.description ?? productText?.description;
  return name === undefined
    ? Option.none<{ readonly description?: string; readonly name: string }>()
    : Option.some(description === undefined ? { name } : { description, name });
});

/** The one named Selection as the Catalog sells it, or what it answers instead. */
const sellable = Effect.fnUntraced(function* sellable(
  reading: Reading,
  before: Snapshot,
  requested: CatalogPublicationSelection,
) {
  const found = yield* resolve(reading, requested);
  if (Option.isNone(found.resolved)) {
    const kind = found.kind === 'resolved' ? ('indeterminate' as const) : found.kind;
    return Result.fail({ ...before, kind });
  }
  const resolved = found.resolved.value;
  const [judged] = yield* judge(reading, [resolved]);
  if (judged?.kind !== 'SELLABLE') {
    return Result.fail({ ...before, kind: 'not_sellable' as const });
  }
  const { configurationRevisionId } = resolved;
  const selection = configurationRevisionId === undefined ? judged.offer : { ...judged.offer, configurationRevisionId };
  return Result.succeed({ ...resolved, offered: selection, quantityBasis: judged.quantityBasis });
});

/**
 * A Variant sold on its own is its own meaning, and so is one content revision of a Package Option that holds no Set; a
 * set or a configuration has none stated yet (ADR-0024).
 */
const statedMeaning = (
  { configuration, packageOptionRevisionId, setCompositionRevisionId, variantId }: CatalogPublicationSelection,
  packageContent: PackageContent | undefined,
): CatalogPublicationSelectionMeaning | undefined => {
  if (configuration !== undefined || setCompositionRevisionId !== undefined) {
    return undefined;
  }
  if (packageOptionRevisionId === undefined) {
    return { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' };
  }
  if (packageContent === undefined || packageContent.setCompositionResourceId !== null) {
    return undefined;
  }
  const { packageDefinitionId, revision } = packageContent;
  return {
    id: `catalog-package-option:${packageOptionRevisionId}`,
    kind: 'PACKAGE_OPTION',
    packageContent: { packageDefinitionId, revision },
  };
};

const quantify = Effect.fn('CatalogPublicationSource.quantity')(function* quantify(
  reading: Reading,
  before: Snapshot,
  requested: CatalogPublicationSelection,
) {
  const found = yield* sellable(reading, before, requested);
  if (Result.isFailure(found)) {
    return found.failure;
  }
  const { offered, packageContent, quantityBasis } = found.success;
  const meaning = statedMeaning(offered, packageContent);
  const quantified = { ...before, kind: 'quantified' as const, quantityBasis, selection: offered };
  return meaning === undefined ? quantified : { ...quantified, exactSelectionMeaning: meaning };
});

const describe = Effect.fn('CatalogPublicationSource.describe')(function* describe(
  reading: Reading,
  before: Snapshot,
  requested: CatalogPublicationSelection,
  language: string,
) {
  const found = yield* sellable(reading, before, requested);
  if (Result.isFailure(found)) {
    return found.failure;
  }
  const resolved = found.success;
  const text = yield* readText(reading, resolved.selection, language);
  if (Option.isNone(text)) {
    return { ...before, kind: 'no_text' as const };
  }
  const [brand, codes, media, pack, condition] = yield* Effect.all(
    [
      readBrandName(reading, resolved.selection.productRef),
      readCodes(reading, resolved),
      readMedia(reading, resolved.selection.variantRef),
      readPack(reading, resolved.packageContent),
      readVariantItemCondition(reading.transaction, reading.scope, resolved.selection).pipe(
        Effect.mapError(unavailable),
      ),
    ],
    { concurrency: 1 },
  );
  const facts: CatalogPublicationFacts = {
    ...(yield* namedPack(reading, resolved.packageContent, language, text.value, pack)),
    ...brand,
    ...codes,
    ...condition,
    ...media,
    ...setFact(resolved.setRevision),
    language,
  };
  return { ...before, facts, kind: 'described' as const, selection: resolved.offered };
});

/** The assigned media of one sellable Selection; which of them are published is Core Media's answer, asked after. */
const assignedMedia = Effect.fn('CatalogPublicationSource.assignedMedia')(function* assignedMedia(
  reading: Reading,
  before: Snapshot,
  selection: CatalogPublicationSelection,
) {
  const found = yield* sellable(reading, before, selection);
  if (Result.isFailure(found)) {
    return found.failure;
  }
  const media = yield* readMedia(reading, found.success.selection.variantRef);
  return { ...before, ...media, kind: 'media' as const };
});

const classify = Effect.fn('CatalogPublicationSource.classify')(function* classify(
  reading: Reading,
  before: Snapshot,
  selection: CatalogPublicationSelection,
) {
  const [variant] = yield* readActiveVariant(reading, selection);
  if (variant === undefined) {
    return { ...before, kind: 'not_found' as const };
  }
  const persistence = yield* categoryClassificationPersistenceForScope(reading.transaction, reading.scope);
  const result = yield* persistence.getClassification(selection.productId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(result)) {
    return { ...before, kind: 'not_found' as const };
  }
  if (result.value.status !== 'AVAILABLE') {
    return { ...before, kind: 'indeterminate' as const };
  }
  const hidden = new Set(
    (yield* reading.transaction
      .select({ categoryId: productCategories.categoryId })
      .from(productCategories)
      .where(
        and(
          eq(productCategories.tenantId, reading.scope.tenantId),
          sql`${productCategories.categoryId} in (${hiddenCategorySubtree(reading.scope.tenantId)})`,
        ),
      )
      .pipe(Effect.mapError(unavailable))).map(({ categoryId }) => categoryId),
  );
  const direct = new Set(result.value.directCategories.map(({ resourceId }) => resourceId));
  // A hidden direct category publishes nothing of its own path; its visible ancestors are reached only through it.
  const shownDirect = [...direct].filter((categoryId) => !hidden.has(categoryId));
  const assignments: CatalogPublicationCategoryAssignment[] = [
    ...shownDirect.map((categoryId) => ({ categoryId, kind: 'DIRECT' as const })),
    ...result.value.ancestors.flatMap(({ ancestorRef, viaDirectCategories }) =>
      direct.has(ancestorRef.resourceId) ||
      hidden.has(ancestorRef.resourceId) ||
      !viaDirectCategories.some(({ resourceId }) => !hidden.has(resourceId))
        ? []
        : [{ categoryId: ancestorRef.resourceId, kind: 'INHERITED' as const }],
    ),
  ];
  return { ...before, assignments, kind: 'classified' as const };
});

const confirmCategory = Effect.fn('CatalogPublicationSource.category')(function* confirmCategory(
  { scope: { tenantId }, transaction }: Reading,
  before: Snapshot,
  categoryId: string,
) {
  const rows = yield* transaction
    .select({ categoryId: productCategories.categoryId })
    .from(productCategories)
    .where(
      and(
        eq(productCategories.tenantId, tenantId),
        eq(productCategories.categoryId, categoryId),
        eq(productCategories.lifecycleState, ACTIVE),
        sql`${productCategories.categoryId} not in (${hiddenCategorySubtree(tenantId)})`,
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  return { ...before, kind: rows.length === 0 ? ('not_found' as const) : ('category_known' as const) };
});

const changes = (before: Snapshot, since: CatalogPublicationPosition | undefined) => {
  if (
    since !== undefined &&
    (since.basis.tenantId !== before.basis.tenantId ||
      since.basis.discoveryIncarnation !== before.basis.discoveryIncarnation)
  ) {
    return { ...before, kind: 'position_lost' as const };
  }
  const changed =
    since === undefined || !sameBasis(since.basis, before.basis) || passed(since.validUntil, before.observedAt);
  // A boundary that has not passed yet still bounds the unchanged state the caller keeps.
  return { ...before, changed, kind: 'changes' as const };
};

const answer = (reading: Reading, before: Snapshot, request: CatalogPublicationSourceRequest) =>
  Match.value(request).pipe(
    Match.discriminatorsExhaustive('kind')({
      category: ({ categoryId }) => confirmCategory(reading, before, categoryId),
      changes: ({ since }) => Effect.succeed(changes(before, since)),
      classify: ({ selection }) => classify(reading, before, selection),
      describe: ({ language, selection }) => describe(reading, before, selection, language),
      list: (page) =>
        page.cursor !== undefined &&
        (!sameBasis(page.cursor.basis, before.basis) || passed(page.cursor.validUntil, before.observedAt))
          ? Effect.succeed({ ...before, kind: 'restart' as const })
          : list(reading, before, page),
      media: ({ selection }) => assignedMedia(reading, before, selection),
      quantity: ({ selection }) => quantify(reading, before, selection),
    }),
  );

export const readCatalogPublicationSource = Effect.fn('CatalogPublicationSource.read')(
  function* readCatalogPublicationSource(
    transaction: ScopedTransaction,
    scope: OperationalScope,
    request: CatalogPublicationSourceRequest,
  ) {
    const at = yield* captureCatalogSearchReadInstant(transaction).pipe(Effect.mapError(unavailable));
    const before = yield* readPosition(transaction, scope.tenantId, at);
    // The basis is read again only after the answer, so a change committed between the two is seen.
    return yield* answer({ at, scope, transaction }, before, request).pipe(
      Effect.flatMap((result: CatalogPublicationSourceResponse) =>
        readPosition(transaction, scope.tenantId, at).pipe(
          Effect.map((after) =>
            sameBasis(before.basis, after.basis) ? result : { ...after, kind: 'restart' as const },
          ),
        ),
      ),
    );
  },
);
