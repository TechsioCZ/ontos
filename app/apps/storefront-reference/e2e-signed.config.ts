import { web } from '@e2e-dev/web';
import type { E2EConfig, Reporter } from 'e2e';
import { businessCase, inputs, retailCase } from './tests/support/signed-inputs.ts';

/*
 * The two signed journeys on a deployed pair of shops, run by an operator (README, "Mandatory signed journeys on DEV").
 * The journeys handle private Products and companies, so the run prints only their names and outcomes.
 */
const { business, retail } = inputs();
const outcomes: Reporter = {
  interactive: true,
  name: 'signed outcomes',
  onSummary: (_rows, { report, status }) => {
    const complete =
      status === 'passed' &&
      [retailCase, businessCase].every((name) =>
        report.run.results.some((result) => result.titlePath.at(-1) === name && result.status === 'passed'),
      );
    for (const name of [retailCase, businessCase]) {
      process.stdout.write(`${complete ? 'PASS' : 'FAIL'} ${name}\n`);
    }
  },
};

export default {
  assertionTimeout: 15_000,
  credentials: { buyerA: business.a, buyerB: business.b, retail: retail.shopper },
  output: 'test-results/signed',
  reporters: [outcomes],
  retries: 0,
  targets: [{ app: { url: retail.origin }, engine: web(), name: 'signed' }],
  tests: 'tests/live/signed.proof.ts',
  timeout: 120_000,
  trace: 'off',
  workers: 1,
} satisfies E2EConfig;
