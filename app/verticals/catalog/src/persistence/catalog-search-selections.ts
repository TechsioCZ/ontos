import { CatalogQuantityBasisSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogQuantityBasis } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchProductRef } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchAllDistinct,
  catalogSearchRefKey,
} from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CATALOG_SEARCH_PRICING_TARGET_LIMIT,
  CatalogSearchPricingRequestSchema,
  CatalogSearchPricingResponseSchema,
} from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type {
  CatalogSearchPricingChoice,
  CatalogSearchPricingResponse,
} from '@app/catalog-selection-contracts/catalog-search-pricing';
import {
  CatalogSearchSelectionsRequestSchema,
  CatalogSearchSelectionsResponseSchema,
} from '@app/catalog-selection-contracts/catalog-search-selections';
import type { CatalogSearchSelectionsResponse } from '@app/catalog-selection-contracts/catalog-search-selections';
import type { CatalogSelectionBasis } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { CatalogSelectionValidEvidenceSchema } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { DISCOVERY_VARIANT_TYPE } from '../../shared/domain/discovery-field-use.ts';
import { loadSearchPricingHandoffs } from './catalog-quantity-handoff.ts';
import { prepareSearchPricing } from './catalog-search-pricing.ts';
import type { SearchPricingInput } from './catalog-search-pricing.ts';
import { captureCatalogSearchReadInstant, readCatalogSearchBasis } from './catalog-search-currentness.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
import { assembleCatalogSearchMembers, resolveCatalogSearchMemberGrants } from './catalog-search-member-facts.ts';
import { readSelectionRows, selectionSourcesCurrent } from './catalog-search-selections-rows.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import type { CatalogSelectionEvidenceServiceResult } from './catalog-selection-evidence-service.ts';
import { DiscoveryFieldGrantedSchema, resolveDiscoveryFieldUse } from './discovery-field-authority.ts';

const incomplete = { kind: 'incomplete' } as const;
const unavailable = { kind: 'unavailable' } as const;
const active = 'ACTIVE';
const purpose = 'PURCHASE_ACCEPTANCE';
const variantIdentity = 'VARIANT_IDENTITY';
const packageRole = 'PACKAGE_ROLE';
const validRevision = Schema.is(CatalogRevisionNumberSchema);
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const unavailableEvidence = Schema.is(Schema.Struct({ kind: Schema.Literal('UNAVAILABLE') }));
const granted = Schema.is(DiscoveryFieldGrantedSchema);
const validEvidence = Schema.is(CatalogSelectionValidEvidenceSchema);
export type CatalogSearchSelectionsRequest = typeof CatalogSearchSelectionsRequestSchema.Type;

type Target = Omit<CatalogSearchPricingChoice, 'quantityBasis'>;

type Rows = Effect.Success<ReturnType<typeof readSelectionRows>>;
type Member = Parameters<typeof resolveCatalogSearchMemberGrants>[1];

/** A missing grant withholds the whole answer: it is not evidence that the choice doesn't exist. */
const disclosedTargets = Effect.fn('Catalog.disclosedSearchTargets')(function* disclosedTargets(
  profile: Rows['profile'],
  productRef: CatalogSearchProductRef,
  member: Member,
) {
  const decisions = yield* resolveCatalogSearchMemberGrants((request) => {
    const { field } = request.target;
    if (request.use !== 'DISPLAY' || (field !== variantIdentity && field !== packageRole)) {
      return Effect.succeed(false);
    }
    return resolveDiscoveryFieldUse(profile, request).pipe(
      Effect.map((decision) => granted(decision) && decision.authority === 'AUTHORED'),
    );
  }, member);
  const displayed = new Set(
    decisions.flatMap(({ decision, target }) => (decision ? [`${target.field}/${target.resourceId}`] : [])),
  );
  if (!displayed.has(`${variantIdentity}/${member.variantId}`)) {
    return null;
  }
  const variantRef = { ...productRef, resourceId: member.variantId, resourceType: DISCOVERY_VARIANT_TYPE } as const;
  const plain = { productRef, variantRef };
  const targets: Target[] = [{ selection: plain, variantRevision: member.revision }];
  for (const option of member.packages) {
    if (option.role === 'PACKAGE_LEVEL') {
      continue;
    }
    const { contentRevision, definitionRef, roleRevision } = option;
    if (!displayed.has(`${packageRole}/${definitionRef.resourceId}`)) {
      return null;
    }
    targets.push({
      packageRoleRevision: roleRevision,
      selection: {
        ...plain,
        packageOption: {
          contentRevision: { resourceRef: definitionRef, revision: contentRevision },
          optionRef: definitionRef,
        },
      },
      variantRevision: member.revision,
    });
  }
  return targets;
});

