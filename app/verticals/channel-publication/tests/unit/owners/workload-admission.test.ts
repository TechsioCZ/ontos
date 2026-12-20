import { expect, it } from 'effect-rstest';
import { ownerReadDestinations } from '../../../src/owners/requirements.ts';

it('declares version 1 for each owner read destination', () => {
  for (const { provider } of Object.values(ownerReadDestinations)) {
    expect(provider.schemaVersion).toBe('1');
  }
});
