import { Effect, Option } from 'effect';

import { answeredRead, madeBy } from '../callers.ts';
import type { RelayedCall } from '../owner-relay.ts';
import { testsRow } from '../report.ts';
import { check } from '../scenario.ts';
import type { Artifact } from '../scenario.ts';
import type { RunContext } from './context.ts';
import { recordOwnerCall, show } from './observe.ts';

/** The most distinct owner calls one row cites of its browser tests. */
const CITED_CALLS = 12;

const callOf = ({ request, response }: RelayedCall) => `${request.method} ${request.path} ${response.status}`;

/** The deployments the tests of each browser row visit (`tests/storefront-composed`), by the row's id. */
const VISITED = new Map<string, readonly string[]>([
  ['DS-1646', ['dep-multi']],
  ['DS-1647', ['dep-multi', 'dep-paths']],
  ['DS-1647-STATES', ['dep-multi', 'dep-paths']],
  ['DS-1689', ['dep-multi']],
  ['E1-02', ['dep-multi']],
  ['E1-08', ['dep-multi']],
  ['E1-23', ['dep-multi']],
  ['QD2', ['dep-multi', 'dep-paths']],
]);

/**
 * The browser tests of a row: a trace for each, a check that each passed and left one, and the owner side of the pages
 * they read: the calls the deployments made while those tests ran, which the pass-through saw and a trace cannot.
 */
export const browserTests = Effect.fn('Acceptance.browserTests')(function* tests(context: RunContext, row: string) {
  const own = context.browser.filter(({ test }) => testsRow(test.test, row));
  if (!VISITED.has(row)) {
    return yield* Effect.fail(`${row} declares no deployment its browser tests visit`);
  }
  if (own.length === 0) {
    return yield* Effect.fail(`no browser test of ${row} ran`);
  }
  const windows = own.flatMap(({ test }) => (test.ran === undefined ? [] : [test.ran]));
  const made = context.ownerCalls().filter(({ at }) => windows.some(({ fromMs, toMs }) => at >= fromMs && at <= toMs));
  const distinct = [...new Map(made.map((call) => [callOf(call), call])).values()].slice(0, CITED_CALLS);
  const artifacts: Artifact[] = own.flatMap(({ artifact }) => Option.toArray(artifact));
  for (const call of distinct) {
    artifacts.push(yield* recordOwnerCall(context, row, call, `made while a browser test of ${row} ran`));
  }
  return {
    artifacts,
    checks: [
      ...own.map(({ artifact, test }) =>
        check(
          `browser test "${test.test}" passes and leaves its trace`,
          test.status === 'passed' && Option.isSome(artifact),
          'passed with a trace',
          `${test.status}${Option.isSome(artifact) ? '' : ', no trace'}`,
        ),
      ),
      // A call of another deployment, or a read of its own setup, is no owner answer for what these tests showed.
      ...(VISITED.get(row) ?? []).map((id) => {
        const client = context.deployments.find(({ fixture }) => fixture.id === id)?.client.principalId ?? '';
        const answered = made.filter(
          (call) => madeBy(client, call) && answeredRead({ path: call.request.path, status: call.response.status }),
        );
        return check(
          `the Storefront API answered ${id} a read of content while these browser tests ran`,
          answered.length > 0,
          'at least one answered read of its client',
          show([...new Set(answered.map(callOf))].slice(0, CITED_CALLS)),
        );
      }),
    ],
  };
});