/** Discovery can still describe a packaging level without a role proof. It cannot certify an exhaustive roster that way. */
const missingRole = (row: Rows['members']['packages'][number]) =>
  row.lifecycle === active &&
  row.optionState === active &&
  (row.roleState !== active ||
    !validRevision(row.roleRevision) ||
    !validRevision(row.roleContentRevision) ||
    row.roleEffectiveAtMillis === null ||
    row.independentlyRequested === null ||
    row.looseUnitsSubstitutable === null);

const population = (
  page: Parameters<typeof assembleCatalogSearchMembers>[0],
  refs: readonly CatalogSearchProductRef[],
  { heads, members }: Rows,
) => {
  const assembled = assembleCatalogSearchMembers(page, members);
  const byProduct = new Map(heads.map((head) => [head.productId, head]));
  const packages = Map.groupBy(members.packages, ({ productId }) => productId);
  if (
    assembled.status !== 'VERIFIED' ||
    heads.length !== refs.length ||
    byProduct.size !== heads.length ||
    !catalogSearchAllDistinct(members.variants.map(({ variantId }) => variantId)) ||
    !catalogSearchAllDistinct(members.packages.map(({ definitionId }) => definitionId)) ||
    members.packages.some(missingRole)
  ) {
    return null;
  }
  const products = [];
  const roster: { readonly member: Member; readonly productRef: CatalogSearchProductRef }[] = [];
  for (const [index, productRef] of refs.entries()) {
    const product = assembled.products[index];
    const head = byProduct.get(productRef.resourceId);
    if (
      product?.status !== 'VERIFIED' ||
      product.productId !== productRef.resourceId ||
      head === undefined ||
      !validRevision(head.revision) ||
      head.variantCount !== product.members.length
    ) {
      return null;
    }
    const ids = new Set(product.members.map(({ variantId }) => variantId));
    const definitions = packages.get(product.productId) ?? [];
    if (head.packageCount !== definitions.length || definitions.some(({ variantId }) => !ids.has(variantId))) {
      return null;
    }
    products.push({ productRef, productRevision: head.revision });
    for (const member of product.members) {
      roster.push({ member, productRef });
    }
  }
  return roster.length === members.variants.length ? { byProduct, products, roster } : null;
};

const singleSource = (entries: readonly CatalogSelectionBasis[] | undefined) =>
  entries?.length === 1 ? entries[0]?.source : undefined;

/** Read the purchase Unit and divisibility from the exact Current assessment, never from package contents or codes. */
const checkedDecision = (
  { evidence, missingRoles, sourceChanged }: CatalogSelectionEvidenceServiceResult,
  target: Target,
  productRevision: number | undefined,
  asOf: DateTime.Utc,
) => {
  const { selection, variantRevision } = target;
  if (sourceChanged === true) {
    return 'decision-source-changed' as const;
  }
  if (missingRoles.length !== 0) {
    return 'decision-missing-roles' as const;
  }
  if (!validEvidence(evidence)) {
    return 'decision-shape' as const;
  }
  if (
    evidence.purpose !== purpose ||
    !sameSelection(selection, evidence.selection) ||
    evidence.membership.variant.revision !== variantRevision
  ) {
    return 'decision-match' as const;
  }
  const assessedAt = DateTime.makeUnsafe(evidence.assessedAt);
  const basis = Map.groupBy(evidence.basis, ({ role }) => role);
  const unit = singleSource(basis.get('UNIT_RULE'));
  const divisibility = singleSource(basis.get('UNIT_TARGET_DIVISIBILITY'));
  const product = singleSource(basis.get('PRODUCT'));
  const expected = selection.packageOption?.optionRef ?? selection.variantRef;
  if (DateTime.isLessThan(assessedAt, asOf)) {
    return 'decision-window' as const;
  }
  if (productRevision === undefined || product?.revision !== productRevision) {
    return 'product-revision' as const;
  }
  if (
    unit === undefined ||
    divisibility === undefined ||
    catalogSearchRefKey(divisibility.resourceRef) !== catalogSearchRefKey(expected)
  ) {
    return 'quantity-basis' as const;
  }
  const quantityBasis = {
    targetDivisibilityRevision: divisibility.revision,
    targetRef: divisibility.resourceRef,
    unitRef: unit.resourceRef,
    unitRuleRevision: unit.revision,
  } satisfies CatalogQuantityBasis;
  return Schema.is(CatalogQuantityBasisSchema)(quantityBasis)
    ? {
        assessedAt,
        basis: evidence.basis,
        quantityBasis,
        untyped: singleSource(basis.get('PRODUCT_TYPE_UNTYPED_DECISION'))?.revision,
        validUntil: evidence.validUntil,
      }
    : ('quantity-shape' as const);
};

