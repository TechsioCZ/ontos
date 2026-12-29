import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { Config, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

const WorkflowSchema = Schema.Struct({
  jobs: Schema.Struct({
    'workspace-gates': Schema.Struct({
      if: Schema.String,
      steps: Schema.Array(Schema.Struct({ run: Schema.optional(Schema.String) })),
    }),
  }),
});

it.effect('rejects failed or cancelled prerequisites before preparing the final gate verifier', () =>
  Effect.gen(function* finalGate() {
    const searchPath = yield* Config.String('PATH');
    const source = readFileSync(
      new URL('../../../.github/workflows/ultramodern-workspace-gates.yml', import.meta.url),
      'utf-8',
    );
    const gate = (yield* Schema.decodeUnknownEffect(WorkflowSchema)(parse(source))).jobs['workspace-gates'];
    const command = gate.steps[0]?.run ?? 'exit 99';
    for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
      const child = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', command], {
        env: { NEEDS_JSON: JSON.stringify({ check: { result } }), PATH: searchPath },
      });
      expect(child.status === 0, result).toBe(result === 'success' || result === 'skipped');
    }
  }),
);
