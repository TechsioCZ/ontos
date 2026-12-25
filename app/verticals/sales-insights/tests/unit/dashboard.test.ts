import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { dashboardValues } from '../../src/dashboard/dashboard-model.ts';
import { settleDashboardSource } from '../../src/dashboard/dashboard-data.ts';

it('preserves denied and unavailable source states as absent values, never zero', () => {
  const values = dashboardValues({
    invoices: { state: 'forbidden' },
    opportunities: { state: 'empty', values: { opportunities_open: 0, pipeline_open_value: 0 } },
    tasks: { state: 'unavailable' },
  });
  expect(values.find((value) => value.id === 'unpaid_amount')).toMatchObject({ state: 'forbidden' });
  expect(values.find((value) => value.id === 'unpaid_amount')).not.toHaveProperty('value');
  expect(values.find((value) => value.id === 'tasks_open')).not.toHaveProperty('value');
  expect(values.find((value) => value.id === 'opportunities_open')).toMatchObject({ state: 'empty', value: 0 });
});
it.effect('settles independent producer states and retries a denial instead of caching authorization', () =>
  Effect.gen(function* settlesDashboardSources() {
    expect(
      yield* settleDashboardSource(
        Effect.fail({
          _tag: 'RecordsForbiddenProblem',
          detail: 'Denied',
          status: 403,
          title: 'Denied',
          type: 'https://ontos.dev/problems/records-forbidden',
        }),
      ),
    ).toEqual({ state: 'forbidden' });
    expect(
      yield* settleDashboardSource(
        Effect.fail({
          _tag: 'RecordsUnavailableProblem',
          detail: 'Unavailable',
          retryable: true,
          status: 503,
          title: 'Unavailable',
          type: 'https://ontos.dev/problems/records-unavailable',
        }),
      ),
    ).toEqual({ state: 'unavailable' });
    const values = { unpaid_amount: 0 };
    expect(yield* settleDashboardSource(Effect.succeed({ recordCount: 0, values }))).toEqual({
      state: 'empty',
      values,
    });
    // Records whose total is zero (every invoice paid) are not an empty company.
    expect(yield* settleDashboardSource(Effect.succeed({ recordCount: 1, values }))).toEqual({
      state: 'ready',
      values,
    });
  }),
);
