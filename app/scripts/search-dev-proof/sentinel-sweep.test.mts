import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProofRecorder, check, record } from './report.mts';
import { sweepRecorderLayer } from './sentinel-sweep.mts';

it.layer(sweepRecorderLayer)((suite) => {
  suite.effect('redacts sentinel questions but keeps line counts', () =>
    Effect.gen(function* redactQuestion() {
      yield* record(
        check('storefront', 'storefront.full sentinel question reaches Search', 'PASS', {
          expected: 'x',
          fields: { question: 'stopazk123fs' },
        }),
      );
      yield* record(check('storefront', 'sink read', 'PASS', { fields: { lines: 3 } }));
      const checks = yield* (yield* ProofRecorder).checks;
      expect(JSON.stringify(checks)).not.toContain('stopazk123');
      expect(checks[1]?.fields).toEqual({ lines: 3 });
    }),
  );
});
