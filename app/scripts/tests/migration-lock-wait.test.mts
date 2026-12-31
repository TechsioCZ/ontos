import { expect, it } from 'effect-rstest';

import { MigrationLockWait } from '../migration-convergence.mts';

const failure = (code: string) =>
  new MigrationLockWait({ code, migration: '20261231_x', owner: 'merchandise' }).message;

it('names what stopped a migration for good: a statement that ran out of time is not a spent lock budget', () => {
  expect(failure('57014')).toBe(
    'merchandise/20261231_x: statement time limit or cancellation (SQLSTATE 57014); transaction rolled back, release stopped',
  );
  for (const code of ['55P03', '40P01']) {
    expect(failure(code)).toContain(`migration lock budget exhausted (SQLSTATE ${code})`);
  }
});
