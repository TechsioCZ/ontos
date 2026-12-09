import { PlanningPredicateIdSchema, PlanningPredicateSchema } from '@app/core-runtime/search/planning/contract';
import type { PlanningRequest } from '@app/core-runtime/search/planning/contract';
import {
  SearchPlanningInvalid,
  SearchPlanningUnsupported,
  planningSchemaFailure,
} from '@app/core-runtime/search/planning/errors';
import { canonicalCoreSearchDecimal } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import type {
  FacetAttributeDefinitionRefSchema,
  FacetUnitRefSchema,
} from '@app/commerce-search-contracts/domain/facets';
import { facetValueKey } from '@app/commerce-search-contracts/domain/facets';
import { facetUnitOf } from '../../facets/model.ts';
import { detectCodes } from '../codes.ts';
import type { DiscoveryIntent } from '../request.ts';
import { QUERY_PARSE_OPTIONS } from '../request.ts';

type EncodedPredicate = typeof PlanningPredicateSchema.Encoded;

const catalog = 'commerce.catalog';
const equal = 'eq';
const contextOverride = () => new SearchPlanningInvalid({ code: 'context-override' });
const attributeKey = (id: string) => `attribute:${id}`;
const textValue = (value: string) => ({ kind: 'text', value }) as const;
const referenceValue = (ref: Extract<EncodedPredicate['value'], { kind: 'reference' }>['ref']) =>
  ({ kind: 'reference', ref }) as const;

/** Authority is supplied by the admitted consumer, not the query or a plan proposal. */
export interface CommercePredicateAuthority {
  readonly ambiguities: PlanningRequest['ambiguities'];
  /** Request-local, owner-confirmed exact identity evidence eligible for public use in the admitted storefront slice. */
  readonly exactCodes: ReadonlySet<string>;
  /** Resolve the exact measured term by canonical amount; undefined selects the range basis. */
  readonly resolveUnit: (
    definition: typeof FacetAttributeDefinitionRefSchema.Type,
    amount: string | undefined,
    unit: typeof FacetUnitRefSchema.Type,
  ) => Parameters<typeof facetUnitOf>[0] | undefined;
}

const requirement = (
  locator: string,
  key: string,
  value: EncodedPredicate['value'],
  operator: EncodedPredicate['operator'] = equal,
  kind: EncodedPredicate['origin']['kind'] = 'explicit-filter',
): EncodedPredicate => ({
  id: PlanningPredicateIdSchema.make(locator),
  key,
  operator,
  origin: { kind, locator },
  owner: catalog,
  value,
});

const unitIdentity = (
  authority: CommercePredicateAuthority,
  definition: Parameters<CommercePredicateAuthority['resolveUnit']>[0],
  amount: string | undefined,
  unit: Parameters<CommercePredicateAuthority['resolveUnit']>[2],
) => {
  const resolved = authority.resolveUnit(definition, amount, unit);
  return resolved !== undefined &&
    resolved.unitRef.moduleId === unit.moduleId &&
    resolved.unitRef.resourceId === unit.resourceId &&
    resolved.unitRef.resourceType === unit.resourceType &&
    resolved.unitRef.tenantId === unit.tenantId
    ? facetUnitOf(resolved)
    : undefined;
};

// Recognize the unresolved limit, not a price predicate or a guessed currency.
const unresolvedLimit = /(?:^|\s)do\s+\d+(?:[.,]\d+)?(?=\s|$)/iu;

/**
 * Only same-facet eq selections are alternatives; distinct facets and every gte/lte bound
 * apply conjunctively. Keep each selection's own ID and origin. A decoded storefront request
 * that exceeds Core's predicate representation is unsupported, never silently truncated.
 */
