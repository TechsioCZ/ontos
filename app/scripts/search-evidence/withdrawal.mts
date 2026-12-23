import { isDeepStrictEqual } from 'node:util';

import type { SearchEvidenceObservedSafeFieldsSchema } from './schema.mts';

export const withdrawalCases = (['before', 'after'] as const).flatMap((phase) =>
  (['cs-CZ', 'en-US'] as const).flatMap((locale) =>
    (['b', 'c'] as const).flatMap((buyer) =>
      (['product-searches', 'searches', 'search-suggestions'] as const).map((route) => {
        const variant = `d24-withdrawal-${buyer}-${locale}-${phase}-${route}`;
        const records = [`private-${buyer}`, ...(phase === 'before' ? ['shared'] : [])];
        return { buyer, locale, phase, records, route, variant };
      }),
    ),
  ),
);
export const basketRef = (label: string) => `fixture:company-baskets:1:${label}`;
export const stableCompanyRevisions = (before: readonly string[], after: readonly string[], final: readonly string[]) =>
  before.length === 4 &&
  new Set(before).size === 4 &&
  isDeepStrictEqual(before, after) &&
  isDeepStrictEqual(before, final);

type Fields = typeof SearchEvidenceObservedSafeFieldsSchema.Type;
export interface WithdrawalObservation {
  readonly fields: Fields;
  readonly variant: string;
}
const answerKinds = {
  'product-searches': 'listing',
  'search-suggestions': 'suggestions',
  searches: 'full',
} as const;
export const matchesWithdrawal = (variant: string, fields: Fields) => {
  const item = withdrawalCases.find((candidate) => candidate.variant === variant);
  return (
    item !== undefined &&
    fields.withdrawal?.titleLocale === item.locale &&
    fields.withdrawal.requestRoute === item.route &&
    fields.withdrawal.answerKind === answerKinds[item.route] &&
    fields.httpStatus === 200 &&
    fields.sampleCount === item.records.length &&
    isDeepStrictEqual(fields.fixtureRecordRefs, item.records.map(basketRef)) &&
    (item.route === 'product-searches'
      ? fields.total === item.records.length && (fields.facetCount === undefined || fields.facetCount === 0)
      : fields.facetCount === undefined &&
        (fields.total === undefined || (item.route === 'searches' && fields.total === item.records.length)))
  );
};
export const completeWithdrawal = (observations: readonly WithdrawalObservation[]) =>
  observations.length === withdrawalCases.length &&
  withdrawalCases.every(({ variant }) =>
    observations.some((item) => item.variant === variant && matchesWithdrawal(variant, item.fields)),
  );
export const exactBasketFacets = (
  facets:
    | { readonly items: readonly unknown[]; readonly state: 'ready'; readonly uncounted?: readonly unknown[] }
    | { readonly state: 'unavailable' }
    | undefined,
) =>
  facets?.state === 'unavailable' ||
  (facets?.state === 'ready' && facets.items.length === 0 && (facets.uncounted?.length ?? 0) === 0);
