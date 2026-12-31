import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';

import { currencySupportScheduleHeads } from '../database/schema.ts';
import type {
  ExternalPriceSourceAuthorityAssessment,
  ExternalPriceSourceAuthorityAssessmentRequest,
} from '../services/external-price-input-boundary.service.ts';
import { decodeTenantCurrencySupportRead } from './currency-support-persistence.ts';
import type { CurrencySupportReadOutcome } from './currency-support-persistence.ts';
import { decodeExternalPriceSourceAuthorityAssessment } from './external-price-source-authority-persistence.ts';

/** The currencies a Tenant supports at each asked instant, and the one schedule revision that says so. */
export interface PreparedCurrencySupport {
  readonly outcomeAt: ReadonlyMap<string, CurrencySupportReadOutcome>;
  readonly scheduleRevisionId: string;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
/** The questions of one statement, one row each, in the order they are asked. */
const askedInOrder = (questions: string) =>
  sql`jsonb_array_elements(${questions}::jsonb) with ordinality as asked(input, position)`;

/**
 * Reads the currencies in force at each instant in one statement. A schedule revision and its entries never change, so
 * they stay true for as long as the Tenant's head names that revision. None when the Tenant has no schedule yet.
 */
export const prepareCurrencySupport = Effect.fn('PreparedPriceSourceAdmission.prepareCurrencySupport')(
  function* prepareCurrencySupport(
    reader: Pick<ScopedTransactionExecutor, 'select'>,
    scope: OperationalScope,
    effectiveAt: readonly string[],
  ) {
    const instants = [...new Set(effectiveAt)];
    const questions = yield* encodeJson(
      instants.map((instant) => ({ effectiveAt: instant, evaluationMode: 'HISTORICAL_AS_OF' })),
    );
    const rows = yield* reader
      .select({
        scheduleRevisionId: currencySupportScheduleHeads.currencySupportScheduleRevisionId,
        support:
          sql<unknown>`(select answer.payload from pricing.read_tenant_currency_support_v1(${currencySupportScheduleHeads.tenantId}, asked.input) as answer)`.as(
            'support',
          ),
      })
      .from(currencySupportScheduleHeads)
      .crossJoinLateral(askedInOrder(questions))
      .where(eq(currencySupportScheduleHeads.tenantId, scope.tenantId))
      .orderBy(sql`asked.position`);
    const [first] = rows;
    if (first === undefined) {
      return Option.none<PreparedCurrencySupport>();
    }
    const outcomes = yield* Effect.forEach(
      EffectArray.zip(instants, rows),
      ([instant, { support }]) =>
        decodeTenantCurrencySupportRead(
          support,
          { effectiveAt: instant, tenantId: scope.tenantId },
          'HISTORICAL_AS_OF',
        ).pipe(Effect.map((outcome) => [instant, outcome] as const)),
      { concurrency: 1 },
    );
    return Option.some<PreparedCurrencySupport>({
      outcomeAt: new Map(outcomes),
      scheduleRevisionId: first.scheduleRevisionId,
    });
  },
);

/**
 * Decides the source authority of every assertion now, in the one statement that confirms the prepared currency support:
 * a grant or policy can end at any time, so nothing about it is prepared. The answers come in the order of the
 * requests; none when the currency schedule moved.
 */
export const assessAuthorityOnPreparedCurrencySupport = Effect.fn('PreparedPriceSourceAdmission.assessAuthority')(
  function* assessAuthority(
    transaction: Pick<ScopedTransactionExecutor, 'select'>,
    scope: OperationalScope & { readonly legalEntityId: string },
    prepared: PreparedCurrencySupport,
    requests: readonly ExternalPriceSourceAuthorityAssessmentRequest[],
  ) {
    const questions = yield* encodeJson(requests);
    const rows = yield* transaction
      .select({
        payload:
          sql<unknown>`(select answer.payload from pricing.assess_external_price_source_authority_v1(${currencySupportScheduleHeads.tenantId}, ${scope.legalEntityId}::uuid, asked.input) as answer)`.as(
            'payload',
          ),
      })
      .from(currencySupportScheduleHeads)
      .crossJoinLateral(askedInOrder(questions))
      .where(
        and(
          eq(currencySupportScheduleHeads.tenantId, scope.tenantId),
          eq(currencySupportScheduleHeads.currencySupportScheduleRevisionId, prepared.scheduleRevisionId),
        ),
      )
      .orderBy(sql`asked.position`);
    return rows.length === requests.length
      ? Option.some<readonly ExternalPriceSourceAuthorityAssessment[]>(
          yield* Effect.forEach(rows, (row) => decodeExternalPriceSourceAuthorityAssessment([row]), { concurrency: 1 }),
        )
      : Option.none<readonly ExternalPriceSourceAuthorityAssessment[]>();
  },
);