const verifyChoices = (
  targets: readonly Target[],
  decisions: readonly CatalogSelectionEvidenceServiceResult[],
  byProduct: ReadonlyMap<string, Rows['heads'][number]>,
  asOf: DateTime.Utc,
) => {
  const untyped = new Map<string, number>();
  const choices = [];
  const purchaseBasis = [];
  let latestObservation = asOf;
  let earliestExpiry: DateTime.Utc | null = null;
  for (const [index, target] of targets.entries()) {
    const id = target.selection.productRef.resourceId;
    const decision = decisions[index];
    const checked =
      decision === undefined ? 'decision-count' : checkedDecision(decision, target, byProduct.get(id)?.revision, asOf);
    if (Predicate.isString(checked)) {
      return checked;
    }
    if (checked.untyped !== undefined) {
      if (untyped.has(id) && untyped.get(id) !== checked.untyped) {
        return 'untyped-revision' as const;
      }
      untyped.set(id, checked.untyped);
    }
    latestObservation = DateTime.max(latestObservation, checked.assessedAt);
    if (checked.validUntil !== undefined) {
      const expiry = DateTime.makeUnsafe(checked.validUntil);
      earliestExpiry = earliestExpiry === null ? expiry : DateTime.min(earliestExpiry, expiry);
    }
    purchaseBasis.push(checked.basis);
    choices.push({ ...target, quantityBasis: checked.quantityBasis });
  }
  return {
    choices,
    purchaseBasis,
    untyped,
    window: {
      earliestExpiry: earliestExpiry === null ? null : DateTime.formatIso(earliestExpiry),
      latestObservation: DateTime.formatIso(latestObservation),
    },
  };
};

const reject = <Reason extends string>(
  reason: Reason,
  result: typeof incomplete | typeof unavailable = incomplete,
) => ({ reason, result });

const releaseSelections = Effect.fn('Catalog.releaseSearchSelections')(function* releaseSelections(
  executor: CatalogSearchBasisExecutor,
  pin: CatalogSearchSelectionsRequest['expectedBasis'],
  products: NonNullable<ReturnType<typeof population>>['products'],
  verified: Exclude<ReturnType<typeof verifyChoices>, string>,
  pricing: SearchPricingInput | undefined,
) {
  const { choices, untyped, window } = verified;
  const prepared =
    pricing === undefined ? undefined : yield* prepareSearchPricing(pricing, choices, verified.purchaseBasis, window);
  if (Predicate.isString(prepared)) {
    return reject(prepared);
  }
  const current = yield* selectionSourcesCurrent(
    executor,
    pin,
    products.map(({ productRef }) => productRef.resourceId),
    prepared === undefined
      ? choices.map(({ quantityBasis }) => quantityBasis)
      : prepared.handoffs.map(({ divisible, quantityBasis }) => ({ ...quantityBasis, divisible })),
    untyped,
    prepared?.window ?? window,
  );
  if (!current) {
    return reject('sources-currentness');
  }
  const grouped = Map.groupBy(choices, ({ selection }) => selection.productRef.resourceId);
  const result = {
    basis: pin,
    kind: 'verified',
    products: products.map((product) => ({ ...product, selections: grouped.get(product.productRef.resourceId) ?? [] })),
  } satisfies CatalogSearchSelectionsResponse;
  if (prepared === undefined) {
    return Schema.is(CatalogSearchSelectionsResponseSchema)(result) ? result : reject('selection-response');
  }
  const response = { ...result, handoffs: prepared.handoffs } satisfies CatalogSearchPricingResponse;
  return Schema.is(CatalogSearchPricingResponseSchema)(response) ? response : reject('pricing-response');
});

