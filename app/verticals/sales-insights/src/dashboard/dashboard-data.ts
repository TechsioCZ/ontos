import { executeRecords as executeOpportunityRecords } from '@app/sales-pipeline/clients/records';
import { executeRecords as executeFinanceRecords } from '@app/finance-billing/apis/records/client';
import { executeRecords as executeTaskRecords } from '@app/work-tasks/clients/records';
import { definePageData } from '@app/shared-contracts/page-data';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { Effect, Match, Random, Schema } from 'effect';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { dashboardValues } from './dashboard-model.ts';
import type { DashboardMetric, DashboardSourceResult } from './dashboard-model.ts';

// All three records clients currently expose the same failure union; every call below is checked against it.
type DashboardReadFailure = Effect.Error<ReturnType<typeof executeOpportunityRecords>>;
const dashboardFailureState = Match.type<DashboardReadFailure>().pipe(
  Match.tag('RecordsForbiddenProblem', 'GatewayForbiddenProblem', () => 'forbidden' as const),
  Match.tag(
    'RecordsAuthenticationProblem',
    'RecordsInvalidProblem',
    'RecordsUnavailableProblem',
    'RecordsNotFoundProblem',
    'RecordsPolicyProblem',
    'RecordsPolicyConflictProblem',
    'RecordsInternalProblem',
    'GatewayAuthenticationRequiredProblem',
    'GatewayAudienceInvalidProblem',
    'GatewayReloadRequiredProblem',
    'GatewayUnavailableProblem',
    'GatewayInternalProblem',
    'GatewayRateLimitedProblem',
    'DocumentCompositionRevisionError',
    'HttpClientError',
    'SchemaError',
    () => 'unavailable' as const,
  ),
  Match.exhaustive,
);
interface OwnerTotals<Metric extends DashboardMetric> {
  readonly recordCount: number;
  readonly values: Readonly<Record<Metric, number>>;
}
/** Every visit/retry asks the producer again; a prior denial or a stale navigation cache never grants access. */
export const settleDashboardSource = <Metric extends DashboardMetric>(
  read: Effect.Effect<OwnerTotals<Metric>, DashboardReadFailure>,
): Effect.Effect<DashboardSourceResult<Metric>> =>
  read.pipe(
    Effect.matchEffect({
      onFailure: (error) => Effect.succeed<DashboardSourceResult<Metric>>({ state: dashboardFailureState(error) }),
      onSuccess: ({ recordCount, values }) =>
        Effect.succeed<DashboardSourceResult<Metric>>({ state: recordCount === 0 ? 'empty' : 'ready', values }),
    }),
  );

/** How many records the owner's totals cover. An answer without it did not honour `totalsOnly`: it fails, never a zero. */
const countOf = Schema.decodeUnknownEffect(Schema.toType(Schema.Int));

const correlation = Random.nextInt.pipe(Effect.map((id) => `crm-dashboard:${id}`));
/** Each owner counts its own records after its own access filter; no record reaches the browser. */
export const loadDashboard = Effect.all(
  {
    invoices: settleDashboardSource(
      correlation.pipe(
        Effect.flatMap((id) => executeFinanceRecords({ totalsOnly: true }, id)),
        Effect.flatMap(({ indicators, recordCount }) =>
          Effect.map(countOf(recordCount), (count) => ({
            recordCount: count,
            values: { unpaid_amount: indicators.receivablesOutstandingMinor },
          })),
        ),
      ),
    ),
    opportunities: settleDashboardSource(
      correlation.pipe(
        Effect.flatMap((id) => executeOpportunityRecords({ totalsOnly: true }, id)),
        Effect.flatMap(({ indicators, recordCount }) =>
          Effect.map(countOf(recordCount), (count) => ({
            recordCount: count,
            values: { opportunities_open: indicators.openCount, pipeline_open_value: indicators.openValueMinor },
          })),
        ),
      ),
    ),
    tasks: settleDashboardSource(
      correlation.pipe(
        Effect.flatMap((id) => executeTaskRecords({ totalsOnly: true }, id)),
        Effect.flatMap(({ indicators, recordCount }) =>
          Effect.map(countOf(recordCount), (count) => ({
            recordCount: count,
            values: { tasks_open: indicators.open, tasks_overdue: indicators.overdue },
          })),
        ),
      ),
    ),
  },
  { concurrency: 3 },
).pipe(Effect.map(dashboardValues));

export interface DashboardInput {
  readonly legalEntityId: string;
}
export const dashboardInputOf = (props: ModulePageProps): DashboardInput => ({
  legalEntityId: props.context?.legalEntityId ?? '',
});

/**
 * The dashboard values of one legal entity, kept for the document so the Shell can prepare them before it reveals
 * Home. A source failure is a card state, so the load itself never fails. Every revalidation asks the producers
 * again, so a prior denial is never cached as an authorization decision.
 */
export const dashboardData = definePageData({
  changesFrom: ['finance-billing', 'sales-insights', 'sales-pipeline', 'work-tasks'],
  key: (input: DashboardInput) => input.legalEntityId,
  load: (_input: DashboardInput) => loadDashboard,
  runtime: browserRuntime,
});