export const deriveHardPredicates = Effect.fn('CommerceSearch.deriveHardPredicates')(function* derive(
  intent: DiscoveryIntent,
  authority: CommercePredicateAuthority,
  tenantId: string,
) {
  const filters = intent.kind === 'listing' ? intent.filters : undefined;
  const attributes = filters?.attributes ?? [];
  const foreignAttribute = attributes.some(
    ({ definitionRef, range, values }) =>
      definitionRef.tenantId !== tenantId ||
      (range !== undefined && range.unitRef.tenantId !== tenantId) ||
      (values ?? []).some((value) => value.kind === 'measurement' && value.unitRef.tenantId !== tenantId),
  );
  if (foreignAttribute) {
    return yield* contextOverride();
  }
  const codes = detectCodes(intent.query ?? '').filter((code) => authority.exactCodes.has(code));
  const ambiguities = [
    ...authority.ambiguities,
    ...(codes.length > 1 ? [{ question: 'Which exact code is required?', requirement: 'query:code' }] : []),
    ...(codes.length !== 1 && /^cs(?:-|$)/iu.test(intent.languageTag) && unresolvedLimit.test(intent.query ?? '')
      ? [{ question: 'What comparison basis should the limit use?', requirement: 'query:limit' }]
      : []),
  ];
  const termKeys = new Set(
    attributes
      .filter(({ range }) => range === undefined)
      .map(({ definitionRef }) => attributeKey(definitionRef.resourceId)),
  );
  const rangeKeys = new Set<string>();
  const clarifyUnit = (locator: string) => {
    ambiguities.push({ question: 'Which supported unit should be used?', requirement: locator });
    return [];
  };
  const predicates = [
    ...(filters?.brands ?? []).map((ref, index) =>
      requirement(`filters.brands:${index}`, 'brand', referenceValue(ref)),
    ),
    ...(filters?.categories ?? []).map((ref, index) =>
      requirement(`filters.categories:${index}`, 'category', referenceValue(ref)),
    ),
    ...attributes.flatMap(({ definitionRef, range, values }, index) => {
      const key = attributeKey(definitionRef.resourceId);
      const locator = `filters.attributes:${index}`;
      if (range === undefined) {
        return (values ?? []).flatMap((value, valueIndex) => {
          const valueLocator = `${locator}:value:${valueIndex}`;
          if (value.kind === 'measurement') {
            const amount = canonicalCoreSearchDecimal(value.amount);
            const unit = unitIdentity(authority, definitionRef, amount, value.unitRef);
            return unit === undefined
              ? clarifyUnit(valueLocator)
              : [requirement(valueLocator, key, textValue(`measurement:${unit}:${amount}`))];
          }
          const selected =
            value.kind === 'controlled' ? referenceValue(value.valueRef) : textValue(facetValueKey(value));
          return [requirement(valueLocator, key, selected)];
        });
      }
      const unit = unitIdentity(authority, definitionRef, undefined, range.unitRef);
      if (unit === undefined) {
        return clarifyUnit(locator);
      }
      // Core quantity amounts are JS numbers; preserve the exact decimal as text.
      const rangeKey = `${key}:decimal:${unit}`;
      if (termKeys.has(key) || rangeKeys.has(rangeKey)) {
        ambiguities.push({ question: 'Which conflicting facet filter should apply?', requirement: locator });
      }
      rangeKeys.add(rangeKey);
      return [
        ...(range.min === undefined ? [] : [requirement(`${locator}:min`, rangeKey, textValue(range.min), 'gte')]),
        ...(range.max === undefined ? [] : [requirement(`${locator}:max`, rangeKey, textValue(range.max), 'lte')]),
      ];
    }),
    ...(codes.length === 1 ? codes : []).map((code) =>
      requirement('query:code', 'exact-code', textValue(code), equal, 'interpreted'),
    ),
  ];
  if (
    predicates.length > 64 ||
    ambiguities.length > 64 ||
    predicates.some(({ value }) => value.kind === 'text' && value.value.length > 200)
  ) {
    return yield* new SearchPlanningUnsupported({ code: 'capability' });
  }
  const decoded = yield* Schema.decodeUnknownEffect(
    Schema.Array(PlanningPredicateSchema),
    QUERY_PARSE_OPTIONS,
  )(predicates).pipe(Effect.mapError(planningSchemaFailure));
  if (decoded.some(({ value }) => value.kind === 'reference' && value.ref.tenantId !== tenantId)) {
    return yield* contextOverride();
  }
  return { ambiguities, predicates: decoded };
});
