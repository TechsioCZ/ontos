import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { currencySupportScheduleHeads } from '../database/schema.ts';
import type {
  ExternalPriceSourceAuthorityAssessment,
  ExternalPriceSourceAuthorityAssessmentRequest,
} from '../services/external-price-input-boundary.service.ts';
import { decodeTenantCurrencySupportRead } from './currency-support-persistence.ts';
import type { CurrencySupportReadOutcome } from './currency-support-persistence.ts';
import { decodeExternalPriceSourceAuthorityAssessment } from './external-price-source-authority-persistence.ts';

/** The currencies a Tenant supports at one instant, and the schedule revision that says so. */
export interface PreparedCurrencySupport {
  readonly outcome: CurrencySupportReadOutcome;
  readonly scheduleRevisionId: string;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Reads the currencies in force at `effectiveAt`. A schedule revision and its entries never change, so they stay true
 * for as long as the Tenant's head names that revision. None when the Tenant has no schedule yet.
 */
export const prepareCurrencySupport = Effect.fn('PreparedPriceSourceAdmission.prepareCurrencySupport')(
  function* prepareCurrencySupport(
    reader: Pick<ScopedTransactionExecutor, 'select'>,
    scope: OperationalScope,
    effectiveAt: string,
  ) {
    const input = yield* encodeJson({ effectiveAt, evaluationMode: 'HISTORICAL_AS_OF' });
    const [row] = yield* reader
      .select({
        scheduleRevisionId: currencySupportScheduleHeads.currencySupportScheduleRevisionId,
        support:
          sql<unknown>`(select answer.payload from pricing.read_tenant_currency_support_v1(${currencySupportScheduleHeads.tenantId}, ${input}::jsonb) as answer)`.as(
            'support',
          ),
      })
      .from(currencySupportScheduleHeads)
      .where(eq(currencySupportScheduleHeads.tenantId, scope.tenantId))
      .limit(1);
    if (row === undefined) {
      return Option.none<PreparedCurrencySupport>();
    }
    const { scheduleRevisionId, support } = row;
    const outcome = yield* decodeTenantCurrencySupportRead(
      support,
      { effectiveAt, tenantId: scope.tenantId },
      'HISTORICAL_AS_OF',
    );
    return Option.some<PreparedCurrencySupport>({ outcome, scheduleRevisionId });
  },
);

/**
 * Decides the source authority of the assertion now, in the statement that confirms the prepared currency support: a
 * grant or policy can end at any time, so nothing about it is prepared. None when the currency schedule moved.
 */
export const assessAuthorityOnPreparedCurrencySupport = Effect.fn('PreparedPriceSourceAdmission.assessAuthority')(
  function* assessAuthority(
    transaction: Pick<ScopedTransactionExecutor, 'select'>,
    scope: OperationalScope & { readonly legalEntityId: string },
    prepared: PreparedCurrencySupport,
    request: ExternalPriceSourceAuthorityAssessmentRequest,
  ) {
    const input = yield* encodeJson(request);
    const [row] = yield* transaction
      .select({
        payload:
          sql<unknown>`(select answer.payload from pricing.assess_external_price_source_authority_v1(${currencySupportScheduleHeads.tenantId}, ${scope.legalEntityId}::uuid, ${input}::jsonb) as answer)`.as(
            'payload',
          ),
      })
      .from(currencySupportScheduleHeads)
      .where(
        and(
          eq(currencySupportScheduleHeads.tenantId, scope.tenantId),
          eq(currencySupportScheduleHeads.currencySupportScheduleRevisionId, prepared.scheduleRevisionId),
        ),
      )
      .limit(1);
    return row === undefined
      ? Option.none<ExternalPriceSourceAuthorityAssessment>()
      : Option.some(yield* decodeExternalPriceSourceAuthorityAssessment([row]));
  },
);
