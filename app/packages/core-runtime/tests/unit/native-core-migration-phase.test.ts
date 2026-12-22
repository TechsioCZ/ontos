import { expect, test } from 'effect-rstest';

import { coreMigrationPhaseMarker } from '../../src/testing/native-core-migration-phase.ts';

test('recognizes only fixed complete Core migration phase markers', () => {
  for (const phase of [
    'connect-postgres',
    'read-history',
    'check-snapshots',
    'converge',
    'lock',
    'plan',
    'apply',
    'commit',
    'drain',
  ]) {
    expect(coreMigrationPhaseMarker(`[ontos-native-core-phase] ${phase}`)).toBe(phase);
  }
  for (const line of [
    'other output',
    '[ontos-native-core-phase] converge other output',
    '[ontos-native-core-phase] unknown',
    '',
  ]) {
    expect(coreMigrationPhaseMarker(line)).toBeUndefined();
  }
});
