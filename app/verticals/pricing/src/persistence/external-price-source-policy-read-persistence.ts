import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, count, eq } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import { ExternalPriceSourcePolicyResponseSchema } from '../../shared/apis/external-price-source-policy.ts';
import type { ExternalPriceSourcePolicyRequest } from '../../shared/apis/external-price-source-policy.ts';
import { externalPriceSourcePolicies, externalPriceSourcePolicyEnds } from '../database/schema.ts';

type Transaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Pricing source policies cannot be read safely',
    }),
    'cause',
    { value: cause },
  );

const instant = (value: Date) => DateTime.formatIso(DateTime.fromDateUnsafe(value));

const currentnessAt = (asOf: string, effectiveFrom: string, effectiveTo: string | undefined) => {
  if (effectiveTo !== undefined && effectiveTo <= asOf) {
    return 'ENDED' as const;
  }
  return effectiveFrom > asOf ? ('SCHEDULED' as const) : ('CURRENT' as const);
};

const standing = (
  asOf: string,
  row: {
    readonly end: typeof externalPriceSourcePolicyEnds.$inferSelect | null;
    readonly policy: typeof externalPriceSourcePolicies.$inferSelect;
  },
) => {
  const { end, policy } = row;
  const effectiveFrom = instant(policy.effectiveFrom);
  // An END only ever shortens the stored period, so a recorded one is the effective cutoff.
  const cutoff = end?.effectiveTo ?? policy.effectiveTo;
  const effectiveTo = cutoff === null ? undefined : instant(cutoff);
  const priceGroupCoverage =
    policy.priceGroupCoverage === 'PRICE_GROUP'
      ? {
          kind: policy.priceGroupCoverage,
          priceGroupRef: {
            moduleId: 'pricing.price-group-catalog',
            resourceId: policy.priceGroupId,
            resourceType: 'pricing.price-group-catalog.price-group',
            tenantId: policy.tenantId,
          },
        }
      : { kind: policy.priceGroupCoverage };
  const stored = {
    currentness: currentnessAt(asOf, effectiveFrom, effectiveTo),
    policy: {
      authority: {
        sourceAuthorityRef: policy.sourceAuthorityRef,
        sourceAuthorityVersion: policy.sourceAuthorityVersion,
      },
      commercialScope: {
        channelId: policy.channelId,
        marketId: policy.marketId,
        sellingLegalEntityId: policy.legalEntityId,
      },
      currencyCode: policy.currencyCode,
      effectivePeriod: effectiveTo === undefined ? { effectiveFrom } : { effectiveFrom, effectiveTo },
      family: 'PRICE',
      mapping: {
        mappingContractRef: policy.mappingContractRef,
        mappingContractVersion: policy.mappingContractVersion,
      },
      ownerModuleId: 'commerce.pricing',
      policyId: policy.policyId,
      priceGroupCoverage,
      schemaVersion: '1',
      unitBasis: {
        quantity: policy.unitQuantity,
        unitRef: {
          moduleId: 'commerce.catalog',
          resourceId: policy.unitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId: policy.tenantId,
        },
      },
      verificationRef: policy.verificationRef,
      verifiedAt: instant(policy.verifiedAt),
    },
  };
  return end === null
    ? stored
    : {
        ...stored,
        end: {
          effectiveTo: instant(end.effectiveTo),
          endedAt: instant(end.endedAt),
          verificationRef: end.verificationRef,
        },
      };
};

export const externalPriceSourcePolicyReadForScope = (
  transaction: Pick<Transaction, 'select'>,
  scope: OperationalScope,
) =>
  Effect.succeed({
    list: Effect.fn('ExternalPriceSourcePolicyRead.list')(function* list(input: ExternalPriceSourcePolicyRequest) {
      const { legalEntityId, tenantId } = scope;
      if (legalEntityId === undefined) {
        return yield* unavailable();
      }
      const selected = and(
        eq(externalPriceSourcePolicies.tenantId, tenantId),
        eq(externalPriceSourcePolicies.legalEntityId, legalEntityId),
        input.policyId === undefined ? undefined : eq(externalPriceSourcePolicies.policyId, input.policyId),
      );
      const matching = transaction.select({ count: count() }).from(externalPriceSourcePolicies).where(selected);
      const page = transaction
        .select({ end: externalPriceSourcePolicyEnds, policy: externalPriceSourcePolicies })
        .from(externalPriceSourcePolicies)
        .leftJoin(
          externalPriceSourcePolicyEnds,
          and(
            eq(externalPriceSourcePolicyEnds.tenantId, externalPriceSourcePolicies.tenantId),
            eq(externalPriceSourcePolicyEnds.legalEntityId, externalPriceSourcePolicies.legalEntityId),
            eq(externalPriceSourcePolicyEnds.policyId, externalPriceSourcePolicies.policyId),
          ),
        )
        .where(selected)
        .orderBy(asc(externalPriceSourcePolicies.effectiveFrom), asc(externalPriceSourcePolicies.policyId))
        .limit(input.limit)
        .offset(input.offset);
      // One scoped transaction has one connection, so the two statements run in order on it.
      const [[total], rows] = yield* Effect.all([matching, page], { concurrency: 1 }).pipe(
        Effect.mapError(unavailable),
      );
      const asOf = instant(yield* DateTime.nowAsDate);
      return yield* Schema.decodeUnknownEffect(ExternalPriceSourcePolicyResponseSchema)({
        asOf,
        count: total?.count ?? 0,
        limit: input.limit,
        offset: input.offset,
        policies: rows.map((row) => standing(asOf, row)),
      }).pipe(Effect.mapError(unavailable));
    }),
  });
