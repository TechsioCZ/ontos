import { ReadHandlerUnavailable, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';
import type { StorefrontDefaultsRequest, StorefrontDefaultsResponse } from '../../shared/apis/storefront-defaults.ts';
import {
  applicabilityBindingEndFacts as ends,
  applicabilityBindings as bindings,
  ruleRetirementFacts as retirements,
  ruleRevisions as revisions,
  stableRules as rules,
} from '../database/schema.ts';
import { ruleRevisionRef } from './policy-administration.service.ts';

/** A second matching row already requires manual review; never guess among competing defaults or revisions. */
const readRows = (transaction: ScopedTransactionExecutor, scope: OperationalScope, input: StorefrontDefaultsRequest) =>
  transaction
    .select({
      effect: revisions.effect,
      endsAt: ends.effectiveAt,
      marketId: bindings.marketResourceId,
      purpose: revisions.purpose,
      retiredAt: retirements.effectiveAt,
      revision: revisions.revisionNumber,
      revisionId: revisions.ruleRevisionId,
      selector: revisions.selectorKind,
      stableCode: rules.stableCode,
      startsAt: bindings.effectiveFrom,
      storefrontApplicationId: bindings.storefrontResourceId,
    })
    .from(rules)
    .leftJoin(revisions, and(eq(revisions.tenantId, rules.tenantId), eq(revisions.stableRuleId, rules.stableRuleId)))
    .leftJoin(
      retirements,
      and(eq(retirements.tenantId, rules.tenantId), eq(retirements.stableRuleId, rules.stableRuleId)),
    )
    .leftJoin(
      bindings,
      and(
        eq(bindings.tenantId, rules.tenantId),
        eq(bindings.legalEntityId, input.sellerId),
        eq(bindings.ruleRevisionId, revisions.ruleRevisionId),
        eq(bindings.bindingKind, 'SHARED'),
        eq(bindings.channelResourceId, 'B2C'),
        or(isNull(bindings.marketResourceId), eq(bindings.marketResourceId, input.marketId)),
        or(isNull(bindings.storefrontResourceId), eq(bindings.storefrontResourceId, input.storefrontApplicationId)),
      ),
    )
    .leftJoin(
      ends,
      and(
        eq(ends.tenantId, bindings.tenantId),
        eq(ends.legalEntityId, bindings.legalEntityId),
        eq(ends.applicabilityBindingId, bindings.applicabilityBindingId),
      ),
    )
    .where(
      and(
        eq(rules.tenantId, scope.tenantId),
        or(
          eq(rules.stableCode, input.stableCode),
          and(
            eq(revisions.purpose, input.purpose),
            eq(revisions.selectorKind, 'ALL'),
            isNotNull(bindings.applicabilityBindingId),
          ),
        ),
      ),
    )
    .limit(2);

type Rows = Effect.Success<ReturnType<typeof readRows>>;
export const storefrontDefaultPolicy = (
  input: StorefrontDefaultsRequest,
  rows: Rows,
  at: DateTime.Utc,
): StorefrontDefaultsResponse['policy'] => {
  const [row] = rows;
  if (row === undefined) {
    return { state: 'MISSING' };
  }
  // In particular, do not resurrect a withdrawn rule or override a broader DENY with a narrower ALLOW.
  if (
    rows.length !== 1 ||
    row.stableCode !== input.stableCode ||
    row.retiredAt !== null ||
    row.endsAt !== null ||
    row.revision !== 1 ||
    row.revisionId === null ||
    row.effect !== 'ALLOW' ||
    row.purpose !== input.purpose ||
    row.selector !== 'ALL'
  ) {
    return { state: 'BLOCKED' };
  }
  if (row.startsAt === null) {
    return { ruleRevisionRef: ruleRevisionRef(input.tenantId, row.revisionId, row.revision), state: 'UNBOUND' };
  }
  return row.marketId === input.marketId &&
    row.storefrontApplicationId === input.storefrontApplicationId &&
    row.startsAt.getTime() <= DateTime.toEpochMillis(at)
    ? { state: 'CURRENT' }
    : { state: 'BLOCKED' };
};

export const storefrontDefaultsForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed({
    inspect: (input: StorefrontDefaultsRequest) =>
      readRows(transaction, scope, input).pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new ReadHandlerUnavailable({
              code: 'read_handler_unavailable',
              reason: 'Storefront defaults are unavailable',
            }),
            'cause',
            { value: cause },
          ),
        ),
        Effect.flatMap((rows) => trustedNow.pipe(Effect.map((at) => storefrontDefaultPolicy(input, rows, at)))),
      ),
  });
