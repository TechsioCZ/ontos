import type { MetricUnit } from '../../shared/metrics.ts';
import { Schema } from 'effect';

const DashboardMetricSchema = Schema.Literals([
  'opportunities_open',
  'pipeline_open_value',
  'unpaid_amount',
  'tasks_open',
  'tasks_overdue',
]);
export type DashboardMetric = typeof DashboardMetricSchema.Type;
export const DashboardSourceSchema = Schema.Literals(['opportunities', 'invoices', 'tasks']);
export type DashboardSource = typeof DashboardSourceSchema.Type;
export const DashboardSourceStateSchema = Schema.Literals(['empty', 'forbidden', 'ready', 'unavailable']);
export type DashboardSourceState = typeof DashboardSourceStateSchema.Type;
export interface DashboardValue {
  readonly href: string;
  readonly id: DashboardMetric;
  readonly source: DashboardSource;
  readonly state: DashboardSourceState;
  readonly unit: MetricUnit;
  readonly value?: number;
}
const dashboardMetrics: readonly DashboardMetric[] = [
  'opportunities_open',
  'pipeline_open_value',
  'unpaid_amount',
  'tasks_open',
  'tasks_overdue',
];

const metricSource = {
  opportunities_open: 'opportunities',
  pipeline_open_value: 'opportunities',
  tasks_open: 'tasks',
  tasks_overdue: 'tasks',
  unpaid_amount: 'invoices',
} as const satisfies Record<DashboardMetric, DashboardSource>;
const sourcePaths = {
  invoices: '/finance',
  opportunities: '/prodej/prilezitosti',
  tasks: '/ukoly',
} as const satisfies Record<DashboardSource, string>;

/**
 * One owner's part of the dashboard: the metrics it counted over the records this person may see, or why there are
 * none. `empty` means the person has no record there at all, open or closed.
 */
export type DashboardSourceResult<Metric extends DashboardMetric> =
  | { readonly state: 'empty' | 'ready'; readonly values: Readonly<Record<Metric, number>> }
  | { readonly state: 'forbidden' | 'unavailable' };
export interface DashboardResults {
  readonly invoices: DashboardSourceResult<'unpaid_amount'>;
  readonly opportunities: DashboardSourceResult<'opportunities_open' | 'pipeline_open_value'>;
  readonly tasks: DashboardSourceResult<'tasks_open' | 'tasks_overdue'>;
}
const valuesOf = <Metric extends DashboardMetric>(
  result: DashboardSourceResult<Metric>,
): Readonly<Partial<Record<DashboardMetric, number>>> => ('values' in result ? result.values : {});

/** The owners' current totals as cards, in display order. A denied or unavailable owner has no value, never a zero. */
export const dashboardValues = (results: DashboardResults): readonly DashboardValue[] => {
  const values = { ...valuesOf(results.invoices), ...valuesOf(results.opportunities), ...valuesOf(results.tasks) };
  return dashboardMetrics.map((id) => {
    const source = metricSource[id];
    const value = values[id];
    const base = {
      href: sourcePaths[source],
      id,
      source,
      state: results[source].state,
      unit: id === 'pipeline_open_value' || id === 'unpaid_amount' ? ('CZK' as const) : ('count' as const),
    };
    return value === undefined ? base : { ...base, value };
  });
};