/** One owner assessment batch, including uncoded options. No missing or substituted row can shrink the answer. */
const assessSelections = Effect.fn('Catalog.readSearchSelections')(
  function* readWith(
    executor: CatalogSearchBasisExecutor,
    request: CatalogSearchSelectionsRequest,
    owner: Pick<ReturnType<typeof catalogSelectionEvidenceForScope>, 'assessMany'>,
    pricing?: SearchPricingInput,
  ) {
    const parsed = Schema.decodeUnknownOption(CatalogSearchSelectionsRequestSchema)(
      request,
      CATALOG_SEARCH_PARSE_OPTIONS,
    );
    if (Option.isNone(parsed)) {
      return reject('request');
    }
    const { expectedBasis, productRefs } = parsed.value;
    const { tenantId } = executor.scope;
    if (expectedBasis.tenantId !== tenantId) {
      return reject('tenant');
    }
    const productIds = productRefs.map(({ resourceId }) => resourceId);
    const asOf = yield* captureCatalogSearchReadInstant(executor);
    const { locale } = expectedBasis;
    const pin = yield* readCatalogSearchBasis(executor, { at: asOf, locale, tenantId });
    if (!sameCatalogSearchBasis(pin, expectedBasis)) {
      return reject('basis');
    }
    const page = { asOf, locale, productIds, tenantId };
    const rows = yield* readSelectionRows(executor, page, pin);
    const selected = population(page, productRefs, rows);
    if (selected === null) {
      return reject('population');
    }
    const disclosed = yield* Effect.forEach(
      selected.roster,
      ({ member, productRef }) => disclosedTargets(rows.profile, productRef, member),
      { concurrency: 1 },
    );
    if (!disclosed.every((entry) => entry !== null)) {
      return reject('grant');
    }
    const targets = disclosed.flat();
    // Only a price read is bounded by one batch; a roster states every selection the caller may see.
    if (pricing !== undefined && targets.length > CATALOG_SEARCH_PRICING_TARGET_LIMIT) {
      return reject('target-limit');
    }
    const decisions = yield* owner.assessMany(targets.map(({ selection }) => ({ purpose, selection })));
    if (decisions.some(({ evidence }) => unavailableEvidence(evidence))) {
      return reject('dependency', unavailable);
    }
    if (decisions.length !== targets.length) {
      return reject('decision-count');
    }
    const verified = verifyChoices(targets, decisions, selected.byProduct, asOf);
    if (Predicate.isString(verified)) {
      return reject(verified);
    }
    return yield* releaseSelections(executor, pin, selected.products, verified, pricing);
  },
  Effect.catchTags({
    CatalogSearchBasisUnavailable: (failure) =>
      Effect.succeed(reject(failure.reason === 'STORAGE' ? 'database' : 'snapshot', unavailable)),
    DiscoveryAuthorityInvalid: () => Effect.succeed(reject('authority')),
    SchemaError: () => Effect.succeed(reject('schema')),
  }),
  Effect.orElseSucceed(() => reject('database', unavailable)),
);

export interface SearchSelectionDiagnostic {
  reason?: Extract<Effect.Success<ReturnType<typeof assessSelections>>, { reason: string }>['reason'];
}

export const readCatalogSearchSelectionsWith = Effect.fnUntraced(function* readWith(
  executor: CatalogSearchBasisExecutor,
  request: CatalogSearchSelectionsRequest,
  owner: Pick<ReturnType<typeof catalogSelectionEvidenceForScope>, 'assessMany'>,
  pricing?: SearchPricingInput,
  diagnostic?: SearchSelectionDiagnostic,
) {
  const assessed = yield* assessSelections(executor, request, owner, pricing);
  if ('reason' in assessed) {
    if (diagnostic !== undefined) {
      diagnostic.reason = assessed.reason;
    }
    return assessed.result;
  }
  return assessed;
});

/**
 * Internal to a pre-authorized Catalog read. Verified means the Catalog alternatives were observed together,
 * not that a customer may buy them, an amount is valid, or a downstream owner may disclose its own facts.
 */
export const readCatalogSearchSelections = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: CatalogSearchSelectionsRequest,
  diagnostic?: SearchSelectionDiagnostic,
): Effect.Effect<CatalogSearchSelectionsResponse, never, SecureRandom.SecureRandom> =>
  transaction.scope.tenantId === scope.tenantId && transaction.scope.legalEntityId === scope.legalEntityId
    ? readCatalogSearchSelectionsWith(
        transaction,
        request,
        catalogSelectionEvidenceForScope(transaction, scope),
        undefined,
        diagnostic,
      )
    : Effect.succeed(incomplete);

export const readCatalogSearchPricing = Effect.fn('Catalog.readSearchPricing')(function* readPricing(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: CatalogSearchSelectionsRequest,
  amount: string,
  diagnostic?: SearchSelectionDiagnostic,
): Effect.fn.Return<CatalogSearchPricingResponse, never, SecureRandom.SecureRandom> {
  if (transaction.scope.tenantId !== scope.tenantId || transaction.scope.legalEntityId !== scope.legalEntityId) {
    return incomplete;
  }
  const parsed = Schema.decodeUnknownOption(CatalogSearchPricingRequestSchema)(
    { ...request, amount },
    CATALOG_SEARCH_PARSE_OPTIONS,
  );
  if (Option.isNone(parsed)) {
    return incomplete;
  }
  const result = yield* readCatalogSearchSelectionsWith(
    transaction,
    request,
    catalogSelectionEvidenceForScope(transaction, scope),
    { amount: parsed.value.amount, load: (selections) => loadSearchPricingHandoffs(transaction, scope, selections) },
    diagnostic,
  );
  return Schema.is(CatalogSearchPricingResponseSchema)(result) ? result : incomplete;
});
